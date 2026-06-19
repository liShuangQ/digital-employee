# Port ai-robot 数字员工 特性到本项目（去禅道化）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 ai-robot 的 `digital-employee/src` 整体采用为本项目的 `service/src`，用保持签名一致的 REST `TaskClient` 替换 `ZentaoClient` 实现去禅道化，并扩展 `task-adapter/src/server.ts` 模仿禅道的数据形状（`actions` 审计日志 + `files` 附件 + 指派语义），最终通过 `tsc --noEmit`。

**Architecture:** 单文件替换策略 —— 新写一个与 `ZentaoClient` 公开方法签名一一对应的 REST `TaskClient`（仅传输层从 session/MD5/cookie 换为 Token），使 worker/poller/state-machine/attachments 的调用点几乎逐字不变。task-adapter 扩展数据模型（`actions`/`files`）与端点（附件上传/下载、PUT/POST 追加 action），让 NEEDS_HUMAN 恢复走"指派回 AI 触发"模型。

**Tech Stack:** Node.js 24, TypeScript 5.x ESM, BullMQ + Redis, Express 5, better-sqlite3, Claude Code CLI。

**设计文档:** `docs/superpowers/specs/2026-06-19-port-ai-robot-server-design.md`

**源参考目录:** `/Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src`（下文记作 `AIROBOT_SRC`）
**目标目录:** `/Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src`（下文记作 `SVC_SRC`）

---

## 执行顺序总览

本计划分两个阶段，按依赖顺序排列：

- **阶段 A（service 端去禅道化）**：Task 1–9。先写去禅道化客户端，再用它替换各文件对 `ZentaoClient` 的依赖。
- **阶段 B（task-adapter 扩展）**：Task 10–13。扩展 task-adapter 提供 service 端所需的 `actions`/`files`/附件语义。
- **阶段 C（验证）**：Task 14。两端 `tsc --noEmit`。

每个 Task 末尾都有 commit 步骤。Task 间的依赖：Task 2 依赖 Task 1；Task 3–9 依赖 Task 1（客户端）；Task 4（config）被多数 task 引用。建议按编号顺序执行。

---

## Task 1: 新建去禅道化 REST TaskClient

**Files:**
- Create: `service/src/task-platform/client.ts`（覆盖现有同名文件）

本任务把 ai-robot 的 `ZentaoClient` 重写为 REST 版本，**保持所有公开导出名与方法签名不变**（仅类名 `ZentaoClient` → `TaskClient`、类型 `ZentaoTask` → `PlatformTask`），传输层换成 Token + REST。这是整个去禅道化的基石。

- [ ] **Step 1: 写入去禅道化 TaskClient**

用以下完整内容**覆盖** `service/src/task-platform/client.ts`：

