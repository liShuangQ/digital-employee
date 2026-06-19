/**
 * REST API 路由 —— Token 保护，字节级兼容现有 server.ts 的 /api/*
 *
 * service/src/task-platform/client.ts 的 mapTask 依赖这里的 response 字段形状。
 * 修改任何 method/path/body/response 结构 = 破坏契约。
 *
 * Token 中间件兼容 header 与 query 两种方式：query token 供附件下载 <a> 标签使用
 * （<a> 标签无法加 header）。
 */

import { Router } from "express";
import multer from "multer";
import { existsSync } from "fs";
import {
  listTasks, getTask, updateTask, listComments, addComment, registerFile, getFileMeta, appendAction,
} from "../store.js";
import { getConfig } from "../config.js";

// multer 存储：附件落到 attachmentsDir，文件名带时间戳防冲突
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, getConfig().attachmentsDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
});

export function createApiRouter(): Router {
  const router = Router();
  const cfg = getConfig();

  // Token 认证中间件 —— header 或 query 二选一（query 供附件下载 <a> 标签）
  router.use((req, res, next) => {
    const headerToken = req.headers["token"] as string | undefined;
    const queryToken = req.query.token as string | undefined;
    if (headerToken !== cfg.apiToken && queryToken !== cfg.apiToken) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });

  // GET /api/tasks
  router.get("/tasks", (req, res) => {
    const result = listTasks({
      assignedTo: req.query.assignedTo as string | undefined,
      status: req.query.status as string | undefined,
    });
    res.json({ page: 1, total: result.length, limit: 100, tasks: result });
  });

  // GET /api/tasks/:id
  router.get("/tasks/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const task = getTask(id);
    if (!task) { res.status(404).json({ error: "Task not found" }); return; }
    res.json(task);
  });

  // PUT /api/tasks/:id
  router.put("/tasks/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { status, title, desc, priority, assignedTo, account, comment } = req.body;

    const updated = updateTask(id, { status, title, desc, priority, assignedTo, account, comment });
    if (!updated) { res.status(404).json({ error: "Task not found" }); return; }

    // 追加操作记录：根据变更类型选择 action 标签
    let actionLabel = "edited";
    if (status) actionLabel = "status_changed";
    else if (assignedTo) actionLabel = "assigned";
    appendAction(id, account, actionLabel, comment ?? "");

    console.log(`[api] PUT task #${id} status=${updated.status} assignedTo=${updated.assignedTo}`);
    res.json({ result: "success", data: updated });
  });

  // GET /api/tasks/:id/comments
  router.get("/tasks/:id/comments", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const list = listComments(id);
    res.json({ page: 1, total: list.length, limit: 100, comments: list });
  });

  // POST /api/tasks/:id/comments
  router.post("/tasks/:id/comments", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const { content, account } = req.body;
    if (!content) { res.status(400).json({ error: "content required" }); return; }

    const c = addComment(id, content, account);
    if (!c) { res.status(404).json({ error: "Task not found" }); return; }

    console.log(`[api] comment on #${id}: "${content.slice(0, 50)}${content.length > 50 ? "..." : ""}"`);
    res.json({ result: "success", data: c });
  });

  // POST /api/tasks/:id/files （multipart 上传附件）
  router.post("/tasks/:id/files", upload.single("file"), (req, res) => {
    const id = parseInt(req.params.id as string, 10);
    if (!getTask(id)) { res.status(404).json({ error: "Task not found" }); return; }
    if (!req.file) { res.status(400).json({ error: "file required" }); return; }

    const { file } = registerFile(id, req.file.originalname, req.file.filename);
    const account = req.body?.account as string | undefined;
    appendAction(id, account ?? "", "uploaded", `上传附件 ${req.file.originalname}`);

    console.log(`[api] uploaded file #${file.id} "${req.file.originalname}" to task #${id}`);
    res.json({ result: "success", data: file });
  });

  // GET /api/files/:id （下载附件）
  router.get("/files/:id", (req, res) => {
    const fileId = parseInt(req.params.id, 10);
    const meta = getFileMeta(fileId);
    if (!meta || !existsSync(meta.path)) { res.status(404).json({ error: "File not found" }); return; }
    res.download(meta.path, meta.name);
  });

  return router;
}
