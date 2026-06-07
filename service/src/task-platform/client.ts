/**
 * 任务平台 REST API 客户端封装
 */

import type { AppConfig } from "../config.js";

export interface PlatformTask {
  id: number;
  title: string;
  status: "wait" | "doing" | "done" | "closed" | "cancel";
  assignedTo: string;
  priority: number;
  desc: string;
  type?: string;   // 任务类型，如 "开发"、"测试"、"需求分析"
  estimate?: number;
  consumed?: number;
  deadline?: string;
}

export interface PlatformComment {
  id: number;
  task: number;
  account: string;
  content: string;
  date: string;
}

interface PlatformListResponse<T> {
  page: number;
  total: number;
  limit: number;
  tasks?: T[];
  comments?: T[];
}

export class TaskClient {
  private baseUrl: string;
  private token: string;
  private assignedTo: string;

  constructor(config: AppConfig) {
    this.baseUrl = config.taskPlatformBaseUrl.replace(/\/+$/, "");
    this.token = config.taskPlatformToken;
    this.assignedTo = config.taskPlatformAssignedTo;
  }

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

  /** 获取分配给数字员工的任务列表 */
  async getTasks(status: string): Promise<PlatformTask[]> {
    const params = new URLSearchParams({
      assignedTo: this.assignedTo,
      status,
    });

    const resp = await this.request<PlatformListResponse<PlatformTask>>(
      "GET",
      `/tasks?${params.toString()}`,
    );

    return resp.tasks ?? [];
  }

  /** 获取指定任务详情 */
  async getTask(taskId: number): Promise<PlatformTask> {
    return this.request<PlatformTask>("GET", `/tasks/${taskId}`);
  }

  /** 更新任务状态 */
  async updateTaskStatus(
    taskId: number,
    status: string,
  ): Promise<void> {
    await this.request("PUT", `/tasks/${taskId}`, { status });
  }
 
  /** 更新任务字段（指派）（如 assignedTo, status 等） */
  async updateTask(taskId: number, fields: Record<string, string>): Promise<void> {
    await this.request("PUT", `/tasks/${taskId}`, fields);
  }

  /** 获取任务评论列表 */
  async getComments(taskId: number): Promise<PlatformComment[]> {
    const resp = await this.request<PlatformListResponse<PlatformComment>>(
      "GET",
      `/tasks/${taskId}/comments`,
    );
    return resp.comments ?? [];
  }

  /** 添加评论 */
  async addComment(taskId: number, content: string): Promise<void> {
    await this.request("POST", `/tasks/${taskId}/comments`, { content });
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