```ts
/**
 * 任务平台 REST API 客户端 —— 去禅道化版本
 *
 * 设计原则：公开方法签名与原 ZentaoClient 一一对应，使 worker/poller/state-machine/attachments
 * 的调用点逐字不变。唯一差异：
 *  - 传输层：session/MD5/cookie → Token + REST
 *  - updateTaskStatusPrefix(id, currentName, status)：忽略 currentName，直接 PUT status
 *    （禅道靠 [zz-ai:status] 任务名前缀编码状态；REST 平台有真实 status 字段）
 *  - 优先级：直接信任 REST 返回的 priority 数值（禅道需要"高/中/低"映射）
 *
 * 状态前缀工具函数（parseStatusFromName 等）保留：对干净 REST 标题，parseStatusFromName
 * 无前缀返回 "wait"，行为正确；保留是为了不改动采用这些函数的调用点。
 */

import { writeFileSync } from "fs";
import type { AppConfig } from "../config.js";

// ── 类型 ──

export type TaskStatus = "wait" | "doing" | "done" | "closed" | "cancel";

export interface PlatformTask {
    id: number;
    title: string;
    status: TaskStatus;
    assignedTo: string;
    priority: number;
    desc: string;
    files?: string[];
    type?: string;
    estimate?: number;
    consumed?: number;
    deadline?: string;
    actions?: ActionRecord[];
}

/** 任务详情中的操作记录（审计日志，模仿禅道 actions） */
export interface ActionRecord {
    actor: string;
    action: string;
    comment: string;
    date: string;
}

function requireEnv(name: string): string {
    const value = process.env[name];
    if (!value) {
        throw new Error(`Missing required environment variable: ${name}`);
    }
    return value;
}

// ── 状态前缀工具函数（保留，调用点兼容） ──

const STATUS_PREFIX_RE = /^\[zz-ai:(\w+)\]\s*/;

/** 从任务名解析系统状态，无前缀返回 wait */
export function parseStatusFromName(name: string): TaskStatus {
    const match = name.match(STATUS_PREFIX_RE);
    if (!match) return "wait";
    const s = match[1];
    return ["wait", "doing", "done", "closed", "cancel"].includes(s)
        ? (s as TaskStatus)
        : "wait";
}

/** 去掉任务名开头的 [zz-ai:xxx] 前缀 */
export function stripStatusPrefix(name: string): string {
    return name.replace(STATUS_PREFIX_RE, "");
}

/** 替换任务名前缀为新的状态 */
export function withStatusPrefix(name: string, status: string): string {
    return `[zz-ai:${status}] ${stripStatusPrefix(name)}`;
}

// ── Content-Disposition 文件名解析（通用，非禅道专用） ──

/** 从 Content-Disposition 头解析文件名，取不到返回空串 */
function parseContentDisposition(header: string): string {
    if (!header) return "";
    // 优先 RFC 5987: filename*=UTF-8''xxx
    const star = header.match(/filename\*=UTF-8''([^;]+)/i);
    if (star?.[1]) {
        try {
            return decodeURIComponent(star[1].trim());
        } catch {
            return star[1].trim();
        }
    }
    // 普通: filename="xxx" 或 filename=xxx
    const plain = header.match(/filename="?([^";]+)"?/i);
    const raw = plain?.[1]?.trim() ?? "";
    if (!raw) return "";
    return raw;
}

// ── 客户端 ──

export class TaskClient {
    private baseUrl: string;
    private token: string;
    private assignedTo: string;

    constructor(config: AppConfig) {
        this.baseUrl = config.taskPlatformBaseUrl.replace(/\/+$/, "");
        this.token = config.taskPlatformToken;
        this.assignedTo = config.taskPlatformAssignedTo;
    }

    // ── 请求基础设施 ──

    /**
     * 通用请求：Token 认证，JSON body，30s 超时
     */
    private async request<T>(
        method: string,
        path: string,
        body?: unknown,
    ): Promise<T> {
        const url = `${this.baseUrl}/api${path}`;
        const headers: Record<string, string> = {
            "Token": this.token,
            "Content-Type": "application/json",
        };
        const options: RequestInit = {
            method,
            headers,
            signal: AbortSignal.timeout(30_000),
        };
        if (body !== undefined) {
            options.body = JSON.stringify(body);
        }

        const resp = await fetch(url, options);
        if (!resp.ok) {
            const text = await resp.text().catch(() => "");
            throw new Error(
                `TaskPlatform API ${method} ${path} failed: ${resp.status} ${resp.statusText} ${text}`,
            );
        }
        return resp.json() as Promise<T>;
    }

    // ── 数据映射 ──

    private mapTask(raw: any): PlatformTask {
        const name: string = raw.name ?? raw.title ?? "";
        return {
            id: parseInt(raw.id, 10),
            title: raw.title ?? stripStatusPrefix(name),
            status: raw.status ?? parseStatusFromName(name),
            assignedTo: raw.assignedTo ?? "",
            priority: raw.priority ?? 3,
            desc: raw.desc ?? "",
            files: Array.isArray(raw.files) ? raw.files : [],
            type: raw.type,
            estimate: raw.estimate,
            consumed: raw.consumed,
            deadline: raw.deadline ?? undefined,
            actions: raw.actions,
        };
    }

    // ── 公开接口（签名与 ZentaoClient 一一对应） ──

    /** 按状态查询任务列表 */
    async getTasks(status: string): Promise<PlatformTask[]> {
        const params = new URLSearchParams({
            assignedTo: requireEnv("TASK_PLATFORM_ASSIGNED_TO"),
            status,
        });
        const resp = await this.request<any>("GET", `/tasks?${params.toString()}`);
        const list = resp?.tasks ?? resp?.data?.data;
        if (!Array.isArray(list)) return [];
        return list.map((raw: any) => this.mapTask(raw));
    }

    /** 获取任务详情 */
    async getTask(taskId: number): Promise<PlatformTask> {
        const resp = await this.request<any>("GET", `/tasks/${taskId}`);
        const raw = resp?.data ?? resp;
        if (!raw) throw new Error(`TaskPlatform: task ${taskId} not found`);
        return this.mapTask(raw);
    }

    /**
     * 更新任务状态。
     * 签名保留 ZentaoClient 的 5 参形式，但 currentName 被忽略（REST 有真实 status 字段）。
     */
    async updateTaskStatusPrefix(
        taskId: number,
        _currentName: string,
        newStatus: TaskStatus,
    ): Promise<void> {
        await this.request("PUT", `/tasks/${taskId}`, { status: newStatus });
    }

    /** 编辑任务名称（title）。为调用点兼容保留。 */
    async editTaskName(taskId: number, name: string): Promise<void> {
        await this.request("PUT", `/tasks/${taskId}`, { title: name });
    }

    /** 添加备注/评论 */
    async addComment(taskId: number, comment: string): Promise<void> {
        await this.request("POST", `/tasks/${taskId}/comments`, { content: comment });
    }

    /** 指派任务给指定账号 */
    async assignTo(taskId: number, assignedTo: string): Promise<void> {
        await this.request("PUT", `/tasks/${taskId}`, { assignedTo });
    }

    /**
     * 下载附件到指定路径。
     * @returns Content-Disposition 中的文件名，取不到返回空串
     */
    async downloadFile(rawUrl: string, destPath: string): Promise<string> {
        const resp = await fetch(rawUrl, {
            method: "GET",
            headers: { "Token": this.token },
            signal: AbortSignal.timeout(30_000),
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => "");
            throw new Error(`TaskPlatform: downloadFile HTTP ${resp.status}: ${text.slice(0, 200)}`);
        }
        const buf = Buffer.from(await resp.arrayBuffer());
        writeFileSync(destPath, buf);
        return parseContentDisposition(resp.headers.get("content-disposition") ?? "");
    }

    /** 测试连通性 */
    async ping(): Promise<boolean> {
        try {
            await this.getTasks("wait");
            return true;
        } catch {
            return false;
        }
    }
}
```

- [ ] **Step 2: 验证文件可被 import（暂不 tsc，因引用方尚未更新）**

Run: `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service && node --input-type=module -e "import('./src/task-platform/client.ts').then(()=>console.log('ok')).catch(e=>console.error('import-only check:', e.message))" 2>&1 | head -5` （tsx 才能处理 .ts；这里仅确认文件无语法错误）

实际上更可靠的语法检查：Run `cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service && npx tsc --noEmit src/task-platform/client.ts 2>&1 | head -20`。此时预期会有错误（因其余文件仍引用旧 client），只确认 client.ts 本身无语法错误（关注报错不涉及 client.ts 内部语法）。

- [ ] **Step 3: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/task-platform/client.ts
git commit -m "feat(service): 新建去禅道化 REST TaskClient 替换 ZentaoClient 契约"
```

---

## Task 2: 新增 attachments.ts（附件下载编排）

**Files:**
- Create: `service/src/attachments.ts`

整体采用 ai-robot 版，仅把 `ZentaoClient` 类型引用改为 `TaskClient`。

- [ ] **Step 1: 写入 attachments.ts**

创建 `service/src/attachments.ts`：

```ts
/**
 * 附件下载编排 —— 遍历 PlatformTask.files，下载到 worktree 的 .ai-attachments/
 *
 * 由 Worker 在 executeTask 阶段调用（此时已 acquire worktree 且 TaskClient 可用）。
 * 单个附件失败不阻断，降级继续；通过 .git/info/exclude 本地排除避免污染任务分支。
 */

import { mkdirSync, existsSync, readFileSync, appendFileSync, renameSync, unlinkSync } from "fs";
import { execFileSync } from "child_process";
import path from "path";
import type { TaskClient } from "./task-platform/client.js";
import { warn } from "./logger.js";

export interface AttachmentResult {
  ok: boolean;
  /** 相对 workDir 的路径，如 ".ai-attachments/需求文档.pdf"；失败时为空串 */
  path: string;
  /** 文件名 */
  name: string;
  /** 失败原因（ok=false 时有值） */
  error?: string;
}

const ATTACH_DIR_NAME = ".ai-attachments";
const EXCLUDE_LINE = `${ATTACH_DIR_NAME}/`;

