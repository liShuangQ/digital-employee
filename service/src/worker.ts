/**
 * Worker 核心 — 消费 BullMQ 队列，spawn Agent 执行任务
 */

import { Worker, type Job } from "bullmq";
import { spawn, execFile, type ChildProcess } from "child_process";
import { writeFileSync } from "fs";
import path from "path";
import type { AppConfig } from "./config.js";
import { agentRegistry } from "./agent-protocol/registry.js";
import type { AgentResult, HumanRequest, TaskContext } from "./agent-protocol/types.js";
import { getBullMqOpts, setActiveTask, clearActiveTask, recordTaskResult, setWaitingForHuman, getWaitingContext } from "./state-store.js";
import { TaskClient } from "./task-platform/client.js";
import { formatHumanComment } from "./needs-human.js";
import { buildInitialPrompt, buildResumePrompt } from "./prompt.js";
import { debug, info, warn, error as logError } from "./logger.js";
import { insertTaskResult } from "./db.js";
import { transition } from "./state-machine.js";
import type { TaskJobData } from "./poller.js";
import { loadRouteTable, resolveWorkspace } from "./routing.js";
import { poolManager, type WorktreeSlot } from "./worktree-pool.js";

const QUEUE_NAME = "dev-tasks";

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

/** 将 Claude Code 工具调用格式化为可读动作描述 */
function formatToolAction(toolName: string, input: Record<string, unknown>): string {
  const str = (v: unknown): string => typeof v === "string" ? v : String(v ?? "");
  const brief = (v: string, max = 80): string => v.length > max ? v.slice(0, max - 3) + "..." : v;

  switch (toolName) {
    case "Read":
      return `读取文件 ${brief(str(input.file_path).split("/").pop() ?? "")}`;
    case "Write":
      return `写入文件 ${brief(str(input.file_path).split("/").pop() ?? "")}`;
    case "Edit":
      return `编辑文件 ${brief(str(input.file_path).split("/").pop() ?? "")}`;
    case "Bash":
      return `执行命令 ${brief(str(input.command).trim())}`;
    case "Glob":
      return `搜索文件 ${brief(str(input.pattern))}`;
    case "Grep":
      return `搜索内容 ${brief(str(input.pattern))}`;
    case "WebFetch":
      return `获取网页 ${brief(str(input.url), 60)}`;
    case "WebSearch":
      return `搜索网络 ${brief(str(input.query))}`;
    case "TodoRead":
      return "读取待办列表";
    case "TodoWrite":
      return "更新待办列表";
    default:
      // 未知工具：显示名称 + 第一个非空参数
      const firstVal = Object.values(input).find((v) => str(v).length > 0);
      return firstVal ? `${toolName} ${brief(str(firstVal))}` : toolName;
  }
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

export class TaskWorker {
  private config: AppConfig;
  private taskClient: TaskClient;
  private worker: Worker | null = null;
  private routeTable = loadRouteTable();

  constructor(config: AppConfig, taskClient: TaskClient) {
    this.config = config;
    this.taskClient = taskClient;
    info("worker", `routing: ${this.routeTable ? "route table loaded" : "single-repo mode (no config/repos.jsonc)"}`);
  }

  /** 启动 Worker 消费队列 */
  start(): void {
    const connOpts = getBullMqOpts(this.config);
    debug("worker", "connecting with opts", { ...connOpts, password: connOpts.password ? "***" : undefined });
    this.worker = new Worker<TaskJobData>(
      QUEUE_NAME,
      async (job) => this.executeTask(job),
      {
        connection: getBullMqOpts(this.config),
        concurrency: this.config.maxConcurrency,
      },
    );

    // BullMQ connection debugging
    const workerAny = this.worker as any;
    workerAny.on("waiting", (jobId: string) => {
      debug("worker", "bullmq: job waiting", { jobId });
    });
    workerAny.on("error", (err: Error) => {
      logError("worker", "bullmq error", { error: err.message });
    });
    workerAny.on("ioredis:close", () => {
      warn("worker", "bullmq redis connection closed");
    });

    this.worker.on("active", (job) => {
      debug("worker", `job activated`, { jobId: job.id, jobName: job.name });
    });

    this.worker.on("completed", (job) => {
      info("worker", `job ${job.id} completed`);
    });

    this.worker.on("failed", (job, err) => {
      if (!job) return;
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade < maxAttempts) {
        // 还会重试，只打日志
        logError("worker", "job failed, will retry", { jobId: job.id, attemptsMade: job.attemptsMade, maxAttempts, error: err.message });
        return;
      }

      // 重试耗尽 — 终态清理
      logError("worker", "job failed, retries exhausted", { jobId: job.id, attemptsMade: job.attemptsMade, error: err.message });
      const { taskId, title, role } = job.data;
      const errMsg = err instanceof Error ? err.message : String(err);

      (async () => {
        try {
          await this.taskClient.addComment(taskId, `[执行失败] ${errMsg}`);
          await this.taskClient.updateTask(taskId, { status: "closed" });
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
          logError("worker", "terminal cleanup failed", { taskId, error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr) });
        }
      })();
    });

    this.worker.on("error", (err) => {
      logError("worker", "error", { error: err.message });
    });

    // Await worker readiness
    (this.worker as any).waitUntilReady().then(() => {
      debug("worker", "worker ready");
    }).catch((err: Error) => {
      logError("worker", "worker failed to become ready", { error: err.message });
    });

    info("worker", `started, queue=${QUEUE_NAME}, concurrency=${this.config.maxConcurrency}`);
  }

  /** 停止 Worker */
  async stop(): Promise<void> {
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
    info("worker", "stopped");
  }

  /** 执行单个任务 */
  private async executeTask(job: Job<TaskJobData>): Promise<void> {
    try {
    debug("worker", "executeTask called", { jobId: job.id });
    const { taskId, title, version, context, projectId, subproject, role } = job.data;
    const adapter = agentRegistry.get("claude");

    info("worker", `executing task ${taskId} v${version}: ${title}`, { taskId, version, title });

    // 1. 解析路由 → 确定仓库路径、子项目
    const route = resolveWorkspace(projectId, subproject, this.routeTable);
    debug("worker", "route resolved", {
      taskId,
      repoPath: route.repoPath,
      workspaceBase: route.workspaceBase,
      subproject: route.subprojectName,
    });

    // 2. 从 Pool 获取 slot（恢复任务用 resume，新任务用 acquire）
    const pool = poolManager.getPool(route.repoPath);
    const isResume = !!context;
    const slot = isResume
      ? await pool.resume(taskId, role, version)
      : await pool.acquire(taskId, role, version);
    const workDir = slot.dir;

    debug("worker", `slot ${isResume ? "resumed" : "acquired"}`, {
      taskId, slotId: slot.id, dir: workDir, branch: slot.branch,
    });

    // 3. 构造 prompt
    const task = await this.taskClient.getTask(taskId);
    const prompt = context
      ? buildResumePrompt(task, context, version)
      : buildInitialPrompt(task, job.data.rolePrompt);

    debug("worker", `prompt built`, { taskId, version, promptLen: prompt.length, promptPreview: prompt.slice(0, 200) });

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

    try {
      // 5. 构建 spawn 配置
      const spawnConfig = adapter.buildSpawnConfig({
        workDir,
        prompt,
        maxSteps: this.config.maxTurns,
        maxBudget: this.config.maxBudgetUsd,
      });

      // 6. 写入 prompt.md 并 Spawn Agent
      const promptFilePath = spawnConfig.promptFile ?? `${workDir}/prompt.md`;
      writeFileSync(promptFilePath, spawnConfig.fullPrompt ?? prompt, "utf-8");
      debug("worker", "wrote prompt file", { taskId, path: promptFilePath, len: (spawnConfig.fullPrompt ?? prompt).length });

      debug("worker", "spawning agent", { taskId, command: spawnConfig.command, args: spawnConfig.args });
      // cwd = 子项目目录 (全量 worktree 下 Claude 可自由 cd 到其他目录)
      const cwdDir = route.subproject
        ? path.join(workDir, route.subproject.path)
        : workDir;
      debug("worker", "agent cwd", { taskId, cwd: cwdDir, subproject: route.subprojectName });
      const child = spawn(spawnConfig.command, spawnConfig.args, {
        cwd: cwdDir,
        env: spawnConfig.env,
        stdio: ["ignore", "pipe", "pipe"], // stdin: ignore — -p 模式不需要 stdin，避免 Claude Code 等 3s 触发 warning
      });

      // 7. 监控执行
      const result = await this.monitorAgent(child, adapter);

      // 8. 处理结果
      await this.handleResult(result, job.data, slot, savedOriginalPrompt);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logError("worker", "task execution error", { taskId, error: msg });
      await this.handleResult(
        {
          status: "failed",
          output: "",
          error: msg,
          duration: 0,
        },
        job.data,
        slot,
        savedOriginalPrompt,
      );
    }
    } catch (err: unknown) {
      // 外层兜底：路由解析、pool 获取等 executeTask 早期异常
      // 重新 throw 以保留 BullMQ 重试能力，终态清理由 failed 事件处理器负责
      throw err;
    }
  }

  /** 监控 Agent 子进程 — 超时 + 心跳 + NEEDS_HUMAN 实时检测 + 动作日志 */
  private monitorAgent(
    child: ChildProcess,
    adapter: ReturnType<typeof agentRegistry.get>,
  ): Promise<AgentResult> {
    const startTime = Date.now();
    const taskTimeoutMs = this.config.taskTimeoutMin * 60 * 1000;
    const heartbeatTimeoutMs = this.config.heartbeatTimeoutSec * 1000;
    const heartbeatCheckInterval = 30_000;

    return new Promise((resolve) => {
      let output = "";
      let lastHeartbeat = Date.now();
      let resolved = false;

      // --- 实时动作追踪状态 ---
      let lastAction = "启动中";       // 最近一次 Agent 动作描述
      let lastActionAt = Date.now();   // 最近一次动作时间戳
      let turnCount = 0;               // 已执行 turn 数
      let toolCallCount = 0;           // 已调用工具次数

      const cleanup = () => {
        clearInterval(heartbeatTimer);
        clearInterval(progressTimer);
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
          warn("worker", `heartbeat lost, killing subprocess`, { pid: child.pid });
          child.kill("SIGKILL");
          resolveOnce({
            status: "failed",
            output,
            error: this.config.errorHeartbeatLost.replace("{{sec}}", String(this.config.heartbeatTimeoutSec)),
            duration: 0,
          });
        }
      }, heartbeatCheckInterval);

      // 每 30s 输出进度日志
      const progressTimer = setInterval(() => {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(0);
        const sinceLastAction = ((Date.now() - lastActionAt) / 1000).toFixed(0);
        info("worker", `agent progress`, {
          pid: child.pid,
          elapsed: `${elapsed}s`,
          lastAction,
          sinceLastAction: `${sinceLastAction}s`,
          turns: turnCount,
          toolCalls: toolCallCount,
        });
      }, 30_000);

      // 整体超时
      const timeoutTimer = setTimeout(() => {
        warn("worker", `task timeout, killing subprocess`, { pid: child.pid });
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

      // 读取 stdout — 实时解析 stream-json，提取动作并日志输出
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        output += text;
        lastHeartbeat = Date.now();
        debug("worker", `agent output chunk`, { len: text.length, preview: text.slice(0, 100) });

        // 逐行解析 stream-json
        for (const line of text.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed);

            // --- 实时动作提取 ---
            if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
              for (const block of obj.message.content as Array<{ type?: string; name?: string; input?: Record<string, unknown>; text?: string }>) {
                if (block.type === "tool_use") {
                  toolCallCount++;
                  turnCount = toolCallCount; // 简化：tool_use 即 turn
                  const toolName = block.name ?? "unknown";
                  const input = block.input ?? {};
                  // 提取关键参数，生成可读描述
                  lastAction = formatToolAction(toolName, input);
                  lastActionAt = Date.now();
                  info("worker", `agent action: ${lastAction}`, { tool: toolName, turn: turnCount });
                } else if (block.type === "text" && block.text) {
                  // 文本回复：取首行作为动作描述
                  const firstLine = block.text.trim().split("\n")[0]?.slice(0, 120);
                  if (firstLine) {
                    lastAction = `回复: ${firstLine}`;
                    lastActionAt = Date.now();
                  }
                }
              }

              // NEEDS_HUMAN 检测
              const textContent = (obj.message.content as Array<{ type?: string; text?: string }>)
                .filter((b) => b.type === "text")
                .map((b) => b.text ?? "")
                .join("\n");
              const hr = adapter.detectNeedsHuman(textContent);
              if (hr) {
                info("worker", `NEEDS_HUMAN detected for task`);
                child.kill("SIGTERM");
                resolveOnce({
                  status: "needs_human",
                  output,
                  humanRequest: hr,
                  duration: 0,
                });
                return;
              }
            }

            // result 类型 = 最终结果
            if (obj.type === "result") {
              lastAction = "执行完毕";
              lastActionAt = Date.now();
              info("worker", `agent result received`, {
                turns: turnCount,
                toolCalls: toolCallCount,
                elapsed: `${((Date.now() - startTime) / 1000).toFixed(0)}s`,
              });
            }
          } catch {
            // not JSON, skip
          }
        }
      });

      // 读取 stderr
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        lastHeartbeat = Date.now();
        process.stderr.write(`[agent-stderr] ${text}`);
      });

      // 进程退出
      child.on("close", (code) => {
        debug("worker", "agent process closed", { exitCode: code, outputLen: output.length });
        const result = adapter.parseOutput(output, code);
        resolveOnce(result);
      });

      // 进程启动错误
      child.on("error", (err) => {
        logError("worker", "spawn failed", { error: err.message });
        resolveOnce({
          status: "failed",
          output,
          error: `spawn error: ${err.message}`,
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
    debug("worker", "handling result", { taskId, version, status: result.status, duration: result.duration });
    const durationSec = (result.duration / 1000).toFixed(1);

    const pool = poolManager.getPool(slot.repoPath);

   try {
     switch (result.status) {

        case "done": {
          info("worker", `task done`, { taskId, durationSec, turns: result.turnsUsed ?? 0 });
          const summary = extractSummary(result.output, title);
          const workDir = slot.dir;
          const branch = slot.branch;
 
          // 1. git add + commit（有变更才提交）
          try {
            const diffStatus = await runGit(["status", "--porcelain"], workDir);
            if (diffStatus.trim()) {
              await runGit(["add", "-A"], workDir);
              await runGit(["commit", "-m", summary], workDir);
              info("worker", `changes committed`, { taskId, branch });
            } else {
              info("worker", `no changes to commit`, { taskId });
            }
          } catch (err) {
            warn("worker", `git commit failed, continuing`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 2. git push（将分支推送到远程）
          if (branch) {
            try {
              await runGit(["push", "origin", branch], workDir);
              info("worker", `branch pushed`, { taskId, branch });
            } catch (err) {
              warn("worker", `git push failed, continuing`, { taskId, branch, error: err instanceof Error ? err.message : String(err) });
            }
          }
 
          // 3. 任务平台状态 doing → done + 指派审查者
          try {
            const reviewer = this.config.taskPlatformReviewer;
            if (reviewer) {
              // 有审查者：指派给审查者 + 设为 done
              await this.taskClient.updateTask(taskId, { assignedTo: reviewer, status: "done" });
              info("worker", `task assigned to reviewer and set done`, { taskId, reviewer });
            } else {
              // 无审查者：直接设为 done
              await transition(this.taskClient, taskId, "doing", "done");
            }
          } catch (err) {
            warn("worker", `task platform status/assign failed, continuing`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 4. 任务平台评论（分支名 + 变更摘要）
          try {
            const comment = branch
              ? `[AI 已完成] 分支: ${branch}\n变更摘要: ${summary}\n耗时: ${durationSec}s`
              : `[AI 已完成] 变更摘要: ${summary}\n耗时: ${durationSec}s`;
            await this.taskClient.addComment(taskId, comment);
          } catch (err) {
            warn("worker", `task platform comment failed, continuing`, { taskId, error: err instanceof Error ? err.message : String(err) });
          }
 
          // 5. 记录结果（Redis + SQLite）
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
 
          // 6. 释放 Pool slot（只清本地，远程分支保留）
          await pool.release(slot);
          break;
        }

        case "needs_human":
          if (result.humanRequest) {
            info("worker", `task needs human`, { taskId, question: result.humanRequest.question });
            const comment = formatHumanComment(result.humanRequest);
            await this.taskClient.addComment(taskId, comment);
            const existing = await getWaitingContext(taskId);
            const history = existing?.history ?? [];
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
              createdAt: Date.now(),
              role: jobData.role,
            });
            // Lock slot — preserve worktree for human review
            pool.lock(slot, taskId);
          }
          break;

        case "failed":
        case "timeout":
          logError("worker", `task ${result.status}`, { taskId, error: result.error });
          await this.taskClient.addComment(
            taskId,
            `${result.status === "timeout" ? this.config.commentTimeoutPrefix : this.config.commentFailedPrefix} ${result.error ?? "unknown error"}\n\n耗时: ${durationSec}s`,
          );
          await recordTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role: jobData.role,
            completedAt: Date.now(),
            duration: result.duration,
            status: result.status,
          });
          insertTaskResult({
            taskId,
            title,
            business: this.config.businessId,
            role: jobData.role,
            completedAt: Date.now(),
            duration: result.duration,
            status: result.status,
          });
          await pool.release(slot);
          throw new Error(`task ${result.status}: ${result.error ?? "unknown error"}`);
      }
    } finally {
      await clearActiveTask(taskId);
    }
  }
}
