/**
 * Worker 核心 — 消费 BullMQ 队列，spawn Agent 执行任务
 */

import { Worker, type Job } from "bullmq";
import { spawn, execFile, type ChildProcess } from "child_process";
import { writeFileSync, existsSync } from "fs";
import path from "path";
import type { AppConfig } from "./config.js";
import { agentRegistry } from "./agent-protocol/registry.js";
import type { AgentResult, HumanRequest, TaskContext } from "./agent-protocol/types.js";
import { getBullMqOpts, setActiveTask, clearActiveTask, recordTaskResult, setWaitingForHuman, getWaitingContext, markTaskFinalized } from "./state-store.js";
import { TaskClient } from "./task-platform/client.js";
import { formatHumanComment } from "./needs-human.js";
import { buildInitialPrompt, buildResumePrompt } from "./prompt.js";
import { downloadAttachments, type AttachmentResult } from "./attachments.js";
import { debug, info, warn, error as logError } from "./logger.js";
import { insertTaskResult } from "./db.js";
import type { TaskJobData } from "./poller.js";
import { loadRouteTable, resolveWorkspace } from "./routing.js";
import { poolManager, type WorktreeSlot, taskBranch } from "./worktree-pool.js";

/** 从 Agent 输出末尾提取变更摘要，作为 git commit message */
function extractSummary(output: string, fallback: string): string {
  const lines = output.trim().split("\n").filter((l) => {
    const t = l.trim();
    return t.length > 0 && !t.startsWith("{") && !t.startsWith("[");
  });
  const tail = lines.slice(-3).join(" ").trim();
  const summary = tail.length > 200 ? tail.slice(0, 197) + "..." : tail;
  return summary || fallback;
}

/** 在指定目录执行 git 命令 */
function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git ${args.join(" ")} (cwd=${cwd}): ${stderr?.trim() || err.message}`));
      } else {
        resolve(stdout.trim());
      }
    });
  });
}

/**
 * 获取仓库分支的可点击 Web 地址。
 *
 * 运行时 `git remote get-url origin` 取 remote URL，规范化为 GitLab/GitHub 风格的
 * 分支浏览链接。失败时返回空字符串（调用方降级为不附地址）。
 *
 * 支持的 remote 格式：
 *   https://gitlab.zznode.com/g/repo.git        → .../g/repo/-/tree/<branch>
 *   git@gitlab.zznode.com:g/repo.git            → .../g/repo/-/tree/<branch>
 *   https://github.com/owner/repo.git           → .../owner/repo/tree/<branch>
 */
async function getBranchWebUrl(cwd: string, branch: string): Promise<string> {
  let remote: string;
  try {
    remote = await runGit(["remote", "get-url", "origin"], cwd);
  } catch {
    return "";
  }
  // 去掉 .git 后缀
  let url = remote.trim().replace(/\.git$/, "");
  // SSH 形式 git@host:path → https://host/path
  const sshMatch = url.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    url = `https://${sshMatch[1]}/${sshMatch[2]}`;
  }
  if (!/^https?:\/\//.test(url)) return "";
  // GitLab 用 /-/tree/，GitHub 用 /tree/。默认用 GitLab 风格（/-/tree/），
  // 对 GitHub 仓库也可用（GitHub 会自动跳转），取 /-/tree/ 兼容性最好。
  return `${url}/-/tree/${encodeURIComponent(branch)}`;
}



/** 指派任务，失败自动重试最多 maxRetries 次 */
async function retryAssignTo(
  client: TaskClient,
  taskId: number,
  assignee: string,
  maxRetries = 3,
): Promise<void> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await client.assignTo(taskId, assignee);
      return;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt >= maxRetries) {
        logError("worker", `指派失败，已重试 ${maxRetries} 次`, { taskId, assignee, error: msg });
        throw err;
      }
      warn("worker", `指派第 ${attempt} 次失败，正在重试`, { taskId, assignee, error: msg });
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
}

/**
 * 用 @call 指定的账号指派；若 retryAssignTo 重试耗尽仍失败，
 * 降级到 env 默认账号（reviewer 或 assignee，由调用方传入），
 * 并在任务平台任务上加备注说明降级。仅当 jobData.assignedToOverride 存在时调用。
 *
 * fallback 为空（env 未配置兜底人）时不降级，直接抛出 primary 的错误，
 * 由 handleResult 外层 try/catch 兜住。
 */
