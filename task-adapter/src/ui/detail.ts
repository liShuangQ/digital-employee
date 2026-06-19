/**
 * 任务详情页 —— 逐项呈现服务端全部能力
 *
 * 区块：头部卡 / 描述卡(@repo/@subproject/@call chip) / NEEDS_HUMAN 结构化卡 /
 *       结果卡(done/failed/timeout) / 附件卡 / 操作时间线 / 评论框
 */

import { SHARED_CSS, THEME_SCRIPT, CLIENT_UTILS } from "./shared.js";
import { getConfig } from "../config.js";

export function renderDetail(taskId: number): string {
  const cfg = getConfig();
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>任务 #${taskId}</title>
<style>${SHARED_CSS}
.detail-title { font-size:20px; font-weight:700; color:var(--text-primary); margin-bottom:8px; }
.detail-meta { display:flex; gap:12px; flex-wrap:wrap; align-items:center; font-size:13px; color:var(--text-secondary); }
.detail-meta .sep { color:var(--border-light); }
.back-link { margin-bottom:16px; display:inline-flex; align-items:center; gap:6px; }
.desc-text { white-space:pre-wrap; word-break:break-word; color:var(--text-secondary); font-size:13px; line-height:1.7; }
.chip-group { display:flex; flex-wrap:wrap; margin-top:12px; }
.file-item { display:flex; align-items:center; justify-content:space-between; padding:8px 0; border-bottom:1px solid var(--td-border); }
.file-item:last-child { border-bottom:none; }
.question-block { padding:10px 0; border-bottom:1px solid var(--td-border); }
.question-block:last-child { border-bottom:none; }
.question-num { color:var(--purple); font-weight:600; }
.question-options { margin:6px 0 0 16px; color:var(--text-secondary); font-size:12px; }
.upload-area { border:1px dashed var(--border); border-radius:var(--radius-sm); padding:12px; text-align:center; }
.result-branch a { word-break:break-all; }
</style>
</head>
<body>
<div class="container">
  <a href="/" class="back-link">← 返回看板</a>
  <div class="header">
    <div class="header-left"><div class="header-logo">📋</div><h1>任务详情</h1></div>
    <div class="header-right">
      <span class="header-info" id="refreshInfo">刷新中...</span>
      <button class="theme-toggle" onclick="toggleTheme()" title="切换主题"></button>
    </div>
  </div>

  <div id="content"><div class="empty-state">加载中...</div></div>
</div>

<script>
const TOKEN = ${JSON.stringify(cfg.apiToken)};
const AI_ACCOUNT = ${JSON.stringify(cfg.assignedTo)};
const HUMANS = ${JSON.stringify(cfg.accounts.humans)};
const ROLE_MAP = ${JSON.stringify(cfg.roleMapping)};
const TASK_ID = ${taskId};
${THEME_SCRIPT}
${CLIENT_UTILS}

// ── 路由标记解析（对标 service routing.ts parseXxxFromDesc）──
function parseTags(desc) {
  const tags = [];
  const repo = desc.match(/[＠@]repo\\s*[：:]\\s*([^\\n]+)/i);
  if (repo) tags.push({key:'@repo', val:repo[1].trim(), note:'指定目标仓库（repos.jsonc 的 key）'});
  const sub = desc.match(/[＠@]subproject\\s*[：:]\\s*([^\\n,]+)/i);
  if (sub) tags.push({key:'@subproject', val:sub[1].trim(), note:'指定子项目'});
  const call = desc.match(/[＠@]call\\s*[：:]\\s*([^\\n]+)/i);
  if (call) tags.push({key:'@call', val:call[1].trim(), note:'任务级指派人覆盖'});
  return tags;
}

// ── NEEDS_HUMAN 问题解析（对标 service needs-human.ts parseQuestionItems）──
function parseQuestions(text) {
  // 去掉 [需要确认] 前缀与尾部页脚
  let body = text.replace(/^\\[需要确认\\]\\s*/, '').trim();
  // 去掉"请直接回复..."页脚
  body = body.replace(/请直接回复[\\s\\S]*$/, '').trim();
  const parts = body.split(/\\n(?=\\d+\\.\\s)/);
  const items = [];
  for (const part of parts) {
    const lines = part.trim().split('\\n');
    const q = lines[0].replace(/^\\d+\\.\\s*/, '').trim();
    if (!q) continue;
    const opts = lines.slice(1).filter(l=>l.trim().startsWith('-')).map(l=>l.trim().replace(/^-\\s*/, ''));
    items.push({question:q, options:opts});
  }
  return items;
}

// ── 结果评论解析（对标 service worker.ts done 分支的 ｜ 分隔格式）──
function parseDoneResult(comment) {
  // [AI 已完成] ｜ 分支： x ｜ 地址： y ｜ 摘要： z ｜ 耗时： Ns
  const body = comment.replace(/^\\[AI 已完成\\]\\s*/, '');
  const parts = body.split('｜').map(s=>s.trim());
  const obj = {};
  for (const p of parts) {
    const m = p.match(/^(.+?)：\\s*(.+)$/);
    if (m) obj[m[1].trim()] = m[2].trim();
  }
  return obj;
}

function roleChip(type) {
  const role = ROLE_MAP[type];
  if (!role) return '<span class="chip">'+esc(type||'-')+'</span>';
  return '<span class="chip">'+esc(type)+' → <code>'+esc(role)+'</code><span class="chip-note">驱动服务端人设</span></span>';
}

function isAI(actor){ return actor === AI_ACCOUNT; }

// 工时/截止时间（有值才显示）—— 对标 service PlatformTask 的 estimate/consumed/deadline
function metaExtras(t){
  const bits = [];
  if (t.estimate) bits.push('预计：'+t.estimate+'h');
  if (t.consumed) bits.push('已耗：'+t.consumed+'h');
  if (t.deadline) bits.push('截止：'+formatDate(t.deadline));
  if (!bits.length) return '';
  return '<div class="detail-meta" style="margin-top:6px">'+bits.map(b=>'<span>'+esc(b)+'</span>').join('<span class="sep">·</span>')+'</div>';
}

async function loadDetail() {
  try {
    const resp = await fetch('/api/tasks/'+TASK_ID, { headers:{Token:TOKEN} });
    if (!resp.ok) { document.getElementById('content').innerHTML = '<div class="empty-state">任务不存在或加载失败（HTTP '+resp.status+'）</div>'; return; }
    const t = await resp.json();
    document.getElementById('refreshInfo').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN');
    render(t);
  } catch(e) {
    document.getElementById('content').innerHTML = '<div class="empty-state">加载失败：'+esc(e.message)+'</div>';
  }
}

function render(t) {
  const ds = inferDisplayStatus(t, AI_ACCOUNT);
  const tags = parseTags(t.desc||'');
  const actions = t.actions||[];
  // NEEDS_HUMAN 评论（以 [需要确认] 开头——由 AI 发出，取最新）
  const nhComments = actions.filter(a => a.comment && a.comment.indexOf('[需要确认]')===0);
  const latestNH = nhComments.length ? nhComments[nhComments.length-1] : null;
  const questions = latestNH ? parseQuestions(latestNH.comment) : [];
  // 结果评论
  const doneActions = actions.filter(a => a.comment && a.comment.indexOf('[AI 已完成]')===0);
  const failedActions = actions.filter(a => a.comment && (a.comment.indexOf('[执行失败]')===0 || a.comment.indexOf('[执行超时]')===0));

  let html = '';

  // 1. 头部卡
  html += '<div class="panel fade-in"><div class="panel-body">' +
    '<div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:12px">' +
      '<div style="flex:1;min-width:300px">' +
        '<div class="detail-title">'+esc(t.title)+'</div>' +
        '<div class="detail-meta">' +
          '<span class="task-id">#'+t.id+'</span><span class="sep">·</span>' +
          statusBadge(ds) + '<span class="sep">·</span>' +
          priBadge(t.priority) + '<span class="sep">·</span>' +
          roleChip(t.type) +
        '</div>' +
        '<div class="detail-meta" style="margin-top:8px">' +
          '<span>指派：<strong style="color:var(--text-primary)">'+esc(t.assignedTo)+'</strong></span><span class="sep">·</span>' +
          '<span>创建：'+formatDate(t.openedDate)+'</span><span class="sep">·</span>' +
          '<span>更新：'+formatDate(t.lastEditedDate)+'</span>' +
        '</div>' +
        metaExtras(t) +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<select class="select" id="quickAssign" style="width:auto" onchange="quickAssign('+t.id+',this.value)">' +
          '<option value="">指派给…</option>' +
          '<option value="'+AI_ACCOUNT+'">'+AI_ACCOUNT+' (AI)</option>' +
          HUMANS.map(h=>'<option value="'+h+'">'+h+'</option>').join('') +
        '</select>' +
        (t.status!=='wait'?'<button class="btn" onclick="resetTask()">重置为 wait</button>':'') +
        '<button class="btn btn-danger" onclick="delTask()">删除</button>' +
      '</div>' +
    '</div></div></div>';

  // 2. 描述卡 + 路由标记 chip
  html += '<div class="panel fade-in"><div class="panel-header"><h2>任务描述</h2></div><div class="panel-body">' +
    '<div class="desc-text">'+esc(t.desc||'(无描述)')+'</div>' +
    (tags.length ? '<div class="chip-group">'+tags.map(tg =>
      '<span class="chip"><code>'+esc(tg.key)+': '+esc(tg.val)+'</code><span class="chip-note">'+esc(tg.note)+'</span></span>'
    ).join('')+'</div>' : '') +
  '</div></div>';

  // 3. NEEDS_HUMAN 卡
  if (questions.length > 0) {
    const isWaiting = (ds === 'needs_human');
    html += '<div class="panel fade-in" style="border-color:var(--purple)"><div class="panel-header" style="background:var(--purple-bg)">' +
      '<h2 style="color:var(--purple)">需要确认 ' + (isWaiting?'<span class="panel-badge">等待你的回复</span>':'') + '</h2></div>' +
      '<div class="panel-body">' +
        questions.map((q,i) =>
          '<div class="question-block">' +
            '<div><span class="question-num">'+(i+1)+'.</span> '+esc(q.question)+'</div>' +
            (q.options.length?'<div class="question-options">'+q.options.map(o=>'· '+esc(o)).join('<br>')+'</div>':'') +
          '</div>'
        ).join('') +
        (isWaiting ? '<div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--td-border)">' +
          '<label>回复内容</label>' +
          '<textarea class="textarea" id="nhReply" placeholder="输入你的回复..."></textarea>' +
          '<div style="display:flex;gap:8px;margin-top:10px">' +
            '<button class="btn btn-primary" onclick="replyAndReassign()">回复并指派回 AI（触发恢复）</button>' +
            '<button class="btn" onclick="replyOnly()">仅回复</button>' +
          '</div>' +
        '</div>' : '<div style="margin-top:10px;font-size:12px;color:var(--text-muted)">已指派回 AI，服务端将自动恢复执行</div>') +
      '</div></div>';
  }

  // 4. 结果卡
  if (doneActions.length) {
    const r = parseDoneResult(doneActions[doneActions.length-1].comment);
    html += '<div class="result-card done fade-in">' +
      '<div class="result-title">✓ AI 已完成</div>' +
      (r['分支']?'<div class="result-row result-branch">分支：<code>'+esc(r['分支'])+'</code></div>':'') +
      (r['地址']?'<div class="result-row">地址：<a href="'+esc(r['地址'])+'" target="_blank">'+esc(r['地址'])+'</a></div>':'') +
      (r['摘要']?'<div class="result-row">摘要：'+esc(r['摘要'])+'</div>':'') +
      (r['耗时']?'<div class="result-row"><span class="duration">耗时 '+esc(r['耗时'])+'</span></div>':'') +
    '</div>';
  }
  for (const fa of failedActions) {
    const isTimeout = fa.comment.indexOf('[执行超时]')===0;
    html += '<div class="result-card '+(isTimeout?'timeout':'failed')+' fade-in">' +
      '<div class="result-title">'+(isTimeout?'⏱ 执行超时':'✗ 执行失败')+'</div>' +
      '<div class="result-row">'+esc(fa.comment)+'</div>' +
    '</div>';
  }

  // 5. 附件卡
  html += '<div class="panel fade-in"><div class="panel-header"><h2>附件</h2><span class="panel-badge">'+(t.files||[]).length+'</span></div><div class="panel-body">' +
    ((t.files||[]).length ? (t.files||[]).map(f =>
      '<div class="file-item"><span>'+esc(f.name)+'</span>' +
        '<a class="btn btn-sm" href="/api/files/'+f.id+'?token='+encodeURIComponent(TOKEN)+'" target="_blank" download>下载</a>' +
      '</div>'
    ).join('') : '<div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">暂无附件</div>') +
    '<div class="upload-area">' +
      '<input type="file" id="fileInput" multiple style="font-size:12px;color:var(--text-muted)">' +
      '<button class="btn btn-sm" style="margin-top:8px" onclick="uploadFiles()">上传</button>' +
    '</div>' +
  '</div></div>';

  // 6. 操作时间线
  html += '<div class="panel fade-in"><div class="panel-header"><h2>操作时间线</h2><span class="panel-badge">'+actions.length+'</span></div><div class="panel-body">' +
    (actions.length ? [...actions].reverse().map(a =>
      '<div class="timeline-item">' +
        '<div class="timeline-actor '+(isAI(a.actor)?'is-ai':'is-human')+'">'+esc(a.actor)+'</div>' +
        '<div style="flex:1">' +
          '<div class="timeline-action">'+esc(a.action)+(a.comment?' · '+esc(a.comment.slice(0,200))+(a.comment.length>200?'…':''):'')+'</div>' +
          '<div class="timeline-time">'+formatDate(a.date)+'</div>' +
        '</div>' +
      '</div>'
    ).join('') : '<div class="empty-state">暂无操作记录</div>') +
  '</div></div>';

  // 7. 评论框
  html += '<div class="panel fade-in"><div class="panel-header"><h2>添加评论</h2></div><div class="panel-body">' +
    '<textarea class="textarea" id="cmtInput" placeholder="输入评论..."></textarea>' +
    '<div style="display:flex;gap:8px;margin-top:10px">' +
      '<button class="btn btn-primary" onclick="addCmt()">发送评论</button>' +
      '<select class="select" id="cmtAssign" style="width:auto"><option value="">发送后指派给…</option>' +
        '<option value="'+AI_ACCOUNT+'">'+AI_ACCOUNT+' (AI)</option>' +
        HUMANS.map(h=>'<option value="'+h+'">'+h+'</option>').join('') +
      '</select>' +
    '</div>' +
  '</div></div>';

  document.getElementById('content').innerHTML = html;
}

// ── 操作 ──
async function replyAndReassign() {
  const text = document.getElementById('nhReply').value.trim();
  if (!text) { alert('请输入回复内容'); return; }
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  // 指派回 AI —— 触发服务端 resume
  await fetch('/api/tasks/'+TASK_ID, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:AI_ACCOUNT, account:HUMANS[0]||'人工处理', comment:text})});
  loadDetail();
}
async function replyOnly() {
  const text = document.getElementById('nhReply').value.trim();
  if (!text) { alert('请输入回复内容'); return; }
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  document.getElementById('nhReply').value = '';
  loadDetail();
}
async function addCmt() {
  const text = document.getElementById('cmtInput').value.trim();
  if (!text) return;
  const sel = document.getElementById('cmtAssign').value;
  await fetch('/api/tasks/'+TASK_ID+'/comments', {method:'POST',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({content:text, account:HUMANS[0]||'人工处理'})});
  if (sel) await fetch('/api/tasks/'+TASK_ID, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:sel, account:HUMANS[0]||'人工处理', comment:text})});
  document.getElementById('cmtInput').value = '';
  if (sel) document.getElementById('cmtAssign').value = '';
  loadDetail();
}
async function quickAssign(id, val) {
  if (!val) return;
  await fetch('/api/tasks/'+id, {method:'PUT',headers:{'Content-Type':'application/json',Token:TOKEN},body:JSON.stringify({assignedTo:val})});
  loadDetail();
}
async function uploadFiles() {
  const input = document.getElementById('fileInput');
  if (!input.files.length) return;
  for (const f of input.files) {
    const fd = new FormData();
    fd.append('file', f);
    fd.append('account', HUMANS[0]||'人工处理');
    await fetch('/api/tasks/'+TASK_ID+'/files', {method:'POST', headers:{Token:TOKEN}, body:fd});
  }
  input.value = '';
  loadDetail();
}
async function resetTask() {
  if (!confirm('确认重置任务 #'+TASK_ID+' 为 wait 并清空评论？')) return;
  await fetch('/internal/tasks/'+TASK_ID+'/reset', {method:'POST'});
  loadDetail();
}
async function delTask() {
  if (!confirm('确认删除任务 #'+TASK_ID+'？')) return;
  await fetch('/internal/tasks/'+TASK_ID, {method:'DELETE'});
  window.location.href = '/';
}

loadDetail();
setInterval(loadDetail, 10000);
</script>
</body>
</html>`;
}
