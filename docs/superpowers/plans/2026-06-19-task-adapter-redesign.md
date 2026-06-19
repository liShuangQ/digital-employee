# 任务发布端（task-adapter）完全重写 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 完全重写 `task-adapter/`（任务发布端），从单文件 738 行拆为模块化结构，REST 契约字节级保留（`service/` 零改动），新增任务详情页逐项呈现服务端全部能力（NEEDS_HUMAN、路由标记、角色映射、附件、审计时间线、执行结果）。

**Architecture:** 单进程 Express + 内存存储，无前端框架、无构建步骤（`npx tsx src/server.ts` 即跑）。按职责拆分：`store.ts`（唯一可替换数据源边界）/ `routes/{api,internal}.ts`（REST 契约）/ `ui/{board,detail,shared}.ts`（服务端渲染 HTML）。UI 质量与主题体系对标 `service/dashboard.ts`。

**Tech Stack:** Node.js 24, TypeScript 5.x ESM（strict）, Express 5, multer（附件）。纯服务端渲染 HTML + 原生 fetch。

**设计文档:** `docs/superpowers/specs/2026-06-19-task-adapter-redesign-design.md`

**目标目录:** `/Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter/src`（下文记作 `ADAPTER_SRC`）

---

## 执行顺序总览

- **阶段 A（地基）**：Task 1–4。类型、配置、存储、共享样式 —— 后续 UI 的依赖。
- **阶段 B（REST 契约）**：Task 5–6。api/internal 路由，字节级兼容现有 `server.ts`。
- **阶段 C（入口与看板）**：Task 7–8。新 `server.ts` 装配 + 看板页（替换旧列表）。
- **阶段 D（详情页，核心）**：Task 9。任务详情页，逐项呈现服务端能力。
- **阶段 E（验证与文档）**：Task 10–11。`tsc --noEmit` + 文档更新。

每个 Task 末尾都有 commit。依赖：Task 2/3 依赖 Task 1（类型）；Task 5/6 依赖 Task 2/3；Task 7 依赖 Task 5/6；Task 8/9 依赖 Task 4（样式）。建议按编号顺序执行。

**关键约束：REST 契约字节级保留。** Task 5 的每个路由的 method/path/query/body/response 必须与现有 `task-adapter/src/server.ts` 的 `/api/*` 逐字段一致，使 `service/src/task-platform/client.ts` 的 `mapTask` 无感知。

---

## Task 1: 共享类型 `types.ts`

**Files:**
- Create: `task-adapter/src/types.ts`

把现有 `server.ts` 顶部内联的类型抽到独立文件，供 store/routes/ui 共享。字段形状与 `service/src/task-platform/client.ts` 的 `PlatformTask` / `ActionRecord` 对齐（这是契约的一部分）。

- [ ] **Step 1: 写入类型文件**

Create `task-adapter/src/types.ts`:

```ts
/**
 * 共享类型 —— task-adapter 内部数据模型
 *
 * 字段形状与 service/src/task-platform/client.ts 的 PlatformTask / ActionRecord 对齐，
 * 是两端 REST 契约的一部分。修改这些字段 = 修改契约。
 */

export type TaskStatus = "wait" | "doing" | "done" | "closed" | "cancel";

/** 任务详情中的操作记录（审计日志，模仿禅道 actions） */
export interface ActionRecord {
  actor: string;
  action: string;   // commented | assigned | status_changed | uploaded | edited
  comment: string;
  date: string;     // "YYYY-MM-DD HH:mm:ssZ"
}

export interface TaskFile {
  id: number;
  name: string;
  url: string;      // 相对路径 "/api/files/:id"，client 端拼 baseUrl
}

export interface Task {
  id: number;
  title: string;
  status: TaskStatus;
  assignedTo: string;
  priority: number;
  desc: string;
  estimate: number;
  consumed: number;
  deadline: string;
  type: string;             // 任务类型，如 "开发"、"测试"、"需求分析"
  openedDate: string;
  lastEditedDate: string;
  actions: ActionRecord[];  // 审计/操作时间线（评论 + 指派 + 状态变更）
  files: TaskFile[];        // 附件列表
}

export interface Comment {
  id: number;
  task: number;
  account: string;
  content: string;
  date: string;
}

/** UI 账号信息（GET /internal/accounts 返回） */
export interface AccountInfo {
  ai: string;        // AI 账号（resume 触发目标）
  humans: string[];  // 人类账号
}
```

- [ ] **Step 2: 验证类型可编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep -v "server.ts" | head -20`
Expected: 无关于 `types.ts` 的错误（`server.ts` 仍存在旧内联类型，会产生"重复定义"类噪音，本步只看 types.ts 自身）。

> 注：此时全量 `tsc` 仍会因旧 `server.ts` 报错，这是预期的——旧文件在 Task 7 被替换前不会被删除。

- [ ] **Step 3: Commit**

```bash
git add task-adapter/src/types.ts
git commit -m "feat(task-adapter): 抽出共享类型 types.ts"
```

---

## Task 2: 配置 `config.ts`

**Files:**
- Create: `task-adapter/src/config.ts`

把现有 `server.ts` 的环境变量配置抽出，并新增 `TASK_ADAPTER_ACCOUNTS`（账号列表）与 `TASK_ADAPTER_ROLE_MAPPING`（UI 展示用）。

- [ ] **Step 1: 写入配置文件**

Create `task-adapter/src/config.ts`:

```ts
/**
 * 配置 —— 环境变量驱动
 *
 * TASK_ADAPTER_TOKEN 必须与 service 的 TASK_PLATFORM_TOKEN 一致；
 * TASK_ADAPTER_ASSIGNED_TO 必须与 service 的 TASK_PLATFORM_ASSIGNED_TO 一致（resume 触发目标）。
 */

import { existsSync, mkdirSync } from "fs";

export interface AdapterConfig {
  port: number;
  apiToken: string;
  assignedTo: string;       // AI 账号
  accounts: AccountList;    // 全部账号（AI + 人类）
  attachmentsDir: string;
  roleMapping: Record<string, string>;  // UI 展示用，默认与 service 的 ROLE_MAPPING_CONFIG 一致
}

export interface AccountList {
  ai: string;
  humans: string[];
}

function parseAccounts(raw: string, ai: string): AccountList {
  let list: string[];
  try {
    const parsed = JSON.parse(raw);
    list = Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  // 确保 AI 账号在列表里
  const set = new Set(list);
  set.add(ai);
  const all = [...set];
  return {
    ai,
    humans: all.filter((a) => a !== ai),
  };
}

function parseRoleMapping(raw: string): Record<string, string> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed as Record<string, string>;
  } catch {
    // ignore
  }
  return { 开发: "dev", 测试: "qa", 需求分析: "pm" };
}

let cached: AdapterConfig | null = null;

export function getConfig(): AdapterConfig {
  if (cached) return cached;

  const apiToken = process.env.TASK_ADAPTER_TOKEN ?? "test-token";
  const assignedTo = process.env.TASK_ADAPTER_ASSIGNED_TO ?? "数字员工";

  const config: AdapterConfig = {
    port: parseInt(process.env.TASK_ADAPTER_PORT ?? "8123", 10),
    apiToken,
    assignedTo,
    accounts: parseAccounts(
      process.env.TASK_ADAPTER_ACCOUNTS ?? "数字员工,人工处理",
      assignedTo,
    ),
    attachmentsDir: process.env.TASK_ADAPTER_ATTACHMENTS_DIR ?? "./attachments",
    roleMapping: parseRoleMapping(
      process.env.TASK_ADAPTER_ROLE_MAPPING ?? '{"开发":"dev","测试":"qa","需求分析":"pm"}',
    ),
  };

  if (!existsSync(config.attachmentsDir)) {
    mkdirSync(config.attachmentsDir, { recursive: true });
  }

  cached = config;
  return config;
}

/** 当前时间戳，格式 "YYYY-MM-DD HH:mm:ssZ"（与现有 server.ts 的 now() 一致） */
export function now(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
}
```

> 注意：`AccountList` 类型在 config.ts 内联定义（不依赖 types.ts），避免循环导入顾虑。如果 lint 报未使用导入，按需调整。

- [ ] **Step 2: 验证编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep "config.ts" | head`
Expected: 无输出（config.ts 无错误）。

