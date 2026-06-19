<div align="center">

# Digital Employee（数字员工）

**AI 驱动的自主工作系统 —— 分配任务，自动产出代码。**

</div>

---

## 概述

数字员工是一套自动化的任务执行系统，将任务管理平台与 AI 编码智能体（如 Claude Code）连接起来。系统定期从任务平台拉取待办任务，通过 BullMQ 消息队列调度，在隔离的 git worktree 中启动 AI 智能体执行编码工作，完成后自动推送代码分支并指派人类审查者。

**核心理念：** 一个服务实例 = 一个数字员工。给它分配任务，它会自主完成编码、提交代码、发起审查，全程无需人工介入——直到代码审查环节。

```
 任务平台 ──▶ 轮询器 ──▶ BullMQ 队列 ──▶ Worker ──▶ 启动 AI 智能体
                                                      │
                                                git worktree（隔离环境）
                                                      │
                                            提交 → 推送 → 指派审查者
```

---

## 核心特性

### 自主任务执行

系统自动拉取任务、启动 AI 智能体、编写代码、推送分支，全程无人干预。支持 30 分钟任务超时 + 90 秒心跳检测，异常任务自动回收。

### 多角色并行

通过任务类型字段自动映射到不同角色（开发者 dev / 测试 qa / 产品 pm），每个角色拥有独立人设文件（`personas/dev.md`、`qa.md`、`pm.md`），不同角色的人设和权限完全独立。所有角色共享同一个 BullMQ 队列，通过优先级（priority）控制调度顺序，Worker 根据角色动态选择对应配置。

```
任务平台任务 (type=bug)  ──▶ 角色映射 ──▶ dev 角色人设 ──▶ 开发任务执行
任务平台任务 (type=test) ──▶ 角色映射 ──▶ qa  角色人设 ──▶ 测试任务执行
任务平台任务 (type=spec) ──▶ 角色映射 ──▶ pm  角色人设 ──▶ 需求文档编写
```

### Git Worktree 池化隔离

每个任务在独立的 git worktree 槽位中执行，多个任务可安全并行，互不干扰。系统启动时预建 N 个 worktree 槽位（N = 最大并发数），任务执行时从池中获取空闲槽位，执行完毕归还，不再每次创建/销毁 worktree。

**槽位状态机：**

```
                     获取槽位                 任务执行
  ┌──── 空闲 ──────────────▶ 使用中 ─────────────┬──────▶ 完成/失败
  │    ▲                                         │              │
  │    │                            需要人工输入   │              │
  │    │              (commit+push 半成品后)      │              │
  │    │                                         ▼              │
  │    └──── 归还 ◄─────── 等待人工回复            归还槽位      │
  │                          │                                   ▼
  │              人类指派回 AI│                              空闲
  │                          ▼
  │                       恢复执行（重新获取槽位，checkout 回任务分支）
```

| 操作 | 行为 | 触发时机 |
|------|------|---------|
| 获取（acquire） | 同步最新代码、硬重置工作区、创建/复用任务分支 | Worker 取到新任务 |
| 归还（release） | 硬重置工作区、切回主分支、删除本地分支 | 任务完成或失败 |
| NEEDS_HUMAN | commit+push 半成品到任务分支后归还槽位，释放池容量 | 智能体发起 NEEDS_HUMAN |
| 恢复（resume） | 重新获取槽位、checkout 回任务分支、写入含历史对话的新提示词 | poller 检测到人类指派回 AI |

> **NEEDS_HUMAN 不锁槽位**：半成品代码靠远端任务分支保存（多轮对话共用同一条 `task-{role}-{taskId}` 分支），等待人工回复时槽位立即归还，避免占住池容量。

**池化设计优势：**

| 维度 | 每次创建/删除 | 池化复用 |
|------|-------------|---------|
| 任务启动开销 | 1-3 秒（创建 worktree） | ~0.5 秒（仅分支切换 + 清理） |
| 磁盘占用 | 不确定，可能残留膨胀 | 固定 N × 仓库大小，可预测 |
| 需人工输入时 | worktree 被删除，改动丢失 | 半成品 commit+push 到任务分支，恢复时 checkout 回来继续 |
| 并发控制 | 无硬限制 | 池大小决定并发上限 |
| 磁盘清理 | 需要独立清理脚本 | 归还时自动处理 |

### 人机协作协议

当 AI 智能体遇到无法自主解决的问题时，通过结构化的 `<<NEEDS_HUMAN>>...<<END>>` 协议暂停执行。系统自动把任务转交给人类账号（`TASK_PLATFORM_ASSIGNEE`），在任务详情页结构化展示问题；人工在详情页"回复并指派回 AI"后，poller 检测到指派回 AI 账号即自动恢复执行。

### 可插拔任务源

内置轻量级任务管理平台（含看板 + 任务详情 Web 页面），开箱即用。也可改造 `task-adapter`（只需替换 `store.ts` 数据源）对接自有任务系统（Jira、GitHub Issues、飞书项目、禅道等），调度服务端无需任何改动。

### 可插拔 AI 智能体

