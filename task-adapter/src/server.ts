/**
 * 任务平台接入端
 *
 * 提供统一的任务平台 REST API + 管理页面。
 * 内存存储，重启后数据丢失。
 * 支持两种使用方式：
 * 1. 直接使用 — 通过内置管理页面创建/管理任务（内存存储，开箱即用）
 * 2. 改造接入 — 修改本文件数据源逻辑，对接自有任务系统（Jira、GitHub Issues 等），对外暴露相同 REST API 即可

 *   TASK_ADAPTER_TOKEN       API Token (默认 test-token)
 *   TASK_ADAPTER_ASSIGNED_TO 数字员工账号名 (默认 数字员工)
 */

import express from "express";
import multer from "multer";
import { existsSync, mkdirSync } from "fs";

// ── 类型 ──

interface ActionRecord {
  actor: string;
  action: string;
  comment: string;
  date: string;
}

interface TaskFile {
  id: number;
  name: string;
  url: string;
}

interface Task {
  id: number;
  title: string;
  status: "wait" | "doing" | "done" | "closed" | "cancel";
  assignedTo: string;
  priority: number;
  desc: string;
  estimate: number;
  consumed: number;
  deadline: string;
  type: string;         // 任务类型，如 "开发"、"测试"、"需求分析"
  openedDate: string;
  lastEditedDate: string;
  actions: ActionRecord[];   // 审计/操作时间线（评论 + 指派 + 状态变更）
  files: TaskFile[];         // 附件列表
}

interface Comment {
  id: number;
  task: number;
  account: string;
  content: string;
  date: string;
}

// ── 内存存储 ──

const tasks = new Map<number, Task>();
const comments = new Map<number, Comment[]>();
let nextTaskId = 1;
let nextCommentId = 1;
let nextActionId = 1;
let nextFileId = 1;
// 附件元数据内存索引：fileId → { taskId, name, path }
const fileMeta = new Map<number, { taskId: number; name: string; path: string }>();

/** 追加一条操作记录到任务的 actions 时间线 */
function appendAction(taskId: number, actor: string, action: string, comment: string): void {
  const task = tasks.get(taskId);
  if (!task) return;
  task.actions.push({
    actor: actor || ASSIGNED_TO,
    action,
    comment: comment ?? "",
    date: now(),
  });
}

// ── 配置 ──

const PORT = parseInt(process.env.TASK_ADAPTER_PORT ?? "8123", 10);
const API_TOKEN = process.env.TASK_ADAPTER_TOKEN ?? "test-token";
const ASSIGNED_TO = process.env.TASK_ADAPTER_ASSIGNED_TO ?? "数字员工";
const ATTACHMENTS_DIR = process.env.TASK_ADAPTER_ATTACHMENTS_DIR ?? "./attachments";
if (!existsSync(ATTACHMENTS_DIR)) mkdirSync(ATTACHMENTS_DIR, { recursive: true });

// ── Express ──

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// multer 存储：附件落到 ATTACHMENTS_DIR，文件名带时间戳防冲突
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, ATTACHMENTS_DIR),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
});

// Token 认证 — 仅保护 API 路由
app.use("/api/*path", (req, res, next) => {
  const token = req.headers["token"] as string | undefined;
  if (token !== API_TOKEN) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
});

// ── REST API 路由 ──

// GET /api/tasks
app.get("/api/tasks", (req, res) => {
  const assignedTo = req.query.assignedTo as string | undefined;
  const status = req.query.status as string | undefined;

  let result = [...tasks.values()];
  if (assignedTo) result = result.filter((t) => t.assignedTo === assignedTo);
  if (status) result = result.filter((t) => t.status === status);

  res.json({ page: 1, total: result.length, limit: 100, tasks: result });
});

// GET /api/tasks/:id
app.get("/api/tasks/:id", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const task = tasks.get(id);
  if (!task) { res.status(404).json({ error: "Task not found" }); return; }
  res.json(task);
});

