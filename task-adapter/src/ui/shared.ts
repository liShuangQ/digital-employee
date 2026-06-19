/**
 * UI 共享 —— CSS 变量主题 + 公共组件函数
 *
 * 主题体系对标 service/dashboard.ts：data-theme 切换深色/浅色，localStorage 记忆。
 * 状态色：wait=橙 doing=蓝 done=绿 closed=红 cancel=灰 needs_human=紫。
 */

/** CSS 变量 + 基础样式（深色为默认，[data-theme="light"] 覆盖） */
export const SHARED_CSS = `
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
  --green: #26b56a;
  --green-bg: rgba(38,181,106,0.12);
  --orange: #f09b3c;
  --orange-bg: rgba(240,155,60,0.12);
  --red: #e85050;
  --red-bg: rgba(232,80,80,0.12);
  --purple: #9b6ff7;
  --purple-bg: rgba(155,111,247,0.12);
  --teal: #2eb8a6;
  --radius: 10px;
  --radius-sm: 6px;
  --transition: 0.2s ease;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  --th-bg: rgba(20,24,32,0.6);
  --td-border: rgba(35,40,54,0.4);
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
  --green: #16a34a;
  --green-bg: rgba(22,163,74,0.1);
  --orange: #ea580c;
  --orange-bg: rgba(234,88,12,0.1);
  --red: #dc2626;
  --red-bg: rgba(220,38,38,0.1);
  --purple: #7c3aed;
  --purple-bg: rgba(124,58,237,0.1);
  --teal: #0d9488;
  --th-bg: #f9fafb;
  --td-border: #f3f4f6;
}
*, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
body {
  font-family: var(--font);
  background: var(--bg-root);
  color: var(--text-primary);
  line-height: 1.5;
  min-height: 100vh;
  -webkit-font-smoothing: antialiased;
}

/* ── 通用布局 ── */
.container { max-width: 1280px; margin: 0 auto; padding: 24px 32px 48px; }
.header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 0 12px; border-bottom: 1px solid var(--border); margin-bottom: 20px;
}
.header-left { display: flex; align-items: center; gap: 10px; }
.header-logo {
  width: 28px; height: 28px; border-radius: 6px;
  background: linear-gradient(135deg, var(--accent), var(--purple));
  display: flex; align-items: center; justify-content: center; font-size: 14px;
}
.header h1 { font-size: 16px; font-weight: 600; letter-spacing: -0.3px; }
.header-right { display: flex; align-items: center; gap: 12px; }
.header-info { font-size: 12px; color: var(--text-muted); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }

/* ── 面板卡片 ── */
.panel {
  background: var(--bg-card); border: 1px solid var(--border);
  border-radius: var(--radius); overflow: hidden; margin-bottom: 20px;
}
.panel-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 20px; border-bottom: 1px solid var(--border);
}
.panel-header h2 { font-size: 14px; font-weight: 600; color: var(--text-primary); }
.panel-badge {
  font-size: 11px; padding: 3px 10px; border-radius: 12px; font-weight: 500;
  background: var(--bg-hover); color: var(--text-secondary);
}
.panel-body { padding: 20px; }

/* ── 徽章 ── */
.status {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 10px; border-radius: 12px; font-size: 12px; font-weight: 500;
}
.status::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.status-wait { background: var(--orange-bg); color: var(--orange); }
.status-doing { background: rgba(79,143,247,0.12); color: var(--accent); }
.status-done { background: var(--green-bg); color: var(--green); }
.status-closed { background: var(--red-bg); color: var(--red); }
.status-cancel { background: var(--bg-hover); color: var(--text-secondary); }
.status-needs_human { background: var(--purple-bg); color: var(--purple); }

.pri {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 28px; height: 22px; border-radius: 5px; font-size: 11px; font-weight: 700; padding: 0 6px;
}
.pri-1 { background: var(--red-bg); color: var(--red); }
.pri-2 { background: var(--orange-bg); color: var(--orange); }
.pri-3 { background: var(--bg-hover); color: var(--text-secondary); }
.pri-4 { background: var(--bg-hover); color: var(--text-muted); }

/* ── chip（路由标记 / 角色） ── */
.chip {
  display: inline-flex; align-items: center; gap: 4px;
  padding: 2px 8px; border-radius: 5px; font-size: 11px; font-weight: 500;
  background: var(--bg-hover); color: var(--text-secondary); margin: 2px 4px 2px 0;
}
.chip code { font-family: "SF Mono", Menlo, Consolas, monospace; color: var(--accent); }
.chip-note { color: var(--text-muted); font-size: 10px; margin-left: 2px; }

/* ── 按钮 ── */
.btn {
  padding: 8px 16px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-card); color: var(--text-primary); font-size: 13px; font-weight: 500;
  cursor: pointer; transition: all var(--transition); display: inline-flex; align-items: center; gap: 6px;
  font-family: var(--font); text-decoration: none;
}
.btn:hover { border-color: var(--border-light); background: var(--bg-hover); }
.btn-primary { background: var(--accent); color: #fff; border-color: var(--accent); }
.btn-primary:hover { background: var(--accent); opacity: 0.9; }
.btn-danger { color: var(--red); border-color: var(--red); }
.btn-danger:hover { background: var(--red-bg); }
.btn-sm { padding: 5px 10px; font-size: 12px; }

/* ── 输入 ── */
.input, .textarea, .select {
  width: 100%; padding: 9px 12px; border: 1px solid var(--border); border-radius: var(--radius-sm);
  background: var(--bg-root); color: var(--text-primary); font-size: 13px; font-family: var(--font);
  outline: none; transition: border-color var(--transition);
}
.input:focus, .textarea:focus, .select:focus { border-color: var(--accent); }
.textarea { resize: vertical; min-height: 100px; font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 12px; }
label { font-size: 12px; color: var(--text-muted); font-weight: 500; display: block; margin-bottom: 6px; }

/* ── 表格 ── */
table { width: 100%; border-collapse: collapse; font-size: 13px; }
thead th {
  text-align: left; padding: 10px 16px; font-size: 11px; font-weight: 600; color: var(--text-muted);
  text-transform: uppercase; letter-spacing: 0.5px; background: var(--th-bg); border-bottom: 1px solid var(--border);
}
tbody td { padding: 12px 16px; border-bottom: 1px solid var(--td-border); color: var(--text-secondary); vertical-align: top; }
tbody tr:hover { background: var(--bg-hover); }
tbody tr:last-child td { border-bottom: none; }
.task-title { font-weight: 500; color: var(--text-primary); }
.task-id { font-family: "SF Mono", Menlo, Consolas, monospace; font-size: 12px; color: var(--accent); }

/* ── 主题切换 ── */
.theme-toggle {
  position: relative; width: 44px; height: 24px; border-radius: 12px;
  background: var(--bg-hover); border: 1px solid var(--border); cursor: pointer;
  transition: all var(--transition); flex-shrink: 0;
}
.theme-toggle::after {
  content: ''; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px;
  border-radius: 50%; background: var(--accent); transition: transform 0.25s cubic-bezier(0.4,0,0.2,1);
}
[data-theme="light"] .theme-toggle::after { transform: translateX(20px); }

/* ── 空状态 ── */
.empty-state { padding: 48px 20px; text-align: center; color: var(--text-muted); font-size: 13px; }

/* ── 时间线 ── */
.timeline-item { display: flex; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--td-border); }
.timeline-item:last-child { border-bottom: none; }
.timeline-actor { font-weight: 600; min-width: 80px; }
.timeline-actor.is-human { color: var(--teal); }
.timeline-actor.is-ai { color: var(--accent); }
.timeline-action { font-size: 11px; color: var(--text-muted); margin-top: 2px; }
.timeline-content { color: var(--text-secondary); font-size: 13px; white-space: pre-wrap; word-break: break-word; }
.timeline-time { font-size: 11px; color: var(--text-muted); font-family: "SF Mono", Menlo, Consolas, monospace; margin-top: 4px; }

/* ── 结果卡 ── */
.result-card { padding: 14px 16px; border-radius: var(--radius-sm); border-left: 3px solid; }
.result-card.done { background: var(--green-bg); border-left-color: var(--green); }
.result-card.failed { background: var(--red-bg); border-left-color: var(--red); }
.result-card.timeout { background: var(--orange-bg); border-left-color: var(--orange); }
.result-title { font-weight: 600; margin-bottom: 8px; }
.result-card.done .result-title { color: var(--green); }
.result-card.failed .result-title { color: var(--red); }
.result-card.timeout .result-title { color: var(--orange); }
.result-row { font-size: 13px; color: var(--text-secondary); margin: 4px 0; }
.result-row .duration { font-family: "SF Mono", Menlo, Consolas, monospace; color: var(--text-muted); }

/* ── 统计卡 ── */
.stats-grid { display: grid; grid-template-columns: repeat(5,1fr); gap: 10px; margin-bottom: 20px; }
.stat-card {
  background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--radius-sm);
  padding: 12px 14px; display: flex; flex-direction: column; gap: 4px;
}
.stat-value { font-size: 22px; font-weight: 700; letter-spacing: -0.5px; }
.stat-label { font-size: 11px; color: var(--text-muted); font-weight: 500; }

.fade-in { animation: fadeIn 0.4s ease; }
@keyframes fadeIn { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: var(--border-light); border-radius: 4px; }

@media (max-width: 900px) {
  .container { padding: 16px; }
  .stats-grid { grid-template-columns: repeat(2,1fr); }
}
`;