通过 `IAgentAdapter` 接口抽象 AI 引擎，当前实现 Claude Code 适配器。添加新智能体只需实现接口并注册，上层调度逻辑完全不变。

### 实时运营面板

内置 Web 运营面板，展示各数字员工实时执行状态、历史完成统计、队列概览，无需额外部署监控设施。

### 任务历史持久化

基于 SQLite 的任务执行记录永久存储（Redis 作为 7 天短期缓存加速查询），服务重启数据不丢失。

---

## 系统架构

```
┌──────────────────────────────────────────────────────────────┐
│  task-adapter（任务平台接入端）                                 │
│  ┌─────────────────┐    ┌──────────────────┐                │
│  │  内置管理页面     │ 或 │  对接外部系统      │                │
│  │ (Web UI + 内存)  │    │ (Jira/GitHub/…)  │                │
│  └────────┬────────┘    └────────┬─────────┘                │
│           └──────────┬───────────┘                           │
│              统一 REST API（5 个接口）                         │
└──────────────────────┬──────────────────────────────────────┘
                       │ 定时轮询
┌───────────────────────▼──────────────────────────────────────┐
│  service（Node.js 单进程调度服务）                              │
│                                                              │
│  轮询器 ──▶ BullMQ 队列 ──▶ Worker 池（并发数=N）             │
│       │                              │                       │
│  任务类型→角色映射              智能体协议层                     │
│                                 (IAgentAdapter)              │
│                                       │                      │
│                            ┌──────────┴──────────┐           │
│                            │  Claude Code CLI     │           │
│                            │  （无头 -p 模式）     │           │
│                            └──────────┬──────────┘           │
│                            Worktree 池 (wt-0 … wt-N)         │
│                                       │                      │
│          ┌────────────────────────────┼──────────────────┐   │
│          │ Redis                      │ SQLite            │   │
│          │（队列 + 去重锁 +           │（任务历史，        │   │
│          │  短期缓存）                │  永久存储）        │   │
│          └────────────────────────────┴──────────────────┘   │
│                                                              │
│  运营面板（Express）── http://localhost:3001/panel            │
└──────────────────────────────────────────────────────────────┘
```

---

## 技术栈

| 层级 | 技术选型 |
|------|---------|
| 运行时 | Node.js 24、TypeScript 5.x、ESM |
| 消息队列 | BullMQ + Redis |
| HTTP 服务 | Express 5（运营面板 + 任务接入端） |
| AI 引擎 | Claude Code CLI（`-p` 无头模式） |
| 存储 | Redis（队列 + 缓存）+ SQLite（任务历史） |
| 进程守护 | systemd |

---

## 项目结构

```
digital-employee/
├── service/                    # 调度服务（核心）
│   ├── src/
│   │   ├── index.ts            # 入口
│   │   ├── config.ts           # 环境变量驱动配置
│   │   ├── poller.ts           # 任务平台轮询 + 原子抢占
│   │   ├── worker.ts           # Worker 调度 + 超时/心跳
│   │   ├── dashboard.ts        # 实时运营面板
│   │   ├── worktree-pool.ts    # Git Worktree 池（获取/释放/锁定/恢复）
│   │   ├── state-machine.ts    # 任务状态机（等待 → 执行中 → 完成）
│   │   ├── needs-human.ts      # NEEDS_HUMAN 协议解析
│   │   ├── prompt.ts           # Prompt 构造（首次 + 恢复）
│   │   ├── role.ts             # 角色映射（任务类型 → 人设）
│   │   ├── routing.ts          # 多仓库路由
│   │   ├── db.ts               # SQLite 任务历史存储
│   │   ├── state-store.ts      # Redis 状态持久化
│   │   ├── logger.ts           # 日志（标准输出 + 文件）
│   │   ├── task-platform/
│   │   │   └── client.ts       # 任务平台 REST API 封装
│   │   └── agent-protocol/     # 可插拔智能体接口
│   │       ├── types.ts        # IAgentAdapter 接口定义
│   │       ├── registry.ts     # 智能体注册表
│   │       └── adapters/
│   │           └── claude.adapter.ts
│   ├── config/repos.jsonc      # 仓库路由表
│   ├── personas/               # 角色人设（dev.md、qa.md、pm.md）
│   └── package.json
│
├── task-adapter/               # 任务平台接入端（管理页面 + REST API）
│   ├── src/
│   │   ├── server.ts           # Express 入口（装配路由 + 页面）
│   │   ├── config.ts           # 环境变量配置（端口/Token/账号列表）
│   │   ├── store.ts            # 内存存储（唯一可替换的数据源边界）
│   │   ├── types.ts            # 共享类型（Task/Comment/ActionRecord）
│   │   ├── routes/
│   │   │   ├── api.ts          # REST API（Token 保护，字节级契约）
│   │   │   └── internal.ts     # 管理端点（创建/删除/重置/账号）
│   │   └── ui/
│   │       ├── shared.ts       # CSS 主题 + 公共组件函数
│   │       ├── board.ts        # 任务看板页（列表/过滤/统计/创建）
│   │       └── detail.ts       # 任务详情页（NEEDS_HUMAN/结果/附件/时间线）
│   └── package.json
│
└── docs/                       # 项目文档
    └── 数字员工技术方案.md        # 完整技术方案
```

