/**
 * Redis 状态存储 — 防重复锁 + 任务状态 + 等待人类标记 + 结果记录
 */

import Redis from "ioredis";
import type { AppConfig } from "./config.js";

export interface TaskActiveInfo {
  taskId: number;
  title: string;
  business: string;
  role: string;
  version: number;
  startedAt: number;
}

export interface TaskResultInfo {
  taskId: number;
  title: string;
  business: string;
  role: string;
  completedAt: number;
  duration: number;
  status: string;
}

/** 一轮 Q&A 记录 */
export interface QuestionReply {
  question: string;  // Agent 提出的问题
  reply: string;     // 人类的回复（等待中为空字符串，检测到回复后回填）
}

export interface WaitingContext {
  taskId: number;
  version: number;
  originalPrompt: string;  // 首次执行的 prompt，恢复时重新写入 prompt.md
  question: string;        // Agent 最近一次提的问题（向后兼容）
  history: QuestionReply[];// 累积的多轮 Q&A 历史
  createdAt: number;       // 等待标记创建时间戳(ms)，用于筛选此后的评论
  role: string;            // 任务角色，恢复时使用
}

export interface RedisConnectionOpts {
  host: string;
  port: number;
  db: number;
  password?: string;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
let redis: any = null;

export function getRedisOpts(config?: AppConfig): RedisConnectionOpts {
  const cfg = config ?? null;
  return {
    host: cfg?.redisHost ?? "127.0.0.1",
    port: cfg?.redisPort ?? 6379,
    db: cfg?.redisDb ?? 0,
    password: cfg?.redisPassword ?? undefined,
  };
}

export function getRedis(config?: AppConfig): any {
  if (redis) return redis;

  const opts = getRedisOpts(config);
  const RedisClass = Redis as any;
  const instance = new RedisClass({
    host: opts.host,
    port: opts.port,
    db: opts.db,
    password: opts.password || undefined,
    maxRetriesPerRequest: 3,
    retryStrategy(times: number) {
      return Math.min(times * 500, 5000);
    },
  });

  instance.on("error", (err: Error) => {
    console.error("[redis] connection error:", err.message);
  });
  instance.on("connect", () => {
    console.log("[redis] connected");
  });

  redis = instance;
  return redis;
}

export async function closeRedis(): Promise<void> {
  if (redis) {
    await redis.quit();
    redis = null;
  }
}

/** 获取专供 BullMQ 使用的 Redis 连接选项 */
export function getBullMqOpts(config?: AppConfig) {
  const opts = getRedisOpts(config);
  return {
    host: opts.host,
    port: opts.port,
    db: opts.db,
    password: opts.password || undefined,
    maxRetriesPerRequest: null,
  };
}

// ── Atomic claim lock ──

export async function claimTask(taskId: number): Promise<boolean> {
  const r = getRedis();
  const result = await r.set(
    `claim:${taskId}`,
    String(Date.now()),
    "NX",
    "EX",
    30,
  );
  return result === "OK";
}

// ── Waiting for human ──

export async function setWaitingForHuman(
  taskId: number,
  version: number,
  context: WaitingContext,
): Promise<void> {
  const r = getRedis();
  // originalPrompt 可能很长，截断为 8000 字符（Redis value 经验上限）
  const prompt = (context.originalPrompt ?? "").slice(0, 8000);
  await r.hset(`waiting:${taskId}`, {
    version,
    originalPrompt: prompt,
    question: context.question ?? "",
    history: JSON.stringify(context.history ?? []),
    createdAt: String(Date.now()),
    role: context.role ?? "dev",
  });
}

export async function isWaitingForHuman(taskId: number): Promise<boolean> {
  const r = getRedis();
  return (await r.exists(`waiting:${taskId}`)) === 1;
}

export async function getWaitingContext(
  taskId: number,
): Promise<WaitingContext | null> {
  const r = getRedis();
  const data = await r.hgetall(`waiting:${taskId}`);
  if (!data || !data.version) return null;

  let history: QuestionReply[] = [];
  if (data.history) {
    try { history = JSON.parse(data.history); } catch { /* old format, ignore */ }
  }

  return {
    taskId,
    version: parseInt(data.version, 10),
    originalPrompt: data.originalPrompt ?? "",
    question: data.question ?? "",
    history,
    createdAt: parseInt(data.createdAt ?? "0", 10),
    role: data.role ?? "dev",
  };
}

export async function clearWaitingForHuman(taskId: number): Promise<void> {
  const r = getRedis();
  await r.del(`waiting:${taskId}`);
}

export async function getAllWaitingTaskIds(): Promise<number[]> {
  const r = getRedis();
  const keys: string[] = await r.keys("waiting:*");
  return keys
    .map((k: string) => parseInt(k.split(":")[1], 10))
    .filter((n: number) => !isNaN(n));
}

// ── Active tasks ──

export async function setActiveTask(info: TaskActiveInfo): Promise<void> {
  const r = getRedis();
  await r.hset(`task:active:${info.taskId}`, {
    taskId: info.taskId,
    title: info.title,
    business: info.business,
    role: info.role,
    version: info.version,
    startedAt: info.startedAt,
  });
}

export async function getActiveTasks(): Promise<TaskActiveInfo[]> {
  const r = getRedis();
  const keys: string[] = await r.keys("task:active:*");
  const results: TaskActiveInfo[] = [];

  for (const key of keys) {
    const data = await r.hgetall(key);
    if (data && data.taskId) {
      results.push({
        taskId: parseInt(data.taskId, 10),
        title: data.title ?? "",
        business: data.business ?? "",
        role: data.role ?? "",
        version: parseInt(data.version ?? "1", 10),
        startedAt: parseInt(data.startedAt ?? "0", 10),
      });
    }
  }

  return results;
}

export async function clearActiveTask(taskId: number): Promise<void> {
  const r = getRedis();
  await r.del(`task:active:${taskId}`);
}

// ── Task results (dashboard data) ──

export async function recordTaskResult(
  result: TaskResultInfo,
): Promise<void> {
  const r = getRedis();
  await r.hset(`task:result:${result.taskId}`, {
    taskId: result.taskId,
    title: result.title,
    business: result.business,
    role: result.role,
    completedAt: result.completedAt,
    duration: result.duration,
    status: result.status,
  });

  // 7 天 TTL 短期缓存
  await r.expire(`task:result:${result.taskId}`, 604800);
}

export async function getTaskResults(): Promise<TaskResultInfo[]> {
  const r = getRedis();
  const keys: string[] = await r.keys("task:result:*");
  const results: TaskResultInfo[] = [];

  for (const key of keys) {
    const data = await r.hgetall(key);
    if (data && data.taskId) {
      results.push({
        taskId: parseInt(data.taskId, 10),
        title: data.title ?? "",
        business: data.business ?? "",
        role: data.role ?? "",
        completedAt: parseInt(data.completedAt ?? "0", 10),
        duration: parseInt(data.duration ?? "0", 10),
        status: data.status ?? "done",
      });
    }
  }

  return results.sort((a, b) => b.completedAt - a.completedAt);
}
