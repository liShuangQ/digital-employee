/**
 * 轮询器 — 定时扫描禅道，抢占 wait 任务入队，检测 NEEDS_HUMAN 任务是否被指派回 AI
 *
 * 两个轮询职责（同一个定时器，每 pollIntervalMs 执行一次）：
 * 1. pollNewTasks    — 扫描 wait 任务，抢占入队
 * 2. pollWaitingTasks — 对所有 isWaitingForHuman=true 的任务，检测是否被人类指派回 AI 账号
 */

import { Queue } from "bullmq";
import type { TaskClient, PlatformTask, ActionRecord } from "./task-platform/client.js";
import { claimTask, getWaitingContext, clearWaitingForHuman, getAllWaitingTaskIds, isWaitingForHuman } from "./state-store.js";
import { transition } from "./state-machine.js";
import type { AppConfig } from "./config.js";
import type { TaskContext } from "./agent-protocol/types.js";
import { parseSubprojectFromDesc, parseRepoFromDesc, parseCallFromDesc } from "./routing.js";
import { parseTaskType, readRolePrompt } from "./role.js";
import { debug, info, warn } from "./logger.js";

export interface TaskJobData {
  taskId: number;
  title: string;
  business: string;
  role: string;
  version: number;
  desc: string;
  priority: number;
  assignedTo: string;
  /** 仓库/项目标识 (禅道 project 字段 或 @repo 约定) */
  projectId?: string;
  /** 子项目名 (@subproject 约定) */
  subproject?: string;
  /** 任务级指派人覆盖 (@call 约定)；未指定时走 env 默认 */
  assignedToOverride?: string;
  context?: TaskContext;
  taskType?: string;       // 禅道任务 type 原始值
  rolePrompt?: string;     // 角色提示词（已渲染）
}

export class Poller {
  private config: AppConfig;
  private taskClient: TaskClient;
  private queue: Queue;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(config: AppConfig, taskClient: TaskClient, queue: Queue) {
    this.config = config;
    this.taskClient = taskClient;
    this.queue = queue;
  }

