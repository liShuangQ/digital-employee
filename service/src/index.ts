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

async function main(): Promise<void> {
  console.log("=".repeat(60));
  console.log("  数字员工调度服务 v0.1.0");
  console.log("=".repeat(60));

  // 1. 校验配置
  validateConfig();
  const config = getConfig();
  initLogger(config.logDir, config.logLevel, config.businessId);
  console.log(`[main] 配置已加载: business=${config.businessId}`);

  // 2. 注册 Agent 适配器
  agentRegistry.register(new ClaudeAdapter());
  console.log(`[main] 已注册 Agent: ${agentRegistry.list().join(", ")}`);

  // 3. 验证 Agent 可用性
  const agentResults = await agentRegistry.validateAll();
  for (const r of agentResults) {
    if (!r.available) {
      console.error(
        `[main] Agent "${r.name}" 不可用: ${r.error ?? "未找到"}`,
      );
    } else {
      console.log(`[main] Agent "${r.name}" 可用`);
    }
  }

  const claudeAvailable = agentResults.find((r) => r.name === "claude")?.available;
  if (!claudeAvailable) {
    console.error("[main] 致命错误: claude Agent 不可用，退出");
    process.exit(1);
  }

  // 4. 连接 Redis
  const redis = getRedis(config);
  await redis.ping();
  console.log("[main] Redis 已连接");

  // 4.5 初始化 SQLite
  initDb();
  console.log("[main] SQLite 已初始化");

  // 5. 任务平台连通性检查
  const taskClient = new TaskClient(config);
  const platformOk = await taskClient.ping();
  if (!platformOk) {
    console.warn("[main] 任务平台 API 不可达，轮询时将重试");
  } else {
    console.log("[main] 任务平台 API 已连接");
  }

  // 6. 初始化 Worktree Pool（在 Worker 启动前完成）
  const routeTable = loadRouteTable();
  await poolManager.init(routeTable, config.poolSize);
  console.log("[main] Worktree Pool 已初始化");

  // 7. 创建 BullMQ 队列
  const queue = new Queue(config.queueName, { connection: getBullMqOpts(config) });
  console.log(`[main] 队列 "${config.queueName}" 已就绪`);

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
        `[main] 恢复了 ${waitingIds.length} 个等待中的任务: ${waitingIds.join(", ")}`,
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

    console.log(`\n[main] 收到 ${signal} 信号，正在关闭...`);

    // 停止接收新任务
    poller.stop();

    // 等待当前任务完成（最多 5 分钟）
    console.log("[main] 等待活跃任务完成...");
    const shutdownTimeout = setTimeout(() => {
      console.log("[main] 关闭超时，强制退出");
      process.exit(1);
    }, 5 * 60 * 1000);

    try {
      await worker.stop();
      await dashboard.stop();
      await queue.close();
      await closeRedis();
      clearTimeout(shutdownTimeout);
      console.log("[main] 关闭完成");
      process.exit(0);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[main] 关闭错误: ${msg}`);
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[main] 致命错误:", err);
  process.exit(1);
});
