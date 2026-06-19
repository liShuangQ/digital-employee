/**
 * 内部管理端点 —— 供管理页面使用，不走 token 认证（与现有 server.ts 一致）
 */

import { Router } from "express";
import { createTask, deleteTask, resetTask } from "../store.js";
import { getConfig } from "../config.js";

export function createInternalRouter(): Router {
  const router = Router();
  const cfg = getConfig();

  // POST /internal/tasks
  router.post("/tasks", (req, res) => {
    const { title, desc, priority, assignedTo, status, type } = req.body;
    if (!title) { res.status(400).json({ error: "title required" }); return; }

    const task = createTask({ title, desc, priority, assignedTo, status, type });
    console.log(`[internal] created #${task.id}: "${task.title}" assignedTo=${task.assignedTo}`);
    res.json({ result: "success", data: task });
  });

  // DELETE /internal/tasks/:id
  router.delete("/tasks/:id", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const ok = deleteTask(id);
    console.log(`[internal] deleted #${id}: ${ok ? "ok" : "not found"}`);
    res.json({ result: ok ? "success" : "not_found" });
  });

  // POST /internal/tasks/:id/reset
  router.post("/tasks/:id/reset", (req, res) => {
    const id = parseInt(req.params.id, 10);
    const task = resetTask(id);
    if (!task) { res.status(404).json({ error: "Task not found" }); return; }
    console.log(`[internal] reset #${id} → wait`);
    res.json({ result: "success", data: task });
  });

  // GET /internal/accounts （新增，供 UI 指派下拉）
  router.get("/accounts", (_req, res) => {
    res.json({ ai: cfg.assignedTo, humans: cfg.accounts.humans });
  });

  return router;
}
