/**
 * 任务看板页 —— 列表 / 过滤 / 统计 / 创建 / 视图切换
 */

import { SHARED_CSS, THEME_SCRIPT, CLIENT_UTILS } from "./shared.js";
import { getConfig } from "../config.js";

export function renderBoard(): string {
  const cfg = getConfig();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务平台管理</title>
<style>${SHARED_CSS}
.toolbar { display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:16px; }
.toolbar .input, .toolbar .select { width:auto; min-width:120px; }
.view-tabs { display:flex; gap:4px; }
.view-tabs .btn { padding:5px 12px; font-size:12px; }
.view-tabs .btn.active { background:var(--accent); color:#fff; border-color:var(--accent); }
.kanban-container { display:flex; gap:12px; overflow-x:auto; padding-bottom:8px; min-height:200px; }
.kanban-column { flex:1 1 0; min-width:200px; display:flex; flex-direction:column; gap:8px; }
.kanban-col-header { display:flex; align-items:center; justify-content:space-between; padding:8px 12px; border-radius:var(--radius-sm); margin-bottom:4px; }
.kanban-card { background:var(--bg-root); border:1px solid var(--border); border-radius:var(--radius-sm); padding:10px 12px; border-left:3px solid var(--border); }
.kanban-card.card-wait { border-left-color:var(--orange); }
.kanban-card.card-doing { border-left-color:var(--accent); }
.kanban-card.card-done { border-left-color:var(--green); }
.kanban-card.card-needs_human { border-left-color:var(--purple); }
.kanban-card.card-closed { border-left-color:var(--red); }
.kanban-card-title { font-size:13px; color:var(--text-primary); font-weight:500; margin-bottom:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.kanban-card-meta { font-size:11px; color:var(--text-muted); display:flex; gap:8px; align-items:center; }
.modal-overlay { position:fixed; inset:0; background:rgba(0,0,0,.5); z-index:200; display:none; align-items:flex-start; justify-content:center; padding-top:60px; }
.modal-overlay.active { display:flex; }
.modal { background:var(--bg-card); border:1px solid var(--border); border-radius:var(--radius); width:600px; max-width:92vw; padding:24px; }
.modal-header { display:flex; align-items:center; justify-content:space-between; margin-bottom:20px; }
.modal-header h3 { font-size:16px; font-weight:700; }
.modal-close { background:none; border:none; color:var(--text-muted); font-size:22px; cursor:pointer; }
.form-group { margin-bottom:16px; }
.form-row3 { display:grid; grid-template-columns:1fr 1fr 1fr; gap:12px; }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <div class="header-left">
      <div class="header-logo">📋</div>
      <h1>任务平台管理</h1>
    </div>
    <div class="header-right">
      <span class="header-info">AI: ${cfg.assignedTo} · Token: ${cfg.apiToken}</span>
      <button class="theme-toggle" onclick="toggleTheme()" title="切换主题"></button>
    </div>
  </div>

  <div class="toolbar">
    <input class="input" id="search" placeholder="🔍 搜索标题..." oninput="render()">
    <select class="select" id="filterStatus" onchange="render()">
      <option value="">全部状态</option>
      <option value="wait">待处理</option>
      <option value="doing">进行中</option>
      <option value="needs_human">等待确认</option>
      <option value="done">已完成</option>
      <option value="closed">已关闭</option>
      <option value="cancel">已取消</option>
    </select>
    <select class="select" id="filterAssignee" onchange="render()">
      <option value="">全部指派</option>
      <option value="${cfg.assignedTo}">${cfg.assignedTo} (AI)</option>
      ${cfg.accounts.humans.map((h) => `<option value="${h}">${h}</option>`).join("")}
    </select>
    <div class="view-tabs">
      <button class="btn active" id="tabTable" onclick="setView('table')">表格</button>
      <button class="btn" id="tabKanban" onclick="setView('kanban')">看板</button>
    </div>
    <button class="btn btn-primary" onclick="openModal()">+ 创建任务</button>
  </div>

  <div class="stats-grid" id="stats"></div>

  <div class="panel">
    <div class="panel-header">
      <h2>任务列表</h2>
      <span class="panel-badge" id="taskCount">0</span>
    </div>
    <div class="panel-body" id="taskArea"></div>
  </div>
</div>

<!-- 创建任务弹窗 -->
<div class="modal-overlay" id="modalOverlay" onclick="if(event.target===this)closeModal()">
  <div class="modal">
    <div class="modal-header">
      <h3>创建新任务</h3>
      <button class="modal-close" onclick="closeModal()">&times;</button>
    </div>
    <form id="createForm">
      <div class="form-group">
        <label>任务标题</label>
        <input class="input" id="fTitle" placeholder="请输入任务标题" required>
      </div>
      <div class="form-group">
        <label>任务描述 <span style="color:var(--text-muted);font-weight:400">— 用 @repo / @subproject / @call 指定路由（@repo 对应 repos.jsonc 的 key）</span></label>
        <textarea class="textarea" id="fDesc" placeholder="@repo: test&#10;@subproject: root&#10;&#10;具体任务内容..."></textarea>
      </div>
      <div class="form-group">
        <label>附件 <span style="color:var(--text-muted);font-weight:400">— 可选，支持多文件</span></label>
        <input class="input" type="file" id="fFiles" multiple>
      </div>
      <div class="form-row3">
        <div class="form-group">
          <label>优先级</label>
          <select class="select" id="fPriority">
            <option value="1">P1 最高</option><option value="2">P2 高</option><option value="3" selected>P3 中</option><option value="4">P4 低</option>
          </select>
        </div>
        <div class="form-group">
          <label>类型</label>
          <select class="select" id="fType">
            <option value="开发">开发</option><option value="测试">测试</option><option value="需求分析">需求分析</option>
          </select>
        </div>
        <div class="form-group">
          <label>分配给</label>
          <select class="select" id="fAssigned">
            <option value="${cfg.assignedTo}">${cfg.assignedTo}（AI）</option>
            ${cfg.accounts.humans.map((h) => `<option value="${h}">${h}</option>`).join("")}
          </select>
        </div>
      </div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:8px">
        <button type="button" class="btn" onclick="closeModal()">取消</button>
        <button type="submit" class="btn btn-primary">创建任务</button>
      </div>
    </form>
  </div>
</div>

<script>
const TOKEN = ${JSON.stringify(cfg.apiToken)};
const AI_ACCOUNT = ${JSON.stringify(cfg.assignedTo)};
const ROLE_MAP = ${JSON.stringify(cfg.roleMapping)};
${THEME_SCRIPT}
${CLIENT_UTILS}

let allTasks = [];
let currentView = 'table';

async function loadTasks() {
  try {
    const resp = await fetch('/api/tasks', { headers: { Token: TOKEN } });
    const data = await resp.json();
    allTasks = data.tasks || [];
  } catch(e) {
    document.getElementById('taskArea').innerHTML = '<div class="empty-state">加载失败：'+esc(e.message)+'</div>';
    return;
  }
  render();
}

function roleChip(type) {
  const role = ROLE_MAP[type];
  if (!role) return '<span class="chip">'+esc(type||'-')+'</span>';
  return '<span class="chip">'+esc(type)+' → <code>'+esc(role)+'</code></span>';
}

function getFiltered() {
  const q = document.getElementById('search').value.trim().toLowerCase();
  const st = document.getElementById('filterStatus').value;
  const as = document.getElementById('filterAssignee').value;
  let list = allTasks.map(t => ({ ...t, _ds: inferDisplayStatus(t, AI_ACCOUNT) }));
  if (q) list = list.filter(t => t.title.toLowerCase().includes(q));
  if (st) list = list.filter(t => t._ds === st);
  if (as) list = list.filter(t => t.assignedTo === as);
  const order = { wait:0, doing:1, needs_human:2, done:3, closed:4, cancel:5 };
  list.sort((a,b) => (order[a._ds]??9) - (order[b._ds]??9) || b.id - a.id);
  return list;
}

function render() {
  // 统计
  const ds = allTasks.map(t => inferDisplayStatus(t, AI_ACCOUNT));
  const stats = {
    wait: ds.filter(s=>s==='wait').length,
    doing: ds.filter(s=>s==='doing').length,
    needs_human: ds.filter(s=>s==='needs_human').length,
    done: ds.filter(s=>s==='done').length,
    closed: ds.filter(s=>s==='closed'||s==='cancel').length,
  };
  document.getElementById('stats').innerHTML =
    statCard(stats.wait,'待处理','var(--orange)')+
    statCard(stats.doing,'进行中','var(--accent)')+
    statCard(stats.needs_human,'等待确认','var(--purple)')+
    statCard(stats.done,'已完成','var(--green)')+
    statCard(stats.closed,'已关闭','var(--text-secondary)');

  const list = getFiltered();
  document.getElementById('taskCount').textContent = list.length + ' 项';

  if (currentView === 'table') renderTable(list);
  else renderKanban(list);
}

function statCard(n,label,color){
  return '<div class="stat-card fade-in"><div class="stat-value" style="color:'+color+'">'+n+'</div><div class="stat-label">'+label+'</div></div>';
}

function renderTable(list) {
  const area = document.getElementById('taskArea');
  if (list.length === 0) { area.innerHTML = '<div class="empty-state">暂无任务，点击「创建任务」开始</div>'; return; }
  area.innerHTML = '<table><thead><tr><th style="width:70px">ID</th><th>标题</th><th style="width:90px">状态</th><th style="width:120px">类型</th><th style="width:60px">优先级</th><th style="width:100px">指派</th><th style="width:120px">创建时间</th><th style="width:120px">操作</th></tr></thead><tbody>' +
    list.map(t => '<tr>' +
      '<td><a class="task-id" href="/task/'+t.id+'">#'+t.id+'</a></td>' +
      '<td><div class="task-title"><a href="/task/'+t.id+'" style="color:inherit">'+esc(t.title)+'</a></div>' +
        (t.desc?'<div style="font-size:11px;color:var(--text-muted);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px">'+esc(t.desc.slice(0,80))+(t.desc.length>80?'…':'')+'</div>':'') +
      '</td>' +
      '<td>'+statusBadge(t._ds)+'</td>' +
      '<td>'+roleChip(t.type)+'</td>' +
      '<td>'+priBadge(t.priority)+'</td>' +
      '<td style="color:var(--text-secondary)">'+esc(t.assignedTo)+'</td>' +
      '<td style="font-size:12px;color:var(--text-muted)">'+formatDate(t.openedDate)+'</td>' +
      '<td><div style="display:flex;gap:6px">' +
        '<a class="btn btn-sm" href="/task/'+t.id+'">详情</a>' +
        (t.status!=='wait'?'<button class="btn btn-sm" onclick="resetTask('+t.id+')">重置</button>':'') +
        '<button class="btn btn-sm btn-danger" onclick="delTask('+t.id+')">删除</button>' +
      '</div></td>' +
    '</tr>').join('') + '</tbody></table>';
}

function renderKanban(list) {
  const cols = ['wait','doing','needs_human','done','closed'];
  const labels = {wait:'待处理',doing:'进行中',needs_human:'等待确认',done:'已完成',closed:'已关闭'};
  const area = document.getElementById('taskArea');
  area.innerHTML = '<div class="kanban-container">' + cols.map(c => {
    const items = list.filter(t => (c==='closed' ? (t._ds==='closed'||t._ds==='cancel') : t._ds===c));
    return '<div class="kanban-column">' +
      '<div class="kanban-col-header status status-'+c+'">'+labels[c]+'<span class="panel-badge">'+items.length+'</span></div>' +
      (items.length ? items.map(t =>
        '<a href="/task/'+t.id+'" class="kanban-card card-'+t._ds+'" style="display:block;text-decoration:none;color:inherit">' +
          '<div class="kanban-card-title">'+esc(t.title)+'</div>' +
          '<div class="kanban-card-meta">#'+t.id+' · '+priBadge(t.priority)+' · '+esc(t.assignedTo)+'</div>' +
        '</a>'
      ).join('') : '<div style="font-size:12px;color:var(--text-muted);padding:8px">暂无</div>') +
    '</div>';
  }).join('') + '</div>';
}

function setView(v) {
  currentView = v;
  document.getElementById('tabTable').classList.toggle('active', v==='table');
  document.getElementById('tabKanban').classList.toggle('active', v==='kanban');
  render();
}

// ── 创建任务 ──
function openModal() { document.getElementById('modalOverlay').classList.add('active'); }
function closeModal() { document.getElementById('modalOverlay').classList.remove('active'); }

document.getElementById('createForm').addEventListener('submit', async e => {
  e.preventDefault();
  const title = document.getElementById('fTitle').value.trim();
  if (!title) return;
  const resp = await fetch('/internal/tasks', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({
      title,
      desc:document.getElementById('fDesc').value.trim(),
      priority:parseInt(document.getElementById('fPriority').value),
      type:document.getElementById('fType').value,
      assignedTo:document.getElementById('fAssigned').value,
      status:'wait'
    })
  });
  const data = await resp.json();
  const newId = data.data.id;
  // 上传附件
  const filesInput = document.getElementById('fFiles');
  if (filesInput.files.length > 0) {
    for (const f of filesInput.files) {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('account', '人工处理');
      await fetch('/api/tasks/'+newId+'/files', { method:'POST', headers:{Token:TOKEN}, body:fd });
    }
    filesInput.value = '';
  }
  document.getElementById('fTitle').value = '';
  document.getElementById('fDesc').value = '';
  closeModal();
  loadTasks();
});

async function delTask(id) {
  if (!confirm('确认删除任务 #'+id+'?')) return;
  await fetch('/internal/tasks/'+id, {method:'DELETE'});
  loadTasks();
}
async function resetTask(id) {
  await fetch('/internal/tasks/'+id+'/reset', {method:'POST'});
  loadTasks();
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
loadTasks();
setInterval(loadTasks, 60000);
</script>
</body>
</html>`;
}