- [ ] **Step 3: Commit**

```bash
git add task-adapter/src/config.ts
git commit -m "feat(task-adapter): 抽出配置 config.ts，新增账号列表与角色映射"
```

---

## Task 3: 内存存储 `store.ts`

**Files:**
- Create: `task-adapter/src/store.ts`

**这是唯一可替换的数据源边界。** 文件顶部注释明确：替换本文件 = 对接 Jira/GitHub Issues。CRUD + `appendAction` 逻辑从现有 `server.ts` 抽出，行为等价。

- [ ] **Step 1: 写入存储文件**

Create `task-adapter/src/store.ts`:

```ts
/**
 * 内存存储 —— 唯一可替换的数据源边界
 *
 * 替换本文件 = 对接自有任务系统（Jira / GitHub Issues / 飞书项目 / 禅道）：
 *   保持本文件导出的函数签名不变，把内部 Map 换成对自有系统的 API 调用即可。
 *   routes/api.ts 与 routes/internal.ts 无需改动，service 端的 client.ts 更无需改动。
 *
 * 当前实现：内存 Map 存储，自增 ID，重启后数据丢失。
 */

import type { Task, Comment, TaskFile, TaskStatus, ActionRecord } from "./types.js";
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
```

- [ ] **Step 2: 验证编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep -E "store.ts|config.ts|types.ts" | head`
Expected: 无输出（三个新文件无错误；server.ts 旧文件仍报错属预期）。

- [ ] **Step 3: Commit**

```bash
git add task-adapter/src/store.ts
git commit -m "feat(task-adapter): 抽出内存存储 store.ts（可替换数据源边界）"
```

---

## Task 4: 共享样式与组件 `ui/shared.ts`

**Files:**
- Create: `task-adapter/src/ui/shared.ts`

对标 `service/dashboard.ts` 的 CSS 变量主题（深色/浅色），导出公共样式字符串与组件函数（badge/pri/format/esc）。供 board.ts 与 detail.ts 复用。

- [ ] **Step 1: 写入共享样式文件**

Create `task-adapter/src/ui/shared.ts`:

```ts
/**
 * UI 共享 —— CSS 变量主题 + 公共组件函数
 *
 * 主题体系对标 service/dashboard.ts：data-theme 切换深色/浅色，localStorage 记忆。
 * 状态色：wait=橙 doing=蓝 done=绿 closed=红 cancel=灰 needs_human=紫。
 */

/** CSS 变量 + 基础样式（深色为默认，[data-theme="light"] 覆盖） */
export const SHARED_CSS = `
:root {
  --bg-root: #0b0e14;
  --bg-card: #141820;
  --bg-hover: #1c2130;
  --border: #232836;
  --border-light: #2a3040;
  --text-primary: #e8ecf2;
  --text-secondary: #8896a8;
  --text-muted: #5a6678;
  --accent: #4f8ff7;
  --green: #26b56a;
  --green-bg: rgba(38,181,106,0.12);
  --orange: #f09b3c;
  --orange-bg: rgba(240,155,60,0.12);
  --red: #e85050;
  --red-bg: rgba(232,80,80,0.12);
  --purple: #9b6ff7;
  --purple-bg: rgba(155,111,247,0.12);
  --teal: #2eb8a6;
  --radius: 10px;
  --radius-sm: 6px;
  --transition: 0.2s ease;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --th-bg: rgba(20,24,32,0.6);
  --td-border: rgba(35,40,54,0.4);
}
[data-theme="light"] {
  --bg-root: #f3f4f6;
  --bg-card: #ffffff;
  --bg-hover: #f9fafb;
  --border: #e5e7eb;
  --border-light: #d1d5db;
  --text-primary: #111827;
  --text-secondary: #4b5563;
  --text-muted: #6b7280;
  --accent: #2563eb;
  --green: #16a34a;
  --green-bg: rgba(22,163,74,0.1);
  --orange: #ea580c;
  --orange-bg: rgba(234,88,12,0.1);
  --red: #dc2626;
  --red-bg: rgba(220,38,38,0.1);
  --purple: #7c3aed;
  --purple-bg: rgba(124,58,237,0.1);
  --teal: #0d9488;
  --th-bg: #f9fafb;
  --td-border: #f3f4f6;
}
*, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: var(--font);
  background: var(--bg-root);
  color: var(--text-primary);
  line-height: 1.5;
  min-height: 100vh;
  -webkit-font-smoothing: antialiased;
}

/* ── 通用布局 ── */
.container { max-width: 1280px; margin: 0 auto; padding: 24px 32px 48px; }
.header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 0 12px; border-bottom: 1px solid var(--border); margin-bottom: 20px;
}
.header-left { display: flex; align-items: center; gap: 10px; }
.header-logo {
  width: 28px; height: 28px; border-radius: 6px;
  background: linear-gradient(135deg, var(--accent), var(--purple));
  display: flex; align-items: center; justify-content: center; font-size: 14px;
}
.header h1 { font-size: 16px; font-weight: 600; letter-spacing: -0.3px; }
.header-right { display: flex; align-items: center; gap: 12px; }
.header-info { font-size: 12px; color: var(--text-muted); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }

/* ── 面板卡片 ── */
.panel {
  background: var(--bg-card); border: 1px solid var(--border);
  border-radius: var(--radius); overflow: hidden; margin-bottom: 20px;
}
.panel-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 20px; border-bottom: 1px solid var(--border);
}
.panel-header h2 { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.panel-badge {
  font-size: 11px; padding: 3px 10px; border-radius: 12px; font-weight: 500;
  background: var(--bg-hover); color: var(--text-secondary);
}
.panel-body { padding: 20px; }

/* ── 徽章 ── */
.status {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 10px; border-radius: 12px; font-size: 12px; font-weight: 500;
}
.status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.status-wait { background: var(--orange-bg); color: var(--orange); }
.status-doing { background: rgba(79,143,247,0.12); color: var(--accent); }
.status-done { background: var(--green-bg); color: var(--green); }
.status-closed { background: var(--red-bg); color: var(--red); }
.status-cancel { background: var(--bg-hover); color: var(--text-secondary); }
.status-needs_human { background: var(--purple-bg); color: var(--purple); }

.pri {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 28px; height: 22px; border-radius: 5px; font-size: 11px; font-weight: 700; padding: 0 6px;
}
.pri-1 { background: var(--red-bg); color: var(--red); }
.pri-2 { background: var(--orange-bg); color: var(--orange); }
.pri-3 { background: var(--bg-hover); color: var(--text-secondary); }
.pri-4 { background: var(--bg-hover); color: var(--text-muted); }

/* ── chip（路由标记 / 角色） ── */
.chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 5px; font-size: 11px; font-weight: 500;
  background: var(--bg-hover); color: var(--text-secondary); margin: 2px 4px 2px 0;
}
.chip code { font-family: "SF Mono", Menlo, Consolas, monospace; color: var(--accent); }
.chip-note { color: var(--text-muted); font-size: 10px; margin-left: 2px; }

/* ── 按钮 ── */
.btn {
  padding: 8px 16px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-card); color: var(--text-primary); font-size: 13px; font-weight: 500;
  cursor: pointer; transition: all var(--transition); display: inline-flex; align-items: center; gap: 6px;
  font-family: var(--font);
}
.btn:hover { border-color: var(--border-light); background: var(--bg-hover); }
.btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.btn-primary:hover { background: var(--accent); opacity: 0.9; }
.btn-danger { color: var(--red); border-color: var(--red); }
.btn-danger:hover { background: var(--red-bg); }
.btn-sm { padding: 5px 10px; font-size: 12px; }

/* ── 输入 ── */
.input, .textarea, .select {
  width: 100%; padding: 9px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-root); color: var(--text-primary); font-size: 13px; font-family: var(--font);
  outline: none; transition: border-color var(--transition);
}
.input:focus, .textarea:focus, .select:focus { border-color: var(--accent); }
.textarea { resize: vertical; min-height: 100px; font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 12px; }
label { font-size: 12px; color: var(--text-muted); font-weight: 500; display: block; margin-bottom: 6px; }

/* ── 表格 ── */
table { width: 100%; border-collapse: collapse; font-size: 13px; }
thead th {
  text-align: left; padding: 10px 16px; font-size: 11px; font-weight: 600; color: var(--text-muted);
  text-transform: uppercase; letter-spacing: 0.5px; background: var(--th-bg); border-bottom: 1px solid var(--border);
}
tbody td { padding: 12px 16px; border-bottom: 1px solid var(--td-border); color: var(--text-secondary); vertical-align: top; }
tbody tr:hover { background: var(--bg-hover); }
tbody tr:last-child td { border-bottom: none; }
.task-title { font-weight: 500; color: var(--text-primary); }
.task-id { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 12px; color: var(--accent); }

/* ── 主题切换 ── */
.theme-toggle {
  position: relative; width: 44px; height: 24px; border-radius: 12px;
  background: var(--bg-hover); border: 1px solid var(--border); cursor: pointer;
  transition: all var(--transition); flex-shrink: 0;
}
.theme-toggle::after {
  content: ''; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px;
  border-radius: 50%; background: var(--accent); transition: transform 0.25s cubic-bezier(0.4,0,0.2,1);
}
[data-theme="light"] .theme-toggle::after { transform: translateX(20px); }

/* ── 空状态 ── */
.empty-state { padding: 48px 20px; text-align: center; color: var(--text-muted); font-size: 13px; }

/* ── 时间线 ── */
.timeline-item { display: flex; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--td-border); }
.timeline-item:last-child { border-bottom: none; }
.timeline-actor { font-weight: 600; min-width: 80px; }
.timeline-actor.is-human { color: var(--teal); }
.timeline-actor.is-ai { color: var(--accent); }
.timeline-action { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
.timeline-content { color: var(--text-secondary); font-size: 13px; white-space: pre-wrap; word-break: break-word; }
.timeline-time { font-size: 11px; color: var(--text-muted); font-family: "SF Mono", Menlo, Consolas, monospace; margin-top: 4px; }

/* ── 结果卡 ── */
.result-card { padding: 14px 16px; border-radius: var(--radius-sm); border-left: 3px solid; }
.result-card.done { background: var(--green-bg); border-left-color: var(--green); }
.result-card.failed { background: var(--red-bg); border-left-color: var(--red); }
.result-card.timeout { background: var(--orange-bg); border-left-color: var(--orange); }
.result-title { font-weight: 600; margin-bottom: 8px; }
.result-card.done .result-title { color: var(--green); }
.result-card.failed .result-title { color: var(--red); }
.result-card.timeout .result-title { color: var(--orange); }
.result-row { font-size: 13px; color: var(--text-secondary); margin: 4px 0; }
.result-row .duration { font-family: "SF Mono", Menlo, Consolas, monospace; color: var(--text-muted); }

/* ── 统计卡 ── */
.stats-grid { display: grid; grid-template-columns: repeat(5,1fr); gap: 10px; margin-bottom: 20px; }
.stat-card {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 4px;
}
.stat-value { font-size: 22px; font-weight: 700; letter-spacing: -0.5px; }
.stat-label { font-size: 11px; color: var(--text-muted); font-weight: 500; }

.fade-in { animation: fadeIn 0.4s ease; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border-light); border-radius: 4px; }

@media (max-width: 900px) {
  .container { padding: 16px; }
  .stats-grid { grid-template-columns: repeat(2,1fr); }
}
`;
```

- [ ] **Step 2: 追加公共 JS 组件函数到同一文件**

在同一文件 `task-adapter/src/ui/shared.ts` 末尾追加（导出供页面注入的客户端 JS 片段函数）：

```ts
/** 注入到页面的主题初始化 + 切换脚本 */
export const THEME_SCRIPT = `
(function() {
  var saved = localStorage.getItem('adapter-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
})();
function toggleTheme() {
  var cur = document.documentElement.getAttribute('data-theme');
  var next = cur === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('adapter-theme', next);
}
`;

