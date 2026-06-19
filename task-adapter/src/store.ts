/**
 * 内存存储 —— 唯一可替换的数据源边界
 *
 * 替换本文件 = 对接自有任务系统（Jira / GitHub Issues / 飞书项目 / 禅道）：
 *   保持本文件导出的函数签名不变，把内部 Map 换成对自有系统的 API 调用即可。
 *   routes/api.ts 与 routes/internal.ts 无需改动，service 端的 client.ts 更无需改动。
 *
 * 当前实现：内存 Map 存储，自增 ID，重启后数据丢失。
 */

import type { Task, Comment, TaskFile, TaskStatus } from "./types.js";
import { getConfig, now } from "./config.js";

// ── 内存存储 ──

const tasks = new Map<number, Task>();
const comments = new Map<number, Comment[]>();
let nextTaskId = 1;
let nextCommentId = 1;
let nextFileId = 1;
/** 附件元数据内存索引：fileId → { taskId, name, path } */
const fileMeta = new Map<number, { taskId: number; name: string; path: string }>();

/** 追加一条操作记录到任务的 actions 时间线 */
export function appendAction(taskId: number, actor: string, action: string, comment: string): void {
  const task = tasks.get(taskId);
  if (!task) return;
  task.actions.push({
    actor: actor || getConfig().assignedTo,
    action,
    comment: comment ?? "",
    date: now(),
  });
}

// ── Task CRUD ──

export interface CreateTaskInput {
  title: string;
  desc?: string;
  priority?: number;
  assignedTo?: string;
  status?: TaskStatus;
  type?: string;
}

export function createTask(input: CreateTaskInput): Task {
  const cfg = getConfig();
  const task: Task = {
    id: nextTaskId++,
    title: input.title,
    status: input.status ?? "wait",
    assignedTo: input.assignedTo ?? cfg.assignedTo,
    priority: input.priority ?? 3,
    desc: input.desc ?? "",
    estimate: 0,
    consumed: 0,
    deadline: "",
    type: input.type ?? "开发",
    openedDate: now(),
    lastEditedDate: now(),
    actions: [],
    files: [],
  };
  tasks.set(task.id, task);
  return task;
}

export function getTask(id: number): Task | undefined {
  return tasks.get(id);
}

export interface TaskFilter {
  assignedTo?: string;
  status?: string;
}

export function listTasks(filter: TaskFilter = {}): Task[] {
  let result = [...tasks.values()];
  if (filter.assignedTo) result = result.filter((t) => t.assignedTo === filter.assignedTo);
  if (filter.status) result = result.filter((t) => t.status === filter.status);
  return result;
}

export interface UpdateTaskInput {
  status?: TaskStatus;
  title?: string;
  desc?: string;
  priority?: number;
  assignedTo?: string;
  account?: string;
  comment?: string;
}

/** 更新任务字段 + 刷新 lastEditedDate。返回更新后的 task。不负责 appendAction（由路由层按变更类型调用）。 */
export function updateTask(id: number, input: UpdateTaskInput): Task | undefined {
  const task = tasks.get(id);
  if (!task) return undefined;
  if (input.status) task.status = input.status;
  if (input.title) task.title = input.title;
  if (input.desc) task.desc = input.desc;
  if (input.priority !== undefined) task.priority = input.priority;
  if (input.assignedTo) task.assignedTo = input.assignedTo;
  task.lastEditedDate = now();
  return task;
}

export function deleteTask(id: number): boolean {
  const ok = tasks.delete(id);
  comments.delete(id);
  return ok;
}

/** 重置任务为 wait 态并清空评论 */
export function resetTask(id: number): Task | undefined {
  const task = tasks.get(id);
  if (!task) return undefined;
  task.status = "wait";
  task.lastEditedDate = now();
  comments.delete(id);
  return task;
}

// ── Comment CRUD ──

export function listComments(taskId: number): Comment[] {
  return comments.get(taskId) ?? [];
}

export function addComment(taskId: number, content: string, account?: string): Comment | undefined {
  if (!tasks.has(taskId)) return undefined;
  const cfg = getConfig();
  const c: Comment = {
    id: nextCommentId++,
    task: taskId,
    account: account ?? cfg.assignedTo,
    content,
    date: now(),
  };
  if (!comments.has(taskId)) comments.set(taskId, []);
  comments.get(taskId)!.push(c);
  // 镜像一条 commented action，让 actions 成为统一时间线（供 poller 检测人类回复）
  appendAction(taskId, c.account, "commented", c.content);
  return c;
}

// ── Files ──

export interface StoredFileMeta {
  taskId: number;
  name: string;
  path: string;
}

/** 注册一个已落盘的附件，返回 TaskFile 记录与磁盘路径元数据 */
export function registerFile(taskId: number, originalName: string, storedFilename: string): { file: TaskFile; meta: StoredFileMeta } {
  const fileId = nextFileId++;
  const file: TaskFile = { id: fileId, name: originalName, url: `/api/files/${fileId}` };
  const cfg = getConfig();
  const meta: StoredFileMeta = {
    taskId,
    name: originalName,
    path: `${cfg.attachmentsDir}/${storedFilename}`,
  };
  const task = tasks.get(taskId);
  if (task) task.files.push(file);
  fileMeta.set(fileId, meta);
  return { file, meta };
}

export function getFileMeta(fileId: number): StoredFileMeta | undefined {
  return fileMeta.get(fileId);
}
