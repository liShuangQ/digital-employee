/**
 * SQLite 任务历史存储 — 永久持久层
 *
 * Redis 做短期缓存（7 天 TTL），SQLite 做永久存储。
 * 任务到达终态（done/failed/timeout）时双写。
 */

import Database from "better-sqlite3";
import { mkdirSync, existsSync } from "fs";
import { dirname } from "path";
import type { TaskResultInfo } from "./state-store.js";
import { debug, info, warn } from "./logger.js";
import { getConfig } from "./config.js";

let db: Database.Database | null = null;

const DEFAULT_DB_PATH = "./data/digital-employee.db";

/** 获取数据库单例 */
export function getDb(): Database.Database {
  if (db) return db;

  const config = getConfig();
  const dbPath = config.dbPath || DEFAULT_DB_PATH;

  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  db = new Database(dbPath);
  // WAL mode for better concurrent read performance
  db.pragma("journal_mode = WAL");

  debug("db", `opened database`, { path: dbPath });
  return db;
}

/** 初始化数据库 — 创建表和索引 */
export function initDb(): void {
  const database = getDb();

  database.exec(`
    CREATE TABLE IF NOT EXISTS task_results (
      task_id      INTEGER PRIMARY KEY,
      title        TEXT,
      business     TEXT,
      role         TEXT,
      status       TEXT,
      duration     INTEGER,
      completed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_task_results_completed_at
      ON task_results(completed_at);

    CREATE INDEX IF NOT EXISTS idx_task_results_role
      ON task_results(role);
  `);

  info("db", "database initialized, task_results table ready");
}

/** 插入任务执行结果（INSERT OR REPLACE 防重复） */
export function insertTaskResult(result: TaskResultInfo): void {
  const database = getDb();

  const stmt = database.prepare(`
    INSERT OR REPLACE INTO task_results (task_id, title, business, role, status, duration, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    result.taskId,
    result.title,
    result.business,
    result.role,
    result.status,
    result.duration,
    result.completedAt,
  );

  debug("db", "inserted task result", {
    taskId: result.taskId,
    status: result.status,
  });
}

/** 查询选项 */
export interface QueryOptions {
  from?: number;   // 起始时间戳 (ms)
  to?: number;     // 结束时间戳 (ms)
  role?: string;
  status?: string;
  limit?: number;
}

/** 按条件查询历史记录 */
export function queryTaskResults(opts: QueryOptions = {}): TaskResultInfo[] {
  const database = getDb();

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (opts.from) {
    conditions.push("completed_at >= ?");
    params.push(opts.from);
  }
  if (opts.to) {
    conditions.push("completed_at <= ?");
    params.push(opts.to);
  }
  if (opts.role) {
    conditions.push("role = ?");
    params.push(opts.role);
  }
  if (opts.status) {
    conditions.push("status = ?");
    params.push(opts.status);
  }

  const where = conditions.length > 0
    ? "WHERE " + conditions.join(" AND ")
    : "";

  const limit = opts.limit ? `LIMIT ${opts.limit}` : "";

  const sql = `SELECT * FROM task_results ${where} ORDER BY completed_at DESC ${limit}`;

  const rows = database.prepare(sql).all(...params) as Array<{
    task_id: number;
    title: string;
    business: string;
    role: string;
    status: string;
    duration: number;
    completed_at: number;
  }>;

  return rows.map((row) => ({
    taskId: row.task_id,
    title: row.title,
    business: row.business,
    role: row.role,
    status: row.status,
    duration: row.duration,
    completedAt: row.completed_at,
  }));
}