/**
 * 公共客户端 JS 工具函数（作为字符串注入页面 <script>）。
 * 含：esc / formatDate / formatDuration / statusBadge / priBadge / statusLabel / 推断 needs_human
 */

/** 推断任务的呈现态：doing + 有未处理 needs_human 评论 + 未指派给 AI → needs_human */
export const CLIENT_UTILS = `
function esc(s){ if(s==null) return ''; var d=document.createElement('div'); d.textContent=String(s); return d.innerHTML; }
function formatDate(d){ if(!d) return '-'; return String(d).replace('T',' ').slice(0,16); }
function formatDuration(ms){ if(!ms||ms<=0) return '-'; var s=Math.floor(ms/1000); if(s<60) return s+'s'; var m=Math.floor(s/60); if(m<60) return m+'min '+(s%60)+'s'; var h=Math.floor(m/60); return h+'h '+(m%60)+'min'; }
function statusLabel(s){ return ({wait:'待处理',doing:'进行中',done:'已完成',closed:'已关闭',cancel:'已取消',needs_human:'等待确认'}[s])||s; }
function statusBadge(s){ return '<span class="status status-'+s+'">'+statusLabel(s)+'</span>'; }
function priBadge(p){ return '<span class="pri pri-'+p+'">P'+p+'</span>'; }
// needs_human 推断：doing 且 assignedTo !== AI 账号 且 有 [需要确认] 评论
function inferDisplayStatus(t, aiAccount){
  if(t.status!=='doing') return t.status;
  var hasNH=(t.actions||[]).some(function(a){ return a.comment && a.comment.indexOf('[需要确认]')===0; });
  if(hasNH && t.assignedTo!==aiAccount) return 'needs_human';
  return t.status;
}
`;
```

- [ ] **Step 3: 验证编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep "shared.ts" | head`
Expected: 无输出。

- [ ] **Step 4: Commit**

```bash
git add task-adapter/src/ui/shared.ts
git commit -m "feat(task-adapter): 新增 UI 共享样式与组件 shared.ts"
```

---

## Task 5: REST API 路由 `routes/api.ts`（字节级兼容）

**Files:**
- Create: `task-adapter/src/routes/api.ts`

**关键：字节级保留现有 `server.ts` 的 `/api/*` 路由。** 每个 method/path/query/body/response 必须与现有实现一致。新增 token 中间件装配入口。

- [ ] **Step 1: 写入 API 路由文件**

Create `task-adapter/src/routes/api.ts`:

```ts
/**
 * REST API 路由 —— Token 保护，字节级兼容现有 server.ts 的 /api/*
 *
 * service/src/task-platform/client.ts 的 mapTask 依赖这里的 response 字段形状。
 * 修改任何 method/path/body/response 结构 = 破坏契约。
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

  // Token 认证中间件
  router.use((req, res, next) => {
    const token = req.headers["token"] as string | undefined;
    if (token !== cfg.apiToken) {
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
```

> 文件下载路由 `GET /api/files/:id` 依赖顶部已导入的 `existsSync`（来自 `fs`）与 `getFileMeta`（来自 store）。token 中间件见上，已校验 header。

- [ ] **Step 2: 验证编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep -E "api.ts|store.ts" | head`
Expected: 无输出。

- [ ] **Step 3: Commit**

```bash
git add task-adapter/src/routes/api.ts
git commit -m "feat(task-adapter): 抽出 REST API 路由 routes/api.ts（字节级兼容）"
```

---

## Task 6: 内部管理路由 `routes/internal.ts`

**Files:**
- Create: `task-adapter/src/routes/internal.ts`

管理端点（无 token）：创建/删除/重置 + 新增 `/internal/accounts`。

- [ ] **Step 1: 写入内部路由文件**

Create `task-adapter/src/routes/internal.ts`:

```ts
/**
 * 内部管理端点 —— 供管理页面使用，不走 token 认证（与现有 server.ts 一致）
 */

import { Router } from "express";
import { createTask, deleteTask, resetTask, getTask } from "../store.js";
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
```

- [ ] **Step 2: 验证编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep "internal.ts" | head`
Expected: 无输出。

- [ ] **Step 3: Commit**

```bash
git add task-adapter/src/routes/internal.ts
git commit -m "feat(task-adapter): 抽出内部管理路由 routes/internal.ts，新增 /internal/accounts"
```

---

## Task 7: 入口 `server.ts`（替换旧文件）

**Files:**
- Create: `task-adapter/src/server.ts`（覆盖现有同名文件，移除旧 738 行实现）

