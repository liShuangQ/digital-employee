/**
 * HTTP 运营面板 — 实时状态 + 成效统计 + 队列概览
 */

import express from "express";
import { Queue } from "bullmq";
import type { AppConfig } from "./config.js";
import { getRedis, getRedisOpts, getBullMqOpts, getActiveTasks, getTaskResults } from "./state-store.js";


const QUEUE_NAME = "dev-tasks";

export class Dashboard {
  private config: AppConfig;
  private app: express.Express;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private server: any = null;
  private queue: Queue;

  constructor(config: AppConfig) {
    this.config = config;
    this.app = express();
    const redis = getRedis(config);
    this.queue = new Queue(QUEUE_NAME, { connection: getBullMqOpts(config) });

    this.setupRoutes();
  }

  private setupRoutes(): void {
    // API: 实时状态
    this.app.get("/api/panel/status", async (_req, res) => {
      try {
        const [workers, queueCounts, waitingIds] = await Promise.all([
          getActiveTasks(),
          this.queue.getJobCounts("active", "waiting", "completed", "failed"),
          getRedis(this.config).keys("waiting:*"),
        ]);

        res.json({
          workers: workers.map((w) => ({
            ...w,
            duration: Date.now() - w.startedAt,
          })),
          queueCounts,
          waitingCount: (waitingIds as string[]).length,
          updatedAt: Date.now(),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: msg });
      }
    });

    // API: 成效统计
    this.app.get("/api/panel/stats", async (_req, res) => {
      try {
        const results = await getTaskResults();
        const now = Date.now();
        const oneDayMs = 86400000;
        const oneWeekMs = 7 * oneDayMs;

        const today = results.filter(
          (r) => now - r.completedAt < oneDayMs,
        );
        const thisWeek = results.filter(
          (r) => now - r.completedAt < oneWeekMs,
        );

        const successCount = results.filter(
          (r) => r.status === "done",
        ).length;
        const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);
        const avgDuration =
          results.length > 0 ? totalDuration / results.length : 0;

        res.json({
          totalCompleted: results.length,
          successCount,
          todayCompleted: today.length,
          weekCompleted: thisWeek.length,
          avgDurationMs: Math.round(avgDuration),
          recentTasks: results.slice(0, 50).map((r) => ({
            taskId: r.taskId,
            title: r.title,
            status: r.status,
            completedAt: r.completedAt,
            duration: r.duration,
          })),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: msg });
      }
    });

    // 面板页面
    this.app.get("/panel", (_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      // 注入刷新间隔配置（ms → s）
      const refreshSec = Math.max(1, Math.round(this.config.panelRefreshMs / 1000));
      const html = PANEL_HTML.replace("__REFRESH_INTERVAL_MS__", String(this.config.panelRefreshMs))
        .replace("__REFRESH_INTERVAL_SEC__", String(refreshSec));
      res.send(html);
    });

    // 根路径重定向到面板
    this.app.get("/", (_req, res) => {
      res.redirect("/panel");
    });
  }

  /** 启动 HTTP 服务 */
  start(): void {
    this.server = this.app.listen(this.config.panelPort, () => {
      console.log(
        `[dashboard] listening on http://localhost:${this.config.panelPort}/panel`,
      );
    });
  }

  /** 停止 HTTP 服务 */
  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve());
      });
      this.server = null;
    }
    await this.queue.close();
    console.log("[dashboard] stopped");
  }
}


// ── 面板 HTML ──