// PUT /api/tasks/:id
app.put("/api/tasks/:id", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const task = tasks.get(id);
  if (!task) { res.status(404).json({ error: "Task not found" }); return; }

  const { status, title, desc, priority, assignedTo, account, comment } = req.body;
  if (status) task.status = status;
  if (title) task.title = title;
  if (desc) task.desc = desc;
  if (priority !== undefined) task.priority = priority;
  if (assignedTo) task.assignedTo = assignedTo;
  task.lastEditedDate = now();

  // 追加操作记录：根据变更类型选择 action 标签
  let actionLabel = "edited";
  if (status) actionLabel = "status_changed";
  else if (assignedTo) actionLabel = "assigned";
  appendAction(id, account, actionLabel, comment ?? "");

  console.log(`[api] PUT task #${id} status=${task.status} assignedTo=${task.assignedTo}`);
  res.json({ result: "success", data: task });
});

// GET /api/tasks/:id/comments
app.get("/api/tasks/:id/comments", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const list = comments.get(id) ?? [];
  res.json({ page: 1, total: list.length, limit: 100, comments: list });
});

// POST /api/tasks/:id/comments
app.post("/api/tasks/:id/comments", (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!tasks.has(id)) { res.status(404).json({ error: "Task not found" }); return; }

  const { content, account } = req.body;
  if (!content) { res.status(400).json({ error: "content required" }); return; }

  const c: Comment = {
    id: nextCommentId++,
    task: id,
    account: account ?? ASSIGNED_TO,
    content,
    date: now(),
  };

  if (!comments.has(id)) comments.set(id, []);
  comments.get(id)!.push(c);

  // 镜像一条 commented action，让 actions 成为统一时间线（供 poller 检测人类回复）
  appendAction(id, c.account, "commented", c.content);

  console.log(`[api] comment on #${id}: "${content.slice(0, 50)}${content.length > 50 ? "..." : ""}"`);
  res.json({ result: "success", data: c });
});

// POST /api/tasks/:id/files  （multipart 上传附件，Token 保护）
app.post("/api/tasks/:id/files", upload.single("file"), (req, res) => {
  const id = parseInt(req.params.id as string, 10);
  if (!tasks.has(id)) { res.status(404).json({ error: "Task not found" }); return; }
  if (!req.file) { res.status(400).json({ error: "file required" }); return; }

  const fileId = nextFileId++;
  const fileRecord: TaskFile = { id: fileId, name: req.file.originalname, url: `/api/files/${fileId}` };
  const task = tasks.get(id)!;
  task.files.push(fileRecord);
  fileMeta.set(fileId, {
    taskId: id,
    name: req.file.originalname,
    path: `${ATTACHMENTS_DIR}/${req.file.filename}`,
  });

  const account = req.body?.account as string | undefined;
  appendAction(id, account ?? "", "uploaded", `上传附件 ${req.file.originalname}`);

  console.log(`[api] uploaded file #${fileId} "${req.file.originalname}" to task #${id}`);
  res.json({ result: "success", data: fileRecord });
});

// GET /api/files/:id  （下载附件，Token 保护）
app.get("/api/files/:id", (req, res) => {
  const fileId = parseInt(req.params.id, 10);
  const meta = fileMeta.get(fileId);
  if (!meta || !existsSync(meta.path)) { res.status(404).json({ error: "File not found" }); return; }
  res.download(meta.path, meta.name);
});

// ── 内部端点（供管理页面使用，不走 token 认证） ──

// POST /internal/tasks
app.post("/internal/tasks", (req, res) => {
  const { title, desc, priority, assignedTo, status, type } = req.body;
  if (!title) { res.status(400).json({ error: "title required" }); return; }

  const task: Task = {
    id: nextTaskId++,
    title,
    status: status ?? "wait",
    assignedTo: assignedTo ?? ASSIGNED_TO,
    priority: priority ?? 3,
    desc: desc ?? "",
    estimate: 0,
    consumed: 0,
    deadline: "",
    type: type ?? "开发",
    openedDate: now(),
    lastEditedDate: now(),
    actions: [],
    files: [],
  };

  tasks.set(task.id, task);
  console.log(`[internal] created #${task.id}: "${task.title}" assignedTo=${task.assignedTo}`);
  res.json({ result: "success", data: task });
});

// DELETE /internal/tasks/:id
app.delete("/internal/tasks/:id", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const ok = tasks.delete(id);
  comments.delete(id);
  console.log(`[internal] deleted #${id}: ${ok ? "ok" : "not found"}`);
  res.json({ result: ok ? "success" : "not_found" });
});