装配 Express：JSON body + token 中间件 + api/internal 路由 + 看板页 `/` + 详情页 `/task/:id`。这是删除旧文件、接入新模块的关键步骤。

- [ ] **Step 1: 备份确认旧文件将被覆盖**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && git show HEAD:task-adapter/src/server.ts > /tmp/old-server.ts.bak 2>/dev/null; wc -l /tmp/old-server.ts.bak`
Expected: 显示旧行数（约 738 行），确认备份成功。

- [ ] **Step 2: 覆盖写入新 server.ts**

用以下完整内容**覆盖** `task-adapter/src/server.ts`：

```ts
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
  const id = parseInt(req.params.id, 10);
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
```

> 注意：此文件引用 `./ui/board.js` 与 `./ui/detail.js`，它们在 Task 8、Task 9 创建。在 Task 8 完成前 `tsc` 仍会报错，这是预期。

- [ ] **Step 3: 暂不编译（依赖 ui 模块未创建），直接进入 Task 8**

不要单独提交本任务；它与 Task 8（board.ts，消除第一个 import 错误）合并提交。

---

## Task 8: 看板页 `ui/board.ts`

**Files:**
- Create: `task-adapter/src/ui/board.ts`

任务看板页：过滤栏、统计卡、表格/看板视图、创建弹窗、60s 刷新。与 Task 7 合并提交。

- [ ] **Step 1: 写入看板页文件**

Create `task-adapter/src/ui/board.ts`:

```ts
/**
 * 任务看板页 —— 列表 / 过滤 / 统计 / 创建 / 视图切换
 */

import { SHARED_CSS, THEME_SCRIPT, CLIENT_UTILS } from "./shared.js";
import { getConfig } from "../config.js";