/** 支持从 URL 后缀推断的扩展名 */
const KNOWN_EXTS = [".pdf", ".docx", ".doc", ".txt", ".md", ".xlsx", ".xls", ".pptx", ".ppt", ".csv", ".rtf"];

/** 从 URL 路径推断扩展名，无法推断返回 ".bin" */
function inferExtFromUrl(url: string): string {
  const pathname = url.split("?")[0];
  const lower = pathname.toLowerCase();
  for (const ext of KNOWN_EXTS) {
    if (lower.endsWith(ext)) return ext;
  }
  return ".bin";
}

/**
 * 确保 .git/info/exclude 包含 .ai-attachments/（本地排除，不污染目标仓库 .gitignore）
 *
 * 关键：worktree 下 `${workDir}/.git` 是一个 gitfile（非目录），且 git 实际读取的
 * info/exclude 位于公共 gitdir（所有 worktree 共享）。用 `git rev-parse --git-path info/exclude`
 * 解析出正确路径。`.ai-attachments/` 模式对所有任务相同，共享是幂等的，安全。
 *
 * 失败只 warn，不抛错（最坏情况是附件被 commit，但不阻断任务）。
 */
function ensureLocalExclude(workDir: string, taskId: number): void {
  let excludePath = "";
  try {
    excludePath = execFileSync("git", ["-C", workDir, "rev-parse", "--git-path", "info/exclude"], {
      encoding: "utf-8",
    }).trim();
    excludePath = path.resolve(workDir, excludePath);

    let content = "";
    if (existsSync(excludePath)) {
      content = readFileSync(excludePath, "utf-8");
    }
    if (!content.includes(EXCLUDE_LINE)) {
      appendFileSync(excludePath, `\n# digital-employee 附件目录\n${EXCLUDE_LINE}\n`);
    }
  } catch (err) {
    warn("attachments", `写入 .git/info/exclude 失败，附件可能被提交`, {
      taskId, excludePath: excludePath ?? "(unresolved)",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 下载任务附件到 worktree/.ai-attachments/
 *
 * @param files 附件 URL 数组
 * @param workDir worktree 根目录
 * @param taskId 任务 id（日志用）
 * @param client TaskClient 实例
 * @returns 每个附件的下载结果
 */
export async function downloadAttachments(
  files: string[],
  workDir: string,
  taskId: number,
  client: TaskClient,
): Promise<AttachmentResult[]> {
  if (files.length === 0) return [];

  const attachDir = path.join(workDir, ATTACH_DIR_NAME);
  mkdirSync(attachDir, { recursive: true });
  ensureLocalExclude(workDir, taskId);

  const results: AttachmentResult[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < files.length; i++) {
    const url = files[i];
    const tmpPath = path.join(attachDir, `attachment-${i}.tmp`);
    try {
      const cdName = await client.downloadFile(url, tmpPath);
      let finalName: string;
      if (cdName) {
        finalName = path.basename(cdName);
      } else {
        finalName = `attachment-${i}${inferExtFromUrl(url)}`;
      }
      if (usedNames.has(finalName)) {
        const dot = finalName.lastIndexOf(".");
        const stem = dot > 0 ? finalName.slice(0, dot) : finalName;
        const ext = dot > 0 ? finalName.slice(dot) : "";
        let n = 1;
        while (usedNames.has(`${stem}-${n}${ext}`)) n++;
        finalName = `${stem}-${n}${ext}`;
      }
      usedNames.add(finalName);
      const finalPath = path.join(attachDir, finalName);
      renameSync(tmpPath, finalPath);
      results.push({ ok: true, path: `${ATTACH_DIR_NAME}/${finalName}`, name: finalName });
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch { /* ignore */ }
      const name = `attachment-${i}${inferExtFromUrl(url)}`;
      results.push({ ok: false, path: "", name, error: err instanceof Error ? err.message : String(err) });
      warn("attachments", `附件下载失败，跳过`, {
        taskId, index: i, name, url,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}
```

- [ ] **Step 2: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/attachments.ts
git commit -m "feat(service): 新增 attachments.ts 附件下载编排（去禅道化，改用 TaskClient）"
```

---

## Task 3: 更新 config.ts（新增 queueName + taskPlatformAssignee）

**Files:**
- Modify: `service/src/config.ts`

在现有配置上新增 `queueName`（多实例队列名）和 `taskPlatformAssignee`（失败/needs-human 兜底指派人），其余 taskPlatform* 字段保留。

- [ ] **Step 1: 在 AppConfig 接口新增两个字段**

在 `service/src/config.ts` 中，找到接口定义里的 `taskPlatformReviewer: string;` 这一行，在其后追加两个字段：

```ts
  // 任务平台
  taskPlatformBaseUrl: string;
  taskPlatformToken: string;
  taskPlatformAssignedTo: string;
  taskPlatformReviewer: string;
  /** 失败/needs-human 时兜底指派的账号（对应 ai-robot 的 zentaoAssignee） */
  taskPlatformAssignee: string;

  // BullMQ 队列名（多实例可自定义，默认 "dev-tasks"）
  queueName: string;
```

- [ ] **Step 2: 在 getConfig() 返回对象中新增对应赋值**

找到 `taskPlatformReviewer: optionalEnv("TASK_PLATFORM_REVIEWER", ""),` 这一行，在其后追加：

```ts
    taskPlatformReviewer: optionalEnv("TASK_PLATFORM_REVIEWER", ""),
    taskPlatformAssignee: optionalEnv("TASK_PLATFORM_ASSIGNEE", ""),

    businessId: optionalEnv("BUSINESS_ID", "数字人"),

    // BullMQ 队列名：多实例共享同一 Redis DB 时需各配不同的队列名避免任务串扰
    queueName: optionalEnv("QUEUE_NAME", "dev-tasks"),
```

注意：上面把原本紧接 `taskPlatformReviewer` 的 `businessId` 块拆开插入 `taskPlatformAssignee`，并把 `queueName` 放到 `businessId` 之后（删除原 `businessId` 那行的位置，重新组织为上面三段）。实际操作时：保留 `taskPlatformReviewer` 行 → 新增 `taskPlatformAssignee` 行 → 原有 `businessId` 行 → 新增 `queueName` 行。

- [ ] **Step 3: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/config.ts
git commit -m "feat(service): config 新增 queueName 与 taskPlatformAssignee 字段"
```

---

## Task 4: 整体采用 worktree-pool.ts

**Files:**
- Modify: `service/src/worktree-pool.ts`（整体替换）

采用 ai-robot 版（确定性分支 + 远程复用 + acquire 超时 + `{resumeBranch}` opts + 导出 `taskBranch` + 移除 `lock`）。

- [ ] **Step 1: 整体替换 worktree-pool.ts**

用 ai-robot 的 `worktree-pool.ts` 完整内容**覆盖** `service/src/worktree-pool.ts`。文件内容即为 `AIROBOT_SRC/worktree-pool.ts`（367 行，无需任何改动——它不引用 zentao）。

由于该文件不依赖 zentao，直接复制：

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/worktree-pool.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/worktree-pool.ts
```

- [ ] **Step 2: 确认无 lock() 残留引用**

Run（确认当前项目没有别处调用 `pool.lock`）：

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service
grep -rn "\.lock(" src/ || echo "no lock() calls found (expected)"
```

Expected: `no lock() calls found (expected)`。当前 worker.ts 用 `pool.lock`，但会在 Task 8 整体替换 worker.ts，故此刻可能有命中——记录下来，Task 8 处理。

- [ ] **Step 3: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/worktree-pool.ts
git commit -m "refactor(service): worktree-pool 采用确定性分支+远程复用+acquire超时，移除 lock"
```

---

## Task 5: 整体采用 state-store.ts、logger.ts、state-machine.ts、routing.ts

**Files:**
- Modify: `service/src/state-store.ts`（替换）
- Modify: `service/src/logger.ts`（替换）
- Modify: `service/src/state-machine.ts`（替换并去禅道化 import）
- Modify: `service/src/routing.ts`（替换）

这四个文件平台中立或仅经 client 类型触达，批量采用。

- [ ] **Step 1: 替换 state-store.ts**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/state-store.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/state-store.ts
```

该文件新增 `markTaskFinalized`、`claimTask(ttlSec)` 可配 TTL、`WaitingContext.branch` 字段，无 zentao 依赖。

- [ ] **Step 2: 替换 logger.ts**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/logger.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/logger.ts
```

新增按天轮转、本地时区时间戳、3 参 `initLogger(dir, level, prefix)`。

- [ ] **Step 3: 替换 state-machine.ts（去禅道化 import）**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/state-machine.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/state-machine.ts
```

然后**手动编辑**：把第 5 行的 import 从 zentao 改为 task-platform：

把：
```ts
import type { ZentaoClient, TaskStatus } from "./zentao/client.js";
```
改为：
```ts
import type { TaskClient, TaskStatus } from "./task-platform/client.js";
```

并把 `transition` 函数签名的 `zentao: ZentaoClient` 改为 `client: TaskClient`，函数体内 `await zentao.updateTaskStatusPrefix(...)` 改为 `await client.updateTaskStatusPrefix(...)`。完整修改后该函数为：

```ts
import type { TaskClient, TaskStatus } from "./task-platform/client.js";

const VALID_TRANSITIONS: Record<string, TaskStatus[]> = {
  wait: ["doing"],
  doing: ["done", "closed", "cancel"],
  done: ["closed"],
  closed: [],
  cancel: [],
};

/** 校验状态流转是否合法 */
export function canTransition(from: string, to: string): boolean {
  const allowed = VALID_TRANSITIONS[from];
  return allowed ? allowed.includes(to as TaskStatus) : false;
}

/** 执行状态流转。currentName 参数为兼容签名保留，REST 客户端忽略它。 */
export async function transition(
  client: TaskClient,
  taskId: number,
  currentName: string,
  from: string,
  to: string,
): Promise<void> {
  if (!canTransition(from, to)) {
    throw new Error(
      `Invalid state transition: ${from} → ${to} (task ${taskId})`,
    );
  }

  await client.updateTaskStatusPrefix(taskId, currentName, to as TaskStatus);
}
```

- [ ] **Step 4: 替换 routing.ts**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/routing.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/routing.ts
```

新增全角字符兼容、`parseCallFromDesc`、JSON 解析错误抛出。无 zentao 依赖。

- [ ] **Step 5: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/state-store.ts service/src/logger.ts service/src/state-machine.ts service/src/routing.ts
git commit -m "refactor(service): 采用 state-store(markTaskFinalized/claimTTL/branch) + logger(按天轮转) + state-machine(去禅道化) + routing(@call/全角兼容)"
```

---

## Task 6: 采用 prompt.ts（新增附件段）+ 融合 claude.adapter.ts / agent-protocol/types.ts

**Files:**
- Modify: `service/src/prompt.ts`（替换，去禅道化 import）
- Modify: `service/src/agent-protocol/adapters/claude.adapter.ts`（融合：DRY 检测 + 延迟 promptFile）
- Modify: `service/src/agent-protocol/types.ts`（已含 sessionId，确认无需改）

- [ ] **Step 1: 替换 prompt.ts（去禅道化 import + 保留多行描述标签）**

用 ai-robot 的 prompt.ts 替换，但需改两处 import（`ZentaoTask` → `PlatformTask`、import 路径）。最终 `service/src/prompt.ts` 完整内容：

```ts
/**
 * Prompt 构造 — 首次执行 / 恢复执行 / 协议注入
 */

import { injectNeedsHumanProtocol } from "./needs-human.js";
import type { PlatformTask } from "./task-platform/client.js";
import type { AttachmentResult } from "./attachments.js";
import type { TaskContext } from "./agent-protocol/types.js";
import { getConfig } from "./config.js";

/**
 * 清理 HTML 描述为纯文本（部分任务平台 desc 可能含 HTML）
 */
export function stripHtml(html: string): string {
    return (
        html
            .replace(/<\/p>/gi, "\n\n")
            .replace(/<\/div>/gi, "\n")
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<li[^>]*>/gi, "- ")
            .replace(/<\/li>/gi, "\n")
            .replace(
                /<h[1-6][^>]*>(.*?)<\/h[1-6]>/gi,
                (_, text) => `## ${text}\n`,
            )
            .replace(/<strong[^>]*>(.*?)<\/strong>/gi, "**$1**")
            .replace(/<b[^>]*>(.*?)<\/b>/gi, "**$1**")
            .replace(/<em[^>]*>(.*?)<\/em>/gi, "*$1*")
            .replace(/<i[^>]*>(.*?)<\/i>/gi, "*$1*")
            .replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, "[$2]($1)")
            .replace(/<code[^>]*>(.*?)<\/code>/gi, "`$1`")
            .replace(/<pre[^>]*>(.*?)<\/pre>/gis, "```\n$1\n```")
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;/g, " ")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&")
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/\n{3,}/g, "\n\n")
            .trim()
    );
}

/**
 * 构造附件清单段
 * - 无附件或全失败且无内容时返回空串
 * - 成功项列相对路径；失败项标 ⚠️ + 原因
 */
function buildAttachmentBlock(attachments?: AttachmentResult[]): string {
    if (!attachments || attachments.length === 0) return "";
    const lines = attachments.map((a) =>
        a.ok
            ? `- ${a.path}`
            : `- ⚠️ ${a.name} 下载失败（${a.error ?? "未知原因"}），可忽略或参考任务描述`,
    );
    return `## 附件

任务带有以下附件，已下载到本地。请按需读取（PDF/Word 等文档可直接用 Read 工具或对应 skill 读取）：
${lines.join("\n")}

`;
}

/** 构造首次执行的 prompt */
export function buildInitialPrompt(
    task: PlatformTask,
    rolePrompt?: string,
    attachments?: AttachmentResult[],
): string {
    const config = getConfig();
    const cleanDesc = stripHtml(task.desc);

    const rolePrefix = rolePrompt ? `${rolePrompt}\n\n` : "";

    const attachmentBlock = buildAttachmentBlock(attachments);

    const base = `${rolePrefix}## 任务

标题: ${task.title}
任务: ${cleanDesc}

${attachmentBlock}${config.promptInitialInstruction}`;

    return injectNeedsHumanProtocol(base);
}

/**
 * 构造恢复执行的 prompt
 *
 * 不依赖 Claude Code 的 --resume（session 在 SIGTERM 后会丢失），
 * 而是将原始任务 + 累积历史 Q&A + 最新人类回复重新组合为新 prompt，新会话从零开始。
 */
export function buildResumePrompt(
    task: PlatformTask,
    context: TaskContext,
    version: number,
): string {
    const config = getConfig();
    let historyBlock = "";
    if (context.history && context.history.length > 0) {
        const rounds = context.history
            .map(
                (h, i) =>
                    `### 第 ${i + 1} 轮\n- **你的问题**: ${h.question}\n- **人类回复**: ${h.reply || "（等待回复中）"}`,
            )
            .join("\n\n");
        historyBlock = `\n## 历史对话\n\n${rounds}`;
    }

    const base = `${context.originalPrompt}

---
## 执行状态

这是第 ${version} 次尝试执行。${historyBlock}

最近一次，你提出了以下问题：
> ${context.question}

人类在任务平台回复了：
${context.humanReply}

## 指令

${config.promptResumeInstruction}`;

    return base;
}
```

- [ ] **Step 2: 融合 claude.adapter.ts（DRY 检测 + 延迟 promptFile，保留 detectNeedsHuman/getPersonaFileName）**

用以下完整内容**覆盖** `service/src/agent-protocol/adapters/claude.adapter.ts`。融合点：采用 ai-robot 的 DRY `parseHumanRequest`（在 parseOutput 内、仅 exitCode===0 检测）+ 延迟 promptFile（不在 buildSpawnConfig 设）；保留本项目独有的 `detectNeedsHuman()`（委托 parseHumanRequest）与 `getPersonaFileName()`：

```ts
/**
 * Claude Code 适配器
 */

import { execSync } from "child_process";
import type {
  IAgentAdapter,
  AgentResult,
  SpawnConfig,
  AdapterSpawnOptions,
  HumanRequest,
} from "../types.js";
import { getConfig } from "../../config.js";
import { parseHumanRequest } from "../../needs-human.js";

export class ClaudeAdapter implements IAgentAdapter {
  readonly name = "claude";

  async validateInstallation(): Promise<boolean> {
    try {
      execSync("claude --version", { stdio: "pipe" });
      return true;
    } catch {
      return false;
    }
  }

  buildSpawnConfig(opts: AdapterSpawnOptions): SpawnConfig {
    const args: string[] = [
      "--dangerously-skip-permissions",
      "--max-turns",
      String(opts.maxSteps ?? this.getDefaultMaxSteps()),
    ];

    if (opts.maxBudget && opts.maxBudget > 0) {
      args.push("--max-budget-usd", String(opts.maxBudget));
    }

    args.push("--verbose", "--output-format", "stream-json");

    const fullPrompt = opts.prompt;
    const shortInstruction = getConfig().promptShortInstruction;
    args.unshift("-p", shortInstruction);

    return {
      command: "claude",
      args,
      inputMode: "arg",
      // promptFile 由 worker 按 Agent 实际 cwd 统一决定（此处不设），
      // 保证 Agent 在子项目子目录执行时也能读到 prompt.md。
      fullPrompt,
      env: {
        ...process.env as Record<string, string>,
        ...opts.extraEnv,
      },
    };
  }

  parseOutput(raw: string, exitCode: number | null): AgentResult {
    const lines = raw.trim().split("\n").filter((l) => l.trim());
    let turnsUsed = 0;

    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === "assistant" && Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block.type === "tool_use") turnsUsed++;
          }
        }
      } catch {
        // not JSON, skip
      }
    }

    if (exitCode !== 0 && exitCode !== null) {
      return {
        status: "failed",
        output: raw,
        turnsUsed,
        duration: 0,
        error: `exit code ${exitCode}`,
      };
    }

    // 正常退出后，一次性检测 NEEDS_HUMAN 哨兵块（复用 needs-human.ts 的 parseHumanRequest，DRY）。
    // 注意：只在 exitCode == 0 时检测，避免进程异常退出时基于残缺输出误判。
    const humanRequest = parseHumanRequest(raw);
    if (humanRequest) {
      return {
        status: "needs_human",
        output: raw,
        humanRequest,
        turnsUsed,
        duration: 0,
      };
    }

    return { status: "done", output: raw, turnsUsed, duration: 0 };
  }

  /** 从 Agent 输出中检测 NEEDS_HUMAN 信号（委托 parseHumanRequest，避免重复正则） */
  detectNeedsHuman(raw: string): HumanRequest | null {
    return parseHumanRequest(raw);
  }

  getDefaultMaxSteps(): number {
    return 20;
  }

  getPersonaFileName(): string {
    return "CLAUDE.md";
  }
}
```

- [ ] **Step 3: 确认 agent-protocol/types.ts 已含 sessionId**

当前项目的 `types.ts` 已含 `sessionId?: string` 字段、`detectNeedsHuman`、`getPersonaFileName`，**无需改动**。跳过。

- [ ] **Step 4: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/prompt.ts service/src/agent-protocol/adapters/claude.adapter.ts
git commit -m "feat(service): prompt 新增附件段 + claude.adapter 融合 DRY NEEDS_HUMAN 检测与延迟 promptFile"
```

