# 设计：任务发布端（task-adapter）完全重写

> **日期**: 2026-06-19
> **状态**: 待用户复核
> **背景**: 调度服务端（`service/`）已移植 ai-robot 并去禅道化，能力丰富（NEEDS_HUMAN 人机交互、路由标记、角色映射、审计时间线、附件、分支结果等）。但现有 `task-adapter/src/server.ts` 是单文件内存实现，UI 仅一个平铺任务表 + 挤在列表里的评论流，**无法呈现服务端的大部分能力**。本设计完全重新设计任务发布端，使其与服务端完美配合、呈现所有服务端能力。
> **范围**: 仅 `task-adapter/`。不动 `service/`，不动 REST 契约。

---

## 0. 已锁定决策

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 架构选型 | **原地重写 + 模块化**。单进程 Express，内存存储，无构建步骤。保留"换数据源、REST 契约不变"的核心价值；UI 质量对标 `service/dashboard.ts`。 |
| D2 | REST 契约 | **字节级保持不变**。`service/src/task-platform/client.ts` 的 `mapTask` 读取的字段、5 个对外接口、internal 接口格式全部不动。所有提升都在"呈现层"和"内部存储"上做。 |
| D3 | UI 页数 | **两页**：① 任务看板 `/`（增强现有列表），② **任务详情 `/task/:id`（核心新增）**，逐项呈现服务端能力。 |
| D4 | NEEDS_HUMAN 交互呈现 | 在详情页检测 `[需要确认]` 评论 → 结构化问题卡片 + 一键"回复并指派回 AI"按钮（comment + `assignTo=AI账号`，这正是服务端 poller 的 resume 触发条件）。 |
| D5 | 结果呈现 | 在详情页解析 AI 评论前缀：`[AI 已完成]`（分支/地址/摘要/耗时）、`[执行失败]`、`[执行超时]` → 结构化结果卡。 |
| D6 | 账号模型 | 可配置账号列表 `TASK_ADAPTER_ACCOUNTS`，区分"AI 账号"（`TASK_ADAPTER_ASSIGNED_TO`）与"人类账号"。指派下拉、时间线高亮、needs_human 转交目标都来自此。 |
| D7 | 路由标记呈现 | 详情页解析 `desc` 中的 `@repo`/`@subproject`/`@call` → 高亮成 chip，并标注其对服务端 routing 的作用。 |
| D8 | 角色映射呈现 | 详情页根据 `type` + 映射（`ROLE_MAPPING_CONFIG` 同款默认）展示"任务类型 → 角色"标签，说明它驱动服务端的人设选择。 |
| D9 | 代码风格 | 对标 `service/dashboard.ts`：服务端渲染 HTML（模板字符串）、原生 fetch、CSS 变量主题、深色/浅色、无前端框架。保持与现有代码一致的注释密度与命名。 |

---

## 1. 服务端能力 → 任务发布端呈现 映射表

这是整个重写的"需求追踪矩阵"。每一项服务端能力，都必须在任务发布端有对应的呈现/操作。