export function renderBoard(): string {
  const cfg = getConfig();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务平台管理</title>
<style>${SHARED_CSS}
.toolbar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:16px; }
.toolbar .input, .toolbar .select { width:auto; min-width:120px; }
.view-tabs { display:flex; gap:4px; }
.view-tabs .btn { padding:5px 12px; font-size:12px; }
.view-tabs .btn.active { background:var(--accent); color:#fff; border-color:var(--accent); }
.kanban-container { display:flex; gap:12px; overflow-x:auto; padding-bottom:8px; min-height:200px; }
.kanban-column { flex:1 1 0; min-width:200px; display:flex; flex-direction:column; gap:8px; }
.kanban-col-header { display:flex; align-items:center; justify-content:space-between; padding:8px 12px; border-radius:var(--radius-sm); margin-bottom:4px; }
.kanban-card { background:var(--bg-root); border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px 12px; border-left:3px solid var(--border); }
.kanban-card.card-wait { border-left-color:var(--orange); }
.kanban-card.card-doing { border-left-color:var(--accent); }
.kanban-card.card-done { border-left-color:var(--green); }
.kanban-card.card-needs_human { border-left-color:var(--purple); }
.kanban-card.card-closed { border-left-color:var(--red); }
.kanban-card-title { font-size:13px; color:var(--text-primary); font-weight:500; margin-bottom:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.kanban-card-meta { font-size:11px; color:var(--text-muted); display:flex; gap:8px; align-items:center; }
.modal-overlay { position:fixed; inset:0; background:rgba(0,0,0,.5); z-index:200; display:none; align-items:flex-start; justify-content:center; padding-top:60px; }
.modal-overlay.active { display:flex; }
.modal { background:var(--bg-card); border:1px solid var(--border); border-radius:var(--radius); width:600px; max-width:92vw; padding:24px; }
.modal-header { display:flex; align-items:center; justify-content:space-between; margin-bottom:20px; }
.modal-header h3 { font-size:16px; font-weight:700; }
.modal-close { background:none; border:none; color:var(--text-muted); font-size:22px; cursor:pointer; }
.form-group { margin-bottom:16px; }
.form-row3 { display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <div class="header-left">
      <div class="header-logo">📋</div>
      <h1>任务平台管理</h1>
    </div>
    <div class="header-right">
      <span class="header-info">AI: ${cfg.assignedTo} · Token: ${cfg.apiToken}</span>
      <button class="theme-toggle" onclick="toggleTheme()" title="切换主题"></button>
    </div>
  </div>

  <div class="toolbar">
    <input class="input" id="search" placeholder="🔍 搜索标题..." oninput="render()">
    <select class="select" id="filterStatus" onchange="render()">
      <option value="">全部状态</option>
      <option value="wait">待处理</option>
      <option value="doing">进行中</option>
      <option value="needs_human">等待确认</option>
      <option value="done">已完成</option>
      <option value="closed">已关闭</option>
      <option value="cancel">已取消</option>
    </select>
    <select class="select" id="filterAssignee" onchange="render()">
      <option value="">全部指派</option>
      <option value="${cfg.assignedTo}">${cfg.assignedTo} (AI)</option>
      ${cfg.accounts.humans.map((h) => `<option value="${h}">${h}</option>`).join("")}
    </select>
    <div class="view-tabs">
      <button class="btn active" id="tabTable" onclick="setView('table')">表格</button>
      <button class="btn" id="tabKanban" onclick="setView('kanban')">看板</button>
    </div>
    <button class="btn btn-primary" onclick="openModal()">+ 创建任务</button>
  </div>

  <div class="stats-grid" id="stats"></div>

  <div class="panel">
    <div class="panel-header">
      <h2>任务列表</h2>
      <span class="panel-badge" id="taskCount">0</span>
    </div>
    <div class="panel-body" id="taskArea"></div>
  </div>
</div>

<!-- 创建任务弹窗 -->
<div class="modal-overlay" id="modalOverlay" onclick="if(event.target===this)closeModal()">
  <div class="modal">
    <div class="modal-header">
      <h3>创建新任务</h3>
      <button class="modal-close" onclick="closeModal()">&times;</button>
    </div>
    <form id="createForm">
      <div class="form-group">
        <label>任务标题</label>
        <input class="input" id="fTitle" placeholder="请输入任务标题" required>
      </div>
      <div class="form-group">
        <label>任务描述 <span style="color:var(--text-muted);font-weight:400">— 用 @repo / @subproject / @call 指定路由（@repo 对应 repos.jsonc 的 key）</span></label>
        <textarea class="textarea" id="fDesc" placeholder="@repo: test&#10;@subproject: root&#10;&#10;具体任务内容..."></textarea>
      </div>
      <div class="form-group">
        <label>附件 <span style="color:var(--text-muted);font-weight:400">— 可选，支持多文件</span></label>
        <input class="input" type="file" id="fFiles" multiple>
      </div>
      <div class="form-row3">
        <div class="form-group">
          <label>优先级</label>
          <select class="select" id="fPriority">
            <option value="1">P1 最高</option><option value="2">P2 高</option><option value="3" selected>P3 中</option><option value="4">P4 低</option>
          </select>
        </div>
        <div class="form-group">
          <label>类型</label>
          <select class="select" id="fType">
            <option value="开发">开发</option><option value="测试">测试</option><option value="需求分析">需求分析</option>
          </select>
        </div>
        <div class="form-group">
          <label>分配给</label>
          <select class="select" id="fAssigned">
            <option value="${cfg.assignedTo}">${cfg.assignedTo}（AI）</option>
            ${cfg.accounts.humans.map((h) => `<option value="${h}">${h}</option>`).join("")}
          </select>
        </div>
      </div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:8px">
        <button type="button" class="btn" onclick="closeModal()">取消</button>
        <button type="submit" class="btn btn-primary">创建任务</button>
      </div>
    </form>
  </div>
</div>

<script>
const TOKEN = ${JSON.stringify(cfg.apiToken)};
const AI_ACCOUNT = ${JSON.stringify(cfg.assignedTo)};
const ROLE_MAP = ${JSON.stringify(cfg.roleMapping)};
${THEME_SCRIPT}
${CLIENT_UTILS}

let allTasks = [];
let currentView = 'table';

async function loadTasks() {
  try {
    const resp = await fetch('/api/tasks', { headers: { Token: TOKEN } });
    const data = await resp.json();
    allTasks = data.tasks || [];
  } catch(e) {
    document.getElementById('taskArea').innerHTML = '<div class="empty-state">加载失败：'+esc(e.message)+'</div>';
    return;
  }
  render();
}

function roleChip(type) {
  const role = ROLE_MAP[type];
  if (!role) return '<span class="chip">'+esc(type||'-')+'</span>';
  return '<span class="chip">'+esc(type)+' → <code>'+esc(role)+'</code></span>';
}

function getFiltered() {
  const q = document.getElementById('search').value.trim().toLowerCase();
  const st = document.getElementById('filterStatus').value;
  const as = document.getElementById('filterAssignee').value;
  let list = allTasks.map(t => ({ ...t, _ds: inferDisplayStatus(t, AI_ACCOUNT) }));
  if (q) list = list.filter(t => t.title.toLowerCase().includes(q));
  if (st) list = list.filter(t => t._ds === st);
  if (as) list = list.filter(t => t.assignedTo === as);
  const order = { wait:0, doing:1, needs_human:2, done:3, closed:4, cancel:5 };
  list.sort((a,b) => (order[a._ds]??9) - (order[b._ds]??9) || b.id - a.id);
  return list;
}

function render() {
  // 统计
  const ds = allTasks.map(t => inferDisplayStatus(t, AI_ACCOUNT));
  const stats = {
    wait: ds.filter(s=>s==='wait').length,
    doing: ds.filter(s=>s==='doing').length,
    needs_human: ds.filter(s=>s==='needs_human').length,
    done: ds.filter(s=>s==='done').length,
    closed: ds.filter(s=>s==='closed'||s==='cancel').length,
  };
  document.getElementById('stats').innerHTML =
    statCard(stats.wait,'待处理','var(--orange)')+
    statCard(stats.doing,'进行中','var(--accent)')+
    statCard(stats.needs_human,'等待确认','var(--purple)')+
    statCard(stats.done,'已完成','var(--green)')+
    statCard(stats.closed,'已关闭','var(--text-secondary)');

  const list = getFiltered();
  document.getElementById('taskCount').textContent = list.length + ' 项';

  if (currentView === 'table') renderTable(list);
  else renderKanban(list);
}

function statCard(n,label,color){
  return '<div class="stat-card fade-in"><div class="stat-value" style="color:'+color+'">'+n+'</div><div class="stat-label">'+label+'</div></div>';
}

function renderTable(list) {
  const area = document.getElementById('taskArea');
  if (list.length === 0) { area.innerHTML = '<div class="empty-state">暂无任务，点击「创建任务」开始</div>'; return; }
  area.innerHTML = '<table><thead><tr><th style="width:70px">ID</th><th>标题</th><th style="width:90px">状态</th><th style="width:120px">类型</th><th style="width:60px">优先级</th><th style="width:100px">指派</th><th style="width:120px">创建时间</th><th style="width:120px">操作</th></tr></thead><tbody>' +
    list.map(t => '<tr>' +
      '<td><a class="task-id" href="/task/'+t.id+'">#'+t.id+'</a></td>' +
      '<td><div class="task-title"><a href="/task/'+t.id+'" style="color:inherit">'+esc(t.title)+'</a></div>' +
        (t.desc?'<div style="font-size:11px;color:var(--text-muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px">'+esc(t.desc.slice(0,80))+(t.desc.length>80?'…':'')+'</div>':'') +
      '</td>' +
      '<td>'+statusBadge(t._ds)+'</td>' +
      '<td>'+roleChip(t.type)+'</td>' +
      '<td>'+priBadge(t.priority)+'</td>' +
      '<td style="color:var(--text-secondary)">'+esc(t.assignedTo)+'</td>' +
      '<td style="font-size:12px;color:var(--text-muted)">'+formatDate(t.openedDate)+'</td>' +
      '<td><div style="display:flex;gap:6px">' +
        '<a class="btn btn-sm" href="/task/'+t.id+'">详情</a>' +
        (t.status!=='wait'?'<button class="btn btn-sm" onclick="resetTask('+t.id+')">重置</button>':'') +
        '<button class="btn btn-sm btn-danger" onclick="delTask('+t.id+')">删除</button>' +
      '</div></td>' +
    '</tr>').join('') + '</tbody></table>';
}

function renderKanban(list) {
  const cols = ['wait','doing','needs_human','done','closed'];
  const labels = {wait:'待处理',doing:'进行中',needs_human:'等待确认',done:'已完成',closed:'已关闭'};
  const area = document.getElementById('taskArea');
  area.innerHTML = '<div class="kanban-container">' + cols.map(c => {
    const items = list.filter(t => (c==='closed' ? (t._ds==='closed'||t._ds==='cancel') : t._ds===c));
    return '<div class="kanban-column">' +
      '<div class="kanban-col-header status status-'+c+'">'+labels[c]+'<span class="panel-badge">'+items.length+'</span></div>' +
      (items.length ? items.map(t =>
        '<a href="/task/'+t.id+'" class="kanban-card card-'+t._ds+'" style="display:block;text-decoration:none;color:inherit">' +
          '<div class="kanban-card-title">'+esc(t.title)+'</div>' +
          '<div class="kanban-card-meta">#'+t.id+' · '+priBadge(t.priority)+' · '+esc(t.assignedTo)+'</div>' +
        '</a>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);padding:8px">暂无</div>') +
    '</div>';
  }).join('') + '</div>';
}

function setView(v) {
  currentView = v;
  document.getElementById('tabTable').classList.toggle('active', v==='table');
  document.getElementById('tabKanban').classList.toggle('active', v==='kanban');
  render();
}

// ── 创建任务 ──
function openModal() { document.getElementById('modalOverlay').classList.add('active'); }
function closeModal() { document.getElementById('modalOverlay').classList.remove('active'); }

document.getElementById('createForm').addEventListener('submit', async e => {
  e.preventDefault();
  const title = document.getElementById('fTitle').value.trim();
  if (!title) return;
  const resp = await fetch('/internal/tasks', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({
      title,
      desc:document.getElementById('fDesc').value.trim(),
      priority:parseInt(document.getElementById('fPriority').value),
      type:document.getElementById('fType').value,
      assignedTo:document.getElementById('fAssigned').value,
      status:'wait'
    })
  });
  const data = await resp.json();
  const newId = data.data.id;
  // 上传附件
  const filesInput = document.getElementById('fFiles');
  if (filesInput.files.length > 0) {
    for (const f of filesInput.files) {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('account', '人工处理');
      await fetch('/api/tasks/'+newId+'/files', { method:'POST', headers:{Token:TOKEN}, body:fd });
    }
    filesInput.value = '';
  }
  document.getElementById('fTitle').value = '';
  document.getElementById('fDesc').value = '';
  closeModal();
  loadTasks();
});

async function delTask(id) {
  if (!confirm('确认删除任务 #'+id+'?')) return;
  await fetch('/internal/tasks/'+id, {method:'DELETE'});
  loadTasks();
}
async function resetTask(id) {
  await fetch('/internal/tasks/'+id+'/reset', {method:'POST'});
  loadTasks();
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
loadTasks();
setInterval(loadTasks, 60000);
</script>
</body>
</html>`;
}
```

- [ ] **Step 2: 验证编译（此时 board.ts 存在，detail.ts 仍缺）**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | grep -v "detail.ts\|server.ts" | head`
Expected: 无输出（board.ts、shared.ts、store/config/routes/types 均无错误；server.ts 引用 detail.ts 会报错，属预期）。

- [ ] **Step 3: 合并提交 server.ts + board.ts**

```bash
git add task-adapter/src/server.ts task-adapter/src/ui/board.ts
git commit -m "feat(task-adapter): 重写入口 server.ts + 任务看板页 ui/board.ts"
```

---

## Task 9: 任务详情页 `ui/detail.ts`（核心新增）

**Files:**
- Create: `task-adapter/src/ui/detail.ts`

**逐项呈现服务端能力**：头部/描述/路由标记 chip/角色/NEEDS_HUMAN 结构化卡/结果卡/附件/时间线/评论。这是整个重写的核心价值。

- [ ] **Step 1: 写入详情页文件**

Create `task-adapter/src/ui/detail.ts`:

```ts
/**
 * 任务详情页 —— 逐项呈现服务端全部能力
 *
 * 区块：头部卡 / 描述卡(@repo/@subproject/@call chip) / NEEDS_HUMAN 结构化卡 /
 *       结果卡(done/failed/timeout) / 附件卡 / 操作时间线 / 评论框
 */

import { SHARED_CSS, THEME_SCRIPT, CLIENT_UTILS } from "./shared.js";
import { getConfig, now } from "../config.js";

export function renderDetail(taskId: number): string {
  const cfg = getConfig();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务 #${taskId}</title>
<style>${SHARED_CSS}
.detail-title { font-size:20px; font-weight:700; color:var(--text-primary); margin-bottom:8px; }
.detail-meta { display:flex; gap:12px; flex-wrap:wrap; align-items:center; font-size:13px; color:var(--text-secondary); }
.detail-meta .sep { color:var(--border-light); }
.back-link { margin-bottom:16px; display:inline-flex; align-items:center; gap:6px; }
.desc-text { white-space:pre-wrap; word-break:break-word; color:var(--text-secondary); font-size:13px; line-height:1.7; }
.chip-group { display:flex; flex-wrap:wrap; margin-top:12px; }
.file-item { display:flex; align-items:center; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--td-border); }
.file-item:last-child { border-bottom:none; }
.question-block { padding:10px 0; border-bottom:1px solid var(--td-border); }
.question-block:last-child { border-bottom:none; }
.question-num { color:var(--purple); font-weight:600; }
.question-options { margin:6px 0 0 16px; color:var(--text-secondary); font-size:12px; }
.upload-area { border:1px dashed var(--border); border-radius:var(--radius-sm); padding:12px; text-align:center; }
.result-branch a { word-break:break-all; }
</style>
</head>
<body>
<div class="container">
  <a href="/" class="back-link">← 返回看板</a>
  <div class="header">
    <div class="header-left"><div class="header-logo">📋</div><h1>任务详情</h1></div>
    <div class="header-right">
      <span class="header-info" id="refreshInfo">刷新中...</span>
      <button class="theme-toggle" onclick="toggleTheme()" title="切换主题"></button>
    </div>
  </div>

  <div id="content"><div class="empty-state">加载中...</div></div>
</div>

<script>
const TOKEN = ${JSON.stringify(cfg.apiToken)};
const AI_ACCOUNT = ${JSON.stringify(cfg.assignedTo)};
const HUMANS = ${JSON.stringify(cfg.accounts.humans)};
const ROLE_MAP = ${JSON.stringify(cfg.roleMapping)};
const TASK_ID = ${taskId};
${THEME_SCRIPT}
${CLIENT_UTILS}

// ── 路由标记解析（对标 service routing.ts parseXxxFromDesc）──
function parseTags(desc) {
  const tags = [];
  const repo = desc.match(/[＠@]repo\\s*[：:]\\s*([^\\n]+)/i);
  if (repo) tags.push({key:'@repo', val:repo[1].trim(), note:'指定目标仓库（repos.jsonc 的 key）'});
  const sub = desc.match(/[＠@]subproject\\s*[：:]\\s*([^\\n,]+)/i);
  if (sub) tags.push({key:'@subproject', val:sub[1].trim(), note:'指定子项目'});
  const call = desc.match(/[＠@]call\\s*[：:]\\s*([^\\n]+)/i);
  if (call) tags.push({key:'@call', val:call[1].trim(), note:'任务级指派人覆盖'});
  return tags;
}

// ── NEEDS_HUMAN 问题解析（对标 service needs-human.ts parseQuestionItems）──
function parseQuestions(text) {
  // 去掉 [需要确认] 前缀与尾部页脚
  let body = text.replace(/^\\[需要确认\\]\\s*/,'').trim();
  // 去掉"请直接回复..."页脚
  body = body.replace(/请直接回复[\\s\\S]*$/,'').trim();
  const parts = body.split(/\\n(?=\\d+\\.\\s)/);
  const items = [];
  for (const part of parts) {
    const lines = part.trim().split('\\n');
    const q = lines[0].replace(/^\\d+\\.\\s*/,'').trim();
    if (!q) continue;
    const opts = lines.slice(1).filter(l=>l.trim().startsWith('-')).map(l=>l.trim().replace(/^-\\s*/,''));
    items.push({question:q, options:opts});
  }
  return items;
}

// ── 结果评论解析（对标 service worker.ts done 分支的 ｜ 分隔格式）──
function parseDoneResult(comment) {
  // [AI 已完成] ｜ 分支： x ｜ 地址： y ｜ 摘要： z ｜ 耗时： Ns
  const body = comment.replace(/^\\[AI 已完成\\]\\s*/,'');
  const parts = body.split('｜').map(s=>s.trim());
  const obj = {};
  for (const p of parts) {
    const m = p.match(/^(.+?)：\\s*(.+)$/);
    if (m) obj[m[1].trim()] = m[2].trim();
  }
  return obj;
}

function roleChip(type) {
  const role = ROLE_MAP[type];
  if (!role) return '<span class="chip">'+esc(type||'-')+'</span>';
  return '<span class="chip">'+esc(type)+' → <code>'+esc(role)+'</code><span class="chip-note">驱动服务端人设</span></span>';
}

function isAI(actor){ return actor === AI_ACCOUNT; }

// 工时/截止时间（有值才显示）—— 对标 service PlatformTask 的 estimate/consumed/deadline
function metaExtras(t){
  const bits = [];
  if (t.estimate) bits.push('预计：'+t.estimate+'h');
  if (t.consumed) bits.push('已耗：'+t.consumed+'h');
  if (t.deadline) bits.push('截止：'+formatDate(t.deadline));
  if (!bits.length) return '';
  return '<div class="detail-meta" style="margin-top:6px">'+bits.map(b=>'<span>'+esc(b)+'</span>').join('<span class="sep">·</span>')+'</div>';
}

async function loadDetail() {
  try {
    const resp = await fetch('/api/tasks/'+TASK_ID, { headers:{Token:TOKEN} });
    if (!resp.ok) { document.getElementById('content').innerHTML = '<div class="empty-state">任务不存在或加载失败（HTTP '+resp.status+'）</div>'; return; }
    const t = await resp.json();
    document.getElementById('refreshInfo').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');
    render(t);
  } catch(e) {
    document.getElementById('content').innerHTML = '<div class="empty-state">加载失败：'+esc(e.message)+'</div>';
  }
}

function render(t) {
  const ds = inferDisplayStatus(t, AI_ACCOUNT);
  const tags = parseTags(t.desc||'');
  const actions = t.actions||[];
  // NEEDS_HUMAN 评论（actor 非 AI，以 [需要确认] 开头——实际由 AI 发出，这里检测所有该前缀评论取最新）
  const nhComments = actions.filter(a => a.comment && a.comment.indexOf('[需要确认]')===0);
  const latestNH = nhComments.length ? nhComments[nhComments.length-1] : null;
  const questions = latestNH ? parseQuestions(latestNH.comment) : [];
  // 结果评论
  const doneActions = actions.filter(a => a.comment && a.comment.indexOf('[AI 已完成]')===0);
  const failedActions = actions.filter(a => a.comment && (a.comment.indexOf('[执行失败]')===0 || a.comment.indexOf('[执行超时]')===0));

  let html = '';

  // 1. 头部卡
  html += '<div class="panel fade-in"><div class="panel-body">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px">' +
      '<div style="flex:1;min-width:300px">' +
        '<div class="detail-title">'+esc(t.title)+'</div>' +
        '<div class="detail-meta">' +
          '<span class="task-id">#'+t.id+'</span><span class="sep">·</span>' +
          statusBadge(ds) + '<span class="sep">·</span>' +
          priBadge(t.priority) + '<span class="sep">·</span>' +
          roleChip(t.type) +
        '</div>' +
        '<div class="detail-meta" style="margin-top:8px">' +
          '<span>指派：<strong style="color:var(--text-primary)">'+esc(t.assignedTo)+'</strong></span><span class="sep">·</span>' +
          '<span>创建：'+formatDate(t.openedDate)+'</span><span class="sep">·</span>' +
          '<span>更新：'+formatDate(t.lastEditedDate)+'</span>' +
        '</div>' +
        metaExtras(t) +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<select class="select" id="quickAssign" style="width:auto" onchange="quickAssign('+t.id+',this.value)">' +
          '<option value="">指派给…</option>' +
          '<option value="'+AI_ACCOUNT+'">'+AI_ACCOUNT+' (AI)</option>' +
          HUMANS.map(h=>'<option value="'+h+'">'+h+'</option>').join('') +
        '</select>' +
        (t.status!=='wait'?'<button class="btn" onclick="resetTask()">重置为 wait</button>':'') +
        '<button class="btn btn-danger" onclick="delTask()">删除</button>' +
      '</div>' +
    '</div></div></div>';

  // 2. 描述卡 + 路由标记 chip
  html += '<div class="panel fade-in"><div class="panel-header"><h2>任务描述</h2></div><div class="panel-body">' +
    '<div class="desc-text">'+esc(t.desc||'(无描述)')+'</div>' +
    (tags.length ? '<div class="chip-group">'+tags.map(tg =>
      '<span class="chip"><code>'+esc(tg.key)+': '+esc(tg.val)+'</code><span class="chip-note">'+esc(tg.note)+'</span></span>'
    ).join('')+'</div>' : '') +
  '</div></div>';

  // 3. NEEDS_HUMAN 卡
  if (questions.length > 0) {
    const isWaiting = (ds === 'needs_human');
    html += '<div class="panel fade-in" style="border-color:var(--purple)"><div class="panel-header" style="background:var(--purple-bg)">' +
      '<h2 style="color:var(--purple)">需要确认 ' + (isWaiting?'<span class="panel-badge">等待你的回复</span>':'') + '</h2></div>' +
      '<div class="panel-body">' +
        questions.map((q,i) =>
          '<div class="question-block">' +
            '<div><span class="question-num">'+(i+1)+'.</span> '+esc(q.question)+'</div>' +
            (q.options.length?'<div class="question-options">'+q.options.map(o=>'· '+esc(o)).join('<br>')+'</div>':'') +
          '</div>'
        ).join('') +
        (isWaiting ? '<div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--td-border)">' +
          '<label>回复内容</label>' +
          '<textarea class="textarea" id="nhReply" placeholder="输入你的回复..."></textarea>' +
          '<div style="display:flex;gap:8px;margin-top:10px">' +
            '<button class="btn btn-primary" onclick="replyAndReassign()">回复并指派回 AI（触发恢复）</button>' +
            '<button class="btn" onclick="replyOnly()">仅回复</button>' +
          '</div>' +
        '</div>' : '<div style="margin-top:10px;font-size:12px;color:var(--text-muted)">已指派回 AI，服务端将自动恢复执行</div>') +
      '</div></div>';
  }

  // 4. 结果卡
  if (doneActions.length) {
    const r = parseDoneResult(doneActions[doneActions.length-1].comment);
    html += '<div class="result-card done fade-in">' +
      '<div class="result-title">✓ AI 已完成</div>' +
      (r['分支']?'<div class="result-row result-branch">分支：<code>'+esc(r['分支'])+'</code></div>':'') +
      (r['地址']?'<div class="result-row">地址：<a href="'+esc(r['地址'])+'" target="_blank">'+esc(r['地址'])+'</a></div>':'') +
      (r['摘要']?'<div class="result-row">摘要：'+esc(r['摘要'])+'</div>':'') +
      (r['耗时']?'<div class="result-row"><span class="duration">耗时 '+esc(r['耗时'])+'</span></div>':'') +
    '</div>';
  }
  for (const fa of failedActions) {
    const isTimeout = fa.comment.indexOf('[执行超时]')===0;
    html += '<div class="result-card '+(isTimeout?'timeout':'failed')+' fade-in">' +
      '<div class="result-title">'+(isTimeout?'⏱ 执行超时':'✗ 执行失败')+'</div>' +
      '<div class="result-row">'+esc(fa.comment)+'</div>' +
    '</div>';
  }

  // 5. 附件卡
  html += '<div class="panel fade-in"><div class="panel-header"><h2>附件</h2><span class="panel-badge">'+(t.files||[]).length+'</span></div><div class="panel-body">' +
    ((t.files||[]).length ? (t.files||[]).map(f =>
      '<div class="file-item"><span>'+esc(f.name)+'</span>' +
        '<a class="btn btn-sm" href="/api/files/'+f.id+'?token='+encodeURIComponent(TOKEN)+'" target="_blank" download>下载</a>' +
      '</div>'
    ).join('') : '<div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">暂无附件</div>') +
    '<div class="upload-area">' +
      '<input type="file" id="fileInput" multiple style="font-size:12px;color:var(--text-muted)">' +
      '<button class="btn btn-sm" style="margin-top:8px" onclick="uploadFiles()">上传</button>' +
    '</div>' +
  '</div></div>';

  // 6. 操作时间线
  html += '<div class="panel fade-in"><div class="panel-header"><h2>操作时间线</h2><span class="panel-badge">'+actions.length+'</span></div><div class="panel-body">' +
    (actions.length ? [...actions].reverse().map(a =>
      '<div class="timeline-item">' +
        '<div class="timeline-actor '+(isAI(a.actor)?'is-ai':'is-human')+'">'+esc(a.actor)+'</div>' +
        '<div style="flex:1">' +
          '<div class="timeline-action">'+esc(a.action)+(a.comment?' · '+esc(a.comment.slice(0,200))+(a.comment.length>200?'…':''):'')+'</div>' +
          '<div class="timeline-time">'+formatDate(a.date)+'</div>' +
        '</div>' +
      '</div>'
    ).join('') : '<div class="empty-state">暂无操作记录</div>') +
  '</div></div>';

  // 7. 评论框
  html += '<div class="panel fade-in"><div class="panel-header"><h2>添加评论</h2></div><div class="panel-body">' +
    '<textarea class="textarea" id="cmtInput" placeholder="输入评论..."></textarea>' +
    '<div style="display:flex;gap:8px;margin-top:10px">' +
      '<button class="btn btn-primary" onclick="addCmt()">发送评论</button>' +
      '<select class="select" id="cmtAssign" style="width:auto"><option value="">发送后指派给…</option>' +
        '<option value="'+AI_ACCOUNT+'">'+AI_ACCOUNT+' (AI)</option>' +
        HUMANS.map(h=>'<option value="'+h+'">'+h+'</option>').join('') +
      '</select>' +
    '</div>' +
  '</div></div>';

  document.getElementById('content').innerHTML = html;
}

// ── 操作 ──
async function replyAndReassign() {
  const text = document.getElementById('nhReply').value.trim();
  if (!text) { alert('请输入回复内容'); return; }
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  // 指派回 AI —— 触发服务端 resume
  await fetch('/api/tasks/'+TASK_ID, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:AI_ACCOUNT, account:HUMANS[0]||'人工处理', comment:text})});
  loadDetail();
}
async function replyOnly() {
  const text = document.getElementById('nhReply').value.trim();
  if (!text) { alert('请输入回复内容'); return; }
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  document.getElementById('nhReply').value = '';
  loadDetail();
}
async function addCmt() {
  const text = document.getElementById('cmtInput').value.trim();
  if (!text) return;
  const sel = document.getElementById('cmtAssign').value;
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  if (sel) await fetch('/api/tasks/'+TASK_ID, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:sel, account:HUMANS[0]||'人工处理', comment:text})});
  document.getElementById('cmtInput').value = '';
  if (sel) document.getElementById('cmtAssign').value = '';
  loadDetail();
}
async function quickAssign(id, val) {
  if (!val) return;
  await fetch('/api/tasks/'+id, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:val})});
  loadDetail();
}
async function uploadFiles() {
  const input = document.getElementById('fileInput');
  if (!input.files.length) return;
  for (const f of input.files) {
    const fd = new FormData();
    fd.append('file', f);
    fd.append('account', HUMANS[0]||'人工处理');
    await fetch('/api/tasks/'+TASK_ID+'/files', {method:'POST', headers:{Token:TOKEN}, body:fd});
  }
  input.value = '';
  loadDetail();
}
async function resetTask() {
  if (!confirm('确认重置任务 #'+TASK_ID+' 为 wait 并清空评论？')) return;
  await fetch('/internal/tasks/'+TASK_ID+'/reset', {method:'POST'});
  loadDetail();
}
async function delTask() {
  if (!confirm('确认删除任务 #'+TASK_ID+'？')) return;
  await fetch('/internal/tasks/'+TASK_ID, {method:'DELETE'});
  window.location.href = '/';
}

