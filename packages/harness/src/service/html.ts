import { localeFromEnv } from "../i18n.js"
import { workloopGuide, workloopGuideCloseHint, workloopGuideTitle } from "../workloop/guide.js"

/**
 * workloop Web 管理台内嵌静态页面（无第三方依赖、无前端构建步骤，随独立 service 二进制分发）。
 *
 * 审计要点：
 * - 所有动态内容通过 esc()/textContent 转义，避免任务标题/brief/日志/配置注入 HTML/JS；
 * - 写操作统一走 writeRequest()，带 meta csrf token（X-WL-CSRF）与二次确认；
 *   主 server 离线时顶栏显示降级只读并禁用写按钮；
 * - DAG 采用轻量 SVG 拓扑图（分层布局 + 依赖边 + 状态颜色 + 缩放/拖拽 + 搜索/过滤）；
 * - 所有内联 JS 用 ES5+ 字符串拼接，避免模板字面量被外层 TypeScript 模板插值干扰。
 */
export function renderWorkloopHtml(input: { csrfToken: string; version: string }): string {
  const csrf = input.csrfToken.replace(/[^A-Za-z0-9_-]/g, "")
  const version = input.version.replace(/[^A-Za-z0-9.+_-]/g, "")
  const locale = localeFromEnv()
  const helpLabel = locale === "en" ? "Help" : "使用说明"
  const guideJson = JSON.stringify({
    title: workloopGuideTitle(locale),
    close: workloopGuideCloseHint(locale),
    closeLabel: locale === "en" ? "Close" : "关闭",
    sections: workloopGuide(locale),
  }).replace(/</g, "\\u003c")
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="wl-csrf" content="${csrf}">
<title>OpenCode Workloop 管理台</title>
<style>
:root { color-scheme: dark; --bg:#0f1216; --panel:#171c22; --panel2:#1f2730; --border:#2c3743; --text:#e6edf3; --muted:#93a4b5; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --err:#f85149; --running:#d29922; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
header { position:sticky; top:0; z-index:10; background:var(--panel); border-bottom:1px solid var(--border); padding:10px 14px; display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
header h1 { font-size:15px; margin:0 8px 0 0; }
select, input, textarea, button { background:var(--panel2); color:var(--text); border:1px solid var(--border); border-radius:5px; padding:5px 8px; font: inherit; }
button { cursor:pointer; }
button:hover { border-color:var(--accent); }
button:disabled { opacity:.45; cursor:not-allowed; }
button.danger { border-color:#7d2c2c; color:#ffb4ae; }
button.primary { border-color:#2f6f44; color:#9be9a8; }
.badge { padding:2px 7px; border-radius:10px; border:1px solid var(--border); font-size:12px; }
.badge.ok { border-color:#2f6f44; color:#9be9a8; } .badge.err { border-color:#7d2c2c; color:#ffb4ae; } .badge.warn { border-color:#7d6a2c; color:#f2cc60; }
nav.tabs { display:flex; flex-wrap:wrap; gap:4px; padding:8px 14px; background:var(--panel); border-bottom:1px solid var(--border); position:sticky; top:49px; z-index:9; }
nav.tabs button { border-radius:5px; } nav.tabs button.active { background:#24364a; border-color:var(--accent); color:#cfe6ff; }
main { padding:14px; }
.banner { margin:0 0 12px; padding:8px 10px; border-radius:6px; border:1px solid #7d6a2c; background:#2a2415; color:#f2cc60; }
.grid { display:grid; grid-template-columns:minmax(0,1.35fr) minmax(340px,1fr); gap:12px; }
@media (max-width: 980px) { .grid { grid-template-columns:1fr; } }
.card { background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:10px 12px; margin-bottom:12px; }
.card h2, .card h3 { margin:0 0 8px; font-size:13px; }
.row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.muted { color:var(--muted); } .small { font-size:12px; } .mono { white-space:pre-wrap; word-break:break-word; }
.toolbar { display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px; }
.dag-wrap { position:relative; overflow:hidden; border:1px solid var(--border); border-radius:6px; background:#0c1014; min-height:360px; cursor:grab; }
.dag-wrap svg { display:block; width:100%; height:520px; user-select:none; }
.dag-controls { position:absolute; right:8px; top:8px; display:flex; gap:4px; z-index:2; }
.dag-legend { display:flex; gap:10px; flex-wrap:wrap; margin:6px 0; color:var(--muted); font-size:12px; }
.status-dot { display:inline-block; width:8px; height:8px; border-radius:50%; margin-right:4px; }
.st-running { color:#f2cc60; } .st-blocked { color:#ff8b82; } .st-pending { color:#93a4b5; } .st-done { color:#7ee787; } .st-skipped { color:#8b949e; } .st-cancelled { color:#6b7480; }
.node rect { stroke-width:1.4; fill:#161d26; cursor:pointer; }
.node:hover rect { stroke:#58a6ff; }
.node.selected rect { stroke:#58a6ff; stroke-width:2.2; }
.node text { fill:#e6edf3; font-size:12px; pointer-events:none; }
.node .sub { fill:#93a4b5; font-size:11px; }
.edge { fill:none; stroke:#3b4a5b; stroke-width:1.5; marker-end:url(#arrow); }
.kv { display:grid; grid-template-columns:110px minmax(0,1fr); gap:4px 8px; font-size:12px; }
.kv .k { color:var(--muted); }
pre.log { max-height:300px; overflow:auto; background:#0b0f13; border:1px solid var(--border); border-radius:6px; padding:8px; font-size:12px; white-space:pre-wrap; word-break:break-word; }
textarea.editor { width:100%; min-height:300px; resize:vertical; font:12px/1.5 ui-monospace, Menlo, Consolas, monospace; }
.list-row { padding:6px 8px; border-bottom:1px solid #222b34; display:flex; gap:8px; align-items:flex-start; justify-content:space-between; }
.list-row:last-child { border-bottom:none; }
.stack { display:flex; flex-direction:column; gap:6px; }
.tag { font-size:11px; padding:1px 5px; border-radius:4px; border:1px solid var(--border); color:var(--muted); }
.dialog { position:fixed; inset:0; background:rgba(0,0,0,.55); display:none; align-items:center; justify-content:center; z-index:50; }
.dialog.open { display:flex; }
.dialog-card { width:min(620px,92vw); background:var(--panel); border:1px solid var(--border); border-radius:8px; padding:14px; max-height:88vh; overflow:auto; }
.dialog-card label { display:block; margin:8px 0 3px; color:var(--muted); font-size:12px; }
.dialog-card input, .dialog-card textarea, .dialog-card select { width:100%; }
.help-section { margin:8px 0; } .help-section .small { margin:2px 0 2px 8px; }
.toast { position:fixed; right:14px; bottom:14px; z-index:60; display:flex; flex-direction:column; gap:6px; max-width:420px; }
.toast-item { background:var(--panel2); border:1px solid var(--border); border-radius:6px; padding:8px 10px; }
.chart { width:100%; height:140px; background:#0c1014; border:1px solid var(--border); border-radius:6px; }
.split { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
@media (max-width: 900px) { .split { grid-template-columns:1fr; } }
.session-toolbar { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin-bottom:8px; }
.timeline-wrap { max-height:68vh; overflow:auto; border:1px solid var(--border); border-radius:6px; background:#0b0f13; padding:8px; }
.msg { border:1px solid #26313d; border-radius:6px; margin-bottom:8px; padding:8px; background:#111820; }
.msg.user { border-color:#2b5a83; } .msg.assistant { border-color:#2f4f3b; } .msg.system { border-color:#4a445a; } .msg.tool { border-color:#4b4028; }
.msg-head { display:flex; flex-wrap:wrap; gap:6px; align-items:center; font-size:12px; color:var(--muted); margin-bottom:4px; }
.msg-head b { color:var(--text); }
.msg pre { margin:4px 0; white-space:pre-wrap; word-break:break-word; font:12px/1.5 ui-monospace, Menlo, Consolas, monospace; }
.msg pre.collapsed { max-height:160px; overflow:hidden; position:relative; mask-image:linear-gradient(to bottom, #000 70%, transparent); }
.msg pre.expanded { max-height:none; }
.msg .reasoning { color:#a9b8c9; border-left:2px solid #334; padding-left:8px; }
.msg .msg-error { color:#ffb4ae; }
.msg-actions { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
.msg-actions button { font-size:11px; padding:2px 6px; }
details.tool-call { border:1px solid #303b48; border-radius:5px; margin:5px 0; padding:4px 6px; background:#0e151c; }
details.tool-call summary { cursor:pointer; color:#cfe6ff; white-space:pre-wrap; word-break:break-word; }
details.tool-call .tool-body { margin-top:5px; }
details.tool-call pre { max-height:320px; overflow:auto; background:#0b0f13; border:1px solid var(--border); border-radius:4px; padding:6px; }
.live-box { border:1px dashed #5a6b7d; border-radius:6px; padding:6px 8px; margin-top:8px; background:#0e141a; }
.live-box pre { white-space:pre-wrap; word-break:break-word; margin:3px 0; }
.paused-banner { margin-bottom:6px; padding:5px 8px; border:1px solid #7d6a2c; border-radius:5px; color:#f2cc60; background:#2a2415; font-size:12px; }
</style>
</head>
<body>
<header>
  <h1>Workloop 管理台</h1>
  <label class="small muted">项目 <select id="project-select"></select></label>
  <span id="server-badge" class="badge">连接中…</span>
  <span id="control-badge" class="badge">workloop: …</span>
  <span class="badge">v${version}</span>
  <button id="btn-refresh">刷新</button>
  <button id="btn-new-task" class="primary">新建任务</button>
  <button id="btn-help">${helpLabel}</button>
</header>
<nav class="tabs" id="tabs">
  <button data-tab="dag" class="active">DAG 总览</button>
  <button data-tab="sessions">实时会话</button>
  <button data-tab="autonomy">自主循环</button>
  <button data-tab="events">事件与心跳</button>
  <button data-tab="approvals">审批与通知</button>
  <button data-tab="evaluations">评估报告</button>
  <button data-tab="config">配置</button>
</nav>
<main>
  <div id="readonly-banner" class="banner" style="display:none"></div>
  <div id="main-area">加载中…</div>
</main>
<div id="dialog" class="dialog"><div class="dialog-card" id="dialog-card"></div></div>
<div id="toast" class="toast"></div>
<script>
(function () {
  var CSRF = document.querySelector('meta[name="wl-csrf"]').content;
  var state = {
    projects: [], directory: "", tab: "dag", snapshot: null, detail: null, health: null,
    observability: null, config: null, evaluations: [], selectedEvaluation: null,
    search: "", statusFilter: "all", zoom: 1, panX: 0, panY: 0, stream: null,
    configDraft: { loopProject: null, pipeline: null }, reloadTimer: null, loading: false,
    sessions: [], sessionID: "", session: null, sessionStream: null, sessionReloadTimer: null,
    timeline: { messages: [], cursor: {}, hasMore: false, loading: false, loaded: false },
    autoScroll: true, pausedScroll: false, expanded: {}, live: {}, liveOrder: []
  };
  var $ = function (id) { return document.getElementById(id); };
  var GUIDE = ${guideJson};
  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;";
    });
  }
  function fmtTime(ms) {
    if (!ms) return "—";
    var d = new Date(ms);
    return d.toLocaleString("zh-CN", { hour12: false });
  }
  function fmtElapsed(ms) {
    if (ms == null || !isFinite(ms)) return "—";
    var s = Math.floor(Math.max(0, ms) / 1000);
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m " + String(s % 60).padStart(2, "0") + "s";
    return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
  }
  function fmtAgo(ms) {
    if (!ms) return "—";
    var diff = Date.now() - ms;
    return diff >= 0 ? fmtElapsed(diff) + " 前" : "in " + fmtElapsed(-diff);
  }
  function toast(message, kind) {
    var el = document.createElement("div");
    el.className = "toast-item";
    el.textContent = message;
    if (kind === "err") el.style.borderColor = "var(--err)";
    $("toast").appendChild(el);
    setTimeout(function () { el.remove(); }, 6000);
  }
  function api(path) {
    return fetch(path, { headers: { accept: "application/json" } }).then(function (r) {
      return r.json().catch(function () { return { ok: false, message: "响应解析失败" }; }).then(function (json) {
        if (!r.ok && json && json.ok === undefined) json.ok = false;
        return json;
      });
    });
  }
  function writeRequest(path, method, body, confirmText) {
    if (state.health && state.health.mainServer && state.health.mainServer.online === false) {
      toast("主 opencode 服务离线，管理台当前只读", "err");
      return Promise.resolve(null);
    }
    if (confirmText && !window.confirm(confirmText)) return Promise.resolve(null);
    return fetch(path, {
      method: method,
      headers: { "content-type": "application/json", "x-wl-csrf": CSRF },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, message: "响应解析失败" }; }).then(function (json) {
        if (!json.ok) {
          toast(json.message || "操作失败", "err");
          alert(json.message || "操作失败");
          return json;
        }
        toast(json.message || "操作成功");
        return reloadAll(true).then(function () { return json; });
      });
    }).catch(function (e) { alert("请求失败: " + e); return null; });
  }
  function statusClass(status) {
    return "st-" + (status || "pending");
  }
  function statusLabel(status) {
    return { running: "执行中", blocked: "阻塞", pending: "未开始", done: "完成", skipped: "已跳过", cancelled: "已取消" }[status] || status;
  }
  function setReadonlyBanner() {
    var banner = $("readonly-banner");
    var online = state.health && state.health.mainServer && state.health.mainServer.online;
    if (online === false) {
      banner.style.display = "block";
      banner.textContent = "主 opencode 服务离线（" + ((state.health.mainServer && state.health.mainServer.reason) || "unknown") + "）：当前为降级只读，写操作已禁用。";
    } else {
      banner.style.display = "none";
    }
    var badge = $("server-badge");
    badge.className = "badge " + (online ? "ok" : "warn");
    badge.textContent = online ? "主服务在线" : "主服务离线 · 只读";
    var controlBadge = $("control-badge");
    if (controlBadge) {
      var ctrl = state.snapshot && state.snapshot.autonomy && state.snapshot.autonomy.control;
      if (ctrl) {
        var modeLabel = { enabled: "运行中", paused: "已暂停", stopped: "已停止" }[ctrl.effective] || ctrl.effective;
        controlBadge.className = "badge " + (ctrl.effective === "stopped" ? "err" : ctrl.effective === "paused" ? "warn" : "ok");
        controlBadge.textContent = "workloop: " + modeLabel + (ctrl.effective !== "enabled" ? "（" + ctrl.reason + "）" : "");
      } else {
        controlBadge.className = "badge";
        controlBadge.textContent = "workloop: —";
      }
    }
    var disable = online === false;
    Array.prototype.forEach.call(document.querySelectorAll("[data-write]"), function (el) { el.disabled = disable; });
  }
  function loadProjects() {
    return api("/api/projects").then(function (data) {
      state.projects = data.projects || [];
      var select = $("project-select");
      select.innerHTML = "";
      state.projects.forEach(function (p) {
        var opt = document.createElement("option");
        opt.value = p.directory;
        opt.textContent = p.name + " · running " + p.running + " / blocked " + p.blocked + " / pending " + p.pending + " (" + p.directory + ")";
        select.appendChild(opt);
      });
      if (!state.directory && state.projects.length) state.directory = state.projects[0].directory;
      if (state.directory && state.projects.some(function (p) { return p.directory === state.directory; })) {
        select.value = state.directory;
      } else {
        state.directory = state.projects.length ? state.projects[0].directory : "";
        select.value = state.directory;
      }
      if (state.directory) connectStream();
    });
  }
  function connectStream() {
    if (state.stream) { state.stream.close(); state.stream = null; }
    if (!state.directory) return;
    var es = new EventSource("/api/stream?directory=" + encodeURIComponent(state.directory));
    state.stream = es;
    var onUpdate = function () { scheduleReload(); };
    es.addEventListener("refresh", onUpdate);
    es.addEventListener("event", onUpdate);
    es.addEventListener("hello", function (ev) {
      try { var d = JSON.parse(ev.data); if (state.health) { state.health.mainServer = { online: d.mainServerOnline }; setReadonlyBanner(); } } catch (e) {}
    });
  }
  function scheduleReload() {
    if (state.reloadTimer) return;
    state.reloadTimer = setTimeout(function () { state.reloadTimer = null; reloadAll(true); }, 350);
  }
  function loadSnapshot() {
    if (!state.directory) { state.snapshot = null; return Promise.resolve(); }
    return api("/api/snapshot?directory=" + encodeURIComponent(state.directory)).then(function (data) {
      if (data && data.directory) {
        state.snapshot = data;
        if (data.mainServerOnline !== undefined && state.health) state.health.mainServer.online = data.mainServerOnline;
      }
    }).catch(function () {});
  }
  function resetSessionState() {
    if (state.sessionStream) { state.sessionStream.close(); state.sessionStream = null; }
    if (state.sessionReloadTimer) { clearTimeout(state.sessionReloadTimer); state.sessionReloadTimer = null; }
    state.sessions = []; state.sessionID = ""; state.session = null;
    state.timeline = { messages: [], cursor: {}, hasMore: false, loading: false, loaded: false };
    state.live = {}; state.liveOrder = []; state.expanded = {};
  }
  function loadSessionList() {
    if (!state.directory) { state.sessions = []; return Promise.resolve(); }
    return api("/api/session/list?directory=" + encodeURIComponent(state.directory)).then(function (data) {
      if (data && data.ok) {
        state.sessions = data.sessions || [];
        var exists = state.sessions.some(function (s) { return s.id === state.sessionID; });
        if (!state.sessionID || !exists) {
          var preferred = state.sessions.filter(function (s) { return s.kind === "worker" && s.active; })[0] ||
            state.sessions.filter(function (s) { return s.active; })[0] || state.sessions[0];
          state.sessionID = preferred ? preferred.id : "";
          state.timeline = { messages: [], cursor: {}, hasMore: false, loading: false, loaded: false };
          state.live = {}; state.liveOrder = [];
        }
      } else if (data && data.message) {
        state.sessions = [];
        toast(data.message, "err");
      }
    }).catch(function () { state.sessions = []; });
  }
  function connectSessionStream() {
    if (state.sessionStream) { state.sessionStream.close(); state.sessionStream = null; }
    if (!state.sessionID) return;
    var es = new EventSource("/api/stream?sessionID=" + encodeURIComponent(state.sessionID));
    state.sessionStream = es;
    es.addEventListener("session", function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (!data || data.sessionID !== state.sessionID) return;
      handleSessionEvent(data);
    });
    es.addEventListener("hello", function (ev) {
      try {
        var d = JSON.parse(ev.data);
        if (state.health && d.mainServerOnline !== undefined) { state.health.mainServer.online = d.mainServerOnline; setReadonlyBanner(); }
      } catch (e) {}
    });
  }
  function liveKey(event) {
    var kind = event.type.indexOf("reasoning") >= 0 ? "reasoning" : event.type.indexOf("tool.input") >= 0 ? "tool-input" : "text";
    return kind + ":" + (event.assistantMessageID || event.messageID || "?") + ":" + (event.toolID || event.ordinal || "0");
  }
  function handleSessionEvent(event) {
    var type = event.type || "";
    var isDelta = type === "session.text.delta" || type === "session.reasoning.delta" ||
      type === "session.tool.input.delta" || type === "session.compaction.delta";
    if (isDelta) {
      var key = liveKey(event);
      if (!state.live[key]) {
        state.live[key] = {
          kind: type.indexOf("reasoning") >= 0 ? "推理流" : type.indexOf("tool.input") >= 0 ? ("工具输入流 " + (event.toolID || "")) : type.indexOf("compaction") >= 0 ? "压缩流" : "输出流",
          sessionID: event.sessionID, messageID: event.assistantMessageID || event.messageID, text: ""
        };
        state.liveOrder.push(key);
      }
      state.live[key].text += event.delta || "";
      if (state.live[key].text.length > 12000) state.live[key].text = state.live[key].text.slice(-12000);
      updateLiveBox();
      scrollTimelineToBottom();
      return;
    }
    if (type === "session.text.ended" || type === "session.reasoning.ended" ||
      type === "session.tool.input.ended" || type === "session.tool.called" ||
      type === "session.tool.progress" || type === "session.tool.success" || type === "session.tool.failed" ||
      type === "session.step.ended" || type === "session.step.failed" ||
      type === "session.execution.started" || type === "session.execution.succeeded" ||
      type === "session.execution.failed" || type === "session.execution.interrupted" ||
      type === "session.inbox.delivered" || type === "session.shell.started" || type === "session.shell.ended" ||
      type === "session.compaction.ended" || type === "session.compaction.failed" ||
      type === "session.retry.scheduled" || type === "session.created" || type === "session.renamed") {
      if (type === "session.execution.started" || type === "session.execution.succeeded" ||
        type === "session.execution.failed" || type === "session.execution.interrupted") {
        if (state.session) state.session.active = type === "session.execution.started";
      }
      clearTimeout(state.sessionReloadTimer);
      state.sessionReloadTimer = setTimeout(function () { state.sessionReloadTimer = null; loadTimeline(true); }, 220);
      return;
    }
    if (type === "session.text.started" || type === "session.reasoning.started" || type === "session.tool.input.started") {
      var k = liveKey(event);
      if (!state.live[k]) {
        state.live[k] = {
          kind: type.indexOf("reasoning") >= 0 ? "推理流" : type.indexOf("tool.input") >= 0 ? ("工具输入流 " + (event.name || event.toolID || "")) : "输出流",
          sessionID: event.sessionID, messageID: event.assistantMessageID || event.messageID, text: ""
        };
        state.liveOrder.push(k);
      }
      updateLiveBox();
    }
  }
  function updateLiveBox() {
    var box = $("live-box");
    if (!box) return;
    var keys = state.liveOrder;
    if (!keys.length) { box.style.display = "none"; box.innerHTML = ""; return; }
    box.style.display = "block";
    box.innerHTML = '<div class="small muted">实时流（增量，完成后合并进时间线）</div>' + keys.map(function (k) {
      var item = state.live[k];
      return '<div><span class="small muted">' + esc(item.kind) + '</span><pre>' + esc(item.text) + '</pre></div>';
    }).join("");
  }
  function scrollTimelineToBottom() {
    if (!state.autoScroll || state.pausedScroll) return;
    var wrap = $("timeline-wrap");
    if (wrap) wrap.scrollTop = wrap.scrollHeight;
  }
  function loadTimeline(quiet, olderCursor) {
    if (!state.directory || !state.sessionID) { state.timeline = { messages: [], cursor: {}, hasMore: false, loading: false, loaded: true }; return Promise.resolve(); }
    var url = "/api/session/timeline?directory=" + encodeURIComponent(state.directory) +
      "&sessionID=" + encodeURIComponent(state.sessionID) + "&limit=40" +
      (olderCursor ? "&cursor=" + encodeURIComponent(olderCursor) : "");
    if (!quiet || olderCursor) state.timeline.loading = true;
    return api(url).then(function (data) {
      state.timeline.loading = false;
      if (!data || !data.ok) {
        state.timeline.loaded = true;
        if (data && data.message && !olderCursor) toast(data.message, "err");
        renderSessions();
        return;
      }
      state.session = data.session || state.session;
      if (olderCursor) {
        var existing = state.timeline.messages || [];
        var seen = {};
        existing.forEach(function (m) { seen[m.id] = true; });
        var older = (data.messages || []).filter(function (m) { return !seen[m.id]; });
        state.timeline.messages = older.concat(existing);
        state.timeline.cursor = data.cursor || {};
        state.timeline.hasMore = data.hasMore === true;
      } else {
        state.timeline.messages = data.messages || [];
        state.timeline.cursor = data.cursor || {};
        state.timeline.hasMore = data.hasMore === true;
        state.timeline.loaded = true;
        state.live = {}; state.liveOrder = [];
      }
      renderSessions();
    }).catch(function () {
      state.timeline.loading = false;
      state.timeline.loaded = true;
      renderSessions();
    });
  }
  function renderSessions() {
    var mainArea = $("main-area");
    if (!mainArea) return;
    if (!state.health || !state.health.mainServer || state.health.mainServer.online === false) {
      mainArea.innerHTML = '<div class="card"><h2>实时会话</h2><div class="banner" style="display:block">主 opencode 服务离线或尚未探测完成，无法读取会话与实时输出；恢复在线后会自动重新连接。</div></div>';
      return;
    }
    if (!state.sessions.length) {
      mainArea.innerHTML = '<div class="card"><h2>实时会话</h2><div class="muted small">尚未发现 workloop worker 或最近活跃根会话。</div></div>';
      return;
    }
    var workers = state.sessions.filter(function (s) { return s.kind === "worker"; });
    var roots = state.sessions.filter(function (s) { return s.kind !== "worker"; });
    function opt(s) {
      var label = (s.kind === "worker" ? "[worker] " : "[root] ") + (s.active ? "● " : "○ ") + (s.title || s.id) +
        (s.taskCode ? " · " + s.taskCode + " " + (s.taskStatus || "") : "") + " · " + s.id.slice(-8);
      return '<option value="' + esc(s.id) + '"' + (s.id === state.sessionID ? " selected" : "") + '>' + esc(label) + '</option>';
    }
    var selectHtml = '<option value="">选择会话…</option>' +
      '<optgroup label="Workloop workers">' + workers.map(opt).join("") + '</optgroup>' +
      '<optgroup label="最近活跃根会话">' + roots.map(opt).join("") + '</optgroup>';
    var meta = state.session ? ('<span class="badge ' + (state.session.active ? "warn" : "") + '">' + esc(state.session.active ? "运行中" : "空闲") + '</span> ' +
      '<span class="small muted">' + esc((state.session.agent || "—") + " · " + (state.session.model || "—")) + '</span>') : "";
    var msgs = state.timeline.messages || [];
    var listHtml = msgs.map(renderTimelineMessage).join("") || '<div class="muted small">该会话暂无消息。</div>';
    var liveHtml = '<div id="live-box" class="live-box" style="' + (state.liveOrder.length ? "display:block" : "display:none") + '">' +
      state.liveOrder.map(function (k) { var item = state.live[k]; return '<div><span class="small muted">' + esc(item.kind) + '</span><pre>' + esc(item.text) + '</pre></div>'; }).join("") + '</div>';
    var pausedHtml = state.pausedScroll ? '<div class="paused-banner">自动滚动已暂停（可手动滚动查看历史）；点击“继续自动滚动”恢复。</div>' : "";
    mainArea.innerHTML = '<div class="card"><div class="session-toolbar">' +
      '<label class="small muted">会话 <select id="session-select">' + selectHtml + '</select></label>' + meta +
      '<button id="session-refresh">刷新</button>' +
      '<label class="small"><input type="checkbox" id="auto-scroll"' + (state.autoScroll ? " checked" : "") + '> 自动滚动</label>' +
      '<button id="pause-scroll">' + (state.pausedScroll ? "继续自动滚动" : "暂停滚动") + '</button>' +
      '<span class="small muted">' + msgs.length + ' 条消息' + (state.timeline.hasMore ? ' · 可加载更早' : '') + '</span>' +
      '</div>' + pausedHtml +
      '<div id="timeline-wrap" class="timeline-wrap">' +
      (state.timeline.hasMore ? '<div class="toolbar"><button id="load-older" data-write>' + (state.timeline.loading ? "加载中…" : "加载更早消息") + '</button></div>' : "") +
      listHtml + liveHtml + '</div></div>';
    bindSessions();
    scrollTimelineToBottom();
  }
  function renderCollapsible(text, kind, key, title) {
    if (!text) return "";
    var expanded = state.expanded[key] === true;
    var longText = text.length > 700;
    var cls = longText ? ("collapsed" + (expanded ? " expanded" : "")) : "";
    return '<div class="small muted">' + esc(title) + '</div><pre class="' + cls + '" data-expand-key="' + esc(key) + '">' + esc(text) + '</pre>' +
      (longText ? '<div class="msg-actions"><button data-toggle-expand="' + esc(key) + '">' + (expanded ? "收起" : "展开完整文本") + '</button></div>' : "");
  }
  function renderTimelineMessage(m) {
    var cls = m.role === "user" ? "user" : m.role === "assistant" ? "assistant" : m.role === "tool" ? "tool" : "system";
    var label = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role === "tool" ? "工具" : "系统";
    var head = '<div class="msg-head"><b>' + esc(label) + '</b><span class="tag">' + esc(m.type || m.rawType || "") + '</span>' +
      (m.agent ? '<span>' + esc(m.agent) + '</span>' : "") + (m.model ? '<span>' + esc(m.model) + '</span>' : "") +
      (m.at ? '<span>' + esc(fmtTime(m.at)) + '</span>' : "") + (m.status ? '<span class="tag">' + esc(m.status) + '</span>' : "") +
      (m.truncated ? '<span class="tag">已截断</span>' : "") + '</div>';
    var body = "";
    if (m.text) body += renderCollapsible(m.text, "text", m.id + ":text", "文本");
    if (m.reasoning) body += '<div class="reasoning">' + renderCollapsible(m.reasoning, "reasoning", m.id + ":reasoning", "推理") + '</div>';
    if (m.error) body += '<pre class="msg-error">' + esc(m.error) + '</pre>';
    if (m.tools && m.tools.length) {
      body += m.tools.map(function (t) {
        var detail = "";
        if (t.input) detail += '<div class="small muted">输入</div><pre>' + esc(t.input) + '</pre>';
        if (t.output) detail += '<div class="small muted">输出</div><pre>' + esc(t.output) + '</pre>';
        if (t.error) detail += '<div class="small muted">错误</div><pre class="msg-error">' + esc(t.error) + '</pre>';
        if (!detail) detail = '<div class="small muted">暂无详情</div>';
        return '<details class="tool-call"><summary>' + esc(t.summary) + (t.truncated ? ' <span class="tag">已截断</span>' : '') + '</summary>' +
          '<div class="tool-body">' + detail + '</div></details>';
      }).join("");
    }
    var actions = '<div class="msg-actions"><button data-raw-message="' + esc(m.id) + '">本机查看原文（需确认）</button></div>';
    return '<div class="msg ' + cls + '">' + head + body + actions + '</div>';
  }
  function bindSessions() {
    var select = $("session-select");
    if (select) select.onchange = function () {
      state.sessionID = select.value;
      state.timeline = { messages: [], cursor: {}, hasMore: false, loading: false, loaded: false };
      state.live = {}; state.liveOrder = []; state.expanded = {};
      connectSessionStream();
      if (state.sessionID) loadTimeline(false);
      else renderSessions();
    };
    var refresh = $("session-refresh"); if (refresh) refresh.onclick = function () { loadSessionList().then(function () { return loadTimeline(false); }); };
    var auto = $("auto-scroll"); if (auto) auto.onchange = function () { state.autoScroll = auto.checked; if (auto.checked) { state.pausedScroll = false; scrollTimelineToBottom(); renderSessions(); } };
    var pause = $("pause-scroll"); if (pause) pause.onclick = function () { state.pausedScroll = !state.pausedScroll; renderSessions(); };
    var older = $("load-older"); if (older) older.onclick = function () { if (state.timeline.cursor && state.timeline.cursor.next) loadTimeline(true, state.timeline.cursor.next); };
    Array.prototype.forEach.call(document.querySelectorAll("[data-toggle-expand]"), function (btn) {
      btn.onclick = function () {
        var key = btn.getAttribute("data-toggle-expand");
        state.expanded[key] = !state.expanded[key];
        renderSessions();
      };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-raw-message]"), function (btn) {
      btn.onclick = function () { openRawMessage(btn.getAttribute("data-raw-message")); };
    });
    var wrap = $("timeline-wrap");
    if (wrap) wrap.addEventListener("scroll", function () {
      var nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 40;
      if (nearBottom && state.pausedScroll) { state.pausedScroll = false; }
    });
  }
  function openRawMessage(messageID) {
    if (!window.confirm("确认在本机查看该消息的未脱敏原文吗？原文可能包含敏感信息，仅限本机查看。")) return;
    fetch("/api/session/raw", {
      method: "POST",
      headers: { "content-type": "application/json", "x-wl-csrf": CSRF },
      body: JSON.stringify({ directory: state.directory, sessionID: state.sessionID, messageID: messageID })
    }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, json: j }; }); }).then(function (res) {
      if (!res.ok || !res.json || !res.json.ok) { toast((res.json && res.json.message) || "读取原文失败", "err"); return; }
      openDialog('<h3>本机原文查看 · ' + esc(messageID) + '</h3>' +
        '<div class="banner" style="display:block">' + esc(res.json.notice || "未脱敏原文，仅本机查看") + '</div>' +
        '<pre class="log" style="max-height:60vh">' + esc(JSON.stringify(res.json.message, null, 2)) + '</pre>' +
        '<div class="row"><button id="raw-close">关闭</button></div>');
      var close = $("raw-close"); if (close) close.onclick = closeDialog;
    }).catch(function (e) { toast("读取原文失败: " + e, "err"); });
  }
  function loadDetail(code) {
    if (!state.directory || !code) { state.detail = null; return Promise.resolve(); }
    return api("/api/task?directory=" + encodeURIComponent(state.directory) + "&code=" + encodeURIComponent(code)).then(function (data) {
      if (data && data.code) state.detail = data;
    }).catch(function () {});
  }
  function loadObservability() {
    if (!state.directory) return Promise.resolve();
    return api("/api/observability?directory=" + encodeURIComponent(state.directory)).then(function (data) {
      if (data && !data.message) state.observability = data;
    }).catch(function () {});
  }
  function loadConfig(force) {
    if (!state.directory) return Promise.resolve();
    return api("/api/config?directory=" + encodeURIComponent(state.directory)).then(function (data) {
      if (data && data.loopProject) {
        if (force || state.configDraft.loopProject === null) state.configDraft.loopProject = data.loopProject.content;
        if (force || state.configDraft.pipeline === null) state.configDraft.pipeline = data.pipeline.content;
        state.config = data;
      }
    }).catch(function () {});
  }
  function loadEvaluations() {
    return api("/api/evaluations").then(function (data) { state.evaluations = data.reports || []; }).catch(function () {});
  }
  function reloadAll(quiet) {
    if (state.loading) return Promise.resolve();
    state.loading = true;
    var tasks = [
      api("/api/health").then(function (h) { if (h && h.ok) state.health = h; }).catch(function () {}),
      loadSnapshot(),
      loadObservability(),
      loadEvaluations()
    ];
    if (state.tab === "config") tasks.push(loadConfig(false));
    if (state.selected && state.snapshot && state.snapshot.tasks) {
      tasks.push(loadDetail(state.selected));
    }
    return Promise.all(tasks).then(function () {
      state.loading = false;
      render();
    }, function () { state.loading = false; });
  }
  function dagModel(tasks) {
    var byCode = {}; var children = {};
    tasks.forEach(function (t) { byCode[t.code] = t; });
    tasks.forEach(function (t) {
      (t.dependsOn || []).forEach(function (dep) {
        if (!children[dep]) children[dep] = [];
        children[dep].push(t.code);
      });
    });
    var memo = {}; var visiting = {}; var cycles = [];
    function levelOf(code) {
      if (memo[code] !== undefined) return memo[code];
      if (visiting[code]) { cycles.push(code); return 0; }
      var t = byCode[code];
      if (!t) { memo[code] = 0; return 0; }
      visiting[code] = true; var lv = 0;
      (t.dependsOn || []).forEach(function (dep) {
        if (!byCode[dep]) return;
        var pl = levelOf(dep);
        if (pl + 1 > lv) lv = pl + 1;
      });
      visiting[code] = false; memo[code] = lv; return lv;
    }
    tasks.forEach(function (t) { levelOf(t.code); });
    var layers = {};
    tasks.forEach(function (t) {
      var lv = levelOf(t.code);
      if (!layers[lv]) layers[lv] = [];
      layers[lv].push(t);
    });
    return { layers: layers, byCode: byCode, children: children, cycles: cycles, memo: memo };
  }
  function filteredTasks() {
    var tasks = (state.snapshot && state.snapshot.tasks) || [];
    var q = state.search.trim().toLowerCase();
    return tasks.filter(function (t) {
      if (state.statusFilter !== "all" && t.status !== state.statusFilter) return false;
      if (!q) return true;
      return (t.code + " " + t.title + " " + (t.dependsOn || []).join(" ")).toLowerCase().indexOf(q) >= 0;
    });
  }
  function renderDag() {
    var snap = state.snapshot;
    var tasks = snap ? snap.tasks || [] : [];
    var model = dagModel(tasks);
    var shown = filteredTasks();
    var byCode = model.byCode;
    var layerKeys = Object.keys(model.layers).map(Number).sort(function (a, b) { return a - b; });
    var shownSet = {}; shown.forEach(function (t) { shownSet[t.code] = true; });
    var nodeW = 210, nodeH = 54, gapX = 46, gapY = 74, padX = 30, padY = 30;
    var positions = {}; var maxLayerWidth = 0;
    layerKeys.forEach(function (lv) {
      var list = model.layers[lv].filter(function (t) { return shownSet[t.code]; });
      list.sort(function (a, b) { return (b.priority || 0) - (a.priority || 0) || (a.createdAt || 0) - (b.createdAt || 0); });
      var width = list.length * nodeW + Math.max(0, list.length - 1) * gapX;
      if (width > maxLayerWidth) maxLayerWidth = width;
      list.forEach(function (t, i) {
        positions[t.code] = { x: padX + i * (nodeW + gapX), y: padY + lv * (nodeH + gapY), task: t };
      });
    });
    var svgW = Math.max(520, maxLayerWidth + padX * 2);
    var svgH = Math.max(360, (layerKeys.length ? layerKeys[layerKeys.length - 1] : 0) * (nodeH + gapY) + nodeH + padY * 2);
    var edges = "";
    shown.forEach(function (t) {
      (t.dependsOn || []).forEach(function (dep) {
        var p = positions[dep]; var c = positions[t.code];
        if (!p || !c) return;
        var x1 = p.x + nodeW, y1 = p.y + nodeH / 2, x2 = c.x, y2 = c.y + nodeH / 2;
        var mx = (x1 + x2) / 2;
        edges += '<path class="edge" d="M ' + x1 + ' ' + y1 + ' C ' + mx + ' ' + y1 + ', ' + mx + ' ' + y2 + ', ' + x2 + ' ' + y2 + '"/>';
      });
    });
    var nodes = "";
    shown.forEach(function (t) {
      var pos = positions[t.code]; if (!pos) return;
      var color = t.status === "running" ? "#f2cc60" : t.status === "blocked" ? "#f85149" : t.status === "done" ? "#3fb950" : t.status === "skipped" ? "#8b949e" : t.status === "cancelled" ? "#6b7480" : "#8b9aad";
      var needs = (t.dependsOn || []).length ? ("needs " + t.dependsOn.join(",")) : "root";
      var sel = state.selected === t.code ? " selected" : "";
      nodes += '<g class="node' + sel + '" data-code="' + esc(t.code) + '" transform="translate(' + pos.x + ',' + pos.y + ')">' +
        '<rect width="' + nodeW + '" height="' + nodeH + '" rx="7" stroke="' + color + '"/>' +
        '<text x="10" y="19">' + esc(t.code) + " · " + esc(String(t.title || "").slice(0, 22)) + '</text>' +
        '<text class="sub" x="10" y="36">' + esc(statusLabel(t.status)) + " · p" + esc(t.priority) + " · " + esc(needs.slice(0, 26)) + '</text>' +
        '</g>';
    });
    var running = tasks.filter(function (t) { return t.status === "running"; });
    var blocked = tasks.filter(function (t) { return t.status === "blocked"; });
    var notStarted = tasks.filter(function (t) { return t.status === "pending"; });
    var listGroup = function (title, list, cls) {
      if (!list.length) return "";
      return '<div class="card"><h3 class="' + cls + '">' + title + ' (' + list.length + ')</h3><div class="stack">' +
        list.map(function (t) {
          var waiting = (t.dependsOn || []).filter(function (d) { var p = byCode[d]; return !p || p.status !== "done"; });
          var note = t.status === "pending" ? (waiting.length ? "等待 " + waiting.join(", ") : "ready") : (t.blockedReason || t.workerPhase || "");
          return '<div class="list-row" style="cursor:pointer" data-code="' + esc(t.code) + '"><span><b>' + esc(t.code) + '</b> ' + esc(t.title) + '</span><span class="small muted">' + esc(note.slice(0, 46)) + '</span></div>';
        }).join("") + '</div></div>';
    };
    var html = '<div class="grid"><div>' +
      '<div class="card"><div class="toolbar">' +
      '<input id="dag-search" placeholder="搜索 code/标题/依赖" value="' + esc(state.search) + '">' +
      '<select id="dag-filter"><option value="all">全部状态</option>' +
      ["running", "blocked", "pending", "done", "skipped", "cancelled"].map(function (s) { return '<option value="' + s + '"' + (state.statusFilter === s ? " selected" : "") + '>' + statusLabel(s) + '</option>'; }).join("") +
      '</select><button id="zoom-in">+</button><button id="zoom-out">-</button><button id="zoom-reset">重置视图</button>' +
      '<span class="muted small">' + tasks.length + ' 个任务 · ' + layerKeys.length + ' 层</span></div>' +
      '<div class="dag-legend"><span class="st-running">● 执行中 ' + running.length + '</span><span class="st-blocked">✗ 阻塞 ' + blocked.length + '</span><span class="st-pending">○ 未开始 ' + notStarted.length + '</span><span class="st-done">✓ 完成 ' + tasks.filter(function (t) { return t.status === "done"; }).length + '</span>' + (model.cycles.length ? '<span class="st-blocked">⚠ 环: ' + esc(model.cycles.join(",")) + '</span>' : "") + '</div>' +
      '<div class="dag-wrap" id="dag-wrap"><div class="dag-controls"><button data-write id="btn-new-task-2" class="primary">+ 新任务</button></div>' +
      '<svg id="dag-svg" viewBox="0 0 ' + svgW + ' ' + svgH + '"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#3b4a5b"/></marker></defs><g id="dag-viewport" transform="translate(' + state.panX + "," + state.panY + ") scale(" + state.zoom + ')">' + edges + nodes + '</g></svg></div>' +
      '</div>' +
      '<div class="split">' + listGroup("执行中", running, "st-running") + listGroup("阻塞", blocked, "st-blocked") + '</div>' +
      listGroup("未开始", notStarted, "st-pending") +
      '</div><div id="detail-pane">' + renderDetailPane() + '</div></div>';
    $("main-area").innerHTML = html;
    $("dag-search").addEventListener("input", function (e) { state.search = e.target.value; renderDag(); });
    $("dag-filter").addEventListener("change", function (e) { state.statusFilter = e.target.value; renderDag(); });
    $("zoom-in").addEventListener("click", function () { state.zoom = Math.min(2.5, state.zoom * 1.15); updateDagTransform(); });
    $("zoom-out").addEventListener("click", function () { state.zoom = Math.max(0.3, state.zoom / 1.15); updateDagTransform(); });
    $("zoom-reset").addEventListener("click", function () { state.zoom = 1; state.panX = 0; state.panY = 0; updateDagTransform(); });
    var wrap = $("dag-wrap");
    var dragging = false, lastX = 0, lastY = 0;
    wrap.addEventListener("mousedown", function (e) { if (e.target.closest && e.target.closest(".node")) return; dragging = true; lastX = e.clientX; lastY = e.clientY; wrap.style.cursor = "grabbing"; });
    window.onmouseup = function () { dragging = false; if (wrap) wrap.style.cursor = "grab"; };
    wrap.addEventListener("mousemove", function (e) { if (!dragging) return; state.panX += e.clientX - lastX; state.panY += e.clientY - lastY; lastX = e.clientX; lastY = e.clientY; updateDagTransform(); });
    wrap.addEventListener("wheel", function (e) { e.preventDefault(); state.zoom = Math.max(0.3, Math.min(2.5, state.zoom * (e.deltaY < 0 ? 1.1 : 0.9))); updateDagTransform(); }, { passive: false });
    Array.prototype.forEach.call(document.querySelectorAll(".node"), function (n) {
      n.addEventListener("click", function () { selectTask(n.getAttribute("data-code")); });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".list-row[data-code]"), function (n) {
      n.addEventListener("click", function () { selectTask(n.getAttribute("data-code")); });
    });
    bindDetailActions();
    Array.prototype.forEach.call(document.querySelectorAll("[data-write]"), function (el) { if (state.health && state.health.mainServer && state.health.mainServer.online === false) el.disabled = true; });
    var newBtn = $("btn-new-task-2"); if (newBtn) newBtn.addEventListener("click", openNewTaskDialog);
    setReadonlyBanner();
  }
  function updateDagTransform() {
    var vp = $("dag-viewport");
    if (vp) vp.setAttribute("transform", "translate(" + state.panX + "," + state.panY + ") scale(" + state.zoom + ")");
  }
  function selectTask(code) {
    state.selected = code;
    loadDetail(code).then(function () {
      if (state.tab === "dag") renderDag();
    });
  }
  function renderDetailPane() {
    var d = state.detail;
    if (!d) return '<div class="card"><h3>任务详情</h3><div class="muted small">在 DAG 图中点击节点或列表项查看任务详情、证据与日志。</div></div>';
    var online = !state.health || !state.health.mainServer || state.health.mainServer.online !== false;
    var evidence = (d.evidence || []).map(function (ev) {
      return '<div class="list-row"><span><b>' + esc(ev.stage) + '</b> #' + esc(ev.attempt) + ' · ' + esc(ev.verdict) + ' · exit ' + esc(ev.exitCode) + '<br><span class="small muted">' + esc(ev.logPath) + '</span></span><span><button data-log="' + esc(ev.stage) + '" data-attempt="' + esc(ev.attempt) + '">查看日志</button></span></div>';
    }).join("") || '<div class="muted small">暂无流水线证据</div>';
    var actions = "";
    if (online) {
      if (["blocked", "cancelled", "skipped"].indexOf(d.status) >= 0) actions += '<button data-write data-action="retry" data-code="' + esc(d.code) + '">重试</button>';
      if (d.status !== "done" && d.status !== "cancelled") actions += '<button data-write class="danger" data-action="cancel" data-code="' + esc(d.code) + '">取消（需确认）</button>';
      if (d.status === "pending" || d.status === "blocked") actions += '<button data-write data-action="edit" data-code="' + esc(d.code) + '">编辑</button>';
    }
    return '<div class="card"><div class="row" style="justify-content:space-between"><h3>' + esc(d.code) + " · " + esc(d.title) + '</h3><span class="badge">' + esc(statusLabel(d.status)) + '</span></div>' +
      '<div class="toolbar">' + actions + '</div>' +
      '<div class="kv"><div class="k">brief</div><div class="mono">' + esc(d.brief) + '</div>' +
      '<div class="k">dependsOn</div><div>' + esc((d.dependsOn || []).join(", ") || "无") + '</div>' +
      '<div class="k">priority</div><div>' + esc(d.priority) + '</div>' +
      '<div class="k">attempts</div><div>' + esc(d.attempts + "/" + d.maxAttempts) + '</div>' +
      '<div class="k">agent / model</div><div>' + esc((d.agent || "—") + " / " + (d.model || "继承会话")) + '</div>' +
      '<div class="k">session</div><div>' + esc(d.sessionID || "—") + '</div>' +
      '<div class="k">origin</div><div>' + esc(d.origin || "—") + '</div>' +
      (d.blockedKind ? '<div class="k">blocked kind</div><div>' + esc(d.blockedKind) + '</div>' : "") +
      (d.blockedReason ? '<div class="k">blocked reason</div><div class="st-blocked">' + esc(d.blockedReason) + '</div>' : "") +
      (d.blockedRetryAt ? '<div class="k">auto retry</div><div>' + esc(fmtTime(d.blockedRetryAt)) + '</div>' : "") +
      (d.lastProgressAt ? '<div class="k">last progress</div><div>' + esc(fmtAgo(d.lastProgressAt)) + '</div>' : "") +
      '</div><h3 style="margin-top:10px">证据与日志</h3><div class="stack">' + evidence + '</div>' +
      '<div id="task-log-box" style="margin-top:8px"></div></div>';
  }
  function bindDetailActions() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-action]"), function (btn) {
      btn.addEventListener("click", function () {
        var action = btn.getAttribute("data-action"); var code = btn.getAttribute("data-code");
        if (action === "retry") writeRequest("/api/control", "POST", { directory: state.directory, action: "retry", code: code }, "确认重试任务 " + code + " ?");
        if (action === "cancel") writeRequest("/api/control", "POST", { directory: state.directory, action: "cancel", code: code }, "确认取消任务 " + code + " ? 运行中将中断 worker 会话。");
        if (action === "edit") openEditTaskDialog(code);
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-log]"), function (btn) {
      btn.addEventListener("click", function () {
        var stage = btn.getAttribute("data-log"); var attempt = btn.getAttribute("data-attempt");
        api("/api/log?directory=" + encodeURIComponent(state.directory) + "&code=" + encodeURIComponent(state.detail.code) + "&stage=" + encodeURIComponent(stage) + "&attempt=" + encodeURIComponent(attempt)).then(function (data) {
          var box = $("task-log-box");
          if (!box) return;
          box.innerHTML = data.ok ? '<div class="small muted">' + esc(data.path) + (data.truncated ? "（已截断末尾）" : "") + '</div><pre class="log">' + esc(data.content) + '</pre>' : '<div class="st-blocked">' + esc(data.message) + '</div>';
        });
      });
    });
  }
  function openDialog(html) { $("dialog-card").innerHTML = html; $("dialog").removeAttribute("data-kind"); $("dialog").classList.add("open"); }
  function closeDialog() { $("dialog").classList.remove("open"); $("dialog").removeAttribute("data-kind"); }
  function openHelpDialog() {
    var html = '<h3>' + esc(GUIDE.title) + '</h3>' +
      GUIDE.sections.map(function (s) {
        return '<div class="help-section"><b>' + esc(s.title) + '</b>' +
          s.lines.map(function (line) { return '<div class="small">· ' + esc(line) + '</div>'; }).join("") + '</div>';
      }).join("") +
      '<div class="small muted">' + esc(GUIDE.close) + '</div>' +
      '<div class="row" style="margin-top:10px"><button id="help-close" class="primary">' + esc(GUIDE.closeLabel) + '</button></div>';
    openDialog(html);
    $("dialog").setAttribute("data-kind", "help");
    $("help-close").onclick = closeDialog;
  }
  function openNewTaskDialog() {
    if (state.health && state.health.mainServer && state.health.mainServer.online === false) return toast("主服务离线，当前只读", "err");
    openDialog('<h3>新建任务</h3>' +
      '<label>code</label><input id="nt-code" placeholder="WL-XXX">' +
      '<label>title</label><input id="nt-title">' +
      '<label>brief</label><textarea id="nt-brief" rows="5"></textarea>' +
      '<label>dependsOn（逗号分隔 code）</label><input id="nt-deps">' +
      '<label>priority</label><input id="nt-priority" type="number" value="50">' +
      '<label>agent / model（可选）</label><div class="row"><input id="nt-agent" placeholder="agent"><input id="nt-model" placeholder="provider/model"></div>' +
      '<label>maxAttempts</label><input id="nt-max" type="number" value="2">' +
      '<div class="row" style="margin-top:12px"><button id="nt-save" class="primary">创建</button><button id="nt-cancel">取消</button></div>');
    $("nt-cancel").onclick = closeDialog;
    $("nt-save").onclick = function () {
      var deps = $("nt-deps").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
      var body = { directory: state.directory, action: "add_task", code: $("nt-code").value.trim(), title: $("nt-title").value.trim(), brief: $("nt-brief").value, dependsOn: deps, priority: Number($("nt-priority").value), maxAttempts: Number($("nt-max").value) };
      if ($("nt-agent").value.trim()) body.agent = $("nt-agent").value.trim();
      if ($("nt-model").value.trim()) body.model = $("nt-model").value.trim();
      writeRequest("/api/control", "POST", body, "确认创建任务 " + body.code + " ?").then(function (r) { if (r && r.ok) closeDialog(); });
    };
  }
  function openEditTaskDialog(code) {
    if (state.health && state.health.mainServer && state.health.mainServer.online === false) return toast("主服务离线，当前只读", "err");
    api("/api/task?directory=" + encodeURIComponent(state.directory) + "&code=" + encodeURIComponent(code)).then(function (d) {
      if (!d || !d.code) return;
      openDialog('<h3>编辑任务 ' + esc(code) + '</h3>' +
        '<label>title</label><input id="et-title" value="' + esc(d.title) + '">' +
        '<label>brief</label><textarea id="et-brief" rows="6">' + esc(d.brief) + '</textarea>' +
        '<label>dependsOn（逗号分隔）</label><input id="et-deps" value="' + esc((d.dependsOn || []).join(",")) + '">' +
        '<label>priority</label><input id="et-priority" type="number" value="' + esc(d.priority) + '">' +
        '<div class="row" style="margin-top:12px"><button id="et-save" class="primary">保存</button><button id="et-cancel">取消</button></div>');
      $("et-cancel").onclick = closeDialog;
      $("et-save").onclick = function () {
        writeRequest("/api/control", "POST", { directory: state.directory, action: "update_task", code: code, title: $("et-title").value, brief: $("et-brief").value, dependsOn: $("et-deps").value.split(",").map(function (s) { return s.trim(); }).filter(Boolean), priority: Number($("et-priority").value) }, "确认保存任务 " + code + " 的修改？").then(function (r) { if (r && r.ok) closeDialog(); });
      };
    });
  }
  function chartSvg(metrics, name, color, label) {
    var points = (metrics || []).filter(function (m) { return m.name === name; });
    if (!points.length) return '<div class="muted small">暂无 ' + esc(label) + ' 采样</div>';
    var w = 520, h = 120, pad = 22;
    var minT = points[0].at, maxT = points[points.length - 1].at || minT + 1;
    var maxV = Math.max.apply(null, points.map(function (p) { return p.value; }).concat([1]));
    var path = points.map(function (p, i) {
      var x = pad + ((p.at - minT) / Math.max(1, maxT - minT)) * (w - pad * 2);
      var y = h - pad - (p.value / maxV) * (h - pad * 2);
      return (i === 0 ? "M " : "L ") + x.toFixed(1) + " " + y.toFixed(1);
    }).join(" ");
    return '<div class="small muted">' + esc(label) + ' · 最大 ' + maxV + ' · 最近 ' + points[points.length - 1].value + '</div><svg class="chart" viewBox="0 0 ' + w + " " + h + '"><path d="' + path + '" fill="none" stroke="' + color + '" stroke-width="2"/></svg>';
  }
  function renderAutonomy() {
    var snap = state.snapshot; var a = snap && snap.autonomy;
    var online = !state.health || !state.health.mainServer || state.health.mainServer.online !== false;
    if (!a) return '<div class="card">暂无自主循环数据</div>';
    var cfg = a.config || {};
    var st = a.state || {};
    var hb = a.heartbeat;
    var ctrl = a.control || { global: { mode: "enabled" }, project: { mode: "enabled" }, effective: "enabled", reason: "enabled" };
    function controlRow(scope, label, state) {
      var mode = (state && state.mode) || "enabled";
      var btns = ["enabled", "paused", "stopped"].map(function (target) {
        var text = { enabled: "启用", paused: "暂停", stopped: "停止" }[target];
        var cls = target === "stopped" ? "danger" : target === "enabled" ? "primary" : "";
        var active = mode === target ? " style=\"outline:2px solid var(--accent)\"" : "";
        return '<button data-write class="' + cls + '"' + active + ' data-control-scope="' + scope + '" data-control-mode="' + target + '">' + text + '</button>';
      }).join("");
      return '<div class="list-row"><span><b>' + esc(label) + '</b> · 当前 ' + esc(mode) +
        (state && state.reason ? ' <span class="small muted">(' + esc(state.reason) + ')</span>' : '') +
        '<br><span class="small muted">' + (scope === "global" ? "影响所有项目/会话" : "仅影响当前项目") + '</span></span><span class="row">' + btns + '</span></div>';
    }
    var controlCard = '<div class="card"><div class="row" style="justify-content:space-between"><h2>Workloop 开关（防止无限运行）</h2>' +
      '<span class="badge ' + (ctrl.effective === "stopped" ? "err" : ctrl.effective === "paused" ? "warn" : "ok") + '">生效：' + esc(ctrl.effective) + '</span></div>' +
      '<div class="small muted" style="margin-bottom:8px">暂停：不再派发新任务/不自动补货，运行中 worker 允许收尾；停止：立即中断当前项目/全局运行中 worker 并退回 pending，恢复需点“启用”。生效模式取全局/项目/环境变量中最严格者。当前原因：' + esc(ctrl.reason || "enabled") + '</div>' +
      controlRow("global", "全局开关", ctrl.global) + controlRow("project", "项目开关", ctrl.project) + '</div>';
    return controlCard + '<div class="card"><h2>自主循环状态：' + esc(a.status) + '</h2>' +
      '<div class="kv"><div class="k">configured</div><div>' + esc(a.configured) + '</div>' +
      '<div class="k">config status</div><div>' + esc(cfg.status || "—") + '</div>' +
      '<div class="k">config file</div><div>' + esc(cfg ? "loop-project.toml" : "未配置") + '</div>' +
      '<div class="k">config error</div><div class="st-blocked">' + esc(a.configError || "—") + '</div>' +
      '<div class="k">suspended reason</div><div>' + esc(st.suspendedReason || "—") + '</div>' +
      '<div class="k">manual paused</div><div>' + esc(st.manualPaused === true ? "yes" : "no") + '</div>' +
      '<div class="k">noCandidateTicks</div><div>' + esc(st.noCandidateTicks) + '</div>' +
      '<div class="k">last check</div><div>' + esc(fmtTime(st.lastCheckAt)) + ' · exit ' + esc(st.lastCheckExit == null ? "—" : st.lastCheckExit) + '</div>' +
      '<div class="k">last auto</div><div>' + esc(st.lastAutoCode || "—") + ' · focus ' + esc(st.lastFocus || "—") + '</div>' +
      '<div class="k">heartbeat</div><div>' + (hb ? ("tick #" + esc(hb.tick) + " · " + esc(fmtAgo(hb.at)) + " · phase " + esc(hb.phase || "tick")) : "无") + '</div>' +
      '</div><div class="toolbar" style="margin-top:10px">' +
      (online ? '<button data-write id="auto-pause">暂停自主补货</button><button data-write id="auto-resume">恢复自主补货</button><button data-write class="danger" id="auto-reset">重置运行态</button>' : "") +
      '</div></div>' +
      '<div class="split"><div class="card"><h3>心跳/任务趋势采样</h3>' + chartSvg(state.observability && state.observability.metrics, "running", "#f2cc60", "running") + chartSvg(state.observability && state.observability.metrics, "blocked", "#f85149", "blocked") + '</div>' +
      '<div class="card"><h3>通道与配置文件</h3><div class="small muted">loop-project.toml 路径：' + esc(cfg ? "全局记忆目录" : "—") + '</div><div class="small muted">运行态：harness.db（按项目目录隔离）</div><div class="small muted">心跳/事件/审计：harness.db 自有 service 表</div></div></div>';
    // 绑定由 render() 统一在渲染后调用
  }
  function renderEvents() {
    var obs = state.observability || { events: [], audits: [], metrics: [] };
    var events = (obs.events || []).map(function (e) {
      return '<div class="list-row"><span><span class="tag">' + esc(e.kind) + '</span> ' + esc(e.taskCode || "") + ' ' + esc(e.message) + '</span><span class="small muted">' + esc(fmtTime(e.at)) + '</span></div>';
    }).join("") || '<div class="muted small">暂无事件</div>';
    var audits = (obs.audits || []).map(function (a) {
      return '<div class="list-row"><span><span class="tag">' + esc(a.action) + '</span> ' + esc(a.result) + ' ' + esc(a.target || "") + ' <span class="muted small">' + esc(a.actor) + '</span></span><span class="small muted">' + esc(fmtTime(a.at)) + '</span></div>';
    }).join("") || '<div class="muted small">暂无审计记录</div>';
    return '<div class="split"><div class="card"><h2>任务/系统事件</h2>' + events + '</div>' +
      '<div><div class="card"><h2>写操作审计</h2>' + audits + '</div>' +
      '<div class="card"><h2>趋势</h2><div class="split"><div>' + chartSvg(obs.metrics, "running", "#f2cc60", "running") + '</div><div>' + chartSvg(obs.metrics, "blocked", "#f85149", "blocked") + '</div><div>' + chartSvg(obs.metrics, "pending", "#93a4b5", "pending") + '</div><div>' + chartSvg(obs.metrics, "done", "#3fb950", "done") + '</div></div></div></div></div>';
  }
  function renderApprovals() {
    var snap = state.snapshot; var online = !state.health || !state.health.mainServer || state.health.mainServer.online !== false;
    var approvals = (snap && snap.approvals) || [];
    var notifications = (snap && snap.notifications) || [];
    var appr = approvals.map(function (a) {
      var btns = a.status === "pending" && online ? '<button data-write data-approve="' + esc(a.id) + '" class="primary">批准</button><button data-write data-deny="' + esc(a.id) + '" class="danger">拒绝</button>' : "";
      return '<div class="list-row"><span><b>' + esc(a.kind) + '</b> · ' + esc(a.status) + ' · ' + esc(a.reason || a.action || "") + '<br><span class="small muted">' + esc(a.id) + ' · 到期 ' + esc(fmtTime(a.expiresAt)) + '</span></span><span>' + btns + '</span></div>';
    }).join("") || '<div class="muted small">暂无审批记录</div>';
    var notifs = notifications.map(function (n) {
      return '<div class="list-row"><span><span class="tag">' + esc(n.level) + '</span> <b>' + esc(n.title) + '</b><br><span class="small muted">' + esc(n.body) + '</span></span><span>' + (n.readAt ? '<span class="small muted">已读</span>' : (online ? '<button data-write data-ack="' + esc(n.id) + '">确认</button>' : "未读")) + '</span></div>';
    }).join("") || '<div class="muted small">暂无通知</div>';
    return '<div class="split"><div class="card"><div class="row" style="justify-content:space-between"><h2>审批</h2></div>' + appr + '</div>' +
      '<div class="card"><div class="row" style="justify-content:space-between"><h2>通知（未读 ' + esc(snap ? snap.unreadNotifications : 0) + '）</h2>' + (online ? '<button data-write id="ack-all">全部确认</button>' : "") + '</div>' + notifs + '</div></div>';
  }
  function renderEvaluations() {
    var list = state.evaluations || [];
    var reports = list.map(function (r) {
      var summary = r.summary && typeof r.summary === "object" ? (r.summary.status || r.summary.overall || "unknown") : "—";
      return '<div class="list-row"><span><b>' + esc(r.name) + '</b><br><span class="small muted">' + esc(fmtTime(r.generatedAt)) + ' · ' + esc(summary) + ' · json:' + esc(r.hasJson) + ' md:' + esc(r.hasMarkdown) + '</span></span><button data-eval="' + esc(r.name) + '">查看</button></div>';
    }).join("") || '<div class="muted small">暂无评估报告（报告目录：<global.data>/harness/evaluation/reports）</div>';
    var detail = state.selectedEvaluation ? '<div class="card"><h3>报告 ' + esc(state.selectedEvaluation.name) + '</h3><pre class="log">' + esc(state.selectedEvaluation.markdown || JSON.stringify(state.selectedEvaluation.json, null, 2) || "空报告") + '</pre><button id="eval-close">关闭</button></div>' : "";
    return '<div class="card"><div class="row" style="justify-content:space-between"><h2>评估报告</h2>' + (!state.health || !state.health.mainServer || state.health.mainServer.online !== false ? '<button data-write id="eval-run">触发评估（骨架）</button>' : "") + '</div>' +
      '<div class="small muted" style="margin-bottom:8px">评估内核尚未接入时，“触发评估”会明确返回未启用错误，不伪装成功。当前页面读取约定目录中的真实报告文件。</div>' +
      reports + '</div>' + detail;
  }
  function renderConfig() {
    if (!state.config) return '<div class="card">加载配置中…</div>';
    function editor(title, key, view) {
      var draft = state.configDraft[key];
      var content = draft === null ? view.content : draft;
      return '<div class="card"><div class="row" style="justify-content:space-between"><h3>' + esc(title) + '</h3><span class="badge ' + (view.valid ? "ok" : "err") + '">' + esc(view.valid ? "校验通过" : "校验失败") + '</span></div>' +
        '<div class="kv small"><div class="k">生效来源</div><div>' + esc(view.sourcePath) + (view.legacySource ? "（旧项目 .ai，只读兼容；保存将写入全局）" : "") + '</div>' +
        '<div class="k">保存目标</div><div>' + esc(view.targetPath) + '</div>' +
        (view.validationError ? '<div class="k">错误</div><div class="st-blocked">' + esc(view.validationError) + '</div>' : '<div class="k">解析摘要</div><div class="mono">' + esc(JSON.stringify(view.parsed, null, 2).slice(0, 900)) + '</div>') +
        '</div><textarea class="editor" data-config="' + key + '">' + esc(content) + '</textarea>' +
        '<div class="toolbar"><button data-write data-save-config="' + key + '" class="primary">校验并保存</button><span class="small muted">保存前自动备份并写审计</span></div></div>';
    }
    return '<div class="small muted" style="margin-bottom:8px">结构化摘要 + 原始编辑；保存走严格校验、hash 冲突检查、自动备份与审计，只写全局记忆目录，不写项目目录。</div>' +
      editor("loop-project.toml", "loopProject", state.config.loopProject) +
      editor("pipeline.toml", "pipeline", state.config.pipeline);
  }
  function enterSessionsTab() {
    if (!state.directory) { renderSessions(); return; }
    return loadSessionList().then(function () {
      if (!state.sessionID) { renderSessions(); return; }
      connectSessionStream();
      return loadTimeline(false);
    }).catch(function () { renderSessions(); });
  }
  function render() {
    setReadonlyBanner();
    var tabs = document.querySelectorAll("#tabs button");
    Array.prototype.forEach.call(tabs, function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === state.tab); });
    if (!state.directory) {
      $("main-area").innerHTML = '<div class="card">当前 harness.db 中还没有发现任何 workloop 项目。</div>';
      return;
    }
    if (state.tab === "dag") { renderDag(); return; }
    if (state.tab === "sessions") { renderSessions(); return; }
    if (state.tab === "autonomy") {
      $("main-area").innerHTML = renderAutonomy();
      bindAutonomy();
    } else if (state.tab === "events") {
      $("main-area").innerHTML = renderEvents();
    } else if (state.tab === "approvals") {
      $("main-area").innerHTML = renderApprovals();
      bindApprovals();
    } else if (state.tab === "evaluations") {
      $("main-area").innerHTML = renderEvaluations();
      bindEvaluations();
    } else if (state.tab === "config") {
      $("main-area").innerHTML = renderConfig();
      bindConfig();
    }
    setReadonlyBanner();
  }
  function bindAutonomy() {
    var pause = $("auto-pause"); if (pause) pause.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "pause_autonomy" }, "确认暂停自主补货？"); };
    var resume = $("auto-resume"); if (resume) resume.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "resume_autonomy" }, "确认恢复自主补货？"); };
    var reset = $("auto-reset"); if (reset) reset.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "reset_autonomy" }, "确认重置自主补货运行态（清除挂起/SAFE/计数）？"); };
    Array.prototype.forEach.call(document.querySelectorAll("[data-control-scope]"), function (b) {
      b.onclick = function () {
        var scope = b.getAttribute("data-control-scope");
        var mode = b.getAttribute("data-control-mode");
        var label = scope === "global" ? "全局" : "当前项目";
        var action = { enabled: "启用", paused: "暂停", stopped: "停止" }[mode] || mode;
        var warn = mode === "stopped"
          ? "确认" + action + label + " workloop？将中断运行中 worker 并退回 pending。"
          : "确认" + action + label + " workloop？";
        writeRequest("/api/control", "POST", { directory: state.directory, action: "set_control", scope: scope, mode: mode }, warn);
      };
    });
  }
  function bindApprovals() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-approve]"), function (b) {
      b.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "decide_approval", id: b.getAttribute("data-approve"), decision: "approve" }, "确认批准该审批？"); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-deny]"), function (b) {
      b.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "decide_approval", id: b.getAttribute("data-deny"), decision: "deny" }, "确认拒绝该审批？"); };
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-ack]"), function (b) {
      b.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "ack_notification", id: b.getAttribute("data-ack") }); };
    });
    var all = $("ack-all"); if (all) all.onclick = function () { writeRequest("/api/control", "POST", { directory: state.directory, action: "ack_all" }, "确认确认全部未读通知？"); };
  }
  function bindEvaluations() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-eval]"), function (b) {
      b.onclick = function () { api("/api/evaluation?name=" + encodeURIComponent(b.getAttribute("data-eval"))).then(function (data) { state.selectedEvaluation = data; render(); }); };
    });
    var close = $("eval-close"); if (close) close.onclick = function () { state.selectedEvaluation = null; render(); };
    var run = $("eval-run"); if (run) run.onclick = function () { writeRequest("/api/evaluation/run", "POST", {}, "评估内核尚未启用，仍要调用触发接口确认吗？"); };
  }
  function bindConfig() {
    Array.prototype.forEach.call(document.querySelectorAll("textarea[data-config]"), function (ta) {
      ta.addEventListener("input", function () { state.configDraft[ta.getAttribute("data-config")] = ta.value; });
    });
    Array.prototype.forEach.call(document.querySelectorAll("[data-save-config]"), function (b) {
      b.onclick = function () {
        var key = b.getAttribute("data-save-config");
        var view = key === "loopProject" ? state.config.loopProject : state.config.pipeline;
        var content = state.configDraft[key] === null ? view.content : state.configDraft[key];
        var file = key === "loopProject" ? "loop-project" : "pipeline";
        writeRequest("/api/config", "PUT", { directory: state.directory, file: file, content: content, expectedHash: view.sha256 }, "确认保存 " + file + ".toml？保存前会自动备份并写审计。").then(function (r) {
          if (r && r.ok) { state.configDraft.loopProject = null; state.configDraft.pipeline = null; loadConfig(true).then(render); }
        });
      };
    });
  }
  $("project-select").addEventListener("change", function (e) {
    state.directory = e.target.value; state.selected = null; state.detail = null; state.config = null;
    state.configDraft.loopProject = null; state.configDraft.pipeline = null; state.search = ""; state.statusFilter = "all";
    resetSessionState();
    connectStream(); reloadAll().then(function () { if (state.tab === "sessions") enterSessionsTab(); });
  });
  $("btn-refresh").addEventListener("click", function () {
    if (state.tab === "sessions") loadSessionList().then(function () { return loadTimeline(false); });
    else reloadAll(true);
  });
  $("btn-new-task").addEventListener("click", openNewTaskDialog);
  $("btn-help").addEventListener("click", openHelpDialog);
  Array.prototype.forEach.call(document.querySelectorAll("#tabs button"), function (b) {
    b.addEventListener("click", function () {
      var next = b.getAttribute("data-tab");
      state.tab = next;
      if (next !== "sessions" && state.sessionStream) { state.sessionStream.close(); state.sessionStream = null; }
      if (state.tab === "config") loadConfig(false).then(render);
      else if (state.tab === "sessions") enterSessionsTab();
      else render();
    });
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { closeDialog(); return; }
    if (e.key === "?") {
      var dlg = $("dialog");
      if (dlg.classList.contains("open") && dlg.getAttribute("data-kind") === "help") { closeDialog(); return; }
      if (!dlg.classList.contains("open")) { e.preventDefault(); openHelpDialog(); }
    }
  });
  loadProjects().then(function () { return reloadAll(); });
  setInterval(function () {
    if (document.hidden) return;
    if (state.tab === "sessions") {
      api("/api/health").then(function (h) {
        if (!h || !h.ok) return;
        var wasOnline = state.health && state.health.mainServer && state.health.mainServer.online;
        state.health = h;
        setReadonlyBanner();
        var online = h.mainServer && h.mainServer.online;
        if (online && !state.sessionStream && state.sessionID) connectSessionStream();
        if (online && !state.timeline.loaded && state.sessionID) loadTimeline(false);
        if (online && !state.sessionID && wasOnline !== true) enterSessionsTab();
      }).catch(function () {});
      return;
    }
    if (state.tab !== "config") reloadAll(true);
  }, 5000);
})();
</script>
</body>
</html>`
}