const PANEL_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>数字员工运营面板</title>
<style>
  :root {
    --bg-root: #0b0e14;
    --bg-card: #141820;
    --bg-hover: #1c2130;
    --border: #232836;
    --border-light: #2a3040;
    --text-primary: #e8ecf2;
    --text-secondary: #8896a8;
    --text-muted: #5a6678;
    --accent: #4f8ff7;
    --accent-dim: #2a5ab0;
    --green: #26b56a;
    --green-bg: rgba(38,181,106,0.12);
    --orange: #f09b3c;
    --orange-bg: rgba(240,155,60,0.12);
    --red: #e85050;
    --red-bg: rgba(232,80,80,0.12);
    --purple: #9b6ff7;
    --purple-bg: rgba(155,111,247,0.12);
    --teal: #2eb8a6;
    --teal-bg: rgba(46,184,166,0.12);
    --radius: 10px;
    --radius-sm: 6px;
    --transition: 0.2s ease;
  }
  [data-theme="light"] {
    --bg-root: #f3f4f6;
    --bg-card: #ffffff;
    --bg-hover: #f9fafb;
    --border: #e5e7eb;
    --border-light: #d1d5db;
    --text-primary: #111827;
    --text-secondary: #4b5563;
    --text-muted: #6b7280;
    --accent: #2563eb;
    --accent-dim: #1d4ed8;
    --green: #16a34a;
    --green-bg: rgba(22,163,74,0.1);
    --orange: #ea580c;
    --orange-bg: rgba(234,88,12,0.1);
    --red: #dc2626;
    --red-bg: rgba(220,38,38,0.1);
    --purple: #7c3aed;
    --purple-bg: rgba(124,58,237,0.1);
    --teal: #0d9488;
    --teal-bg: rgba(13,148,136,0.1);
    --th-bg: #f9fafb;
    --td-border: #f3f4f6;
  }
  [data-theme="dark"] {
    --th-bg: rgba(20,24,32,0.6);
    --td-border: rgba(35,40,54,0.4);
  }
  *, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    background: var(--bg-root);
    color: var(--text-primary);
    line-height: 1.5;
    min-height: 100vh;
    -webkit-font-smoothing: antialiased;
  }

  .container {
    max-width: 1400px;
    margin: 0 auto;
    padding: 24px 32px 48px;
  }

  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 0 12px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 20px;
  }
  .header-left { display: flex; align-items: center; gap: 10px; }
  .header-logo {
    width: 28px; height: 28px; border-radius: 6px;
    background: linear-gradient(135deg, var(--accent), var(--purple));
    display: flex; align-items: center; justify-content: center; font-size: 14px;
  }
  .header h1 { font-size: 16px; font-weight: 600; letter-spacing: -0.3px; }
  .header-right { display: flex; align-items: center; gap: 12px; }
  .live-dot {
    width: 8px; height: 8px; border-radius: 50%; background: var(--green);
    box-shadow: 0 0 6px var(--green); animation: pulse-dot 2s infinite;
  }
  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.4; }
  }
  .live-label { font-size: 13px; color: var(--green); font-weight: 500; }
  .refresh-time {
    font-size: 12px; color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .refresh-indicator {
    display: inline-block; width: 6px; height: 6px; border-radius: 50%;
    background: var(--accent); margin-right: 6px; vertical-align: middle;
    transition: opacity 0.15s;
  }
  .refresh-indicator.flash { opacity: 0.2; }

  .stats-grid {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 10px;
    margin-bottom: 20px;
  }
  .stat-card {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: border-color var(--transition), transform var(--transition);
  }
  .stat-card:hover {
    border-color: var(--border-light);
    transform: translateY(-1px);
  }
  .stat-top {
    display: flex; align-items: center; gap: 6px;
  }
  .stat-icon {
    width: 24px; height: 24px; border-radius: 5px;
    display: flex; align-items: center; justify-content: center;
    flex-shrink: 0;
  }
  .stat-icon svg { width: 12px; height: 12px; }
  .stat-label { font-size: 11px; color: var(--text-muted); font-weight: 500; }
  .stat-bottom {
    display: flex; align-items: baseline; gap: 6px;
    padding-left: 30px;
  }
  .stat-value { font-size: 20px; font-weight: 700; letter-spacing: -0.5px; line-height: 1.2; }
  .stat-sub {
    font-size: 12px; color: var(--text-secondary);
    display: flex; align-items: center; gap: 4px;
  }
  .stat-sub .up { color: var(--green); }
  .stat-sub .down { color: var(--red); }
  .icon-blue { background: rgba(79,143,247,0.15); color: var(--accent); }
  .icon-green { background: var(--green-bg); color: var(--green); }
  .icon-orange { background: var(--orange-bg); color: var(--orange); }
  .icon-purple { background: var(--purple-bg); color: var(--purple); }
  .icon-teal { background: var(--teal-bg); color: var(--teal); }

  /* ── Kanban swimlane ── */
  .kanban-wrapper {
    margin-bottom: 28px;
  }
  .panel {
    background: var(--bg-card);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .panel-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 16px 20px; border-bottom: 1px solid var(--border);
  }
  .panel-header h2 { font-size: 14px; font-weight: 600; color: var(--text-primary); }
  .panel-badge {
    font-size: 11px; padding: 3px 10px; border-radius: 12px;
    font-weight: 500; background: var(--bg-hover); color: var(--text-secondary);
  }
  .panel-badge.active { background: var(--green-bg); color: var(--green); }
  .panel-body { padding: 0; }

  .kanban-container {
    display: flex;
    gap: 12px;
    padding: 16px;
    overflow-x: auto;
    min-height: 260px;
  }
  .kanban-column {
    flex: 1 1 0;
    min-width: 200px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kanban-col-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    margin-bottom: 4px;
  }
  .kanban-col-header .col-title {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 600;
  }
  .kanban-col-header .col-dot {
    width: 8px; height: 8px; border-radius: 3px; flex-shrink: 0;
  }
  .kanban-col-header .col-count {
    font-size: 12px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    padding: 2px 8px;
    border-radius: 10px;
    background: var(--bg-hover);
    color: var(--text-secondary);
  }
  .kanban-col-header.col-waiting { background: var(--orange-bg); }
  .kanban-col-header.col-waiting .col-dot { background: var(--orange); }
  .kanban-col-header.col-waiting .col-count { background: rgba(240,155,60,0.18); color: var(--orange); }
  .kanban-col-header.col-active { background: var(--green-bg); }
  .kanban-col-header.col-active .col-dot { background: var(--green); }
  .kanban-col-header.col-active .col-count { background: rgba(38,181,106,0.18); color: var(--green); }
  .kanban-col-header.col-needs_human { background: var(--purple-bg); }
  .kanban-col-header.col-needs_human .col-dot { background: var(--purple); }
  .kanban-col-header.col-needs_human .col-count { background: rgba(155,111,247,0.18); color: var(--purple); }
  .kanban-col-header.col-done { background: rgba(79,143,247,0.10); }
  .kanban-col-header.col-done .col-dot { background: var(--accent); }
  .kanban-col-header.col-done .col-count { background: rgba(79,143,247,0.15); color: var(--accent); }
  .kanban-col-header.col-failed { background: var(--red-bg); }
  .kanban-col-header.col-failed .col-dot { background: var(--red); }
  .kanban-col-header.col-failed .col-count { background: rgba(232,80,80,0.18); color: var(--red); }
  .kanban-card {
    background: var(--bg-root);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 10px 12px;
    transition: border-color var(--transition), transform var(--transition);
    border-left: 3px solid var(--border);
  }
  .kanban-card:hover {
    border-color: var(--border-light);
    transform: translateY(-1px);
  }
  .kanban-card.card-waiting { border-left-color: var(--orange); }
  .kanban-card.card-active { border-left-color: var(--green); }
  .kanban-card.card-needs_human { border-left-color: var(--purple); }
  .kanban-card.card-done { border-left-color: var(--accent); }
  .kanban-card.card-failed { border-left-color: var(--red); }
  .kanban-card-id {
    font-family: "SF Mono", "Fira Code", "Cascadia Code", monospace;
    font-size: 11px;
    color: var(--text-muted);
    margin-bottom: 4px;
  }
  .kanban-card-title {
    font-size: 13px;
    color: var(--text-primary);
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-bottom: 6px;
  }
  .kanban-card-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 11px;
    color: var(--text-muted);
  }
  .kanban-card-meta .version {
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--bg-hover);
  }
  .kanban-card-meta .duration {
    font-family: "SF Mono", "Fira Code", "Cascadia Code", monospace;
  }
  .kanban-card-meta .running-indicator {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--green);
  }
  .kanban-empty {
    border: 1px dashed var(--border);
    border-radius: var(--radius-sm);
    padding: 24px 12px;
    text-align: center;
    color: var(--text-muted);
    font-size: 12px;
  }
  .kanban-more {
    font-size: 11px;
    color: var(--text-muted);
    text-align: center;
    padding: 4px 0;
  }

  /* ── History table ── */
  .history-section { margin-bottom: 28px; }
  table {
    width: 100%; border-collapse: collapse; font-size: 13px;
    table-layout: fixed;
  }
  thead th {
    text-align: left; padding: 10px 20px;
    font-size: 11px; font-weight: 600; color: var(--text-muted);
    text-transform: uppercase; letter-spacing: 0.5px;
    background: var(--th-bg);
    border-bottom: 1px solid var(--border);
  }
  tbody td {
    padding: 12px 20px; border-bottom: 1px solid var(--td-border);
    color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  tbody tr { transition: background var(--transition); }
  tbody tr:hover { background: var(--bg-hover); }
  tbody tr:last-child td { border-bottom: none; }
  .col-id { width: 100px; font-family: "SF Mono", "Fira Code", "Cascadia Code", monospace; font-size: 12px; }
  .col-title { }
  .col-status { width: 100px; }
  .col-time { width: 140px; }
  .col-duration { width: 90px; }

  .status {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 10px; border-radius: 12px; font-size: 12px; font-weight: 500;
  }
  .status-running { background: var(--green-bg); color: var(--green); }
  .status-waiting { background: var(--orange-bg); color: var(--orange); }
  .status-done { background: rgba(79,143,247,0.12); color: var(--accent); }
  .status-failed, .status-timeout { background: var(--red-bg); color: var(--red); }
  .status-needs_human { background: var(--purple-bg); color: var(--purple); }
  .pulse { width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: pulse-dot 1.5s infinite; }

  .empty-state {
    padding: 48px 20px; text-align: center; color: var(--text-muted);
  }
  .empty-state svg { width: 48px; height: 48px; margin-bottom: 12px; opacity: 0.3; }
  .empty-state p { font-size: 13px; }

  .error-state {
    padding: 32px 20px; text-align: center; color: var(--red);
    background: var(--red-bg); border-radius: var(--radius-sm);
    margin: 16px 20px;
  }
  .error-state p { font-size: 13px; }

  .duration { font-family: "SF Mono", "Fira Code", "Cascadia Code", monospace; font-size: 12px; }
  .task-id { font-family: "SF Mono", "Fira Code", "Cascadia Code", monospace; font-size: 12px; color: var(--accent); }

  .theme-toggle {
    position: relative; width: 44px; height: 24px; border-radius: 12px;
    background: var(--bg-hover); border: 1px solid var(--border); cursor: pointer;
    transition: all var(--transition); flex-shrink: 0;
  }
  .theme-toggle:hover { border-color: var(--border-light); }
  .theme-toggle::after {
    content: ''; position: absolute; top: 3px; left: 3px;
    width: 16px; height: 16px; border-radius: 50%; background: var(--accent);
    transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1);
  }
  [data-theme="light"] .theme-toggle::after { transform: translateX(20px); }
  .theme-icons {
    position: absolute; top: 0; left: 0; width: 100%; height: 100%;
    display: flex; align-items: center; justify-content: space-between;
    padding: 0 6px; pointer-events: none;
  }
  .theme-icons svg { width: 12px; height: 12px; opacity: 0.5; }
  [data-theme="light"] .theme-icons svg.sun { opacity: 1; }
  [data-theme="dark"] .theme-icons svg.moon, :root:not([data-theme]) .theme-icons svg.moon { opacity: 1; }

  .fade-in { animation: fadeIn 0.4s ease; }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }

  .error-overlay {
    margin: 0 20px 16px; padding: 12px 16px;
    background: var(--red-bg); border: 1px solid rgba(232,80,80,0.2);
    border-radius: var(--radius-sm); color: var(--red); font-size: 13px;
  }

  @media (max-width: 1200px) {
    .stats-grid { grid-template-columns: repeat(3, 1fr); }
  }
  @media (max-width: 900px) {
    .container { padding: 16px; }
    .stats-grid { grid-template-columns: repeat(2, 1fr); }
    thead th, tbody td { padding: 10px 14px; }
    .kanban-container { flex-wrap: wrap; }
    .kanban-column { min-width: 160px; flex: 1 1 calc(50% - 12px); }
  }
  @media (max-width: 600px) {
    .stats-grid { grid-template-columns: 1fr; }
    .header { flex-direction: column; align-items: flex-start; gap: 12px; }
    .kanban-container { flex-direction: column; }
    .kanban-column { min-width: 100%; }
  }
