/**
 * 轮询器 — 定时扫描任务平台，抢占 wait 任务入队，轮询评论 API 检测 NEEDS_HUMAN 恢复
 *
 * 两个轮询职责（同一个定时器，每 pollIntervalMs 执行一次）：
 * 1. pollNewTasks    — 扫描 wait 任务，抢占入队
 * 2. pollWaitingTasks — 对所有 isWaitingForHuman=true 的任务，轮询评论 API 检测人类回复
 */

import { Queue } from "bullmq";
import type { TaskClient, PlatformTask } from "./task-platform/client.js";
import { claimTask, getWaitingContext, clearWaitingForHuman, getAllWaitingTaskIds } from "./state-store.js";
import { transition } from "./state-machine.js";
import type { AppConfig } from "./config.js";
import type { TaskContext } from "./agent-protocol/types.js";
import { parseSubprojectFromDesc, parseRepoFromDesc } from "./routing.js";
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
  /** 仓库/项目标识 (任务平台 project 字段 或 @repo 约定) */
  projectId?: string;
  /** 子项目名 (@subproject 约定) */
  subproject?: string;
  context?: TaskContext;
  taskType?: string;       // 任务平台任务 type 原始值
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

    info("poller", `starting, interval=${this.config.pollIntervalMs / 1000}s`);

    this.pollCycle().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      warn("poller", "initial poll error", { error: msg });
    });

    this.timer = setInterval(() => {
      this.pollCycle().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        warn("poller", "poll error", { error: msg });
      });
    }, this.config.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    info("poller", "stopped");
  }

  /** 单次轮询周期 */
  private async pollCycle(): Promise<void> {
    debug("poller", "poll cycle start");
    if (this.running) {
      warn("poller", "previous poll still running, skipping");
      return;
    }

    this.running = true;
    try {
      await this.pollNewTasks();
      await this.pollWaitingTasks();
      debug("poller", "poll cycle complete");
    } finally {
      this.running = false;
    }
  }

  // ── 扫描新的 wait 任务 ──

  private async pollNewTasks(): Promise<void> {
    let tasks: PlatformTask[];
    try {
      tasks = await this.taskClient.getTasks("wait");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warn("poller", "failed to fetch wait tasks", { error: msg });
      return;
    }

    if (tasks.length === 0) { debug("poller", "no wait tasks found"); return; }

    info("poller", `found ${tasks.length} wait tasks`);

    let claimed = 0;
    let skipped = 0;

    for (const task of tasks) {
      const claimedOk = await claimTask(task.id);
      debug("poller", `task ${task.id} claim result`, { taskId: task.id, claimed: claimedOk, title: task.title });
      if (!claimedOk) {
        debug("poller", `task ${task.id} skipped (already claimed)`);
        skipped++;
        continue;
      }

      try {
        await transition(this.taskClient, task.id, "wait", "doing");

        const role = parseTaskType(task.type, this.config.roleMappingConfig, this.config.defaultRole);
        const rolePrompt = readRolePrompt(role) || undefined;

        const jobData: TaskJobData = {
          taskId: task.id,
          title: task.title,
          business: this.config.businessId,
          role,
          version: 1,
          desc: task.desc,
          priority: task.priority,
          assignedTo: task.assignedTo,
          projectId: parseRepoFromDesc(task.desc),
          subproject: parseSubprojectFromDesc(task.desc),
          taskType: task.type,
          rolePrompt,
        };

        const jobId = `${this.config.businessId}-${task.id}-v1`;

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

        claimed++;
        info("poller", `claimed task ${task.id}: ${task.title}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        warn("poller", `failed to process task ${task.id}`, { error: msg });
      }
    }

    info("poller", `wait scan done`, { claimed, skipped, total: tasks.length });
  }

  // ── 轮询评论 API，检测 NEEDS_HUMAN 恢复 ──

  /**
   * 对所有 isWaitingForHuman=true 的任务，逐个调用任务平台评论 API，
   * 筛选等待标记创建之后、非数字员工账号的评论，触发恢复。
   */
  private async pollWaitingTasks(): Promise<void> {
    let waitingIds: number[];
    try {
      waitingIds = await getAllWaitingTaskIds();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warn("poller", "failed to get waiting tasks", { error: msg });
      return;
    }

    if (waitingIds.length === 0) { debug("poller", "no waiting tasks to check"); return; }

    info("poller", `checking ${waitingIds.length} waiting tasks via comments API`);

    for (const taskId of waitingIds) {
      debug("poller", `polling comments for waiting task ${taskId}`);
      try {
        await this.checkWaitingTask(taskId);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        warn("poller", `failed to check waiting task ${taskId}`, { error: msg });
      }
    }
  }

  /** 检查单个等待任务：调用评论 API，找到等待标记之后的人类回复 */
  private async checkWaitingTask(taskId: number): Promise<void> {
    const waiting = await getWaitingContext(taskId);
    if (!waiting) {
      debug("poller", `waiting context gone for task ${taskId}, skipping`);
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
      debug("poller", `task ${taskId} no longer doing, clearing wait marker`, { status: task?.status });
      await clearWaitingForHuman(taskId);
      return;
    }

    // 调用任务平台评论 API
    const comments = await this.taskClient.getComments(taskId);
    debug("poller", `task ${taskId} has ${comments.length} comments`);

    // 筛选：等待标记创建时间之后 + 非数字员工账号
    const waitingCreatedAt = waiting.createdAt ?? 0;
    const humanComments = comments.filter((c) => {
      if (c.account === this.config.taskPlatformAssignedTo) return false;
      // 只取等待标记之后的评论（比较评论时间和等待标记时间）
      if (waitingCreatedAt > 0) {
        // c.date 格式为 "YYYY-MM-DD HH:mm:ss" 且不含时区（来自 toISOString 去掉后缀），
        // 显式加 Z 按 UTC 解析，避免被当成 local time 导致 -8h 偏移
        const commentTime = new Date(c.date.replace(" ", "T") + "Z").getTime();
        if (commentTime <= waitingCreatedAt) return false;
      }
      return true;
    });

    if (humanComments.length === 0) {
      debug("poller", `task ${taskId} has no new human comments since waiting marker`);
      return;
    }

    // 合并所有新的人类评论（可能人类连续回复多条）
    const humanReply = humanComments.map((c) => `[${c.account}]: ${c.content}`).join("\n\n");
    const newVersion = waiting.version + 1;

    // 回填 history 中最后一条的 reply（Agent 提问时的 reply 为空）
    const history = waiting.history ?? [];
    if (history.length > 0 && !history[history.length - 1].reply) {
      history[history.length - 1] = { ...history[history.length - 1], reply: humanReply };
    }

    info("poller", `task ${taskId} human reply detected`, {
      taskId,
      version: newVersion,
      replyCount: humanComments.length,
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

    info("poller", `resumed task ${taskId} v${newVersion}`, {
      taskId,
      version: newVersion,
      humanReply: humanReply.slice(0, 80),
    });
  }
}
