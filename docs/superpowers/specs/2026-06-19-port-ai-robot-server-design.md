# 设计：移植 ai-robot 数字员工特性到本项目（去禅道化）

> **日期**: 2026-06-19
> **状态**: 待用户复核
> **背景**: 本项目 `service/` 基础来自 `/Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee`，但原项目深度融合禅道（`ZentaoClient` 散布于 worker/poller/state-machine/attachments）。本项目追求任务平台可迁移性与可接入性，已做了一层 REST 抽象。ai-robot 近期新增大量特性，需要把这些特性整体采用进来，同时去禅道化，并同步扩展 `task-adapter` 端。

---

## 0. 已锁定决策

| # | 决策点 | 结论 |
|---|---|---|
| D1 | Server 端处理方式 | **整体采用 ai-robot 的 `src` 结构，做去禅道化** —— 用一个保持相同公开方法签名的 REST `TaskClient` 替换 `ZentaoClient`，让 worker/poller/state-machine/attachments 的调用点几乎不动。 |
| D2 | task-adapter 角色 | **模仿禅道的数据形状**（`status` 字段、`actions` 审计日志、`files` 附件列表、指派语义），作为本项目的任务平台。 |
| D3 | NEEDS_HUMAN 恢复检测模型 | **指派回 AI 触发**（模仿禅道）。恢复的唯一触发条件是"人类把任务指派回 AI 账号"（`assignedTo ∈ AI 账号集合`），回复内容从 `task.actions` 审计日志（带 `actor/action/comment/date`）中、等待标记创建之后、非机器人账号的记录里取。 |
| D4 | 客户端契约对齐方式 | **保留 `ZentaoClient` 的公开方法签名**（`getTasks/getTask/updateTaskStatusPrefix/editTaskName/addComment/assignTo/downloadFile/ping`），仅替换传输层（session/MD5/cookie → Token）。 |
| D5 | 唯一被剔除的禅道主义 | `[zz-ai:status]` 任务名前缀状态编码 → 改用真实 REST `status` 字段。`updateTaskStatusPrefix(id, currentName, status)` 变成忽略 `currentName`、直接 `PUT {status}` 的薄封装。 |
| D6 | `transition()` 签名 | **保留 ai-robot 的 5 参形式** `transition(client, taskId, currentName, from, to)`，`currentName` 被忽略。理由：最小化对整体采用的 poller 代码的改动，遵守"整体采用"。已知小瑕疵，未来可平滑收敛为 4 参。 |
| D7 | 不移植项 | 禅道 session 鉴权/cookie jar/HTML 清洗/名字前缀技巧、数字前缀角色分类法（`personas/config.ts`）、禅道显示专用的 `｜` 折行评论格式、`pi-web`/`manager`/`chat-upload` 子系统、`ITaskSource` 可插拔接口（YAGNI，延后）。 |

---

## 1. 去禅道化 `TaskClient` 契约（基石）

文件位置：`service/src/zentao/client.ts` → `service/src/task-platform/client.ts`。
该文件保持与 `ZentaoClient` **相同的导出**，但传输改为 REST + Token，使整体采用的 worker/poller/state-machine/attachments 调用点几乎逐字不变。

### 1.1 类型

- `ZentaoTask` → **`PlatformTask`**，保留全部字段：`id, title, status, assignedTo, priority, desc, files?, type?, estimate?, consumed?, deadline?, actions?`。
- `TaskStatus = "wait" | "doing" | "done" | "closed" | "cancel"` —— 保留。
- `ActionRecord`（`actor, action, comment, date`）—— 原样保留。
- 状态前缀工具函数（`parseStatusFromName / stripStatusPrefix / withStatusPrefix / STATUS_PREFIX_RE`）—— 原样保留。它们只操作字符串；对干净 REST 标题，`parseStatusFromName` 无前缀返回 `"wait"`，行为正确。保留是为了不改动采用了这些函数的调用点。

### 1.2 方法表（与 `ZentaoClient` 一一对应）

