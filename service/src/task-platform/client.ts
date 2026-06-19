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

/**
 * 把附件列表归一化为完整 URL 字符串数组。
 * - 对象数组 [{id,name,url}]：取 url，相对路径补全 baseUrl
 * - 字符串数组 [url]：原样返回
 */
function normalizeFiles(files: unknown, baseUrl: string): string[] {
    if (!Array.isArray(files)) return [];
    const base = baseUrl.replace(/\/+$/, "");
    return files
        .map((f) => {
            if (typeof f === "string") return f;
            // 对象形式：取 url 字段
            const url = (f as any)?.url;
            if (!url) return null;
            // 相对路径（/api/files/xxx）补全为绝对 URL
            if (/^https?:\/\//.test(url)) return url;
            return `${base}${url.startsWith("/") ? "" : "/"}${url}`;
        })
        .filter((u): u is string => typeof u === "string");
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
            // files 统一归一化为完整 URL 字符串数组（task-adapter 返回 {id,name,url} 对象数组，
            // url 为相对路径 /api/files/:id，需拼上 baseUrl；兼容旧的字符串数组格式）
            files: normalizeFiles(raw.files, this.baseUrl),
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