| 服务端能力（来源文件） | 发布端呈现位置 | 呈现方式 |
|---|---|---|
| 任务状态机 `wait/doing/done/closed/cancel`（`client.ts TaskStatus`） | 看板 + 详情 | 状态徽章（彩色 dot+文字），过滤栏，统计卡 |
| `needs_human` 态（`worker.ts handleResult`、`poller.ts pollWaitingTasks`） | 看板 + 详情 | 推断态徽章（doing + 有未恢复的 `[需要确认]` 评论 + 非AI指派），独立统计，详情页结构化问题卡 |
| NEEDS_HUMAN 提问内容（`needs-human.ts formatHumanComment` → `[需要确认]`） | 详情 | 解析评论文本为编号问题 + 选项，渲染成问答卡 |
| resume 触发：指派回 AI（`poller.ts checkWaitingTask`） | 详情 | "回复并指派回 AI"按钮 = 评论 + `PUT assignedTo=AI账号` |
| 路由标记 `@repo/@subproject/@call`（`routing.ts parseXxxFromDesc`） | 详情 | 解析 `desc` 高亮成 chip，标注作用 |
| 角色映射 `type→role`（`role.ts parseTaskType`） | 详情 | 展示"类型→角色"标签 + 说明驱动人设 |
| 附件上传/下载（`worker.ts downloadAttachments`、`client.ts downloadFile`） | 看板(创建时上传) + 详情 | 附件卡：列表（名称+下载链接）+ 上传（多文件） |
| `actions` 审计时间线（`client.ts ActionRecord`、`server.ts appendAction`） | 详情 | 时间线：actor/action/comment/date，区分 AI/人类、高亮人工回复 |
| done 结果 `[AI 已完成] ｜ 分支：... ｜ 地址：... ｜ 摘要：... ｜ 耗时：...`（`worker.ts`） | 详情 | 解析成结果卡：分支（可点击地址）、摘要、耗时徽章 |
| failed/timeout `[执行失败]`/`[执行超时]`（`worker.ts`） | 详情 | 错误结果卡（红/橙），展示错误消息 |
| 优先级 `priority 1-4`（`PlatformTask`） | 看板 + 详情 | 优先级徽章（P1~P4） |
| 指派语义 `assignedTo`（`client.ts`） | 看板 + 详情 | 指派人列/徽章，指派下拉（来源账号列表） |
| `desc` 任务描述（`prompt.ts stripHtml`） | 详情 | 描述卡（保留换行，纯文本，不渲染 HTML） |
| `estimate/consumed/deadline`（`PlatformTask`） | 详情 | 时间/工时卡（有值才显示） |
| 5 个 REST 契约接口（`client.ts`） | — | 字节级保留（见 §3） |

---

## 2. 模块化文件结构

现状：`task-adapter/src/server.ts` 单文件 738 行（数据 + 路由 + HTML 全混）。重写后拆分为：

```
task-adapter/src/
  server.ts          # 入口：Express 装配 + 启动（~40 行）
  config.ts          # 环境变量配置：端口/Token/数字员工账号/账号列表（~40 行）
  store.ts           # 内存存储 + CRUD（tasks/comments/fileMeta + appendAction）（~180 行）
                      #   ↑ 这是唯一"可替换的数据源"边界：替换此文件即对接 Jira/GitHub Issues
  types.ts           # 共享类型：Task/Comment/ActionRecord/TaskFile（~40 行）
  routes/
    api.ts           # REST API（token 保护）：GET/PUT tasks、comments、files —— 字节级兼容（~150 行）
    internal.ts      # 管理端点（无 token）：创建/删除/重置/账号列表（~80 行）
  ui/
    index.ts         # 页面装配：渲染看板页/详情页 HTML（~30 行）
    board.ts         # 看板页：HTML 模板 + 客户端 JS（~400 行）
    detail.ts        # 任务详情页：HTML 模板 + 客户端 JS（核心新增，~500 行）
    shared.ts        # 共享：CSS 变量主题 + 公共组件函数（badge/pri/esc/format）（~200 行）
```

**边界原则**（来自 brainstorming 的"为隔离与清晰而设计"）：
- `store.ts` 是唯一的数据源边界——文件顶部注释明确"替换本文件 = 对接自有任务系统"。
- `routes/api.ts` 的每个路由签名与 body/response 字段，逐字对齐现有 `server.ts` 的 `/api/*`，保证 `client.ts` 无感知。
- `ui/*` 只读 `store`/调 `/api`、`/internal`，不直接持有数据。

---

## 3. REST 契约（字节级保留）

以下接口的 **method、path、query、body 字段、response 结构** 全部与现有 `server.ts` 一致。`service/src/task-platform/client.ts` 零改动。

| 接口 | 方法 | 保护 | 现有行为（重写后保持） |
|---|---|---|---|
| `/api/tasks` | GET | Token | query `assignedTo`、`status` 过滤；返回 `{page,total,limit,tasks}` |
| `/api/tasks/:id` | GET | Token | 返回完整 Task（含 actions/files） |
| `/api/tasks/:id` | PUT | Token | body `{status,title,desc,priority,assignedTo,account,comment}`；按变更类型 appendAction（status_changed/assigned/edited）；返回 `{result,data}` |
| `/api/tasks/:id/comments` | GET | Token | 返回 `{page,total,limit,comments}` |
| `/api/tasks/:id/comments` | POST | Token | body `{content,account}`；appendAction(`commented`)；返回 `{result,data}` |
| `/api/tasks/:id/files` | POST | Token | multipart `file` + `account`；appendAction(`uploaded`)；返回 `{result,data:{id,name,url}}` |
| `/api/files/:id` | GET | Token | `res.download` |
| `/internal/tasks` | POST | 无 | body `{title,desc,priority,assignedTo,status,type}` 创建 |
| `/internal/tasks/:id` | DELETE | 无 | 删除 task + comments |
| `/internal/tasks/:id/reset` | POST | 无 | status→wait，清评论 |
| `/internal/accounts` | GET | 无 | **新增**：返回账号列表 `{ai, humans:[]}`，供 UI 指派下拉 |