loadDetail();
setInterval(loadDetail, 10000);
</script>
</body>
</html>`;
}
```

> 说明：附件下载链接 `?token=` 查询参数——因 `<a>` 标签无法加 header，token 走 query。需在 api.ts 的 token 中间件兼容 query token。下一步处理。

- [ ] **Step 2: token 中间件兼容 query token（供附件下载 `<a>` 标签）**

Edit `task-adapter/src/routes/api.ts`，把 token 中间件改为同时检查 header 与 query：

找到：
```ts
  // Token 认证中间件
  router.use((req, res, next) => {
    const token = req.headers["token"] as string | undefined;
    if (token !== cfg.apiToken) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    next();
  });
```

替换为：
```ts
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
```

- [ ] **Step 3: 验证全量编译**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit 2>&1 | head -20`
Expected: 无输出（所有文件编译通过）。

- [ ] **Step 4: Commit**

```bash
git add task-adapter/src/ui/detail.ts task-adapter/src/routes/api.ts
git commit -m "feat(task-adapter): 新增任务详情页 ui/detail.ts，逐项呈现服务端能力

- 头部/描述卡 + @repo/@subproject/@call 路由标记 chip
- NEEDS_HUMAN 结构化问题卡 + 回复并指派回 AI（触发服务端 resume）
- 结果卡：[AI 已完成] 分支/地址/摘要/耗时、[执行失败]/[执行超时]
- 附件上传/下载、操作时间线（区分 AI/人类）、评论框
- token 中间件兼容 query token（供附件下载 <a> 标签）"
```

---

## Task 10: 全量编译验证 + 冒烟测试

**Files:** 无（仅验证）

- [ ] **Step 1: 全量 tsc 检查**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && npx tsc --noEmit`
Expected: 无输出（零错误）。

