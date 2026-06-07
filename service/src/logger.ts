/**
 * 简单文件日志 — 同时输出到 stdout 和日志文件
 */

import fs from "fs";
import path from "path";

let logStream: fs.WriteStream | null = null;
let logLevel = 0; // 0=debug, 1=info, 2=warn, 3=error

const LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export function initLogger(logDir?: string, level?: string): void {
  logLevel = LEVELS[level ?? "debug"] ?? 0;
  const dir = logDir ?? process.env.LOG_DIR ?? ".";
  const logPath = path.join(dir, "digital-employee.log");

  try {
    fs.mkdirSync(dir, { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: "a" });
    info("logger", `日志文件: ${logPath}`);
  } catch (err) {
    console.error(`[logger] 无法创建日志文件: ${logPath}`, err);
  }
}

function write(level: string, module: string, msg: string, extra?: Record<string, unknown>): void {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const extraStr = extra ? " " + JSON.stringify(extra) : "";
  const line = `[${ts}] [${level}] [${module}] ${msg}${extraStr}`;

  // stdout
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }

  // 文件
  if (logStream) {
    logStream.write(line + "\n");
  }
}

export function debug(module: string, msg: string, extra?: Record<string, unknown>): void {
  if (logLevel <= 0) write("DEBUG", module, msg, extra);
}

export function info(module: string, msg: string, extra?: Record<string, unknown>): void {
  write("INFO", module, msg, extra);
}

export function warn(module: string, msg: string, extra?: Record<string, unknown>): void {
  write("WARN", module, msg, extra);
}

export function error(module: string, msg: string, extra?: Record<string, unknown>): void {
  write("ERROR", module, msg, extra);
}

export function closeLogger(): void {
  if (logStream) {
    logStream.end();
    logStream = null;
  }
}
