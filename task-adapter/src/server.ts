/**
 * 任务平台接入端 —— 入口
 *
 * 提供统一的任务平台 REST API + 管理页面（看板 + 任务详情）。
 * 内存存储，重启后数据丢失。
 * 支持两种使用方式：
 * 1. 直接使用 — 通过内置管理页面创建/管理任务（内存存储，开箱即用）
 * 2. 改造接入 — 修改 store.ts 数据源逻辑，对接自有任务系统（Jira、GitHub Issues 等），对外暴露相同 REST API 即可
 *
 * 环境变量见 config.ts。
 */

import express from "express";
import { getConfig } from "./config.js";
import { createApiRouter } from "./routes/api.js";
import { createInternalRouter } from "./routes/internal.js";
import { renderBoard } from "./ui/board.js";
import { renderDetail } from "./ui/detail.js";

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// REST API（Token 保护）
app.use("/api", createApiRouter());

// 内部管理端点（无 token）
app.use("/internal", createInternalRouter());

// 管理页面 —— 禁用缓存（开发期频繁重启）
function noCache(_req: express.Request, res: express.Response, next: express.NextFunction) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
}

// 任务看板页
app.get("/", noCache, (_req, res) => res.send(renderBoard()));

// 任务详情页
app.get("/task/:id", noCache, (req, res) => {
  const rawId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const id = parseInt(rawId, 10);
  if (Number.isNaN(id)) { res.status(400).send("无效的任务 ID"); return; }
  res.send(renderDetail(id));
});

// ── 启动 ──

const cfg = getConfig();
app.listen(cfg.port, () => {
  console.log("=".repeat(48));
  console.log("  任务平台接入端 (Task Adapter)");
  console.log(`  管理页: http://localhost:${cfg.port}`);
  console.log(`  详情页: http://localhost:${cfg.port}/task/:id`);
  console.log(`  API:    http://localhost:${cfg.port}/api/tasks`);
  console.log(`  Token:  ${cfg.apiToken}`);
  console.log(`  AI 账号: ${cfg.assignedTo}`);
  console.log(`  人类账号: ${cfg.accounts.humans.join(", ") || "(无)"}`);
  console.log("=".repeat(48));
});