---

## Task 7: 整体采用 poller.ts（去禅道化）

**Files:**
- Modify: `service/src/poller.ts`（整体替换并去禅道化）

采用 ai-robot 版（扫描 wait+doing、同步外部终态、@call 解析、指派回 AI 恢复），把 `ZentaoClient`→`TaskClient`、`zentao`→`taskClient`、`config.zentao*`→`config.taskPlatform*`。

- [ ] **Step 1: 复制 ai-robot poller.ts 作为基础**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/poller.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/poller.ts
```

- [ ] **Step 2: 去禅道化替换（import、类型、字段名）**

在 `service/src/poller.ts` 中做以下精确替换：

1. 第 10 行 import：
   把 `import type { ZentaoClient, ZentaoTask, ActionRecord } from "./zentao/client.js";`
   改为 `import type { TaskClient, PlatformTask, ActionRecord } from "./task-platform/client.js";`

2. 类字段 `private zentao: ZentaoClient;` → `private taskClient: TaskClient;`

3. 构造函数参数 `constructor(config: AppConfig, zentao: ZentaoClient, queue: Queue)` → `constructor(config: AppConfig, taskClient: TaskClient, queue: Queue)`，函数体 `this.zentao = zentao;` → `this.taskClient = taskClient;`

4. `pollNewTasks` 中 `let allTasks: ZentaoTask[];` → `let allTasks: PlatformTask[];`，以及 `this.zentao.getTasks` → `this.taskClient.getTasks`（两处：wait 和 doing）

5. `transition` 调用：`await transition(this.zentao, task.id, task.title, "wait", "doing");` → `await transition(this.taskClient, task.id, task.title, "wait", "doing");`，紧接着的 `const detail = await this.zentao.getTask(task.id);` → `const detail = await this.taskClient.getTask(task.id);`

6. `checkWaitingTask` 中 `let task: ZentaoTask | null = null;` → `let task: PlatformTask | null = null;`，`task = await this.zentao.getTask(taskId);` → `task = await this.taskClient.getTask(taskId);`

7. AI 账号集合：把
   ```ts
   const aiAccounts = new Set([
     this.config.zentaoAccount,
     this.config.zentaoAssignedTo,
   ].filter(Boolean) as string[]);
   ```
   改为
   ```ts
   const aiAccounts = new Set([
     this.config.taskPlatformAssignedTo,
   ].filter(Boolean) as string[]);
   ```

8. bot 账号集合：把
   ```ts
   const botAccounts = new Set([
     this.config.zentaoAccount,
     this.config.zentaoAssignedTo,
   ].filter(Boolean) as string[]);
   ```
   改为
   ```ts
   const botAccounts = new Set([
     this.config.taskPlatformAssignedTo,
   ].filter(Boolean) as string[]);
   ```

注意：ai-robot 用 `zentaoAccount`（登录账号）+ `zentaoAssignedTo`（指派账号）两个 AI 账号。本项目 REST 平台只有一个 `taskPlatformAssignedTo`，故两者都收敛为它。

- [ ] **Step 3: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/poller.ts
git commit -m "refactor(service): poller 采用 wait+doing 扫描+指派回AI恢复，去禅道化为 TaskClient"
```