| 方法 | 对 task-adapter REST 的实现 |
|---|---|
| `getTasks(status)` | `GET /api/tasks?assignedTo=…&status=…`，`mapTask` 映射 |
| `getTask(taskId)` | `GET /api/tasks/:id`，`mapTask` 映射 |
| `updateTaskStatusPrefix(id, currentName, status)` | **忽略 `currentName`**，`PUT /api/tasks/:id {status}` |
| `editTaskName(id, name)` | `PUT /api/tasks/:id {title: name}`（为调用点兼容保留） |
| `addComment(id, comment)` | `POST /api/tasks/:id/comments {content}` |
| `assignTo(id, assignee)` | `PUT /api/tasks/:id {assignedTo}` |
| `downloadFile(url, destPath)` | `GET url`（带 Token 头）→ 写入 `destPath`，返回 `Content-Disposition` 中的文件名 |
| `ping()` | 调 `getTasks("wait")`，成功返回 true |

### 1.3 构造与传输

- 构造函数读 `config.taskPlatformBaseUrl / taskPlatformToken / taskPlatformAssignedTo`（取代 `zentaoBaseUrl/Account/Password/AssignedTo`）。
- `request(method, path, body?)`：`fetch(${baseUrl}/api${path})` + `Token` 头 + 30s 超时，与本项目现有 `TaskClient` 完全一致。

### 1.4 剔除（禅道专用）

- `getSessionId` / MD5 `login` / cookie jar / `zentaosid` URL 参数 / `000401` 重登重放循环。
- `cleanHtml`（task-adapter 直接返回纯文本描述）。
- `mapPriority` 禅道优先级映射（"高/中/低" → 1/2/3）—— 改为直接信任 REST 返回的 `priority` 数值。**注意**：`mapTask` 中对 `priority` 的处理要改为 `raw.priority ?? 3`。

### 1.5 保留

- `parseContentDisposition`（通用 `Content-Disposition` 文件名解析，对任意平台下载附件都有用）。
- `mapTask` 的结构（字段装配），仅替换上述字段来源。

---

## 2. task-adapter 扩展（模仿禅道形状）

现状：`task-adapter/src/server.ts` 已有 5 个 REST 端点 + Web 管理页面 + 内存存储。本次在不破坏现有结构的前提下扩展。

### 2.1 数据模型增量

内存 `Task` 增加字段：

```ts
interface ActionRecord { actor: string; action: string; comment: string; date: string; }

interface Task {
  // ...现有字段保留
  status: "wait" | "doing" | "done" | "closed" | "cancel"; // 已支持
  actions: ActionRecord[];   // 新增：审计/操作时间线
  files: { id: number; name: string; url: string }[];       // 新增：附件列表
}
```

`Comment` 结构不变；评论同时**镜像写入一条 `action` 记录**，让 `actions` 成为统一时间线（评论 + 指派 + 状态变更）。

### 2.2 端点变更/新增

| 端点 | 变更 |
|---|---|
| `PUT /api/tasks/:id` | 已支持 `status/title/desc/priority/assignedTo`。**新增**：每次变更追加一条 `action` 记录。`actor` 解析规则：请求体带 `account` 字段则用它（人类操作，Web UI 会传 `"人工处理"`），否则默认 `ASSIGNED_TO`（数字员工自己发起的操作，如 worker 的 `assignTo`/`updateTaskStatusPrefix` 调用）。`action` 如 `"edited"/"assigned"/"status_changed"`，`comment` 取请求体 `comment` 字段或空。默认 `ASSIGNED_TO` 即 AI 账号，正好对应恢复过滤里的"机器人账号集合"。 |
| `POST /api/tasks/:id/comments` | 已存在。**新增**：同时追加一条 `action`（`action:"commented"`，`comment`=内容）。 |
| `POST /api/tasks/:id/files` | **新增**：multipart 上传，存到本地附件目录，返回 `{id, name, url}`，并追加一条 `action`（`action:"uploaded"`）。 |
| `GET /api/files/:id` | **新增**：下载附件，Token 保护，返回文件流 + `Content-Disposition`。`downloadFile` 客户端的 URL 指向这里。 |
| `GET /api/tasks/:id` | 响应体**新增** `actions` 与 `files` 字段。 |

### 2.3 NEEDS_HUMAN 流程（task-adapter 端，纯涌现，无特殊代码）

1. worker 在 NEEDS_HUMAN 时调 `assignTo(taskId, reviewerAccount)` → 任务离开 AI 账号。
2. 人类（Web UI 的"分配给"下拉或 API）把 `assignedTo` 改回 AI 账号 + 留言 → `PUT` 追加 `assigned` action，评论追加 `commented` action。
3. poller 检测 `assignedTo ∈ AI 账号集合` 且存在等待标记之后的非机器人 action → 触发恢复。

