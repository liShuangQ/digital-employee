/**
 * 数字员工调度服务 — 入口
 *
 * 启动: Poller + Worker + Dashboard
 * 退出: SIGTERM/SIGINT → 停止轮询 → 等待当前任务 → 退出
 */

import { Queue } from "bullmq";
import { getConfig, validateConfig } from "./config.js";
import { getRedis, getRedisOpts, getBullMqOpts, closeRedis, getAllWaitingTaskIds } from "./state-store.js";
import { initLogger, info, warn } from "./logger.js";
import { TaskClient } from "./task-platform/client.js";
import { agentRegistry } from "./agent-protocol/registry.js";
import { ClaudeAdapter } from "./agent-protocol/adapters/claude.adapter.js";
import { Poller } from "./poller.js";
import { TaskWorker } from "./worker.js";
import { Dashboard } from "./dashboard.js";
import { initDb } from "./db.js";
import { poolManager } from "./worktree-pool.js";
import { loadRouteTable } from "./routing.js";

const QUEUE_NAME = "dev-tasks";

async function main(): Promise<void> {
  console.log("=".repeat(60));
  console.log("  数字员工调度服务 v0.1.0");
  console.log("=".repeat(60));

  // 1. 校验配置
  validateConfig();
  const config = getConfig();
  initLogger(config.logDir, config.logLevel);
  console.log(`[main] config loaded: business=${config.businessId}`);

  // 2. 注册 Agent 适配器
  agentRegistry.register(new ClaudeAdapter());
  console.log(`[main] agents registered: ${agentRegistry.list().join(", ")}`);

  // 3. 验证 Agent 可用性
  const agentResults = await agentRegistry.validateAll();
  for (const r of agentResults) {
    if (!r.available) {
      console.error(
        `[main] agent "${r.name}" not available: ${r.error ?? "not found"}`,
      );
    } else {
      console.log(`[main] agent "${r.name}" available`);
    }
  }

  const claudeAvailable = agentResults.find((r) => r.name === "claude")?.available;
  if (!claudeAvailable) {
    console.error("[main] FATAL: claude agent is not available, exiting");
    process.exit(1);
  }

  // 4. 连接 Redis
  const redis = getRedis(config);
  await redis.ping();
  console.log("[main] redis connected");

  // 4.5 初始化 SQLite
  initDb();
  console.log("[main] sqlite initialized");

  // 5. 禅道连通性检查
  const taskClient = new TaskClient(config);
  const taskPlatformOk = await taskClient.ping();
  if (!taskPlatformOk) {
    console.warn("[main] task platform API not reachable, will retry on poll");
  } else {
    console.log("[main] task platform API connected");
  }

  // 6. 初始化 Worktree Pool（在 Worker 启动前完成）
  const routeTable = loadRouteTable();
  await poolManager.init(routeTable, config.poolSize);
  console.log("[main] worktree pool initialized");

  // 7. 创建 BullMQ 队列
  const queue = new Queue(QUEUE_NAME, { connection: getBullMqOpts(config) });
  console.log(`[main] queue "${QUEUE_NAME}" ready`);

  // 8. 启动 Worker
  const worker = new TaskWorker(config, taskClient);
  worker.start();

  // 9. 启动 Dashboard
  const dashboard = new Dashboard(config);
  dashboard.start();

  // 10. 启动 Poller
  const poller = new Poller(config, taskClient, queue);
  poller.start();

  // 11. 恢复等待中的任务
  try {
    const waitingIds = await getAllWaitingTaskIds();
    if (waitingIds.length > 0) {
      console.log(
        `[main] recovered ${waitingIds.length} waiting tasks: ${waitingIds.join(", ")}`,
      );
    }
  } catch {
    // ignore
  }

  console.log("=".repeat(60));
  console.log("  服务就绪");
  console.log("=".repeat(60));

  // 优雅退出
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    console.log(`\n[main] received ${signal}, shutting down...`);

    // 停止接收新任务
    poller.stop();

    // 等待当前任务完成（最多 5 分钟）
    console.log("[main] waiting for active tasks to complete...");
    const shutdownTimeout = setTimeout(() => {
      console.log("[main] shutdown timeout, forcing exit");
      process.exit(1);
    }, 5 * 60 * 1000);

    try {
      await worker.stop();
      await dashboard.stop();
      await queue.close();
      await closeRedis();
      clearTimeout(shutdownTimeout);
      console.log("[main] shutdown complete");
      process.exit(0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[main] shutdown error: ${msg}`);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[main] fatal error:", err);
  process.exit(1);
});