---

## Task 8: 整体采用 worker.ts（去禅道化）

**Files:**
- Modify: `service/src/worker.ts`（整体替换并去禅道化）

采用 ai-robot 版（附件流程、@call、assignWithFallback、getBranchWebUrl、markTaskFinalized 终态幂等、monitorAgent 写 agent-output.log、queueName、重构 failed 事件、NEEDS_HUMAN force-push+release），去禅道化 import/字段名。

- [ ] **Step 1: 复制 ai-robot worker.ts 作为基础**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/worker.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/worker.ts
```

- [ ] **Step 2: 去禅道化替换**

在 `service/src/worker.ts` 中做以下精确替换：

1. 第 13 行 import：
   把 `import { ZentaoClient } from "./zentao/client.js";`
   改为 `import { TaskClient } from "./task-platform/client.js";`

2. `retryAssignTo` 函数签名 `async function retryAssignTo(zentao: ZentaoClient,` → `async function retryAssignTo(client: TaskClient,`，函数体 `await zentao.assignTo(taskId, assignee);` → `await client.assignTo(taskId, assignee);`

3. `assignWithFallback` 函数签名 `async function assignWithFallback(zentao: ZentaoClient,` → `async function assignWithFallback(client: TaskClient,`，函数体内三处 `zentao` → `client`：`await retryAssignTo(zentao,` → `await retryAssignTo(client,`；`await zentao.addComment(` → `await client.addComment(`；`await retryAssignTo(zentao,` → `await retryAssignTo(client,`

4. 类字段 `private zentao: ZentaoClient;` → `private taskClient: TaskClient;`

5. 构造函数 `constructor(config: AppConfig, zentao: ZentaoClient)` → `constructor(config: AppConfig, taskClient: TaskClient)`，函数体 `this.zentao = zentao;` → `this.taskClient = taskClient;`

6. 全文所有 `this.zentao.` → `this.taskClient.`（共约 10 处：getTask / updateTaskStatusPrefix / addComment / assignTo 等）

7. failed 事件处理中 `this.config.zentaoAssignee` → `this.config.taskPlatformAssignee`（1 处，终态指派兜底）

8. handleResult 中 done 分支 `this.config.zentaoReviewer` → `this.config.taskPlatformReviewer`（1 处，审查者指派）

9. handleResult 中 needs_human 分支 `this.config.zentaoAssignee` → `this.config.taskPlatformAssignee`（1 处，needs-human 兜底指派）

10. 文案微调（可选但推荐，避免误导）：把注释/日志里的"禅道"改为"任务平台"。至少把 done 分支注释 `// 3. 改任务名前缀为 [zz-ai:done]` 改为 `// 3. 更新任务状态为 done`；`warn("worker", `禅道评论失败...` → `warn("worker", `评论失败...`。

- [ ] **Step 3: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/worker.ts
git commit -m "refactor(service): worker 采用附件流+@call+终态幂等+NEEDS_HUMAN force-push，去禅道化为 TaskClient"
```

---

## Task 9: 更新 index.ts（去禅道化）

**Files:**
- Modify: `service/src/index.ts`

采用 ai-robot 版的 3 参 initLogger + queueName，把 `ZentaoClient` → `TaskClient`。

- [ ] **Step 1: 复制 ai-robot index.ts 作为基础**

```bash
cp /Users/lishuangqi/zzWork/bncp/ai-robot/digital-employee/src/index.ts \
   /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/index.ts
```

- [ ] **Step 2: 去禅道化替换**

在 `service/src/index.ts` 中：

1. import：`import { ZentaoClient } from "./zentao/client.js";` → `import { TaskClient } from "./task-platform/client.js";`

2. 连通性检查块（第 64-71 行附近）：把
   ```ts
   const zentao = new ZentaoClient(config);
   const zentaoOk = await zentao.ping();
   if (!zentaoOk) {
     console.warn("[main] 禅道 API 不可达，轮询时将重试");
   } else {
     console.log("[main] 禅道 API 已连接");
   }
   ```
   改为
   ```ts
   const taskClient = new TaskClient(config);
   const platformOk = await taskClient.ping();
   if (!platformOk) {
     console.warn("[main] 任务平台 API 不可达，轮询时将重试");
   } else {
     console.log("[main] 任务平台 API 已连接");
   }
   ```

3. Worker/Poller 构造：`new TaskWorker(config, zentao)` → `new TaskWorker(config, taskClient)`；`new Poller(config, zentao, queue)` → `new Poller(config, taskClient, queue)`

- [ ] **Step 3: 删除遗留的 zentao 目录引用（本项目本无 zentao 目录，确认即可）**

Run: `ls /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service/src/zentao 2>&1` → 预期 `No such file or directory`（本项目从无 zentao 目录）。

- [ ] **Step 4: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add service/src/index.ts
git commit -m "refactor(service): index 去 禅道化为 TaskClient，采用 3 参 initLogger"
```

---

## Task 10: service 端 tsc --noEmit 校验

**Files:** 无（仅校验）

- [ ] **Step 1: 运行 tsc 校验**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service
npx tsc --noEmit 2>&1 | tee /tmp/svc-tsc.log
```

- [ ] **Step 2: 修复所有报错**

逐个修复 `/tmp/svc-tsc.log` 中的错误。常见预期问题：
- 残留的 `ZentaoClient`/`zentao`/`ZentaoTask` 引用（漏改）→ 改为对应 TaskClient/taskClient/PlatformTask
- `pool.lock` 调用（若 worker 替换不彻底）→ 应已随 Task 8 消除
- 未使用的 import（如 `formatToolAction`）→ 删除

反复运行 `npx tsc --noEmit` 直到无错误输出。

- [ ] **Step 3: 确认零错误后提交（若有修复）**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add -A service/src
git commit -m "fix(service): 修复去禅道化后 tsc 残留类型错误" || echo "no fixes needed"
```

---

## Task 11: task-adapter 数据模型 + actions 审计日志

**Files:**
- Modify: `task-adapter/src/server.ts`

扩展内存 `Task` 增加 `actions` 与 `files` 字段；`PUT /api/tasks/:id` 和 `POST .../comments` 追加 action 记录；`GET /api/tasks/:id` 返回新字段。

- [ ] **Step 1: 在 Task interface 新增 actions/files 字段，并新增 ActionRecord 类型**

在 `task-adapter/src/server.ts` 找到 `interface Task {` 定义，在末尾（`lastEditedDate: string;` 之后）新增字段；并在 `interface Comment` 之前新增 `ActionRecord` interface：

```ts
interface ActionRecord {
  actor: string;
  action: string;
  comment: string;
  date: string;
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
  type: string;
  openedDate: string;
  lastEditedDate: string;
  actions: ActionRecord[];
  files: { id: number; name: string; url: string }[];
}
```

- [ ] **Step 2: 新增一个 appendAction 辅助函数 + nextActionId**

在 `let nextCommentId = 1;` 之后新增：

```ts
let nextActionId = 1;
let nextFileId = 1;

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
```

- [ ] **Step 3: 在创建任务处初始化 actions/files 为空数组**

找到 `// POST /internal/tasks` 的任务构造（`const task: Task = {`），在对象末尾 `lastEditedDate: now(),` 之后新增：

```ts
    actions: [],
    files: [],
```

- [ ] **Step 4: PUT /api/tasks/:id 追加 action 记录**

找到 `app.put("/api/tasks/:id", ...)`，在 `task.lastEditedDate = now();` 之后、`console.log(...)` 之前新增 action 追加逻辑。修改后该 handler 末尾为：

```ts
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
```

- [ ] **Step 5: POST .../comments 追加 action 记录**

找到 `app.post("/api/tasks/:id/comments", ...)`，在 `comments.get(id)!.push(c);` 之后、`console.log(...)` 之前新增：

```ts
  // 镜像一条 commented action，让 actions 成为统一时间线
  appendAction(id, c.account, "commented", c.content);
```

- [ ] **Step 6: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add task-adapter/src/server.ts
git commit -m "feat(task-adapter): Task 模型新增 actions 审计日志与 files 字段，PUT/POST 追加 action 记录"
```

---

## Task 12: task-adapter 附件上传/下载端点

**Files:**
- Modify: `task-adapter/src/server.ts`

新增 `POST /api/tasks/:id/files`（multipart 上传）与 `GET /api/files/:id`（下载）。附件存本地磁盘。

- [ ] **Step 1: 新增附件目录配置 + multer 依赖**

在 `task-adapter/src/server.ts` 顶部配置区（`const ASSIGNED_TO = ...` 之后）新增：

```ts
import { createWriteStream, existsSync, mkdirSync, statSync } from "fs";
import { pipeline } from "node:stream/promises";

const ATTACHMENTS_DIR = process.env.TASK_ADAPTER_ATTACHMENTS_DIR ?? "./attachments";
if (!existsSync(ATTACHMENTS_DIR)) mkdirSync(ATTACHMENTS_DIR, { recursive: true });

// 附件元数据内存索引：fileId → { taskId, name, path }
const fileMeta = new Map<number, { taskId: number; name: string; path: string }>();
```

注意：Express 5 内置 `express.raw`/`express.text`，但 multipart 需手动解析。这里用原生方式（避免新依赖）：读取 `Content-Type: multipart/form-data` 手动处理较复杂，改用 **`application/octet-stream` + 文件名放 header** 的简化协议（client 端 `downloadFile` 已是 GET，上传仅在 task-adapter Web UI 用，可接受简化协议）。

更稳妥：直接引入 `multer`。`task-adapter/package.json` 加依赖。先更新 package.json：

把 `task-adapter/package.json` 的 dependencies 改为：

```json
  "dependencies": {
    "express": "^5.1.0",
    "multer": "^1.4.5-lts.1"
  }
```
devDependencies 新增 `"@types/multer": "^1.4.12"`。

然后运行 `cd task-adapter && npm install`。

- [ ] **Step 2: 配置 multer 并新增上传端点**

在 `task-adapter/src/server.ts` 的 `import express from "express";` 之后新增：

```ts
import multer from "multer";
```

在 Express app 创建之后（`const app = express();` 之后、token 中间件之前）配置 multer 存储：

```ts
// multer 存储：附件落到 ATTACHMENTS_DIR，文件名带 fileId 防冲突
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, ATTACHMENTS_DIR),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100MB
});
```

- [ ] **Step 3: 新增 POST /api/tasks/:id/files 上传端点**

在 `POST /api/tasks/:id/comments` handler 之后新增：

```ts
// POST /api/tasks/:id/files  （multipart 上传附件，Token 保护）
app.post("/api/tasks/:id/files", upload.single("file"), (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!tasks.has(id)) { res.status(404).json({ error: "Task not found" }); return; }
  if (!req.file) { res.status(400).json({ error: "file required" }); return; }

  const fileId = nextFileId++;
  const fileRecord = { id: fileId, name: req.file.originalname, url: `/api/files/${fileId}` };
  const task = tasks.get(id)!;
  task.files.push(fileRecord);
  fileMeta.set(fileId, { taskId: id, name: req.file.originalname, path: req.file.destination + "/" + req.file.filename });

  const account = req.body?.account;
  appendAction(id, account, "uploaded", `上传附件 ${req.file.originalname}`);

  console.log(`[api] uploaded file #${fileId} "${req.file.originalname}" to task #${id}`);
  res.json({ result: "success", data: fileRecord });
});
```

- [ ] **Step 4: 新增 GET /api/files/:id 下载端点**

在上传端点之后新增：

```ts
// GET /api/files/:id  （下载附件，Token 保护）
app.get("/api/files/:id", (req, res) => {
  const fileId = parseInt(req.params.id, 10);
  const meta = fileMeta.get(fileId);
  if (!meta || !existsSync(meta.path)) { res.status(404).json({ error: "File not found" }); return; }
  res.download(meta.path, meta.name);
});
```

- [ ] **Step 5: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add task-adapter/src/server.ts task-adapter/package.json task-adapter/package-lock.json
git commit -m "feat(task-adapter): 新增附件上传(POST /files)与下载(GET /files/:id)端点"
```

---

## Task 13: task-adapter Web UI 支持附件上传 + 指派回 AI

**Files:**
- Modify: `task-adapter/src/server.ts`（renderPage HTML 部分）

让 Web UI 的"分配给"下拉支持指派回数字员工（NEEDS_HUMAN 恢复触发），并新增附件上传入口。

- [ ] **Step 1: 创建任务弹窗新增附件 input**

在 `renderPage()` 的创建表单中，"任务描述" form-group 之后、"优先级/类型/分配给" 的 form-row-inline 之前，新增附件 input：

```html
          <div class="form-group">
            <label>附件 <span style="font-weight:400;color:var(--text-tertiary)">&#8212; 可选，多个文件</span></label>
            <input type="file" id="taskFiles" multiple>
          </div>
```

- [ ] **Step 2: 修改 createForm submit 为先建任务再上传附件**

把 `document.getElementById('createForm').addEventListener('submit', ...)` 的处理函数改为：创建任务后，若有附件则逐个上传：

```js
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
```

- [ ] **Step 3: 确认"分配给"下拉已含数字员工选项（用于指派回 AI）**

当前 `renderPage()` 的 taskAssigned select 已含 `<option value="${ASSIGNED_TO}">${ASSIGNED_TO}（数字员工）</option>` 和 `<option value="人工处理">人工处理</option>`。**无需改动**——这已满足"人类在 Web UI 把任务指派回数字员工"的恢复触发需求。本步仅确认。

- [ ] **Step 4: Commit**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add task-adapter/src/server.ts
git commit -m "feat(task-adapter): Web UI 创建任务支持附件上传"
```

---

## Task 14: task-adapter tsc 校验 + 全量验证

**Files:** 无（仅校验）

- [ ] **Step 1: task-adapter tsc 校验**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter
npx tsc --noEmit 2>&1 | tee /tmp/adapter-tsc.log
```

逐个修复 `/tmp/adapter-tsc.log` 中的错误（常见：multer 类型、`res.download`/`res.json` 返回 void、未用变量）。反复运行直到无错。

- [ ] **Step 2: service 端再次全量 tsc（确认 Task 10 后无回归）**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/service
npx tsc --noEmit && echo "SERVICE_TSC_OK"
```
Expected: `SERVICE_TSC_OK`

- [ ] **Step 3: task-adapter 启动冒烟测试**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee/task-adapter
timeout 8 npx tsx src/server.ts 2>&1 | head -10 || true
```
Expected: 看到启动 banner（`任务平台接入端 (Task Adapter)` + 端口/Token/账号），无未捕获异常。

- [ ] **Step 4: 提交修复（若有）**

```bash
cd /Users/lishuangqi/myWork/MySelfProjects/digital-employee
git add -A task-adapter/src
git commit -m "fix(task-adapter): 修复附件端点 tsc 类型错误" || echo "no fixes needed"
```

---

## 验证总结

完成所有 Task 后，执行最终确认：

- [ ] **`cd service && npx tsc --noEmit` 零错误**
- [ ] **`cd task-adapter && npx tsc --noEmit` 零错误**
- [ ] **task-adapter 可启动**（Task 14 Step 3）
- [ ] **git log 显示所有 Task 的 commit**

端到端运行时验证（需 Redis + Claude Code + 配好的 .env，超出本计划静态校验范围，由部署阶段完成）：
- 创建任务 → poller 抢占 → worker 执行 → 完成 → 评论 + 推送分支 + 指派 reviewer
- NEEDS_HUMAN：agent 输出协议 → worker force-push WIP + release + 指派 → 人类指派回 AI + 评论 → poller 检测 → 同分支恢复