</style>
</head>
<body>
<div class="container">
  <header class="header">
    <div class="header-left">
      <div class="header-logo">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="8" y1="6" x2="16" y2="6"/><line x1="8" y1="18" x2="16" y2="18"/></svg>
      </div>
      <h1>数字员工运营面板</h1>
    </div>
    <div class="header-right">
      <div class="live-dot"></div>
      <span class="live-label">系统运行中</span>
      <span class="refresh-time" id="updatedAt">--</span>
      <button class="theme-toggle" id="themeToggle" title="切换主题" aria-label="切换深色/浅色主题">
        <span class="theme-icons">
          <svg class="sun" viewBox="0 0 24 24" fill="none" stroke="var(--orange)" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
          <svg class="moon" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" stroke-width="2"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
        </span>
      </button>
    </div>
  </header>

  <div class="stats-grid" id="statsGrid"></div>

  <div class="kanban-wrapper">
    <div class="panel">
      <div class="panel-header">
        <h2>任务泳道</h2>
        <span class="panel-badge" id="totalBadge">0 任务</span>
      </div>
      <div class="panel-body">
        <div class="kanban-container" id="kanbanContainer"></div>
      </div>
    </div>
  </div>

  <div class="history-section">
    <div class="panel">
      <div class="panel-header">
        <h2>历史任务记录</h2>
        <span class="panel-badge" id="resultsBadge">0</span>
      </div>
      <div class="panel-body">
        <table>
          <thead><tr><th class="col-id">任务ID</th><th class="col-title">标题</th><th class="col-status">状态</th><th class="col-time">完成时间</th><th class="col-duration">耗时</th></tr></thead>
          <tbody id="resultsTable"><tr><td colspan="5"><div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><p>暂无历史记录</p></div></td></tr></tbody>
        </table>
      </div>
    </div>
  </div>