async function assignWithFallback(
  client: TaskClient,
  taskId: number,
  primary: string,
  fallback: string,
): Promise<void> {
  try {
    await retryAssignTo(client, taskId, primary);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    // env 未配兜底人：不降级，把 primary 的错误抛给外层
    if (!fallback) {
      warn("worker", `@call 指派失败且无降级目标，跳过指派`, {
        taskId, primary, error: errMsg,
      });
      throw err;
    }
    warn("worker", `@call 指派失败，降级到默认账号`, {
      taskId, primary, fallback, error: errMsg,
    });
    // 降级备注：自身 try/catch，失败不阻塞降级指派
    try {
      await client.addComment(
        taskId,
        `[AI] @call 指派 ${primary} 失败，已降级给 ${fallback}`,
      );
    } catch (e) {
      warn("worker", `降级备注失败，继续执行`, {
        taskId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    // 降级指派：抛错由调用方外层 try/catch 兜住
    await retryAssignTo(client, taskId, fallback);
  }
}
export class TaskWorker {
  private config: AppConfig;
  private taskClient: TaskClient;
  private worker: Worker | null = null;
  private routeTable = loadRouteTable();

  constructor(config: AppConfig, taskClient: TaskClient) {
    this.config = config;
    this.taskClient = taskClient;
    info("worker", `路由: ${this.routeTable ? "路由表已加载" : "单仓库模式（无 config/repos.jsonc）"}`);
  }

  /** 启动 Worker 消费队列 */
  start(): void {
    const connOpts = getBullMqOpts(this.config);
    debug("worker", "连接选项", { ...connOpts, password: connOpts.password ? "***" : undefined });
    this.worker = new Worker<TaskJobData>(
      this.config.queueName,
      async (job) => this.executeTask(job),
      {
        connection: getBullMqOpts(this.config),
        concurrency: this.config.maxConcurrency,
      },
    );

    // BullMQ connection debugging
    const workerAny = this.worker as any;
    workerAny.on("waiting", (jobId: string) => {
      debug("worker", "bullmq: 任务等待中", { jobId });
    });
    workerAny.on("error", (err: Error) => {
      logError("worker", "bullmq 错误", { error: err.message });
    });
    workerAny.on("ioredis:close", () => {
      warn("worker", "bullmq Redis 连接已关闭");
    });

    this.worker.on("active", (job) => {
      debug("worker", `任务已激活`, { jobId: job.id, jobName: job.name });
    });

    this.worker.on("completed", (job) => {
      info("worker", `任务 ${job.id} 已完成`);
    });

    this.worker.on("failed", (job, err) => {
      if (!job) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) {
        // 还会重试，只打日志
        logError("worker", "任务失败，将重试", { jobId: job.id, attemptsMade: job.attemptsMade, maxAttempts, error: err.message });
        return;
      }

      // 重试耗尽 — 终态清理
      logError("worker", "任务失败，重试次数已耗尽", { jobId: job.id, attemptsMade: job.attemptsMade, error: err.message });
      const { taskId, title, role } = job.data;
      const override = job.data.assignedToOverride;
      const errMsg = err instanceof Error ? err.message : String(err);

      (async () => {
        try {
          // 幂等锁：同一 taskId 的终态清理（改名/留言/指派）只执行第一次。
          // v1、v2 等多个 job 各自重试耗尽都会进这里，但只有第一个能标记成功，
          // 后续的直接跳过，避免禅道出现重复留言+指派。
          const isFirst = await markTaskFinalized(taskId);
          if (!isFirst) {
            logError("worker", "终态清理: 任务已被其他 job 终态处理过，跳过", { taskId, jobId: job.id });
            await clearActiveTask(taskId);
            return;
          }

          // 1. 改任务名前缀为 closed
          try {
            await this.taskClient.updateTaskStatusPrefix(taskId, title, "closed");
          } catch (e) {
            logError("worker", "终态清理: 修改任务名失败", { taskId, error: e instanceof Error ? e.message : String(e) });
          }

          // 2. 添加备注（区分 failed / timeout）
          try {
            const isTimeout = errMsg.startsWith("任务 timeout");
            const prefix = isTimeout ? this.config.commentTimeoutPrefix : this.config.commentFailedPrefix;
            await this.taskClient.addComment(taskId, `${prefix} ${errMsg}`);
          } catch (e) {
            logError("worker", "终态清理: 添加备注失败", { taskId, error: e instanceof Error ? e.message : String(e) });
          }

          // 3. 指派给 ZENTAO_ASSIGNEE（@call 覆盖优先，失败降级）
          {
            const assignee = this.config.taskPlatformAssignee;
            if (override) {
              try {
                await assignWithFallback(this.taskClient, taskId, override, assignee);
              } catch (e) {
                logError("worker", "终态清理: @call 指派失败（含降级）", { taskId, error: e instanceof Error ? e.message : String(e) });
              }
            } else if (assignee) {
              try {
                await retryAssignTo(this.taskClient, taskId, assignee);
              } catch (e) {
                logError("worker", "终态清理: 指派失败", { taskId, error: e instanceof Error ? e.message : String(e) });
              }
            }
          }

          recordTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role,
            completedAt: Date.now(),
            duration: 0,
            status: "failed",
          });
          insertTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role,
            completedAt: Date.now(),
            duration: 0,
            status: "failed",
          });
          await clearActiveTask(taskId);
        } catch (cleanupErr: unknown) {
          logError("worker", "终态清理失败", { taskId, error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) });
        }
      })();
    });

    this.worker.on("error", (err) => {
      logError("worker", "错误", { error: err.message });
    });

    // Await worker readiness
    (this.worker as any).waitUntilReady().then(() => {
      debug("worker", "worker 已就绪");
    }).catch((err: Error) => {
      logError("worker", "worker 就绪失败", { error: err.message });
    });

    info("worker", `已启动, 队列=${this.config.queueName}, 并发数=${this.config.maxConcurrency}`);
  }

  /** 停止 Worker */
  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    info("worker", "已停止");
  }

  /** 执行单个任务 */
  private async executeTask(job: Job<TaskJobData>): Promise<void> {
    try {
    debug("worker", "executeTask 被调用", { jobId: job.id });
    const { taskId, title, version, context, projectId, subproject, role } = job.data;
    const adapter = agentRegistry.get("claude");

    info("worker", `正在执行任务 ${taskId} v${version}: ${title}`, { taskId, version, title });

    // 1. 解析路由 → 确定仓库路径、子项目
    const route = resolveWorkspace(projectId, subproject, this.routeTable);
    debug("worker", "路由已解析", {
      taskId,
      repoPath: route.repoPath,
      workspaceBase: route.workspaceBase,
      subproject: route.subprojectName,
    });

    // 2. 从 Pool 获取 slot。
    //    恢复任务（带 context）：从 Redis 读出 NEEDS_HUMAN 时 push 的 wip 分支，
    //    传给 acquire 让它 checkout 回去复用半成品代码。
    //    新任务：acquire 生成确定性正式分支 task-{role}-{taskId}。
    const pool = poolManager.getPool(route.repoPath);
    const isResume = !!context;
    let resumeBranch: string | undefined;
    if (isResume) {
      const waiting = await getWaitingContext(taskId);
      resumeBranch = waiting?.branch || undefined;
    }
    const slot = isResume
      ? await pool.acquire(taskId, role, version, { resumeBranch })
      : await pool.acquire(taskId, role, version);
    const workDir = slot.dir;

    debug("worker", `slot ${isResume ? "已恢复" : "已获取"}`, {
      taskId, slotId: slot.id, dir: workDir, branch: slot.branch,
    });

    // 3. 构造 prompt
    const task = await this.taskClient.getTask(taskId);

    // 3.1 下载附件
    // cwd = 子项目目录，附件相对路径需基于它计算（AI 的 cwd 在此）
    const cwdDir = route.subproject
      ? path.join(workDir, route.subproject.path)
      : workDir;
    let attachments: AttachmentResult[] = [];
    // 首次执行：下载附件并注入 prompt 的附件段。
    // resume（带 context）：originalPrompt 已含附件段，不重复注入；
    //   但 release 时 git clean -fdx 会删掉 .ai-attachments，故目录不存在时需重新下载文件，
    //   保证恢复执行时 Agent 仍能读取附件。
    const attachDir = path.join(workDir, ".ai-attachments");
    const shouldDownload = task.files && task.files.length > 0 && !existsSync(attachDir);
    if (shouldDownload) {
      attachments = await downloadAttachments(task.files!, workDir, taskId, this.taskClient);
      // 将附件路径改为相对于 agent cwd（下载基于 workDir，但 AI 的 cwd 可能在子项目目录下）
      for (const a of attachments) {
        if (a.ok) {
          a.path = path.relative(cwdDir, path.join(attachDir, path.basename(a.path)));
        }
      }
      info("worker", `附件下载完成`, {
        taskId,
        total: attachments.length,
        ok: attachments.filter((a) => a.ok).length,
      });
    }

    const prompt = context
      ? buildResumePrompt(task, context, version)
      : buildInitialPrompt(task, job.data.rolePrompt, attachments);

    debug("worker", `prompt 已构建`, { taskId, version, promptLen: prompt.length, promptPreview: prompt.slice(0, 200) });

    // 4. 记录活跃任务
    await setActiveTask({
      taskId,
      title,
      business: this.config.businessId,
      role: job.data.role,
      version,
      startedAt: Date.now(),
    });

    // 恢复时保存原始 prompt，首次时也要保存供下次使用
    const savedOriginalPrompt = context?.originalPrompt ?? prompt;

    // 5-7: 构建 spawn 配置 → 写入 prompt → Spawn Agent → 监控执行。
    //    内层 try 仅包裹 spawn/monitor 阶段；其异常在此构造 failed 结果，
    //    随后统一交给下方的 handleResult 处理。
    //    注意：handleResult 必须在内层 try/catch 之外调用 —— 它的 failed/timeout
    //    分支会 throw 以触发 BullMQ 重试，若放进内层 try 会被当成"执行错误"再
    //    处理一遍，导致终态副作用重复执行（改名/备注/释放 slot 各两次）。
    let result: AgentResult;
    try {
      // 5. 构建 spawn 配置
      const spawnConfig = adapter.buildSpawnConfig({
        workDir,
        prompt,
        maxSteps: this.config.maxTurns,
        maxBudget: this.config.maxBudgetUsd,
      });

      // 6. 写入 prompt.md 并 Spawn Agent
      //    prompt.md 写到 Agent 实际 cwd（cwdDir），保证子项目子目录场景下
      //    Agent 执行"阅读 prompt.md"时能直接找到（不再依赖 worktree 根的相对路径）。
      const promptFilePath = spawnConfig.promptFile ?? `${cwdDir}/prompt.md`;
      writeFileSync(promptFilePath, spawnConfig.fullPrompt ?? prompt, "utf-8");
      debug("worker", "已写入 prompt 文件", { taskId, path: promptFilePath, len: (spawnConfig.fullPrompt ?? prompt).length });

      debug("worker", "正在启动 Agent", { taskId, command: spawnConfig.command, args: spawnConfig.args });
      debug("worker", "Agent 工作目录", { taskId, cwd: cwdDir, subproject: route.subprojectName });
      const child = spawn(spawnConfig.command, spawnConfig.args, {
        cwd: cwdDir,
        env: spawnConfig.env,
        stdio: ["ignore", "pipe", "pipe"], // stdin: ignore — -p 模式不需要 stdin，避免 Claude Code 等 3s 触发 warning
      });

      // 7. 监控执行
      result = await this.monitorAgent(child, adapter, cwdDir);
    } catch (err: unknown) {
      // spawn/monitor 阶段异常（进程启动失败等）→ 构造 failed 结果，
      // 交由下方 handleResult 统一处理（release slot + throw 触发重试）。
      const msg = err instanceof Error ? err.message : String(err);
      logError("worker", "任务执行错误", { taskId, error: msg });
      result = { status: "failed", output: "", error: msg, duration: 0 };
    }

    // 8. 处理结果。
    //    failed/timeout 分支会 throw → 冒泡到外层 catch → BullMQ 重试；
    //    终态清理（禅道改名/备注/指派/记录结果）只在 worker.on("failed")
    //    重试耗尽后执行一次，不会在每次重试时提前关闭任务。
    await this.handleResult(result, job.data, slot, savedOriginalPrompt);
    } catch (err: unknown) {
      // 外层兜底：路由解析、pool 获取等 executeTask 早期异常
      // 重新 throw 以保留 BullMQ 重试能力，终态清理由 failed 事件处理器负责
      throw err;
    }
  }

  /** 监控 Agent 子进程 — 超时 + 轻量心跳；完整 stdout 累积后落盘 agent-output.log，退出时由 parseOutput 统一判定终态 */
  private monitorAgent(
    child: ChildProcess,
    adapter: ReturnType<typeof agentRegistry.get>,
    cwdDir: string,
  ): Promise<AgentResult> {
    const startTime = Date.now();
    const taskTimeoutMs = this.config.taskTimeoutMin * 60 * 1000;
    const heartbeatTimeoutMs = this.config.heartbeatTimeoutSec * 1000;
    const heartbeatCheckInterval = 30_000;

    return new Promise((resolve) => {
      let output = "";
      let lastHeartbeat = Date.now();
      let resolved = false;

      const cleanup = () => {
        clearInterval(heartbeatTimer);
        clearTimeout(timeoutTimer);
      };

      const resolveOnce = (result: AgentResult) => {
        if (resolved) return;
        resolved = true;
        cleanup();
        result.duration = Date.now() - startTime;
        resolve(result);
      };

      // 心跳检测
      const heartbeatTimer = setInterval(() => {
        if (Date.now() - lastHeartbeat > heartbeatTimeoutMs) {
          warn("worker", `心跳丢失，终止子进程`, { pid: child.pid });
          child.kill("SIGKILL");
          resolveOnce({
            status: "failed",
            output,
            error: this.config.errorHeartbeatLost.replace("{{sec}}", String(this.config.heartbeatTimeoutSec)),
            duration: 0,
          });
        }
      }, heartbeatCheckInterval);

      // 整体超时
      const timeoutTimer = setTimeout(() => {
        warn("worker", `任务超时，终止子进程`, { pid: child.pid });
        child.kill("SIGTERM");
        setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* already dead */ }
        }, 10_000);
        resolveOnce({
          status: "timeout",
          output,
          error: this.config.errorTaskTimeout.replace("{{min}}", String(this.config.taskTimeoutMin)),
          duration: 0,
        });
      }, taskTimeoutMs);

      // 读取 stdout — 仅累积完整输出 + 刷新心跳，不解析内容（保持 Agent 无关）
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
        lastHeartbeat = Date.now();
      });

      // 读取 stderr — 刷新心跳 + 转发到本进程 stderr 便于排查
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        lastHeartbeat = Date.now();
        process.stderr.write(`[agent-stderr] ${text}`);
      });

      // 进程退出 — 落盘完整 stdout 后，由 parseOutput 统一判定终态
      child.on("close", (code) => {
        debug("worker", "Agent 进程已退出", { exitCode: code, outputLen: output.length });
        // 落盘完整 stdout 到 Agent 实际 cwd，与 prompt.md 同位置，
        // 随后续 git add -A 进入任务分支，供人审合并时一并审查 Agent 输入输出。
        const logPath = `${cwdDir}/agent-output.log`;
        try {
          writeFileSync(logPath, output, "utf-8");
        } catch (err) {
          warn("worker", `Agent 输出落盘失败，继续`, { path: logPath, error: err instanceof Error ? err.message : String(err) });
        }
        const result = adapter.parseOutput(output, code);
        resolveOnce(result);
      });

      // 进程启动错误
      child.on("error", (err) => {
        logError("worker", "进程启动失败", { error: err.message });
        resolveOnce({
          status: "failed",
          output,
          error: `启动失败: ${err.message}`,
          duration: 0,
        });
      });
    });
  }

  /** 处理 Agent 执行结果 */
  private async handleResult(
    result: AgentResult,
    jobData: TaskJobData,
    slot: WorktreeSlot,
    savedOriginalPrompt: string,
  ): Promise<void> {
    const { taskId, title, version } = jobData;
    debug("worker", "处理结果", { taskId, version, status: result.status, duration: result.duration });
    const durationSec = (result.duration / 1000).toFixed(1);

    const pool = poolManager.getPool(slot.repoPath);

   try {
     switch (result.status) {

        case "done": {
           info("worker", `任务完成`, { taskId, durationSec, turns: result.turnsUsed ?? 0 });
          const summary = extractSummary(result.output, title);
          const workDir = slot.dir;
          const branch = slot.branch;
 
          // 1. git add + commit
          try {
            const diffStatus = await runGit(["status", "--porcelain"], workDir);
            if (diffStatus.trim()) {
              await runGit(["add", "-A"], workDir);
              await runGit(["commit", "-m", summary], workDir);
               info("worker", `变更已提交`, { taskId, branch });
             } else {
               info("worker", `无变更需要提交`, { taskId });
            }
          } catch (err) {
             warn("worker", `git commit 失败，继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 2. git push 任务分支（与 NEEDS_HUMAN 半成品共用同一条分支）
          if (branch) {
            try {
              await runGit(["push", "origin", branch], workDir);
               info("worker", `分支已推送`, { taskId, branch });
             } catch (err) {
               warn("worker", `git push 失败，继续执行`, { taskId, branch, error: err instanceof Error ? err.message : String(err) });
            }
          }
 
          // 3. 改任务名前缀为 [zz-ai:done]
          try {
            await this.taskClient.updateTaskStatusPrefix(taskId, title, "done");
             info("worker", `任务名前缀已更新为 done`, { taskId });
           } catch (err) {
             warn("worker", `修改任务名为 done 失败，继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 4. 添加备注（纯文本单行，字段用｜分隔，适配禅道不渲染换行的呈现端）
          try {
            const branchUrl = branch ? await getBranchWebUrl(workDir, branch) : "";
            const parts: string[] = ["[AI 已完成]"];
            if (branch) {
              parts.push(`分支： ${branch}`);
              if (branchUrl) {
                parts.push(`地址： ${branchUrl}`);
              }
            }
            parts.push(`摘要： ${summary}`);
            parts.push(`耗时： ${durationSec}s`);
            const comment = parts.join(" ｜ ");
            await this.taskClient.addComment(taskId, comment);
          } catch (err) {
             warn("worker", `禅道评论失败，继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 5. 指派给审查者（@call 覆盖优先，失败降级到 reviewer）
          {
            const override = jobData.assignedToOverride;
            const reviewer = this.config.taskPlatformReviewer;
            if (override) {
              try {
                await assignWithFallback(this.taskClient, taskId, override, reviewer);
                 info("worker", `任务已按 @call 指派`, { taskId, assignee: override });
              } catch (err) {
                 warn("worker", `done 指派失败（含降级），继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
              }
            } else if (reviewer) {
              try {
                await retryAssignTo(this.taskClient, taskId, reviewer);
                 info("worker", `任务已指派给审查者`, { taskId, reviewer });
              } catch (err) {
                 warn("worker", `指派审查者失败，继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
              }
            }
          }
 
          // 6. 记录结果（Redis + SQLite）
          await recordTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role: jobData.role,
            completedAt: Date.now(),
            duration: result.duration,
            status: "done",
          });
          insertTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role: jobData.role,
            completedAt: Date.now(),
            duration: result.duration,
            status: "done",
          });
 
          // 7. 释放 Pool slot
          await pool.release(slot);
          break;
        }

        case "needs_human":
          if (result.humanRequest) {
             info("worker", `任务需要人工确认`, { taskId, question: result.humanRequest.question });

            // 1. 添加备注
            const comment = formatHumanComment(result.humanRequest);
            try {
              await this.taskClient.addComment(taskId, comment);
            } catch (err) {
               warn("worker", `needs_human 添加备注失败，继续执行`, { taskId, error: err instanceof Error ? err.message : String(err) });
            }

            // 2. 把任务指派离开 AI 账号（@call 覆盖优先，否则转交给 assignee/reviewer/人工处理）。
            //    关键：必须让 assignedTo ≠ 数字员工账号，否则 poller 的"指派回 AI"检测会
            //    立即误触发恢复（任务从未离开过 AI），形成 needs_human 死循环。
            {
              const override = jobData.assignedToOverride;
              const handoffTo = override || this.config.taskPlatformAssignee || this.config.taskPlatformReviewer || "人工处理";
              try {
                await retryAssignTo(this.taskClient, taskId, handoffTo);
                info("worker", `needs_human 已转交给 ${handoffTo}，等待人工指派回 AI`, { taskId, handoffTo });
              } catch (err) {
                warn("worker", `needs_human 转交失败`, { taskId, handoffTo, error: err instanceof Error ? err.message : String(err) });
              }
            }

            // 3. git commit + push 任务分支（半成品代码靠远端分支保存），
            //    然后释放 slot，避免等待人工回复时占住池子容量导致死锁。
            //    多轮对话与最终 done 共用同一条 task-{role}-{taskId} 分支，代码自然累积。
            //    slot.branch 即 acquire 时设定的 task-{role}-{taskId}，直接 push HEAD 到它。
            const workDir = slot.dir;
            const branch = slot.branch ?? taskBranch(jobData.role, taskId);
            try {
              const diffStatus = await runGit(["status", "--porcelain"], workDir);
              if (diffStatus.trim()) {
                await runGit(["add", "-A"], workDir);
                await runGit(
                  ["commit", "-m", `[NEEDS_HUMAN] ${extractSummary(result.output, title)}`],
                  workDir,
                );
              }
              // 无论有无变更都 push，确保远端分支存在（resume 时 ls-remote 能匹配到）
              await runGit(
                ["push", "origin", `HEAD:${branch}`, "--force"],
                workDir,
              );
              info("worker", `半成品已推送任务分支`, { taskId, branch });
            } catch (err) {
              warn("worker", `needs_human 推送分支失败，继续（半成品仅留本地）`, {
                taskId, branch,
                error: err instanceof Error ? err.message : String(err),
              });
            }

            // 4. 设置等待标记（含 branch，resume 时 checkout 回去）
            //    历史累积：以当前 job 带入的 context.history 为权威基础（poller resume 入队前已
            //    clearWaitingForHuman，此时 Redis 里的 history 已被清空，不能依赖它）。
            //    再 push 本次 Agent 提的新问题，形成累积历史。
            const existing = await getWaitingContext(taskId);
            // 优先用 job context 历史（权威）；Redis 兜底（仅当 context 缺失，如非 resume 路径）
            const baseHistory = jobData.context?.history ?? existing?.history ?? [];
            // 深拷贝避免污染 job.data
            const history = baseHistory.map((h) => ({ ...h }));
            history.push({
              question: result.humanRequest.question,
              reply: "",
            });
            await setWaitingForHuman(taskId, version, {
              taskId,
              version,
              originalPrompt: savedOriginalPrompt,
              question: result.humanRequest.question,
              history,
              // createdAt 是评论时间过滤基准，只在首次 NEEDS_HUMAN 时建立，
              // 后续轮次沿用已有值，避免重置后丢失对早期评论的过滤基准。
              createdAt: existing?.createdAt ?? Date.now(),
              role: jobData.role,
              branch,
            });

            // 5. 释放 slot（关键：不再 lock，池子立即腾出）
            await pool.release(slot);
            info("worker", `needs_human 已释放 slot，等待人工回复`, { taskId, branch });
          }
          break;

        case "failed":
        case "timeout":
           // 重试期间：仅记录日志 + 释放 slot + 抛错触发 BullMQ 重试。
           // 禅道终态清理（改名 closed / 备注 / 指派 / 记录结果）交给 worker.on("failed")
           // 在重试耗尽后统一执行，避免首次失败就把任务标记关闭、而后续重试又成功的状态错乱。
           logError("worker", `任务${result.status}（将交由重试/终态处理）`, { taskId, error: result.error });
          await pool.release(slot);
           throw new Error(`任务 ${result.status}: ${result.error ?? "未知错误"}`);
      }
    } finally {
      await clearActiveTask(taskId);
    }
  }
}
