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