/** 注入到页面的主题初始化 + 切换脚本 */
export const THEME_SCRIPT = `
(function() {
  var saved = localStorage.getItem('adapter-theme') || 'dark';
  document.documentElement.setAttribute('data-theme', saved);
})();
function toggleTheme() {
  var cur = document.documentElement.getAttribute('data-theme');
  var next = cur === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('adapter-theme', next);
}
`;

/**
 * 公共客户端 JS 工具函数（作为字符串注入页面 <script>）。
 * 含：esc / formatDate / formatDuration / statusBadge / priBadge / statusLabel / 推断 needs_human
 */
export const CLIENT_UTILS = `
function esc(s){ if(s==null) return ''; var d=document.createElement('div'); d.textContent=String(s); return d.innerHTML; }
function formatDate(d){ if(!d) return '-'; return String(d).replace('T',' ').slice(0,16); }
function formatDuration(ms){ if(!ms||ms<=0) return '-'; var s=Math.floor(ms/1000); if(s<60) return s+'s'; var m=Math.floor(s/60); if(m<60) return m+'min '+(s%60)+'s'; var h=Math.floor(m/60); return h+'h '+(m%60)+'min'; }
function statusLabel(s){ return ({wait:'待处理',doing:'进行中',done:'已完成',closed:'已关闭',cancel:'已取消',needs_human:'等待确认'}[s])||s; }
function statusBadge(s){ return '<span class="status status-'+s+'">'+statusLabel(s)+'</span>'; }
function priBadge(p){ return '<span class="pri pri-'+p+'">P'+p+'</span>'; }
// needs_human 推断：doing 且 assignedTo !== AI 账号 且 有 [需要确认] 评论
function inferDisplayStatus(t, aiAccount){
  if(t.status!=='doing') return t.status;
  var hasNH=(t.actions||[]).some(function(a){ return a.comment && a.comment.indexOf('[需要确认]')===0; });
  if(hasNH && t.assignedTo!==aiAccount) return 'needs_human';
  return t.status;
}
`;