**Token 认证中间件**：保持 `app.use("/api/*path", ...)` 校验 `headers["token"]`。

**唯一新增**：`GET /internal/accounts`——纯 UI 辅助，不进入服务端契约，不影响 `client.ts`。

---

## 4. 配置（`config.ts`）

环境变量驱动（对标 `service/config.ts` 风格）：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `TASK_ADAPTER_PORT` | `8123` | 端口 |
| `TASK_ADAPTER_TOKEN` | `test-token` | API Token（须与 `service` 的 `TASK_PLATFORM_TOKEN` 一致） |
| `TASK_ADAPTER_ASSIGNED_TO` | `数字员工` | AI 账号（须与 `service` 的 `TASK_PLATFORM_ASSIGNED_TO` 一致；是 resume 触发目标） |
| `TASK_ADAPTER_ACCOUNTS` | `数字员工,人工处理` | 全部账号（逗号分隔或 JSON 数组）；用于指派下拉、时间线高亮、needs_human 转交目标 |
| `TASK_ADAPTER_ATTACHMENTS_DIR` | `./attachments` | 附件目录 |
| `TASK_ADAPTER_ROLE_MAPPING` | `{"开发":"dev","测试":"qa","需求分析":"pm"}` | 角色映射（仅 UI 展示用，默认值与 `service` 的 `ROLE_MAPPING_CONFIG` 一致） |

---

## 5. 数据模型（`types.ts` + `store.ts`）

类型与现有 `server.ts` 的 `Task/Comment/ActionRecord/TaskFile` 完全一致（`client.ts` 依赖这些字段形状）。`store.ts` 用 `Map` 内存存储 + 自增 ID，与现有实现等价，仅拆出独立文件。

`appendAction(taskId, actor, action, comment)` 逻辑保留：评论/指派/状态变更/上传都镜像一条到 `actions`，使其成为统一时间线（服务端 poller 从此处取人类回复）。

---

## 6. UI 设计

### 6.1 视觉与主题（`ui/shared.ts`）

对标 `service/dashboard.ts` 的 CSS 变量体系：
- 深色/浅色主题切换（`data-theme` + localStorage，与 dashboard 一致）
- 状态色：wait=橙、doing=蓝、done=绿、closed=红、cancel=灰、needs_human=紫
- 优先级色：P1 红、P2 橙、P3 灰、P4 浅灰
- 卡片、徽章、按钮、表格样式与 dashboard 同源
- 共享组件函数：`badge(status)`、`priBadge(p)`、`esc(s)`、`formatDate(d)`、`formatDuration(ms)`

### 6.2 页面 A：任务看板 `/`（`ui/board.ts`）

**增强现有列表**，从"平铺表"升级为：

- **过滤栏**：状态多选（含 needs_human 推断态）、指派人、关键词搜索、视图切换（表格/看板）
- **统计卡**：待处理/进行中/已完成/等待人工/已关闭
- **表格视图**：ID、标题(描述预览)、状态徽章、类型→角色、优先级、指派人、创建时间、**详情**按钮（跳 `/task/:id`）
- **看板视图**：按状态分列的泳道卡片（对标 dashboard kanban）
- **创建任务弹窗**（增强）：标题、描述（带 `@repo`/`@subproject`/`@call` 提示与模板）、附件多选、优先级、类型、指派给（来源账号列表）
- 60s 自动刷新（保留现有行为）

### 6.3 页面 B：任务详情 `/task/:id`（`ui/detail.ts`，核心新增）

逐项呈现服务端能力，自上而下：