- [ ] **Step 2: 启动服务冒烟测试**

Run（后台启动，5 秒后检查日志）:
```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter && timeout 5 npx tsx src/server.ts 2>&1 | head -15
```
Expected: 输出启动 banner，含 `管理页: http://localhost:8123`、`详情页`、`API`、`Token`、`AI 账号`、`人类账号`，无未捕获异常。

- [ ] **Step 3: 端到端 REST 契约冒烟（手动 curl）**

后台启动服务后，依次执行并核对响应结构：
```bash
# 1. 创建任务（internal）
curl -s -X POST http://localhost:8123/internal/tasks -H 'Content-Type: application/json' \
  -d '{"title":"冒烟测试","desc":"@repo: test\n\n测试内容","type":"开发"}' | head -c 300
# 期望：{ "result": "success", "data": { "id": 1, "title": "冒烟测试", ... "actions": [], "files": [] } }

# 2. 列表（带 token）
curl -s http://localhost:8123/api/tasks -H 'Token: test-token' | head -c 300
# 期望：{ "page": 1, "total": 1, "limit": 100, "tasks": [ ... ] }

# 3. 详情
curl -s http://localhost:8123/api/tasks/1 -H 'Token: test-token' | head -c 200
# 期望：完整 task 对象

# 4. 评论
curl -s -X POST http://localhost:8123/api/tasks/1/comments -H 'Content-Type: application/json' -H 'Token: test-token' \
  -d '{"content":"[需要确认] 1. 选择A还是B？\n- 选项A\n- 选项B","account":"数字员工"}' | head -c 200
# 期望：{ "result": "success", "data": { "id":..., "content":"[需要确认]..." } }

# 5. 页面可访问
curl -s -o /dev/null -w "%{http_code}" http://localhost:8123/
# 期望：200
curl -s -o /dev/null -w "%{http_code}" http://localhost:8123/task/1
# 期望：200
```