  start(): void {
    if (this.timer) return;

    info("poller", `启动中, 轮询间隔=${this.config.pollIntervalMs / 1000}s`);

    this.pollCycle().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      warn("poller", "首次轮询错误", { error: msg });
    });

    this.timer = setInterval(() => {
      this.pollCycle().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        warn("poller", "轮询错误", { error: msg });
      });
    }, this.config.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    info("poller", "已停止");
  }

  /** 单次轮询周期 */
  private async pollCycle(): Promise<void> {
    debug("poller", "轮询周期开始");
    if (this.running) {
      warn("poller", "上一轮轮询仍在执行，跳过");
      return;
    }

    this.running = true;
    try {
      await this.pollNewTasks();
      await this.pollWaitingTasks();
      debug("poller", "轮询周期完成");
    } finally {
      this.running = false;
    }
  }

  // ── 扫描 wait + doing 任务 ──

  private async pollNewTasks(): Promise<void> {
    // 同时拉 wait 和 doing 两种状态
    let allTasks: PlatformTask[];
    try {
      const [waitTasks, doingTasks] = await Promise.all([
        this.taskClient.getTasks("wait"),
        this.taskClient.getTasks("doing"),
      ]);
      allTasks = [...waitTasks, ...doingTasks];
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warn("poller", "获取任务列表失败", { error: msg });
      return;
    }

    if (allTasks.length === 0) { debug("poller", "未发现任务"); return; }

    info("poller", `发现 ${allTasks.length} 个任务 (wait + doing)`);

    let claimed = 0;
    let skipped = 0;
    let synced = 0;

    for (const task of allTasks) {
      // doing 任务：检测外部状态变更
      if (task.status === "closed" || task.status === "cancel" || task.status === "done") {
        // 任务名前缀已被外部改为终态，同步内部状态
        const isWaiting = await isWaitingForHuman(task.id);
        if (isWaiting) {
          await clearWaitingForHuman(task.id);
           info("poller", `已同步外部${task.status}的任务 ${task.id}，清除等待标记`);
        }
         debug("poller", `任务 ${task.id} 已被外部${task.status}，跳过`);
        synced++;
        continue;
      }

      // 等待人工回复中的任务不重复入队（避免 claim TTL 过期后把同一 doing
      // 任务作为无 context 的 v1 重新塞进队列，导致 worker acquire 卡死）。
      // 恢复入口由 pollWaitingTasks 检测到人类回复后单独处理。
      if (await isWaitingForHuman(task.id)) {
         debug("poller", `任务 ${task.id} 等待人工回复中，跳过`);
        skipped++;
        continue;
      }

      // wait 任务：抢占入队（claim TTL 对齐任务超时，避免执行中被误判过期重复入队）
      const claimedOk = await claimTask(task.id, this.config.taskTimeoutMin * 60);
       debug("poller", `任务 ${task.id} 抢占结果`, { taskId: task.id, claimed: claimedOk, title: task.title });
      if (!claimedOk) {
         debug("poller", `任务 ${task.id} 已跳过（已被抢占）`);
        skipped++;
        continue;
      }

      try {
        await transition(this.taskClient, task.id, task.title, "wait", "doing");

        // 列表接口不返回 desc，需调详情接口获取完整描述
        const detail = await this.taskClient.getTask(task.id);

        const role = parseTaskType(detail.type, this.config.roleMappingConfig, this.config.defaultRole);
        const rolePrompt = readRolePrompt(role) || undefined;

        const jobData: TaskJobData = {
          taskId: detail.id,
          title: detail.title,
          business: this.config.businessId,
          role,
          version: 1,
          desc: detail.desc,
          priority: detail.priority,
          assignedTo: detail.assignedTo,
          projectId: parseRepoFromDesc(detail.desc),
          subproject: parseSubprojectFromDesc(detail.desc),
          assignedToOverride: parseCallFromDesc(detail.desc),
          taskType: detail.type,
          rolePrompt,
        };

        const jobId = `${this.config.businessId}-${task.id}-v1`;

        // 移除旧的已完成 job
        const existing = await this.queue.getJob(jobId);
        if (existing && (await existing.isCompleted() || await existing.isFailed())) {
          await existing.remove();
        }

        await this.queue.add("execute", jobData, {
          jobId,
          attempts: this.config.retryAttempts,
          backoff: { type: "exponential", delay: 60_000 },
        });

        claimed++;
         info("poller", `已抢占任务 ${task.id}: ${task.title}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
         warn("poller", `处理任务 ${task.id} 失败`, { error: msg });
      }
    }

     info("poller", `扫描完成`, { claimed, skipped, synced, total: allTasks.length });
  }

  // ── 通过任务详情 actions 检测 NEEDS_HUMAN 恢复 ──

  /**
   * 对所有 isWaitingForHuman=true 的任务，逐个调 getTask 获取详情，
   * 检测是否被人类指派回 AI 账号（assignedTo === AI 账号），是则触发恢复。
   */
  private async pollWaitingTasks(): Promise<void> {
    let waitingIds: number[];
    try {
      waitingIds = await getAllWaitingTaskIds();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
       warn("poller", "获取等待任务列表失败", { error: msg });
      return;
    }

    if (waitingIds.length === 0) { debug("poller", "无等待任务需要检查"); return; }

    info("poller", `正在检查 ${waitingIds.length} 个等待中的任务`);

    for (const taskId of waitingIds) {
       debug("poller", `轮询等待任务 ${taskId} 的评论`);
      try {
        await this.checkWaitingTask(taskId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
         warn("poller", `检查等待任务 ${taskId} 失败`, { error: msg });
      }
    }
  }

  /** 检查单个等待任务：调 getTask 获取详情，检测人类是否已把任务指派回 AI 账号 */
  private async checkWaitingTask(taskId: number): Promise<void> {
    const waiting = await getWaitingContext(taskId);
    if (!waiting) {
       debug("poller", `任务 ${taskId} 的等待上下文已消失，跳过`);
      return;
    }

    // 确认任务仍处于 doing 状态
    let task: PlatformTask | null = null;
    try {
      task = await this.taskClient.getTask(taskId);
    } catch {
      return;
    }

    if (!task || task.status !== "doing") {
       debug("poller", `任务 ${taskId} 已不在 doing 状态，清除等待标记`, { status: task?.status });
      await clearWaitingForHuman(taskId);
      return;
    }

    // 触发信号：任务被指派回 AI 账号（人类在禅道"指派 + 留言"后 assignedTo 变为 AI）。
    // 这是唯一的恢复触发条件 —— 单纯留言而不指派回 AI，视为人类还在补充信息，不触发恢复。
    const aiAccounts = new Set([
      this.config.taskPlatformAssignedTo,    // 指派账号（AI 员工的实际账号名）
    ].filter(Boolean) as string[]);
    if (!aiAccounts.has(task.assignedTo)) {
       debug("poller", `任务 ${taskId} 未指派回 AI（assignedTo=${task.assignedTo}），继续等待`);
      return;
    }

    // 回复内容：从等待标记创建之后的、非机器人账号的、带非空 comment 的 action 里取。
    // 不限 action 类型（commented / assigned / edited / changed ...），因为人类"指派时
    // 附带的留言"会挂在 assigned/edited action 的 comment 字段上，并非独立的 commented。
    const actions: ActionRecord[] = task.actions ?? [];
     debug("poller", `任务 ${taskId} 已指派回 AI，有 ${actions.length} 条操作记录`);

    const waitingCreatedAt = waiting.createdAt ?? 0;
    const botAccounts = new Set([
      this.config.taskPlatformAssignedTo, // 指派账号：worker 发评论时的 actor
    ].filter(Boolean) as string[]);
    const humanActions = actions.filter((a) => {
      if (botAccounts.has(a.actor)) return false;
      if (!a.comment || !a.comment.trim()) return false; // 无留言内容的动作不算回复
      if (waitingCreatedAt > 0) {
        // a.date 格式为 "YYYY-MM-DD HH:mm:ss"，禅道返回的是服务器本地时间（UTC+8）。
        // 必须按本地时区解析，使其与 waitingCreatedAt(Date.now()，本地 epoch) 在同一基准下比较。
        const actionTime = new Date(a.date.replace(" ", "T")).getTime();
        if (actionTime <= waitingCreatedAt) return false;
      }
      return true;
    });

    // 合并所有新的人类留言作为回复内容（指派时附带的备注 + 后续补充的评论）。
    // 即使人类只指派未留言（humanActions 为空），也触发恢复 —— 指派本身已是明确意图。
    const humanReply = humanActions.length > 0
      ? humanActions.map((a) => `[${a.actor}]: ${a.comment}`).join("\n\n")
      : "[已指派回 AI，无附加留言]";
    const newVersion = waiting.version + 1;

    // 回填 history 中最后一条的 reply（Agent 提问时的 reply 为空）
    const history = waiting.history ?? [];
    if (history.length > 0 && !history[history.length - 1].reply) {
      history[history.length - 1] = { ...history[history.length - 1], reply: humanReply };
    }

     info("poller", `任务 ${taskId} 检测到已指派回 AI，触发恢复`, {
      taskId,
      version: newVersion,
      assignedTo: task.assignedTo,
      replyCount: humanActions.length,
      historyRounds: history.length,
      replyPreview: humanReply.slice(0, 80),
    });

    // 清除等待标记
    await clearWaitingForHuman(taskId);

    // 带原始 prompt + 人类回复 + 累积历史重新入队，Worker 从零开始执行新会话
    const jobData: TaskJobData = {
      taskId: task.id,
      title: task.title,
      business: this.config.businessId,
      role: waiting.role ?? this.config.defaultRole,
      version: newVersion,
      desc: task.desc,
      priority: task.priority,
      assignedTo: task.assignedTo,
      projectId: parseRepoFromDesc(task.desc),
      subproject: parseSubprojectFromDesc(task.desc),
      assignedToOverride: parseCallFromDesc(task.desc),
      context: {
        originalPrompt: waiting.originalPrompt,
        question: waiting.question,
        humanReply,
        history,
      },
    };

    const jobId = `${this.config.businessId}-${task.id}-v${newVersion}`;

    // 移除旧的已完成 job（BullMQ 对已完成 jobId 重复 add 会静默返回旧 job）
    const existing = await this.queue.getJob(jobId);
    if (existing && (await existing.isCompleted() || await existing.isFailed())) {
      await existing.remove();
    }

   await this.queue.add("execute", jobData, {
     jobId,
      attempts: this.config.retryAttempts,
     backoff: { type: "exponential", delay: 60_000 },
   });

     info("poller", `已恢复任务 ${taskId} v${newVersion}`, {
      taskId,
      version: newVersion,
      humanReply: humanReply.slice(0, 80),
    });
  }
}