---

## 快速开始

> 详细配置和部署说明请参阅 **[使用文档](docs/使用文档.md)**


### 环境要求

- Node.js 24+
- Redis（本地运行或远程可访问）
- Claude Code CLI 已安装并完成认证

### 1. 启动任务平台接入端

```bash
cd task-adapter
npm install
npx tsx src/server.ts
# 看板页面: http://localhost:8123
# 任务详情: http://localhost:8123/task/:id
# REST API: http://localhost:8123/api/tasks
# 认证令牌: test-token
```

### 2. 配置调度服务

`service/.env` 关键配置（完整说明见使用文档）：

```env
# 任务平台（须与 task-adapter 的 TASK_ADAPTER_* 一致）
TASK_PLATFORM_BASE_URL=http://localhost:8123
TASK_PLATFORM_TOKEN=test-token
TASK_PLATFORM_ASSIGNED_TO=数字员工
# NEEDS_HUMAN 转交目标 + 完成后审查者（未配置会导致 needs_human 死循环）
TASK_PLATFORM_ASSIGNEE=人工处理
TASK_PLATFORM_REVIEWER=人工处理

# Redis
REDIS_HOST=127.0.0.1
REDIS_PORT=6379

# 调度
MAX_CONCURRENCY=2
```

### 3. 启动调度服务

```bash
cd service
npm install
./start.sh dev          # 开发模式（tsx 直接跑源码）
# 运营面板: http://localhost:3001/panel
# 日志文件: logs/digital-employee.log
```

### 4. 创建任务

打开 http://localhost:8123 看板页面，创建任务（描述中用 `@repo: <repoId>` 指定目标仓库），分配给数字员工。系统会自动拉取并执行。执行中可在 http://localhost:3001/panel 查看实时状态，任务详情页查看 NEEDS_HUMAN 提问、执行结果、分支地址等。

---

## 任务生命周期

```
等待 ──▶ 执行中 ──▶ 完成
             │
             ├── 超时 / 失败 → 自动重试（最多 3 次）
             └── NEEDS_HUMAN → 等待人类回复 → 自动恢复执行
```

1. **轮询器**按可配置的间隔扫描任务平台
2. 通过 Redis `SET NX` **原子抢占**，防止同一任务被重复处理
3. **BullMQ 队列**入队，Worker 取出执行
4. **Worker** 获取一个 worktree 槽位，启动 AI 智能体
5. AI 智能体在隔离的 git worktree 中执行任务
6. 完成后：`git commit` → `git push` → 指派审查者 → 在任务中添加评论
7. 遇到 `NEEDS_HUMAN` 时：智能体发布结构化问题 → commit+push 半成品到任务分支 → 转交给人类账号 → 人工在详情页"回复并指派回 AI" → poller 检测到指派回 AI 后自动恢复

---

## 对接自有任务系统

`task-adapter` 将调度服务与具体任务来源解耦。要对接 Jira、GitHub Issues、飞书项目、禅道等自有系统，只需：

1. 替换 `task-adapter/src/store.ts`（数据源边界）：保持导出的函数签名不变，把内部 Map 换成对自有系统的 API 调用
2. `routes/`、`ui/`、`service` 端均无需改动
3. 确保以下 5 个 REST 接口的请求/响应格式保持一致

| 接口 | 方法 | 用途 |
|------|------|------|
| `/api/tasks` | GET | 获取任务列表 |
| `/api/tasks/:id` | GET | 获取任务详情 |
| `/api/tasks/:id` | PUT | 更新任务 |
| `/api/tasks/:id/comments` | GET | 获取评论列表 |
| `/api/tasks/:id/comments` | POST | 添加评论 |

调度服务端**无需任何改动**。

---

## 扩展新的 AI 智能体

系统通过可插拔的智能体协议（`IAgentAdapter`）抽象 AI 引擎。添加新智能体的步骤：

1. 在 `service/src/agent-protocol/adapters/` 下实现 `IAgentAdapter` 接口
2. 在智能体注册表中注册
3. 配置角色与智能体的映射关系

```typescript
// src/agent-protocol/types.ts
interface IAgentAdapter {
  name: string;
  spawn(task: TaskContext, worktree: string): ChildProcess;
  parseResult(stdout: string): AgentResult;
}
```

---

## 开发路线

| 阶段 | 范围 | 状态 |
|------|------|------|
| MVP 1 | 核心调度 + Claude Code + 单实例部署 + Worktree 池化 + 多角色映射 | 开发中 |
| MVP 2 | 多实例部署、记忆系统、智能体增强工具（OpenSpec、Superpowers、Code Graph） | 规划中 |
| MVP 3 | Prometheus + Grafana 监控告警体系 | 规划中 |

---
## 演示

![演示01](./docs/img/01.png)

![演示02](./docs/img/02.png)


## 许可证

MIT
