/**
 * 简单文件日志 — 同时输出到 stdout 和日志文件（按天切割）
 */

import fs from "fs";
import path from "path";

let logDir = ".";
let logStream: fs.WriteStream | null = null;
let currentDate = "";
let nextCheck = 0;
let logLevel = 0; // 0=debug, 1=info, 2=warn, 3=error
let logPrefix = ""; // 多实例区分，通常用 BUSINESS_ID

const LEVELS: Record<string, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const CHECK_INTERVAL = 3_600_000;

function todayStr(): string {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * 本地时间戳，格式 YYYY-MM-DD HH:mm:ss
 * 注意：不能用 toISOString()，它固定返回 UTC，会导致日志时间比本地慢 8 小时。
 */
function nowStr(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ensureStream(): void {
    const now = Date.now();
    if (logStream && now < nextCheck) return;

    const today = todayStr();
    if (today === currentDate && logStream) {
        nextCheck = now + CHECK_INTERVAL;
        return;
    }

    if (logStream) {
        logStream.end();
        logStream = null;
    }

    currentDate = today;
    nextCheck = now + CHECK_INTERVAL;
    const namePart = logPrefix ? `${logPrefix}-` : "";
    const logPath = path.join(logDir, `${namePart}${today}.log`);

    try {
        fs.mkdirSync(logDir, { recursive: true });
        logStream = fs.createWriteStream(logPath, { flags: "a" });
    } catch (err) {
        console.error(`[logger] 无法创建日志文件: ${logPath}`, err);
    }
}

export function initLogger(dir?: string, level?: string, prefix?: string): void {
    logLevel = LEVELS[level ?? "debug"] ?? 0;
    logDir = dir ?? process.env.LOG_DIR ?? ".";
    logPrefix = prefix ?? process.env.BUSINESS_ID ?? "";
    ensureStream();
    info("logger", `日志目录: ${logDir}`);
}

function write(
    level: string,
    module: string,
    msg: string,
    extra?: Record<string, unknown>,
): void {
    const ts = nowStr();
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

    // 文件（按天切换）
    ensureStream();
    if (logStream) {
        logStream.write(line + "\n");
    }
}

export function debug(
    module: string,
    msg: string,
    extra?: Record<string, unknown>,
): void {
    if (logLevel <= 0) write("DEBUG", module, msg, extra);
}

export function info(
    module: string,
    msg: string,
    extra?: Record<string, unknown>,
): void {
    write("INFO", module, msg, extra);
}

export function warn(
    module: string,
    msg: string,
    extra?: Record<string, unknown>,
): void {
    write("WARN", module, msg, extra);
}

export function error(
    module: string,
    msg: string,
    extra?: Record<string, unknown>,
): void {
    write("ERROR", module, msg, extra);
}

export function closeLogger(): void {
    if (logStream) {
        logStream.end();
        logStream = null;
        currentDate = "";
    }
}