Web UI 的"分配给"下拉已支持指派到 AI 账号，正好就是指派回 AI 触发器。

### 2.4 task-adapter 配置（env）

- 现有 `TASK_ADAPTER_PORT / TASK_ADAPTER_TOKEN / TASK_ADAPTER_ASSIGNED_TO` 保留。
- **新增** `TASK_ADAPTER_ATTACHMENTS_DIR`（默认 `./attachments`）。

---

## 3. service/src 逐文件改动

### 3.1 整体采用（平台中立或仅经保留的客户端表面触达）

| 文件 | 处理 |
|---|---|
| `worktree-pool.ts` | **整体采用 ai-robot 版**：确定性分支 `task-{role}-{id padded 5}`、`git ls-remote` 远程分支复用、`acquire` 9 小时硬超时、`acquire(opts?: {resumeBranch?})`、导出 `taskBranch()`。**移除** `lock()`（NEEDS_HUMAN 改为 force-push + release）。 |
| `state-store.ts` | **采用**：新增 `markTaskFinalized(taskId)`（终态幂等锁，SET NX 无 TTL）、`claimTask(taskId, ttlSec=30)`（TTL 可配）、`WaitingContext` 新增 `branch: string` 字段。 |
| `logger.ts` | **采用**：按天轮转 `{prefix}-{YYYY-MM-DD}.log`、本地时区时间戳、`initLogger(dir?, level?, prefix?)` 3 参。 |
| `attachments.ts` | **新增文件**，采用 ai-robot 版。唯一平台触达是 `client.downloadFile(url, dest)`，由我们的 `TaskClient` 提供。含 `.git/info/exclude` 注入、去重命名、原子 temp→final rename、单文件失败非致命。 |
| `prompt.ts` | **采用**：新增 `buildAttachmentBlock`，`buildInitialPrompt(task, rolePrompt?, attachments?)` 3 参。 |
| `index.ts` | **采用**：3 参 `initLogger`、`config.queueName`；`ZentaoClient` → `TaskClient`。 |
| `db.ts` | 不变（两端已一致）。 |

### 3.2 采用并融合（取两端之长）

| 文件 | 处理 |
|---|---|
| `agent-protocol/types.ts` | **采用** ai-robot 的 `AgentResult.sessionId?` 字段。**保留**本项目独有的 `IAgentAdapter.detectNeedsHuman(raw)` 与 `getPersonaFileName()` 抽象（ai-robot 丢了这两个好抽象，本项目更优）。 |
| `agent-protocol/adapters/claude.adapter.ts` | **采用** ai-robot 的 DRY 检测（复用 `needs-human.ts` 的 `parseHumanRequest`，在 `parseOutput` 内、仅 `exitCode===0` 时检测）。**但**通过本项目现有的 `detectNeedsHuman()` 方法委托（best of both），消除本项目重复的正则。保留延迟 `promptFile`（worker 按 agent 实际 cwd 决定）。 |
| `worker.ts` | **整体采用 ai-robot 版**：附件下载流程、`@call`/`assignedToOverride`、`assignWithFallback`/`retryAssignTo`、`getBranchWebUrl`、`markTaskFinalized` 终态幂等、`monitorAgent(child, adapter, cwdDir)` 写 `agent-output.log`、`config.queueName`、重构的 `worker.on("failed")` 终态处理。**保留本项目独有的实时 NEEDS_HUMAN 流式检测**（ai-robot 丢了，是回归），但叠加 ai-robot 的 force-push WIP 分支 + `pool.release` + `WaitingContext.branch`。 |
| `poller.ts` | **采用 ai-robot 版**：扫描 wait+doing、同步外部终态、`@call` 解析、基于 `actions`/`assignedTo` 的指派回 AI 恢复检测。所有 `config.zentao*` 引用改 `config.taskPlatform*`，`this.zentao` 改 `this.taskClient`。 |
| `state-machine.ts` | **采用** ai-robot 的更丰富转移（`doing→[done,closed,cancel]`、`done→closed`）。保留 5 参 `transition(client, taskId, currentName, from, to)`，`currentName` 被忽略（见 D6）。 |
| `routing.ts` | **采用 ai-robot 版**：全角字符兼容、`parseCallFromDesc`、JSON 解析错误抛出（而非吞掉）、更精确的报错。 |
| `config.ts` | **合并**：保留 `taskPlatformBaseUrl/Token/AssignedTo/Reviewer`；**新增** `queueName`（env `QUEUE_NAME`，默认 `dev-tasks`）、`taskPlatformAssignee`（env `TASK_PLATFORM_ASSIGNEE`，失败/needs-human 兜底指派人，等价 ai-robot 的 `zentaoAssignee`）。**剔除**所有 `zentao*` 字段。 |