</div>

<script>
(function() {
  var saved = localStorage.getItem('panel-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
})();

document.getElementById('themeToggle').addEventListener('click', function() {
  var current = document.documentElement.getAttribute('data-theme');
  var next = current === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('panel-theme', next);
});

function formatDuration(ms) {
  if (!ms || ms <= 0) return '-';
  var s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  var m = Math.floor(s / 60);
  if (m < 60) return m + 'min ' + (s % 60) + 's';
  var h = Math.floor(m / 60);
  return h + 'h ' + (m % 60) + 'min';
}

function formatTime(ts) {
  if (!ts) return '-';
  return new Date(ts).toLocaleString('zh-CN');
}

function statusBadge(status) {
  var labels = { running: '执行中', done: '完成', failed: '失败', timeout: '超时', needs_human: '等待确认' };
  var label = labels[status] || status;
  var dot = status === 'running' ? '<span class="pulse"></span>' : '';
  return '<span class="status status-' + status + '">' + dot + label + '</span>';
}

function renderStats(statsResp, statusResp) {
  var today = statsResp.todayCompleted || 0;
  var week = statsResp.weekCompleted || 0;
  var total = statsResp.totalCompleted || 0;
  var success = statsResp.successCount || 0;
  var avgMs = statsResp.avgDurationMs || 0;
  var rate = total > 0 ? Math.round((success / total) * 100) : 0;

  document.getElementById('statsGrid').innerHTML =
    '<div class="stat-card fade-in">' +
      '<div class="stat-top">' +
        '<div class="stat-icon icon-teal"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg></div>' +
        '<div class="stat-label">今日完成</div>' +
      '</div>' +
      '<div class="stat-bottom"><div class="stat-value" style="color:var(--teal)">' + today + '</div></div>' +
    '</div>' +
    '<div class="stat-card fade-in">' +
      '<div class="stat-top">' +
        '<div class="stat-icon icon-purple"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></div>' +
        '<div class="stat-label">本周完成</div>' +
      '</div>' +
      '<div class="stat-bottom"><div class="stat-value" style="color:var(--purple)">' + week + '</div></div>' +
    '</div>' +
    '<div class="stat-card fade-in">' +
      '<div class="stat-top">' +
        '<div class="stat-icon icon-blue"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg></div>' +
        '<div class="stat-label">累计完成</div>' +
      '</div>' +
      '<div class="stat-bottom"><div class="stat-value" style="color:var(--accent)">' + total + '</div></div>' +
    '</div>' +
    '<div class="stat-card fade-in">' +
      '<div class="stat-top">' +
        '<div class="stat-icon icon-green"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg></div>' +
        '<div class="stat-label">成功率</div>' +
      '</div>' +
      '<div class="stat-bottom"><div class="stat-value" style="color:var(--green)">' + rate + '%</div>' +
        '<div class="stat-sub"><span class="up">' + success + '</span>/ ' + total + '</div>' +
      '</div>' +
    '</div>' +
    '<div class="stat-card fade-in">' +
      '<div class="stat-top">' +
        '<div class="stat-icon icon-orange"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></div>' +
        '<div class="stat-label">平均耗时</div>' +
      '</div>' +
      '<div class="stat-bottom"><div class="stat-value" style="color:var(--orange)">' + formatDuration(avgMs) + '</div></div>' +
    '</div>';
}

function renderKanban(statusResp, statsResp) {
  var qc = statusResp.queueCounts || {};
  var workers = statusResp.workers || [];
  var waitingCount = statusResp.waitingCount || 0;
  var recentTasks = statsResp.recentTasks || [];

  var waiting = qc.waiting || 0;
  var active = qc.active || 0;
  var totalActive = waiting + active + waitingCount;

  // Update total badge
  var badge = document.getElementById('totalBadge');
  badge.textContent = totalActive > 0 ? totalActive + ' 活跃' : '0 任务';
  badge.className = totalActive > 0 ? 'panel-badge active' : 'panel-badge';

  // Separate recent tasks by status
  var doneTasks = recentTasks.filter(function(t) { return t.status === 'done'; }).slice(0, 10);
  var failedTasks = recentTasks.filter(function(t) { return t.status === 'failed' || t.status === 'timeout'; }).slice(0, 10);

  var container = document.getElementById('kanbanContainer');

  var columns = [
    { key: 'waiting', label: '等待中', count: waiting, hasCards: false, cards: '' },
    { key: 'active', label: '执行中', count: workers.length, hasCards: false, cards: '' },
    { key: 'needs_human', label: '等待确认', count: waitingCount, hasCards: false, cards: '' },
    { key: 'done', label: '已完成', count: doneTasks.length, hasCards: false, cards: '' },
    { key: 'failed', label: '失败', count: failedTasks.length, hasCards: false, cards: '' }
  ];

  // Build cards for active workers
  columns[1].cards = workers.map(function(w) {
    columns[1].hasCards = true;
    return '<div class="kanban-card card-active fade-in">' +
      '<div class="kanban-card-id">#' + (w.taskId || '-') + '</div>' +
      '<div class="kanban-card-title">' + (w.title || '-') + '</div>' +
      '<div class="kanban-card-meta">' +
        '<span class="version">v' + (w.version || '0') + '</span>' +
        '<span class="running-indicator"><span class="pulse" style="width:5px;height:5px"></span>' + formatDuration(w.duration) + '</span>' +
      '</div>' +
    '</div>';
  }).join('');

  // Build cards for done tasks
  columns[3].cards = doneTasks.map(function(t) {
    columns[3].hasCards = true;
    return '<div class="kanban-card card-done fade-in">' +
      '<div class="kanban-card-id">#' + (t.taskId || '-') + '</div>' +
      '<div class="kanban-card-title">' + (t.title || '-') + '</div>' +
      '<div class="kanban-card-meta">' +
        '<span class="duration">' + formatDuration(t.duration) + '</span>' +
      '</div>' +
    '</div>';
  }).join('');

  // Build cards for failed tasks
  columns[4].cards = failedTasks.map(function(t) {
    columns[4].hasCards = true;
    return '<div class="kanban-card card-failed fade-in">' +
      '<div class="kanban-card-id">#' + (t.taskId || '-') + '</div>' +
      '<div class="kanban-card-title">' + (t.title || '-') + '</div>' +
      '<div class="kanban-card-meta">' +
        '<span class="duration">' + formatDuration(t.duration) + '</span>' +
      '</div>' +
    '</div>';
  }).join('');

  // For waiting / needs_human columns, show count-only placeholders
  // waiting
  if (waiting > 0) {
    columns[0].hasCards = true;
    columns[0].cards = '';
    for (var i = 0; i < Math.min(waiting, 5); i++) {
      columns[0].cards += '<div class="kanban-card card-waiting">' +
        '<div class="kanban-card-id" style="color:var(--orange)">排队 #' + (i + 1) + '</div>' +
        '<div class="kanban-card-title" style="color:var(--text-muted)">等待调度...</div>' +
      '</div>';
    }
    if (waiting > 5) {
      columns[0].cards += '<div class="kanban-more">+' + (waiting - 5) + ' 更多</div>';
    }
  }
  // needs_human
  if (waitingCount > 0) {
    columns[2].hasCards = true;
    columns[2].cards = '';
    for (var j = 0; j < Math.min(waitingCount, 5); j++) {
      columns[2].cards += '<div class="kanban-card card-needs_human">' +
        '<div class="kanban-card-id" style="color:var(--purple)">确认 #' + (j + 1) + '</div>' +
        '<div class="kanban-card-title" style="color:var(--text-muted)">等待人工确认...</div>' +
      '</div>';
    }
    if (waitingCount > 5) {
      columns[2].cards += '<div class="kanban-more">+' + (waitingCount - 5) + ' 更多</div>';
    }
  }

  container.innerHTML = columns.map(function(col) {
    return '<div class="kanban-column">' +
      '<div class="kanban-col-header col-' + col.key + '">' +
        '<div class="col-title"><span class="col-dot"></span>' + col.label + '</div>' +
        '<span class="col-count">' + col.count + '</span>' +
      '</div>' +
      (col.hasCards ? col.cards : '<div class="kanban-empty">暂无任务</div>') +
    '</div>';
  }).join('');
}

function renderResults(tasks) {
  var tbody = document.getElementById('resultsTable');
  var badge = document.getElementById('resultsBadge');

  if (tasks && tasks.length > 0) {
    badge.textContent = tasks.length + ' 条';
    tbody.innerHTML = tasks.slice(0, 20).map(function(r, i) {
      return '<tr class="fade-in" style="animation-delay:' + (i * 0.02) + 's">' +
        '<td class="col-id"><span class="task-id">' + (r.taskId || '-') + '</span></td>' +
        '<td class="col-title">' + (r.title || '-') + '</td>' +
        '<td class="col-status">' + statusBadge(r.status) + '</td>' +
        '<td class="col-time">' + formatTime(r.completedAt) + '</td>' +
        '<td class="col-duration"><span class="duration">' + formatDuration(r.duration) + '</span></td>' +
        '</tr>';
    }).join('');
  } else {
    badge.textContent = '0';
    tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg><p>暂无历史记录</p></div></td></tr>';
  }
}

var loadError = null;

async function refresh() {
  try {
    var resp = await Promise.all([
      fetch('/api/panel/status').then(function(r) { return r.json(); }),
      fetch('/api/panel/stats').then(function(r) { return r.json(); }),
    ]);
    var statusResp = resp[0];
    var statsResp = resp[1];
    loadError = null;

    document.getElementById('updatedAt').innerHTML =
      '<span class="refresh-indicator"></span> ' + formatTime(statusResp.updatedAt);

    renderStats(statsResp, statusResp);
    renderKanban(statusResp, statsResp);
    renderResults(statsResp.recentTasks);

  } catch (err) {
    loadError = err.message;
    document.getElementById('updatedAt').innerHTML = '连接失败';
  }
}

refresh();
setInterval(refresh, __REFRESH_INTERVAL_MS__);
</script>
</body>
</html>`;

