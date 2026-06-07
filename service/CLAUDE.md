# digital-employee — Claude Code 开发上下文

## 项目定位

Node.js + TypeScript 调度服务，systemd 守护，单进程。
通过轮询 task-adapter 的统一 REST API 获取任务，不绑定任何特定任务平台。
BullMQ 队列 → spawn Claude Code 子进程 → 结果写回任务平台。

task-adapter 可以直接作为轻量级任务发布平台使用，也可以改造代码对接自有任务系统（Jira、GitHub Issues 等），service 端无需任何改动。

Node.js + TypeScript 调度服务，systemd 守护，单进程。
轮询任务平台 → BullMQ 队列 → spawn Claude Code 子进程 → 结果写回任务平台。

## 技术栈

- 运行时: Node.js 24, TypeScript 5.x, ESM (type: "module")
- 队列: BullMQ + Redis
- HTTP: Express 5（仅面板）
- AI 引擎: Claude Code CLI `-p` headless 模式
- 进程管理: systemd

## 项目结构

- `src/index.ts` — 入口
- `src/config.ts` — 环境变量
- `src/poller.ts` — 轮询器
- `src/worker.ts` — Worker 核心
- `src/state-store.ts` — Redis 操作
- `src/dashboard.ts` — 运营面板
- `src/state-machine.ts` — 状态机
- `src/needs-human.ts` — NEEDS_HUMAN 协议
- `src/prompt.ts` — Prompt 构造
- `src/task-platform/client.ts` — 任务平台 API 封装
- `src/agent-protocol/` — 多 Agent 协议层

## 关键约定

- 任务状态只有三态: wait → doing → done
- 不使用 paused 状态，waitingForHuman 用 Redis 标记
- BullMQ jobId 格式: "调度-{taskId}-v{version}"
- 每个任务独立 git worktree，用完销毁
- 30min 超时 + 90s 心跳
- Claude Code 不加 --allowedTools（MVP1 给完整权限）
- 面板端口 3000，数据来自 Redis

## 开发命令

- `source .env && npx tsx src/index.ts` — 开发运行
- `npx tsc --noEmit` — 类型检查
- `npx tsc` — 编译到 dist/
- 任务平台接入端: `cd ../task-adapter && npx tsx src/server.ts`

## 扩展点

- 新增 Agent: 实现 IAgentAdapter → 注册到 registry
- 新增角色: 创建对应 BullMQ 队列 + Worker
- 新增业务线: 读取 config/business.ts 配置

## 相关文档

- `../docs/DEVELOPMENT.md` — 完整开发指南
- `../docs/数字员工技术方案.md` — 技术方案全文
- `../docs/mvp1-implementation-plan.md` — MVP1 实现计划
- `../LOG.md` — 开发日志

## 开发规则

每次改动后，必须在项目根目录 `../LOG.md` 中追加一条日志，记录：
- 改了什么（一句话）
- 为什么这样改（决策/原因）
- 踩坑记录（如有）：现象 → 根因 → 解法