### 3.3 保留本项目（不采用 ai-robot 的禅道专用逻辑）

| 文件 | 处理 |
|---|---|
| `role.ts` | **保留本项目**的泛化 map 查表（`mapping[taskType] ?? defaultRole`）。**不移植** ai-robot 的数字前缀分类法（`personas/config.ts` 的 1xx→pm/2xx→dev/3xx→qa，编码禅道 type 分类）。 |
| `needs-human.ts` | **保留本项目**的多行 markdown `formatHumanComment`。**不移植** ai-robot 的 `｜` 折行（禅道不渲染换行的显示 workaround）。 |
| `personas/` | 保留 `dev.md/qa.md/pm.md`。**不新增** ai-robot 的 `personas/config.ts`。 |

---

## 4. 非目标（Out of Scope）

- ai-robot 的 `pi-web` / `manager` / `chat-upload` 子系统（与任务可迁移性无关的另一子系统）。
- 禅道 session 鉴权、cookie jar、HTML 清洗、`[zz-ai:status]` 名字前缀技巧。
- 数字前缀角色分类法。
- 可插拔 `ITaskSource` 接口（Approach C，延后；未来可加，不破坏 REST 客户端）。

---

## 5. 验证计划

1. **类型校验**：`cd service && npx tsc --noEmit` 与 `cd task-adapter && npx tsc --noEmit` 均通过。
2. **task-adapter 启动**：`npx tsx src/server.ts` 启动，Web UI 加载，可创建带附件的任务。
3. **端到端正常流程**：创建任务 → poller 抢占 → worker 在 worktree 执行 → 完成 → 评论发布 + 分支推送 + 指派给 reviewer。
4. **NEEDS_HUMAN 流程**：agent 输出 `<<NEEDS_HUMAN>>` → worker force-push WIP + release 槽位 + 指派给 reviewer → 人类指派回 AI + 评论 → poller 检测 → 在**同一分支**恢复执行。

---

## 6. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 整体采用 worker.ts 体量大，移植易引入 bug | 采用后立即 `tsc --noEmit` + 手工跑一遍端到端；NEEDS_HUMAN 路径单独验证 |
| `transition()` 5 参 `currentName` 被忽略是已知瑕疵 | 文档记录；后续可平滑收敛为 4 参；当前不影响功能 |
| task-adapter 内存存储重启丢数据 | 现状即如此，非本次目标范围；后续可加持久化（MVP 2） |
| 附件存本地磁盘，task-adapter 多实例需共享存储 | MVP 范围单实例；多实例在 MVP 2 处理 |

---

## 7. 变更文件清单

**service/src（整体采用或融合）：**
- 新增：`attachments.ts`
- 采用 ai-robot 版：`worktree-pool.ts`、`state-store.ts`、`logger.ts`、`prompt.ts`、`index.ts`、`poller.ts`、`worker.ts`、`state-machine.ts`、`routing.ts`
- 融合：`agent-protocol/types.ts`、`agent-protocol/adapters/claude.adapter.ts`、`config.ts`
- 新增（替换 zentao）：`task-platform/client.ts`（去禅道化 REST 客户端）
- 删除：`zentao/` 目录（本项目当前无此目录，是 ai-robot 的；移植时不再引入）
- 不变：`db.ts`、`role.ts`、`needs-human.ts`、`personas/`

**task-adapter/src：**
- 扩展：`server.ts`（`actions` 审计日志、`files` 字段、附件上传/下载端点、PUT/POST 追加 action）

**配置：**
- `service/.env` 模板更新（新增 `QUEUE_NAME`、`TASK_PLATFORM_ASSIGNEE`；`zentao*` 相关不引入）
- `task-adapter/.env` 模板更新（新增 `TASK_ADAPTER_ATTACHMENTS_DIR`）