// POST /internal/tasks/:id/reset
app.post("/internal/tasks/:id/reset", (req, res) => {
  const id = parseInt(req.params.id, 10);
  const task = tasks.get(id);
  if (!task) { res.status(404).json({ error: "Task not found" }); return; }
  task.status = "wait";
  task.lastEditedDate = now();
  comments.delete(id);
  console.log(`[internal] reset #${id} → wait`);
  res.json({ result: "success", data: task });
});

// ── 管理页面 ──

app.get("/", (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderPage());
});

// ── 启动 ──

app.listen(PORT, () => {
  console.log("=".repeat(48));
  console.log("  任务平台接入端 (Task Adapter)");
  console.log(`  管理页: http://localhost:${PORT}`);
  console.log(`  API:    http://localhost:${PORT}/api/tasks`);
  console.log(`  Token:  ${API_TOKEN}`);
  console.log(`  账号:   ${ASSIGNED_TO}`);
  console.log("=".repeat(48));
});

// ── 辅助 ──

function now(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19) + "Z";
}

// ── 管理页面 HTML ──

function renderPage(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务平台管理</title>
<style>
:root {
  --bg: #f0f2f7;
  --surface: #ffffff;
  --surface-hover: #f5f6fa;
  --border: #dce1ea;
  --border-light: #eaeef5;
  --text-primary: #111827;
  --text-secondary: #374151;
  --text-tertiary: #6b7280;
  --brand: #2563eb;
  --brand-light: #dbeafe;
  --brand-hover: #1d4ed8;
  --danger: #dc2626;
  --danger-bg: #fef2f2;
  --danger-border: #fca5a5;
  --warning: #d97706;
  --warning-bg: #fffbeb;
  --warning-border: #fcd34d;
  --success: #16a34a;
  --success-bg: #f0fdf4;
  --success-border: #86efac;
  --shadow-sm: 0 1px 3px rgba(0,0,0,.06);
  --shadow-md: 0 4px 12px rgba(0,0,0,.08);
  --shadow-lg: 0 12px 32px rgba(0,0,0,.12);
  --radius: 12px;
  --radius-sm: 8px;
  --transition: .2s ease;
  --font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, sans-serif;
}
*,*::before,*::after{margin:0;padding:0;box-sizing:border-box}
body{font-family:var(--font);background:var(--bg);color:var(--text-primary);line-height:1.6;-webkit-font-smoothing:antialiased}

/* Header */
.header{background:#111827;color:#fff;padding:14px 28px;display:flex;justify-content:space-between;align-items:center;position:sticky;top:0;z-index:100;box-shadow:0 2px 8px rgba(0,0,0,.2)}
.header h1{font-size:16px;font-weight:700;display:flex;align-items:center;gap:10px}
.header h1::before{content:"";width:10px;height:10px;border-radius:50%;background:#34d399;box-shadow:0 0 8px rgba(52,211,153,.6)}
.header .info{font-size:12px;color:#9ca3af;font-weight:400}

/* Toolbar */
.toolbar{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px}
.toolbar-left{display:flex;align-items:center;gap:16px}
.toolbar h2{font-size:18px;font-weight:700;color:var(--text-primary)}
.toolbar .total{font-size:13px;color:var(--text-tertiary);font-weight:500}

/* Container */
.container{max-width:1200px;margin:24px auto;padding:0 20px}

/* Stats */
.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-bottom:24px}
.stat{background:var(--surface);border-radius:var(--radius-sm);padding:18px 20px;text-align:center;border:1px solid var(--border-light);transition:all var(--transition)}
.stat:hover{transform:translateY(-2px);box-shadow:var(--shadow-sm)}
.stat .num{font-size:36px;font-weight:800;line-height:1}
.stat .label{font-size:12px;color:var(--text-secondary);margin-top:6px;font-weight:600}
.stat-wait .num{color:#ea580c}
.stat-doing .num{color:#2563eb}
.stat-done .num{color:#16a34a}
.stat-wait{border-top:3px solid #ea580c}
.stat-doing{border-top:3px solid #2563eb}
.stat-done{border-top:3px solid #16a34a}

/* Table Card */
.table-card{background:var(--surface);border-radius:var(--radius);border:1px solid var(--border-light);box-shadow:var(--shadow-sm);overflow:hidden}
.table-card .table-header{padding:16px 24px;border-bottom:1px solid var(--border-light);display:flex;align-items:center;justify-content:space-between}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;padding:12px 16px;font-size:12px;color:var(--text-secondary);text-transform:uppercase;letter-spacing:.5px;font-weight:700;background:#f9fafb;border-bottom:2px solid var(--border)}
td{padding:14px 16px;border-bottom:1px solid var(--border-light);vertical-align:top}
tbody tr{transition:background var(--transition)}
tbody tr:hover{background:var(--surface-hover)}
tbody tr:last-child td{border-bottom:none}

/* Badge */
.badge{display:inline-flex;align-items:center;padding:4px 12px;border-radius:20px;font-size:12px;font-weight:700;gap:6px}
.badge::before{content:"";width:7px;height:7px;border-radius:50%}
.badge-wait{background:#fff7ed;color:#9a3412}.badge-wait::before{background:#ea580c}
.badge-doing{background:#dbeafe;color:#1e40af}.badge-doing::before{background:#2563eb}
.badge-done{background:#dcfce7;color:#166534}.badge-done::before{background:#16a34a}
.badge-closed{background:#fee2e2;color:#991b1b}.badge-closed::before{background:#dc2626}
.badge-cancel{background:#f3f4f6;color:#4b5563}.badge-cancel::before{background:#6b7280}

/* Buttons */
.btn{padding:9px 18px;border:none;border-radius:var(--radius-sm);font-size:13px;font-weight:700;cursor:pointer;transition:all var(--transition);display:inline-flex;align-items:center;gap:6px}
.btn:active{transform:scale(.97)}
.btn-create{background:var(--brand);color:#fff;padding:9px 20px;font-size:13px}
.btn-create:hover{background:var(--brand-hover);box-shadow:0 4px 12px rgba(37,99,235,.35)}
.btn-primary{background:var(--brand);color:#fff}
.btn-primary:hover{background:var(--brand-hover)}
.btn-danger{background:var(--danger-bg);color:var(--danger);border:1.5px solid var(--danger-border);font-size:12px;padding:5px 12px}
.btn-danger:hover{background:#fee2e2;border-color:var(--danger);color:#b91c1c}
.btn-warning{background:var(--warning-bg);color:var(--warning);border:1.5px solid var(--warning-border);font-size:12px;padding:5px 12px}
.btn-warning:hover{background:#fef3c7;border-color:var(--warning);color:#b45309}
.btn-success{background:var(--success-bg);color:var(--success);border:1.5px solid var(--success-border);font-size:12px;padding:5px 12px}
.btn-success:hover{background:#dcfce7;border-color:var(--success);color:#15803d}
.btn-sm{padding:5px 12px;font-size:12px;border-radius:6px}

/* Task title */
.task-title{font-weight:700;color:var(--text-primary);font-size:14px}
.task-desc{color:var(--text-secondary);font-size:12px;margin-top:4px;line-height:1.5}

/* Priority */
.pri{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:22px;border-radius:5px;font-size:11px;font-weight:800;padding:0 6px}
.pri-1{background:#fee2e2;color:#b91c1c}
.pri-2{background:#fff7ed;color:#c2410c}
.pri-3{background:#e5e7eb;color:#374151}
.pri-4{background:#f3f4f6;color:#6b7280}

/* Comments */
.comments-section{margin-top:10px;padding-top:8px;border-top:1px dashed var(--border)}
.comment-item{padding:6px 0;font-size:12px;color:var(--text-secondary);border-bottom:1px solid var(--border-light)}
.comment-item:last-of-type{border-bottom:none}
.comment-item .author{font-weight:700;color:var(--text-primary)}
.comment-item .time{color:var(--text-tertiary);margin-left:8px;font-size:11px}
.comment-form{display:flex;gap:8px;margin-top:8px}
.comment-form input{flex:1;padding:7px 12px;border:1.5px solid var(--border);border-radius:var(--radius-sm);font-size:12px;font-family:var(--font);transition:all var(--transition);outline:none;color:var(--text-primary)}
.comment-form input:focus{border-color:var(--brand);box-shadow:0 0 0 3px var(--brand-light)}

/* Empty */
.empty{text-align:center;padding:60px 20px;color:var(--text-tertiary);font-size:14px}
.empty-icon{width:56px;height:56px;margin:0 auto 16px;border-radius:50%;background:#f3f4f6;border:2px dashed var(--border);display:flex;align-items:center;justify-content:center;font-size:24px;color:var(--text-tertiary)}

/* Modal */
.modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:200;display:flex;align-items:flex-start;justify-content:center;padding-top:80px;opacity:0;visibility:hidden;transition:all .25s ease}
.modal-overlay.active{opacity:1;visibility:visible}
.modal{background:var(--surface);border-radius:var(--radius);width:580px;max-width:92vw;box-shadow:var(--shadow-lg);transform:translateY(-20px);transition:transform .25s ease;overflow:hidden}
.modal-overlay.active .modal{transform:translateY(0)}
.modal-header{padding:20px 24px 0;display:flex;align-items:center;justify-content:space-between}
.modal-header h3{font-size:18px;font-weight:800;color:var(--text-primary)}
.modal-close{width:32px;height:32px;border:none;background:transparent;border-radius:8px;font-size:20px;color:var(--text-tertiary);cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all var(--transition)}
.modal-close:hover{background:#f3f4f6;color:var(--text-primary)}
.modal-body{padding:20px 24px 24px}

/* Form */
.form-row{display:flex;flex-direction:column;gap:16px}
.form-group{display:flex;flex-direction:column;gap:6px}
.form-group label{font-size:13px;color:var(--text-secondary);font-weight:700}
.form-group input,.form-group textarea,.form-group select{padding:10px 14px;border:1.5px solid var(--border);border-radius:var(--radius-sm);font-size:14px;font-family:var(--font);color:var(--text-primary);background:var(--surface);transition:all var(--transition);outline:none}
.form-group input:focus,.form-group textarea:focus,.form-group select:focus{border-color:var(--brand);box-shadow:0 0 0 3px var(--brand-light)}
.form-group input:hover,.form-group textarea:hover,.form-group select:hover{border-color:#b0b8c8}
.form-group textarea{min-height:100px;resize:vertical;font-family:'SF Mono',Menlo,Consolas,monospace;font-size:13px;line-height:1.6}
.form-row-inline{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px}

/* Scrollbar */
::-webkit-scrollbar{width:6px;height:6px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:#c5cdd8;border-radius:3px}
::-webkit-scrollbar-thumb:hover{background:#8b95a5}

/* Responsive */
@media(max-width:768px){
  .header{padding:12px 16px;flex-direction:column;gap:6px}
  .container{padding:0 12px;margin:16px auto}
  .stats{grid-template-columns:repeat(3,1fr);gap:10px}
  .stat{padding:12px}
  .stat .num{font-size:28px}
  table{font-size:12px}
  th,td{padding:10px 12px}
  .form-row-inline{grid-template-columns:1fr}
  .modal{width:96vw}
  .modal-overlay{padding-top:24px}
}
</style>
</head>
<body>

<div class="header">
  <h1>任务平台管理</h1>
  <div class="info">Token: ${API_TOKEN} &nbsp;&middot;&nbsp; 数字员工: ${ASSIGNED_TO} &nbsp;&middot;&nbsp; 端口: ${PORT}</div>
</div>

<div class="container">
  <div class="stats" id="stats">
    <div class="stat stat-wait"><div class="num" id="statWait">0</div><div class="label">待处理</div></div>
    <div class="stat stat-doing"><div class="num" id="statDoing">0</div><div class="label">进行中</div></div>
    <div class="stat stat-done"><div class="num" id="statDone">0</div><div class="label">已完成</div></div>
  </div>

  <div class="table-card">
    <div class="table-header">
      <div class="toolbar-left">
        <h2>任务列表</h2>
        <span class="total" id="taskCount">共 0 项</span>
      </div>
      <button class="btn btn-create" onclick="openModal()">+ 创建任务</button>
    </div>
    <table>
      <thead><tr><th>ID</th><th>标题</th><th>状态</th><th>类型</th><th>优先级</th><th>分配给</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody id="taskTable"></tbody>
    </table>
  </div>
</div>

<!-- 创建任务弹窗 -->
<div class="modal-overlay" id="modalOverlay" onclick="if(event.target===this)closeModal()">
  <div class="modal">
    <div class="modal-header">
      <h3>创建新任务</h3>
      <button class="modal-close" onclick="closeModal()">&times;</button>
    </div>
    <div class="modal-body">
      <form id="createForm">
        <div class="form-row">
          <div class="form-group">
            <label>任务标题</label>
            <input type="text" id="taskTitle" placeholder="请输入任务标题" required>
          </div>
          <div class="form-group">
            <label>任务描述 <span style="font-weight:400;color:var(--text-tertiary)">&#8212; 使用 @repo / @subproject 指定目标仓库</span></label>
            <textarea id="taskDesc" placeholder="@repo: test&#10;@subproject: root&#10;&#10;具体任务内容..." required></textarea>
          </div>
          <div class="form-group">
            <label>附件 <span style="font-weight:400;color:var(--text-tertiary)">&#8212; 可选，支持多文件</span></label>
            <input type="file" id="taskFiles" multiple>
          </div>
          <div class="form-row-inline">
            <div class="form-group">
              <label>优先级</label>
              <select id="taskPriority">
                <option value="1">P1 最高</option><option value="2">P2 高</option><option value="3" selected>P3 中</option><option value="4">P4 低</option>
              </select>
            </div>
            <div class="form-group">
              <label>类型</label>
              <select id="taskType">
                <option value="开发">开发</option><option value="测试">测试</option><option value="需求分析">需求分析</option><option value="">其他</option>
              </select>
            </div>
            <div class="form-group">
              <label>分配给</label>
              <select id="taskAssigned">
                <option value="${ASSIGNED_TO}">${ASSIGNED_TO}（数字员工）</option>
                <option value="人工处理">人工处理</option>
              </select>
            </div>
          </div>
          <div style="display:flex;gap:10px;justify-content:flex-end;padding-top:4px">
            <button type="button" class="btn" style="background:#f3f4f6;color:var(--text-secondary)" onclick="closeModal()">取消</button>
            <button type="submit" class="btn btn-primary" style="padding:10px 28px;font-size:14px">创建任务</button>
          </div>
        </div>
      </form>
    </div>
  </div>
</div>

<script>
const TOKEN = '${API_TOKEN}';

const DESC_TEMPLATE = '@repo: test\\n@subproject: root\\n\\n';

function openModal() {
  const desc = document.getElementById('taskDesc');
  if (!desc.value) desc.value = DESC_TEMPLATE;
  document.getElementById('modalOverlay').classList.add('active');
  document.body.style.overflow = 'hidden';
  setTimeout(() => document.getElementById('taskTitle').focus(), 200);
}

function closeModal() {
  document.getElementById('modalOverlay').classList.remove('active');
  document.body.style.overflow = '';
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });

function badgeClass(s) { return 'badge badge-' + s; }

function priLabel(p) {
  const names = {1:'最高',2:'高',3:'中',4:'低'};
  return '<span class="pri pri-'+p+'">P'+p+'</span> <span style="font-weight:600;color:var(--text-secondary)">'+names[p]+'</span>';
}

function esc(s) { const d=document.createElement('div'); d.textContent=s; return d.innerHTML; }

function formatDate(d) {
  if (!d) return '-';
  return d.replace('T',' ').slice(0,16);
}

async function loadTasks() {
  const resp = await fetch('/api/tasks', { headers: { Token: TOKEN } });
  const data = await resp.json();
  const list = data.tasks || [];

  document.getElementById('statWait').textContent = list.filter(t=>t.status==='wait').length;
  document.getElementById('statDoing').textContent = list.filter(t=>t.status==='doing').length;
  document.getElementById('statDone').textContent = list.filter(t=>t.status==='done').length;
  document.getElementById('taskCount').textContent = '共 ' + list.length + ' 项';

  const tbody = document.getElementById('taskTable');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8"><div class="empty"><div class="empty-icon">\\ud83d\\udccb</div><div style="font-weight:600;color:var(--text-secondary);margin-bottom:4px">暂无任务</div><div>点击右上角「创建任务」开始</div></div></td></tr>';
    return;
  }

  const order = { wait:0, doing:1, done:2, closed:3, cancel:4 };
  list.sort((a,b)=> (order[a.status]??9) - (order[b.status]??9) || b.id - a.id);

  tbody.innerHTML = list.map(t => {
    const acts = [];
    if (t.status !== 'wait') acts.push('<button class="btn btn-warning btn-sm" onclick="resetTask('+t.id+')">重置</button>');
    acts.push('<button class="btn btn-danger btn-sm" onclick="delTask('+t.id+')">删除</button>');

    return '<tr>' +
      '<td style="font-weight:700;color:var(--text-tertiary)">#'+t.id+'</td>' +
      '<td>' +
        '<div class="task-title">'+esc(t.title)+'</div>' +
        (t.desc?'<div class="task-desc">'+esc(t.desc).slice(0,120)+(t.desc.length>120?'...':'')+'</div>':'') +
        '<div class="comments-section" id="c-'+t.id+'"></div>' +
      '</td>' +
      '<td><span class="'+badgeClass(t.status)+'">'+t.status+'</span></td>' +
      '<td style="font-weight:600;color:var(--text-secondary)">'+(t.type||'-')+'</td>' +
      '<td>'+priLabel(t.priority)+'</td>' +
      '<td style="font-weight:600;color:var(--text-secondary)">'+esc(t.assignedTo)+'</td>' +
      '<td style="font-size:12px;color:var(--text-tertiary);white-space:nowrap">'+formatDate(t.openedDate)+'</td>' +
      '<td><div style="display:flex;gap:8px">'+acts.join('')+'</div></td>' +
    '</tr>';
  }).join('');

  list.forEach(t => loadComments(t.id));
}

async function loadComments(taskId) {
  const resp = await fetch('/api/tasks/'+taskId+'/comments', { headers: { Token: TOKEN } });
  const data = await resp.json();
  const cmts = data.comments || [];
  const el = document.getElementById('c-'+taskId);
  if (!el) return;

  let h = '';
  if (cmts.length > 0)
    h += cmts.map(c =>
      '<div class="comment-item"><span class="author">'+esc(c.account)+'</span>: '+esc(c.content)+'<span class="time">'+formatDate(c.date)+'</span></div>'
    ).join('');

  h += '<div class="comment-form">' +
    '<input id="ci-'+taskId+'" placeholder="输入评论..." onkeydown="if(event.key===\\'Enter\\')addCmt('+taskId+')">' +
    '<button class="btn btn-success btn-sm" onclick="addCmt('+taskId+')">发送</button>' +
  '</div>';
  el.innerHTML = h;
}

async function addCmt(taskId) {
  const inp = document.getElementById('ci-'+taskId);
  if (!inp || !inp.value.trim()) return;
  await fetch('/api/tasks/'+taskId+'/comments', {
    method:'POST', headers:{'Content-Type':'application/json',Token:TOKEN},
    body:JSON.stringify({content:inp.value.trim(),account:'人工处理'})
  });
  inp.value = '';
  loadComments(taskId);
}

document.getElementById('createForm').addEventListener('submit', async e => {
  e.preventDefault();
  const title = document.getElementById('taskTitle').value.trim();
  if (!title) return;
  const resp = await fetch('/internal/tasks', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({
      title,
      desc:document.getElementById('taskDesc').value.trim(),
      priority:parseInt(document.getElementById('taskPriority').value),
      type:document.getElementById('taskType').value,
      assignedTo:document.getElementById('taskAssigned').value,
      status:'wait'
    })
  });
  const data = await resp.json();
  const newId = data.data.id;

  // 上传附件（若有）
  const filesInput = document.getElementById('taskFiles');
  if (filesInput && filesInput.files && filesInput.files.length > 0) {
    for (const f of filesInput.files) {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('account', '人工处理');
      await fetch('/api/tasks/' + newId + '/files', {
        method:'POST', headers:{Token:TOKEN}, body:fd
      });
    }
    filesInput.value = '';
  }

  document.getElementById('taskTitle').value = '';
  document.getElementById('taskDesc').value = DESC_TEMPLATE;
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

loadTasks();
setInterval(loadTasks, 5000);
</script>
</body>
</html>`;
}