核对：步骤 2 的 list response 字段必须是 `{page,total,limit,tasks}`，task 字段含 `id/title/status/assignedTo/priority/desc/type/openedDate/lastEditedDate/actions/files`——这是 `service client.ts mapTask` 依赖的契约。

- [ ] **Step 4: 无代码变更，无需 commit**

如发现 bug，回到对应 Task 修复后单独 commit。

---

## Task 11: 更新使用文档

**Files:**
- Modify: `docs/使用文档.md`

更新 task-adapter 章节：新配置项、两页 UI 说明、NEEDS_HUMAN 操作、对接说明指向 store.ts。

- [ ] **Step 1: 更新「配置任务平台接入端」小节**

Edit `docs/使用文档.md`，找到"### 3. 配置任务平台接入端（task-adapter）"小节的表格，在现有 3 行变量后追加 2 行：

找到：
```markdown
| `TASK_ADAPTER_ASSIGNED_TO` | 数字员工账号名 | `数字员工` |
```

在它下面（启动示例之前）追加：
```markdown
| `TASK_ADAPTER_ACCOUNTS` | 全部账号（逗号分隔或 JSON 数组），用于指派下拉与时间线高亮 | `数字员工,人工处理` |
| `TASK_ADAPTER_ROLE_MAPPING` | UI 展示用的角色映射 JSON（默认与 service 的 ROLE_MAPPING_CONFIG 一致） | `{"开发":"dev","测试":"qa","需求分析":"pm"}` |
```

- [ ] **Step 2: 更新「通过管理页面」小节，补充详情页说明**

Edit `docs/使用文档.md`，找到"### 通过管理页面"小节，在"4. 点击「创建任务」，系统会自动拉取并执行"之后追加详情页说明段落：

找到：
```markdown
4. 点击「创建任务」，系统会自动拉取并执行
```

在其后（"### 任务描述中的路由标记"之前）追加：
```markdown

### 任务详情页

点击任意任务可进入详情页 `http://localhost:8123/task/:id`，逐项呈现：

- **任务描述**：含 `@repo`/`@subproject`/`@call` 路由标记的高亮 chip
- **需要确认（NEEDS_HUMAN）**：当 AI 提出问题时，结构化展示问题与选项；在"回复并指派回 AI"输入回复后，系统自动指派回 AI 账号，触发服务端恢复执行
- **执行结果**：AI 完成后展示分支、可点击的代码仓库地址、摘要与耗时；失败/超时单独高亮
- **附件**：上传（多文件）与下载
- **操作时间线**：评论、指派、状态变更、附件上传的统一审计日志，区分 AI 与人类账号
```

- [ ] **Step 3: 更新「对接自有任务系统」小节，指向 store.ts**

Edit `docs/使用文档.md`，找到"## 对接自有任务系统"小节，把：

找到：
```markdown
内置的 `task-adapter` 使用内存存储，适合开发和小规模使用。如需对接 Jira、GitHub Issues、飞书项目、禅道等，修改 `task-adapter/src/server.ts` 中的数据源逻辑，保持以下 5 个 REST 接口格式不变即可：
```

替换为：
```markdown
内置的 `task-adapter` 使用内存存储，适合开发和小规模使用。如需对接 Jira、GitHub Issues、飞书项目、禅道等，**只需替换 `task-adapter/src/store.ts`**（数据源边界）：保持该文件导出的函数签名不变，把内部 Map 换成对自有系统的 API 调用即可，`routes/`、`ui/` 与 `service` 端均无需改动。保持以下 5 个 REST 接口格式不变即可：
```

- [ ] **Step 4: Commit**

```bash
git add docs/使用文档.md
git commit -m "docs: 更新使用文档，补充 task-adapter 详情页与新配置说明"
```

---

## 完成检查清单（对照设计文档 §10 验收标准）

- [ ] `service` 零改动（全量 `service` tsc 仍通过）
- [ ] 5 个 REST 契约接口请求/响应结构逐字段一致（Task 10 Step 3 核对）
- [ ] 看板页：列表/过滤/统计/创建/重置/删除/视图切换可用
- [ ] 详情页：设计文档 §1 映射表每一项均有呈现（头部/描述/路由标记/角色/NEEDS_HUMAN/结果/附件/时间线/评论）
- [ ] NEEDS_HUMAN 流程：详情页"回复并指派回 AI" → `PUT assignedTo=AI账号`（resume 触发）
- [ ] 附件上传/下载可用
- [ ] 深色/浅色主题切换可用
- [ ] `npx tsx src/server.ts` 可直接启动（Task 10 Step 2）
- [ ] `npx tsc --noEmit` 零错误（Task 10 Step 1）
