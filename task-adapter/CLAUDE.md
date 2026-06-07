# task-adapter — Claude Code 开发上下文

## 项目定位

任务平台接入端，是 service 端与任务来源之间的桥梁。service 端通过轮询统一 REST API 获取任务，不关心任务数据的实际来源。

支持两种使用方式：

1. **直接使用** — 作为轻量级任务发布平台，通过内置管理页面创建、管理任务（内存存储，适合开发测试）
2. **改造接入** — 修改 `src/server.ts` 中的数据源逻辑，对接你自己的任务系统（Jira、GitHub Issues、飞书项目、禅道等），只要对外暴露相同的 REST API 即可，service 端无需任何改动

技术实现：单文件 Express 服务，内存存储，重启数据丢失。

## 技术栈

- 运行时: Node.js 24, TypeScript 5.x, ESM
- HTTP: Express 5

## 项目结构

- `src/server.ts` — 全部代码（API + 管理页面 + 内部端点）

## 端口和 Token

- 端口: 8123（可通过 TASK_ADAPTER_PORT 修改）
- Token: test-token（可通过 TASK_ADAPTER_TOKEN 修改）
- 管理页面: http://localhost:8123
- API: http://localhost:8123/api/tasks

## 对外 REST API（service 端依赖这些接口）

service 端通过 TaskClient 轮询以下接口获取和更新任务：

- `GET /api/tasks?assignedTo=xx&status=xx` — 列出任务（需要 Token 头）
- `GET /api/tasks/:id` — 任务详情
- `PUT /api/tasks/:id` — 更新任务（状态、指派等）
- `GET /api/tasks/:id/comments` — 获取评论列表
- `POST /api/tasks/:id/comments` — 添加评论

接入自有任务系统时，只需确保上述 5 个接口的请求/响应格式保持一致。

## 内部端点（管理页面用）

- `POST /internal/tasks` — 创建任务
- `DELETE /internal/tasks/:id` — 删除任务
- `POST /internal/tasks/:id/reset` — 重置为 wait

## 开发命令

- `npx tsx src/server.ts` — 开发运行
- `npx tsc --noEmit` — 类型检查
- `npx tsc` — 编译到 dist/

## 相关文档

- `../docs/数字员工技术方案.md` — 技术方案全文
- `../readme.md` — 项目说明

## 开发规则

每次改动后，必须在项目根目录 `../LOG.md` 中追加一条日志，记录：
- 改了什么（一句话）
- 为什么这样改（决策/原因）
- 踩坑记录（如有）：现象 → 根因 → 解法