1. **头部卡**：标题、状态徽章、`#ID`、优先级、类型→角色标签、指派人、创建/最后编辑时间、操作按钮（重置/删除）
2. **描述卡**：任务描述纯文本（保留换行）。解析 `@repo`/`@subproject`/`@call` → 高亮成 chip，并在 chip 旁标注作用（"指定目标仓库""指定子项目""任务级指派人覆盖"）
3. **NEEDS_HUMAN 卡**（条件渲染：检测到 `[需要确认]` 评论）：
   - 解析评论文本为编号问题 + 选项（复用 `needs-human.ts` 的解析规则：`数字序号.` 为问题、`-` 开头为选项）
   - 每个问题一个问答块
   - **一键操作区**：回复输入框 + "回复并指派回 AI"按钮（= POST comment + PUT `assignedTo=AI账号`，模拟人工"指派+留言"，触发服务端 resume）
4. **结果卡**（条件渲染）：
   - `[AI 已完成]`：绿色卡，分支名 + 可点击的 Web 地址（地址来自评论中的"地址："字段）+ 摘要 + 耗时徽章
   - `[执行失败]`：红色卡，错误消息
   - `[执行超时]`：橙色卡，超时信息
5. **附件卡**：附件列表（名称 + 下载链接 `/api/files/:id`）+ 上传区（多文件，multipart POST）
6. **操作时间线卡**（`actions`）：按时间倒序，每条 `actor / action 标签(commented/assigned/status_changed/uploaded/edited) / comment / date`。区分 AI 账号与人类账号（头像/颜色），高亮人类回复
7. **评论框**：评论输入 + 指派下拉（评论后可选指派）

**详情页轮询**：10s 刷新（任务执行中状态会变化）。

---

## 7. 客户端 JS 行为

- 看板页：fetch `/api/tasks`（带 Token header）→ 渲染；创建走 `/internal/tasks` + `/api/tasks/:id/files`
- 详情页：fetch `/api/tasks/:id`（含 actions/files）+ `/api/tasks/:id/comments` → 渲染所有卡；操作走 `/api/tasks/:id`(PUT)、`/comments`(POST)、`/files`(POST)
- 所有 fetch 注入 `headers: { Token: TOKEN }`（TOKEN 由服务端注入到页面脚本，与现有做法一致）
- 主题切换、刷新指示器与 dashboard 行为一致

---

## 8. 错误处理与边界

- 路由参数解析失败（非数字 id）→ 400
- task/comment 不存在 → 404 `{error}`
- 缺必填字段（title/content/file）→ 400
- Token 不匹配 → 401
- 附件上传 multer 错误 → 400
- 详情页 fetch 失败 → 页面内 error 卡（不白屏）

---

## 9. 不做的事（YAGNI）

- 不引入前端框架 / 构建工具（保持单进程、`npx tsx src/server.ts` 即跑）
- 不做持久化存储（保持内存存储的"参考实现"定位；持久化是对接自有系统时由替换 `store.ts` 实现）
- 不引入用户认证/登录（保持现有 Token 模型；管理端 `/internal` 不加 token，与现有一致）
- 不做实时推送（保持轮询；服务端 dashboard 也是轮询）
- 不改 `service/` 任何文件

---

## 10. 验收标准

1. `service` 端零改动，`service/src/task-platform/client.ts` 的 `mapTask` 能正常读取新 task-adapter 的所有字段
2. 5 个 REST 契约接口的请求/响应结构与现有 `server.ts` 逐字段一致（用 `client.ts` 的调用方式验证）
3. 看板页：列表/过滤/统计/创建/重置/删除全部可用
4. 详情页：§1 映射表的每一项服务端能力都有对应呈现
5. NEEDS_HUMAN 流程可走通：AI 提问（评论 `[需要确认]`）→ 详情页结构化展示 → "回复并指派回 AI" → 服务端 poller 检测到 `assignedTo=AI` 触发 resume
6. 附件上传/下载可用
7. 深色/浅色主题切换可用
8. `npx tsx src/server.ts` 可直接启动，无构建步骤

---

## 11. 文档

更新 `docs/使用文档.md` 的 task-adapter 章节：
- 任务平台接入端配置（含新增 `TASK_ADAPTER_ACCOUNTS`、`TASK_ADAPTER_ROLE_MAPPING`）
- 两页 UI 说明（看板 + 详情）
- NEEDS_HUMAN 人机交互操作步骤（在详情页回复并指派回 AI）
- "对接自有任务系统"章节更新为指向 `store.ts` 替换
