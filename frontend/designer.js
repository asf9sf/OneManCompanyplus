/* designer.js — 空白画布 UI 设计器
 * 不懂代码的人（尤其美术生）在空白画布上拖矩形圈区域、标类型、填文字，
 * 产出结构化设计稿 design/ui_spec.json，再一键交给 AI 实现成代码。
 * 挂载点：window.OmcDesigner.mount(container, opts)
 */
(function () {
  'use strict';

  const MIN_DRAW = 14;          // 小于这个尺寸算误点，不建元素
  const SAVE_DEBOUNCE = 900;
  const MAX_UNDO = 60;
  const GREEN = '#22c55e';

  const KINDS = [
    { id: 'heading',   label: '标题',   color: '#7F77DD', w: 560, h: 76,  fs: 44, align: 'center' },
    { id: 'text',      label: '正文',   color: '#85B7EB', w: 360, h: 64,  fs: 16, align: 'left' },
    { id: 'button',    label: '按钮',   color: '#D4537E', w: 200, h: 60,  fs: 20, align: 'center', solid: true, radius: 10 },
    { id: 'image',     label: '图片',   color: '#97C459', w: 280, h: 200, radius: 8 },
    { id: 'card',      label: '卡片',   color: '#EF9F27', w: 240, h: 300, radius: 12 },
    { id: 'container', label: '区域',   color: '#5DCAA5', w: 420, h: 220, radius: 8, dashed: true },
    { id: 'input',     label: '输入框', color: '#888780', w: 300, h: 52,  fs: 15, radius: 6 },
    { id: 'icon',      label: '图标',   color: '#AFA9EC', w: 56,  h: 56,  radius: 10 },
    { id: 'list',      label: '列表',   color: '#FAC775', w: 340, h: 240, radius: 8, dashed: true },
    { id: 'nav',       label: '导航栏', color: '#5DCAA5', w: 1280, h: 68, radius: 0, align: 'left' },
  ];
  const KIND_MAP = {};
  KINDS.forEach(k => { KIND_MAP[k.id] = k; });

  const DIRS = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

  /* ============ 状态 ============ */

  let opts = null;              // { projectId, projectName, onSend, onClose, toast }
  let rootEl = null;
  let stageEl = null;
  let pagesEl = null;
  let propsEl = null;
  let sizeEl = null;
  let countEl = null;

  let spec = null;
  let pageId = null;
  let selId = null;
  let scale = 1;
  let saveTimer = null;
  let saveState = 'idle';       // idle | saving | saved | error

  let undoStack = [];
  let redoStack = [];

  let act = null;               // 当前拖拽动作
  let menuEl = null;            // 类型选择浮层
  let pendingDraw = null;       // 刚画完还没选类型的框

  /* ============ 小工具 ============ */

  const uid = (p) => p + '_' + Math.random().toString(36).slice(2, 8);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function toast(msg, type) {
    if (opts && typeof opts.toast === 'function') opts.toast(msg, type || 'info');
  }

  function rgba(hex, a) {
    const h = String(hex || '#888888').replace('#', '');
    const n = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const r = parseInt(n.slice(0, 2), 16) || 0;
    const g = parseInt(n.slice(2, 4), 16) || 0;
    const b = parseInt(n.slice(4, 6), 16) || 0;
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  function page() {
    if (!spec) return null;
    return spec.pages.find(p => p.id === pageId) || spec.pages[0] || null;
  }

  function node(id) {
    const p = page();
    if (!p) return null;
    return (p.nodes || []).find(n => n.id === id) || null;
  }

  function selNode() { return selId ? node(selId) : null; }

  function freshSpec() {
    return {
      version: 1,
      canvas: { w: 1280, h: 720 },
      _ts: Date.now(),
      pages: [{ id: 'p1', name: '页面 1', nodes: [] }],
    };
  }

  /* ============ 撤销 ============ */

  function snapshot() {
    if (!spec) return;
    undoStack.push(JSON.stringify(spec));
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
  }

  /** 连续输入（拖数字、打字）只拍一次快照，撤销时能一次退回改动前 */
  let lastSnap = { key: '', t: 0 };
  function snapOnce(key) {
    const now = Date.now();
    if (lastSnap.key === key && now - lastSnap.t < 1200) { lastSnap.t = now; return; }
    lastSnap = { key: key, t: now };
    snapshot();
  }

  function undo() {
    if (!undoStack.length) { toast('没有可撤销的操作'); return; }
    redoStack.push(JSON.stringify(spec));
    spec = JSON.parse(undoStack.pop());
    if (!spec.pages.some(p => p.id === pageId)) pageId = spec.pages[0].id;
    if (selId && !node(selId)) selId = null;
    renderAll();
    scheduleSave();
    toast('已撤销');
  }

  function redo() {
    if (!redoStack.length) { toast('没有可重做的操作'); return; }
    undoStack.push(JSON.stringify(spec));
    spec = JSON.parse(redoStack.pop());
    if (!spec.pages.some(p => p.id === pageId)) pageId = spec.pages[0].id;
    if (selId && !node(selId)) selId = null;
    renderAll();
    scheduleSave();
    toast('已重做');
  }

  /* ============ 存取 ============ */

  function storageKey() { return 'omc_design_' + (opts ? opts.projectId : ''); }

  async function loadSpec() {
    const pid = opts.projectId;
    let local = null;
    try { local = JSON.parse(localStorage.getItem(storageKey()) || 'null'); } catch (e) { local = null; }
    let remote = null;
    try {
      const r = await fetch('/api/design/' + encodeURIComponent(pid), { cache: 'no-store' });
      if (r.ok) remote = await r.json();
    } catch (e) { remote = null; }

    if (local && remote) {
      spec = (Number(local._ts) || 0) > (Number(remote._ts) || 0) ? local : remote;
    } else {
      spec = remote || local || freshSpec();
    }
    if (!spec.pages || !spec.pages.length) spec = freshSpec();
    if (!spec.canvas || !spec.canvas.w) spec.canvas = { w: 1280, h: 720 };
    spec.pages.forEach(p => {
      if (!Array.isArray(p.nodes)) p.nodes = [];
      // 坐标归一化：历史稿里可能存了负数/越界值，显示前先拉回画布内
      p.nodes.forEach(n => {
        n.x = clamp(Math.round(Number(n.x) || 0), 0, Math.max(0, spec.canvas.w - 8));
        n.y = clamp(Math.round(Number(n.y) || 0), 0, Math.max(0, spec.canvas.h - 8));
        n.w = Math.max(8, Math.round(Number(n.w) || 40));
        n.h = Math.max(8, Math.round(Number(n.h) || 20));
        if (!n.style) n.style = {};
      });
    });
    pageId = spec.pages[0].id;
    selId = null;
  }

  function scheduleSave() {
    clearTimeout(saveTimer);
    setSaveState('saving');
    saveTimer = setTimeout(() => { saveNow(); }, SAVE_DEBOUNCE);
  }

  async function saveNow() {
    if (!spec || !opts) return;
    spec._ts = Date.now();
    try { localStorage.setItem(storageKey(), JSON.stringify(spec)); } catch (e) { /* 满配额也无所谓 */ }
    try {
      const r = await fetch('/api/design/' + encodeURIComponent(opts.projectId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      setSaveState('saved');
    } catch (e) {
      setSaveState('error');
      toast('设计稿没存上（已暂存本地）：' + e.message, 'error');
    }
  }

  function setSaveState(s) {
    saveState = s;
    const el = rootEl && rootEl.querySelector('.omc-d-save');
    if (!el) return;
    el.className = 'omc-d-save is-' + s;
    el.textContent = s === 'saving' ? '保存中…' : (s === 'saved' ? '已保存' : (s === 'error' ? '未保存' : ''));
  }

  /* ============ 样式 ============ */

  function injectStyle() {
    if (document.getElementById('omc-d-style')) return;
    const css = `
.omc-d-root { display:flex; flex-direction:column; height:100%; min-height:0;
  font:12px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; color:#dfe6f0; background:#0e1117; }
.omc-d-top { display:flex; align-items:center; gap:8px; padding:6px 10px; border-bottom:1px solid #232b38; flex:none; }
.omc-d-top .omc-d-title { font-weight:600; color:#eaf0f8; }
.omc-d-save { font-size:11px; color:#7d8a9e; min-width:52px; }
.omc-d-save.is-saving { color:#d8b34a; }
.omc-d-save.is-saved { color:#4ade80; }
.omc-d-save.is-error { color:#f87171; }
.omc-d-top .sp { flex:1; }
.omc-d-btn { font:inherit; padding:4px 9px; border-radius:5px; cursor:pointer; white-space:nowrap;
  border:1px solid #2b3547; background:#161d29; color:#c9d4e2; }
.omc-d-btn:hover { background:#1d2634; border-color:#3a4760; }
.omc-d-btn.primary { background:#1f7a44; border-color:#22c55e; color:#eafff2; font-weight:600; }
.omc-d-btn.primary:hover { background:#248a4c; }
.omc-d-btn:disabled { opacity:.45; cursor:not-allowed; }

.omc-d-body { flex:1; display:grid; grid-template-columns:126px minmax(0,1fr) 196px; min-height:0; }

.omc-d-pages { border-right:1px solid #232b38; padding:8px; overflow:auto; background:#121721; }
.omc-d-ptitle { font-size:11px; color:#7d8a9e; margin-bottom:6px; display:flex; align-items:center; }
.omc-d-ptitle button { margin-left:auto; border:0; background:none; color:#4ade80; cursor:pointer; font:inherit; padding:0 2px; }
.omc-d-page { display:flex; align-items:center; gap:4px; padding:4px 6px; border-radius:4px;
  cursor:pointer; color:#a9b6c8; margin-bottom:2px; }
.omc-d-page:hover { background:#1a222f; }
.omc-d-page.on { background:#1b3a28; color:#dcfce7; }
.omc-d-page span { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.omc-d-page em { font-style:normal; font-size:10px; color:#6b7787; }
.omc-d-page b { opacity:0; color:#8b98ab; font-weight:400; padding:0 2px; }
.omc-d-page:hover b { opacity:1; }
.omc-d-page b:hover { color:#f87171; }

.omc-d-canvas-wrap { position:relative; overflow:auto; background:#0a0d13;
  display:flex; align-items:center; justify-content:center; padding:12px; }
.omc-d-scaler { position:relative; flex:none; }
.omc-d-stage { position:absolute; left:0; top:0; transform-origin:0 0; overflow:hidden;
  background:#0f131c; box-shadow:0 0 0 1px #2b3547;
  background-image:linear-gradient(to right,rgba(255,255,255,.045) 0.5px,transparent 0.5px),
                   linear-gradient(to bottom,rgba(255,255,255,.045) 0.5px,transparent 0.5px);
  background-size:40px 40px; cursor:crosshair; }
.omc-d-stage.light { background-color:#f6f7f9;
  background-image:linear-gradient(to right,rgba(0,0,0,.05) 0.5px,transparent 0.5px),
                   linear-gradient(to bottom,rgba(0,0,0,.05) 0.5px,transparent 0.5px); }

.omc-d-node { position:absolute; box-sizing:border-box; display:flex; align-items:center;
  justify-content:center; cursor:move; user-select:none; }
.omc-d-node .omc-d-label { pointer-events:none; max-width:100%; padding:0 6px; overflow:hidden;
  text-overflow:ellipsis; white-space:nowrap; }
.omc-d-node.editing { cursor:text; user-select:text; }
.omc-d-node.editing .omc-d-label { pointer-events:auto; outline:1px solid ${GREEN};
  background:rgba(0,0,0,.35); white-space:pre-wrap; overflow:visible; }
.omc-d-tag { position:absolute; left:-1px; top:-17px; font-size:10px; line-height:14px; padding:0 4px;
  border-radius:2px; color:#0b1220; font-weight:600; white-space:nowrap; opacity:0; pointer-events:none; }
.omc-d-node:hover .omc-d-tag, .omc-d-node.on .omc-d-tag { opacity:1; }
.omc-d-link { position:absolute; right:-2px; top:-16px; font-size:10px; line-height:14px; padding:0 5px;
  border-radius:8px; background:#22303f; border:1px solid #3a4d63; color:#9fd0ff; white-space:nowrap; }

.omc-d-node.on { outline:2px solid ${GREEN} !important; outline-offset:0; z-index:9998 !important; }
.omc-d-node .omc-d-h { position:absolute; width:9px; height:9px; background:${GREEN};
  border:1px solid #052e16; border-radius:1px; display:none; z-index:2; }
.omc-d-node.on .omc-d-h { display:block; }
.omc-d-h[data-dir="nw"] { left:-5px; top:-5px; cursor:nwse-resize; }
.omc-d-h[data-dir="n"]  { left:calc(50% - 4px); top:-5px; cursor:ns-resize; }
.omc-d-h[data-dir="ne"] { right:-5px; top:-5px; cursor:nesw-resize; }
.omc-d-h[data-dir="e"]  { right:-5px; top:calc(50% - 4px); cursor:ew-resize; }
.omc-d-h[data-dir="se"] { right:-5px; bottom:-5px; cursor:nwse-resize; }
.omc-d-h[data-dir="s"]  { left:calc(50% - 4px); bottom:-5px; cursor:ns-resize; }
.omc-d-h[data-dir="sw"] { left:-5px; bottom:-5px; cursor:nesw-resize; }
.omc-d-h[data-dir="w"]  { left:-5px; top:calc(50% - 4px); cursor:ew-resize; }

.omc-d-ghost { position:absolute; border:1px dashed ${GREEN}; background:rgba(34,197,94,.12);
  pointer-events:none; z-index:9999; }
.omc-d-emptyhint { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  pointer-events:none; color:#6f7d97; font-size:15px; text-align:center; line-height:1.9; }

.omc-d-props { border-left:1px solid #232b38; padding:8px 9px; overflow:auto; background:#121721; }
.omc-d-field { margin-bottom:7px; }
.omc-d-field > label { display:block; font-size:10.5px; color:#7d8a9e; margin-bottom:2px; }
.omc-d-field input[type=text], .omc-d-field input[type=number], .omc-d-field select,
.omc-d-field textarea { width:100%; box-sizing:border-box; font:inherit; font-size:11.5px;
  background:#0d131c; border:1px solid #2b3547; border-radius:4px; color:#dfe6f0; padding:3px 5px; }
.omc-d-field textarea { resize:vertical; min-height:42px; }
.omc-d-field input[type=color] { width:100%; height:22px; padding:0; border:1px solid #2b3547;
  border-radius:4px; background:#0d131c; cursor:pointer; }
.omc-d-row { display:grid; grid-template-columns:1fr 1fr; gap:5px; }
.omc-d-row4 { display:grid; grid-template-columns:14px 1fr 16px 1fr; gap:4px 5px; align-items:center; }
.omc-d-row4 em { font-style:normal; font-size:10px; color:#6b7787; text-align:right; }
.omc-d-props .omc-d-hint { font-size:10.5px; color:#6b7787; line-height:1.6; margin:8px 0 0;
  border-top:1px solid #212936; padding-top:7px; }
.omc-d-del { width:100%; margin-top:6px; border-color:#5b2b2b; background:#2a1618; color:#f0a3a3; }
.omc-d-del:hover { background:#3a1c1f; border-color:#a13c3c; }

.omc-d-menu { position:fixed; z-index:99999; background:#151c27; border:1px solid #33415a;
  border-radius:7px; padding:6px; box-shadow:0 10px 30px rgba(0,0,0,.55);
  display:grid; grid-template-columns:repeat(2,1fr); gap:4px; width:224px; }
.omc-d-menu button { font:inherit; text-align:left; padding:6px 8px; border-radius:4px;
  border:1px solid transparent; background:#1a2230; color:#cfdae8; cursor:pointer;
  display:flex; align-items:center; gap:6px; }
.omc-d-menu button:hover { background:#22303f; border-color:#3a4d63; }
.omc-d-menu i { width:8px; height:8px; border-radius:2px; flex:none; }
.omc-d-menu .t { font-size:10px; color:#8b98ab; grid-column:1/-1; padding:2px 4px 4px; }

.omc-d-foot { flex:none; display:flex; align-items:center; gap:12px; padding:5px 10px;
  border-top:1px solid #232b38; font-size:11px; color:#8b98ab; }
.omc-d-foot b { color:#dfe6f0; font-weight:600; }
`;
    const st = document.createElement('style');
    st.id = 'omc-d-style';
    st.textContent = css;
    (document.head || document.documentElement).appendChild(st);
  }

  /* ============ 渲染：骨架 ============ */

  function renderShell() {
    rootEl = document.createElement('div');
    rootEl.className = 'omc-d-root';
    rootEl.innerHTML = `
      <div class="omc-d-top">
        <span class="omc-d-title">🎨 UI 设计器</span>
        <span class="omc-d-save is-idle"></span>
        <span class="sp"></span>
        <button class="omc-d-btn" data-act="undo" title="撤销 (Ctrl+Z)">撤销</button>
        <button class="omc-d-btn" data-act="redo" title="重做 (Ctrl+Shift+Z)">重做</button>
        <select class="omc-d-btn" data-act="bg" title="画布底色">
          <option value="dark">深色底</option>
          <option value="light">浅色底</option>
        </select>
        <button class="omc-d-btn primary" data-act="send">交给 AI 实现</button>
        <button class="omc-d-btn" data-act="close">退出</button>
      </div>
      <div class="omc-d-body">
        <div class="omc-d-pages"></div>
        <div class="omc-d-canvas-wrap"><div class="omc-d-scaler"><div class="omc-d-stage"></div></div></div>
        <div class="omc-d-props"></div>
      </div>
      <div class="omc-d-foot">
        <span>画布空处<b>直接拖出矩形</b>就能新建元素</span>
        <span>拖动<b>移动</b> · 拖角<b>改尺寸</b> · 双击<b>改文字</b> · Del <b>删除</b></span>
        <span style="margin-left:auto" class="omc-d-count"></span>
      </div>`;

    pagesEl = rootEl.querySelector('.omc-d-pages');
    stageEl = rootEl.querySelector('.omc-d-stage');
    propsEl = rootEl.querySelector('.omc-d-props');
    countEl = rootEl.querySelector('.omc-d-count');
    sizeEl = rootEl.querySelector('.omc-d-scaler');

    rootEl.addEventListener('click', onShellClick);
    stageEl.addEventListener('mousedown', onStageDown);
    stageEl.addEventListener('dblclick', onStageDblClick);
    document.addEventListener('mousemove', onDocMove, true);
    document.addEventListener('mouseup', onDocUp, true);
    document.addEventListener('keydown', onKeyDown, true);

    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => fitScale());
      ro.observe(rootEl.querySelector('.omc-d-canvas-wrap'));
      rootEl.__ro = ro;
    }
    window.addEventListener('resize', fitScale);
  }

  function onShellClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const a = btn.dataset.act;
    if (a === 'undo') undo();
    else if (a === 'redo') redo();
    else if (a === 'send') sendToAI();
    else if (a === 'close') close();
    else if (a === 'bg') {
      const v = btn.value;
      spec.canvas.theme = v;
      renderStage();
      scheduleSave();
    }
  }

  /* ============ 渲染：页面列表 ============ */

  function renderPages() {
    const html = ['<div class="omc-d-ptitle">页面<button data-pact="add" title="新建页面">+</button></div>'];
    spec.pages.forEach((p, i) => {
      const n = (p.nodes || []).length;
      html.push('<div class="omc-d-page' + (p.id === pageId ? ' on' : '') + '" data-pid="' + p.id + '">'
        + '<span>' + esc(p.name) + '</span><em>' + n + '</em>'
        + (spec.pages.length > 1 ? '<b data-pact="del" data-pid="' + p.id + '" title="删除页面">×</b>' : '')
        + '</div>');
    });
    pagesEl.innerHTML = html.join('');

    pagesEl.querySelectorAll('.omc-d-page').forEach(el => {
      el.addEventListener('click', (e) => {
        const delBtn = e.target.closest('[data-pact="del"]');
        if (delBtn) {
          e.stopPropagation();
          deletePage(delBtn.dataset.pid);
          return;
        }
        pageId = el.dataset.pid;
        selId = null;
        renderAll();
      });
    });
    const addBtn = pagesEl.querySelector('[data-pact="add"]');
    if (addBtn) addBtn.addEventListener('click', addPage);
  }

  function addPage() {
    snapshot();
    const n = spec.pages.length + 1;
    const p = { id: uid('p'), name: '页面 ' + n, nodes: [] };
    spec.pages.push(p);
    pageId = p.id;
    selId = null;
    renderAll();
    scheduleSave();
    toast('已新建「' + p.name + '」');
  }

  function deletePage(pid) {
    if (spec.pages.length <= 1) return;
    const p = spec.pages.find(x => x.id === pid);
    if (!p) return;
    if (!window.confirm('删除页面「' + p.name + '」？里面的元素会一起删掉。')) return;
    snapshot();
    spec.pages = spec.pages.filter(x => x.id !== pid);
    // 清理指向被删页面的跳转
    spec.pages.forEach(pg => (pg.nodes || []).forEach(n => {
      if (n.action && n.action.to === pid) delete n.action;
    }));
    if (pageId === pid) pageId = spec.pages[0].id;
    selId = null;
    renderAll();
    scheduleSave();
  }

  /* ============ 渲染：画布 ============ */

  function renderStage() {
    const p = page();
    if (!p) return;
    const c = spec.canvas;
    stageEl.style.width = c.w + 'px';
    stageEl.style.height = c.h + 'px';
    stageEl.classList.toggle('light', c.theme === 'light');
    const light = c.theme === 'light';

    let html = '';
    (p.nodes || []).forEach((n, i) => {
      const k = KIND_MAP[n.kind] || KINDS[0];
      const st = n.style || {};
      const color = st.color || k.color;
      const isSolid = k.solid;
      const border = isSolid ? '1px solid ' + color : (k.dashed ? '2px dashed ' + color : '2px solid ' + color);
      const bg = isSolid ? color : rgba(color, light ? 0.16 : 0.13);
      const txtColor = st.tc || (isSolid ? '#ffffff' : (light ? '#243044' : '#eaf0f8'));

      const css = [
        'left:' + Math.round(n.x) + 'px', 'top:' + Math.round(n.y) + 'px',
        'width:' + Math.round(n.w) + 'px', 'height:' + Math.round(n.h) + 'px',
        'border:' + border, 'background:' + bg,
        'border-radius:' + (st.radius != null ? st.radius : (k.radius || 0)) + 'px',
        'color:' + txtColor,
        'font-size:' + (st.fs || k.fs || 15) + 'px',
        'font-weight:' + (n.kind === 'heading' ? 700 : 500),
        'justify-content:' + (st.align === 'left' ? 'flex-start' : (st.align === 'right' ? 'flex-end' : 'center')),
        'text-align:' + (st.align || k.align || 'center'),
        'z-index:' + (100 + i),
      ].join(';');

      const isEmpty = !(n.text != null && n.text !== '');
      const label = isEmpty ? k.label : n.text;
      const linkBadge = (n.action && n.action.type === 'nav')
        ? '<span class="omc-d-link">→ ' + esc((spec.pages.find(x => x.id === n.action.to) || {}).name || '?') + '</span>'
        : '';

      html += '<div class="omc-d-node' + (n.id === selId ? ' on' : '') + '" data-id="' + n.id + '" style="' + css + '">'
        + '<span class="omc-d-tag" style="background:' + color + '">' + esc(k.label) + '</span>'
        + '<span class="omc-d-label" style="opacity:' + (isEmpty ? '.4' : '1') + '">' + esc(label) + '</span>'
        + linkBadge
        + DIRS.map(d => '<i class="omc-d-h" data-dir="' + d + '"></i>').join('')
        + '</div>';
    });

    if (!(p.nodes || []).length) {
      html += '<div class="omc-d-emptyhint">在这片空白上按住鼠标拖一个矩形<br>松手后选「这是按钮 / 标题 / 图片…」<br><span style="font-size:12px;color:#44506a">先用框圈出布局，字和颜色后填也行</span></div>';
    }
    stageEl.innerHTML = html;
    fitScale();
    renderCount();
  }

  function fitScale() {
    if (!rootEl || !stageEl) return;
    const wrap = rootEl.querySelector('.omc-d-canvas-wrap');
    if (!wrap) return;
    const pad = 28;
    const aw = wrap.clientWidth - pad;
    const ah = wrap.clientHeight - pad;
    if (aw <= 0 || ah <= 0) return;
    scale = Math.min(aw / spec.canvas.w, ah / spec.canvas.h, 1);
    stageEl.style.transform = 'scale(' + scale + ')';
    sizeEl.style.width = Math.round(spec.canvas.w * scale) + 'px';
    sizeEl.style.height = Math.round(spec.canvas.h * scale) + 'px';
  }

  function renderCount() {
    const p = page();
    const total = (p && p.nodes || []).length;
    const links = (p && p.nodes || []).filter(n => n.action && n.action.type === 'nav').length;
    countEl.innerHTML = '本页 <b>' + total + '</b> 个元素' + (links ? ' · <b>' + links + '</b> 条跳转' : '')
      + ' · 画布 ' + spec.canvas.w + '×' + spec.canvas.h;
  }

  /* ============ 渲染：属性面板 ============ */

  function renderProps() {
    const p = page();
    if (!p) { propsEl.innerHTML = ''; return; }
    const n = selNode();

    const head = '<div class="omc-d-field"><label>页面名</label>'
      + '<input type="text" data-f="page-name" value="' + esc(p.name) + '"></div>'
      + '<div class="omc-d-field"><label>画布尺寸</label><div class="omc-d-row">'
      + '<input type="number" data-f="cv-w" value="' + spec.canvas.w + '">'
      + '<input type="number" data-f="cv-h" value="' + spec.canvas.h + '"></div></div>';

    if (!n) {
      propsEl.innerHTML = head
        + '<p class="omc-d-hint">在画布上点一个元素，就能改它的类型、文字、颜色。<br>没选中时这里改的是整页设置。</p>';
      bindProps();
      return;
    }

    const k = KIND_MAP[n.kind] || KINDS[0];
    const st = n.style || {};
    const optsHtml = KINDS.map(x => '<option value="' + x.id + '"' + (x.id === n.kind ? ' selected' : '') + '>' + x.label + '</option>').join('');
    const pageOpts = ['<option value="">（不跳转）</option>'].concat(
      spec.pages.filter(x => x.id !== p.id).map(x => '<option value="' + x.id + '"'
        + (n.action && n.action.to === x.id ? ' selected' : '') + '>' + esc(x.name) + '</option>')
    ).join('');

    propsEl.innerHTML = head
      + '<div class="omc-d-field"><label>类型</label><select data-f="kind">' + optsHtml + '</select></div>'
      + '<div class="omc-d-field"><label>文字</label><input type="text" data-f="text" value="' + esc(n.text || '') + '" placeholder="' + esc(k.label) + '"></div>'
      + '<div class="omc-d-field"><label>位置与尺寸</label><div class="omc-d-row4">'
      + '<em>X</em><input type="number" data-f="x" value="' + Math.round(n.x) + '">'
      + '<em>Y</em><input type="number" data-f="y" value="' + Math.round(n.y) + '">'
      + '<em>宽</em><input type="number" data-f="w" value="' + Math.round(n.w) + '">'
      + '<em>高</em><input type="number" data-f="h" value="' + Math.round(n.h) + '">'
      + '</div></div>'
      + '<div class="omc-d-field"><label>主色 / 文字色</label><div class="omc-d-row">'
      + '<input type="color" data-f="color" value="' + esc(st.color || k.color) + '" title="主色">'
      + '<input type="color" data-f="tc" value="' + esc(st.tc || (k.solid ? '#ffffff' : '#eaf0f8')) + '" title="文字颜色">'
      + '</div></div>'
      + '<div class="omc-d-field"><label>字号 / 圆角</label><div class="omc-d-row">'
      + '<input type="number" data-f="fs" value="' + (st.fs || k.fs || 15) + '" title="字号">'
      + '<input type="number" data-f="radius" value="' + (st.radius != null ? st.radius : (k.radius || 0)) + '" title="圆角">'
      + '</div></div>'
      + '<div class="omc-d-field"><label>对齐</label><select data-f="align">'
      + ['left', 'center', 'right'].map(a => '<option value="' + a + '"' + ((st.align || k.align || 'center') === a ? ' selected' : '') + '>'
        + ({ left: '左对齐', center: '居中', right: '右对齐' })[a] + '</option>').join('')
      + '</select></div>'
      + '<div class="omc-d-field"><label>点击跳转到</label><select data-f="nav">' + pageOpts + '</select></div>'
      + '<div class="omc-d-field"><label>备注（给 AI 的话）</label><textarea data-f="note" placeholder="例如：hover 放大、半透明磨砂、字要描边">'
      + esc(n.note || '') + '</textarea></div>'
      + '<button class="omc-d-btn omc-d-del" data-f="del">删除这个元素</button>';
    bindProps();
  }

  function bindProps() {
    propsEl.querySelectorAll('[data-f]').forEach(el => {
      const f = el.dataset.f;
      const isNum = el.type === 'number';
      const evt = (el.tagName === 'SELECT' || el.type === 'color') ? 'change' : 'input';
      el.addEventListener(evt, () => {
        if (f === 'page-name') {
          snapOnce('page-name');
          const p = page();
          p.name = el.value || '未命名';
          renderPages();
          renderCount();
          scheduleSave();
          return;
        }
        if (f === 'cv-w' || f === 'cv-h') {
          snapOnce('canvas-size');
          const v = clamp(parseInt(el.value, 10) || 0, 200, 4000);
          if (f === 'cv-w') spec.canvas.w = v; else spec.canvas.h = v;
          renderStage();
          scheduleSave();
          renderCount();
          return;
        }
        if (f === 'del') { deleteNode(); return; }
        const n = selNode();
        if (!n) return;
        snapOnce(n.id + ':' + f);
        const raw = el.value;
        const val = isNum ? (parseInt(raw, 10) || 0) : raw;
        if (f === 'kind') {
          n.kind = raw;
          const kk = KIND_MAP[raw];
          n.style = n.style || {};
          if (kk) {
            n.style.fs = kk.fs || 15;
            n.style.radius = kk.radius || 0;
            n.style.align = kk.align || 'center';
            if (n.kind === 'nav') { n.x = 0; n.w = spec.canvas.w; }
          }
        } else if (f === 'text') {
          n.text = raw;
        } else if (f === 'nav') {
          if (raw) n.action = { type: 'nav', to: raw };
          else delete n.action;
        } else if (f === 'note') {
          n.note = raw;
        } else if (f === 'x' || f === 'y' || f === 'w' || f === 'h') {
          n[f] = f === 'w' || f === 'h' ? Math.max(4, val) : val;
          n[f] = clamp(n[f], -2000, 4000);
        } else {
          n.style = n.style || {};
          if (f === 'fs') n.style.fs = clamp(val, 6, 200);
          else if (f === 'radius') n.style.radius = clamp(val, 0, 200);
          else n.style[f] = val;
        }
        scheduleSave();
        // 只更新对应元素，别整体重绘（会丢输入焦点）
        const el2 = stageEl.querySelector('[data-id="' + n.id + '"]');
        if (el2) applyNodeStyle(el2, n);
        renderCount();
        if (f === 'kind' || f === 'nav') renderStage();
      });
    });
  }

  function applyNodeStyle(el, n) {
    const k = KIND_MAP[n.kind] || KINDS[0];
    const st = n.style || {};
    const color = st.color || k.color;
    const light = spec.canvas.theme === 'light';
    el.style.left = Math.round(n.x) + 'px';
    el.style.top = Math.round(n.y) + 'px';
    el.style.width = Math.round(n.w) + 'px';
    el.style.height = Math.round(n.h) + 'px';
    el.style.border = k.solid ? '1px solid ' + color : (k.dashed ? '2px dashed ' + color : '2px solid ' + color);
    el.style.background = k.solid ? color : rgba(color, light ? 0.16 : 0.13);
    el.style.borderRadius = (st.radius != null ? st.radius : (k.radius || 0)) + 'px';
    el.style.color = st.tc || (k.solid ? '#ffffff' : (light ? '#243044' : '#eaf0f8'));
    el.style.fontSize = (st.fs || k.fs || 15) + 'px';
    el.style.justifyContent = st.align === 'left' ? 'flex-start' : (st.align === 'right' ? 'flex-end' : 'center');
    el.style.textAlign = st.align || k.align || 'center';
    const lab = el.querySelector('.omc-d-label');
    if (lab) {
      const empty = !(n.text != null && n.text !== '');
      lab.textContent = empty ? k.label : n.text;
      lab.style.opacity = empty ? '.4' : '1';
    }
    const tag = el.querySelector('.omc-d-tag');
    if (tag) { tag.textContent = k.label; tag.style.background = color; }
  }

  /* ============ 交互：画新框 ============ */

  function onStageDown(e) {
    if (e.button !== 0) return;
    if (menuEl) { closeMenu(); }
    const handleEl = e.target.closest('.omc-d-h');
    const nodeEl = e.target.closest('.omc-d-node');

    if (handleEl && nodeEl) {
      e.preventDefault();
      const n = node(nodeEl.dataset.id);
      if (!n) return;
      snapshot();
      act = { type: 'resize', id: n.id, dir: handleEl.dataset.dir, sx: e.clientX, sy: e.clientY, o: { x: n.x, y: n.y, w: n.w, h: n.h }, moved: false };
      return;
    }
    if (nodeEl) {
      // 正在改文字的别被拖动抢走焦点
      if (nodeEl.classList.contains('editing')) return;
      e.preventDefault();
      const n = node(nodeEl.dataset.id);
      if (!n) return;
      if (selId !== n.id) { selId = n.id; markSelection(); renderProps(); }
      snapshot();
      act = { type: 'move', id: n.id, sx: e.clientX, sy: e.clientY, o: { x: n.x, y: n.y }, moved: false };
      return;
    }

    // 空白处：开始拉新框
    e.preventDefault();
    selId = null;
    markSelection();
    renderProps();
    const pt = localPoint(e);
    act = { type: 'draw', sx: pt.x, sy: pt.y, cx: pt.x, cy: pt.y };
    showGhost(pt.x, pt.y, 0, 0);
  }

  function localPoint(e) {
    const r = stageEl.getBoundingClientRect();
    return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale };
  }

  function showGhost(x, y, w, h) {
    let g = stageEl.querySelector('.omc-d-ghost');
    if (!g) {
      g = document.createElement('div');
      g.className = 'omc-d-ghost';
      stageEl.appendChild(g);
    }
    g.style.left = Math.min(x, x + w) + 'px';
    g.style.top = Math.min(y, y + h) + 'px';
    g.style.width = Math.abs(w) + 'px';
    g.style.height = Math.abs(h) + 'px';
  }

  function clearGhost() {
    const g = stageEl && stageEl.querySelector('.omc-d-ghost');
    if (g) g.remove();
  }

  function onDocMove(e) {
    if (!act) return;
    const dx = (e.clientX - act.sx) / scale;
    const dy = (e.clientY - act.sy) / scale;

    if (act.type === 'draw') {
      const pt = localPoint(e);
      act.cx = pt.x; act.cy = pt.y;
      showGhost(act.sx, act.sy, pt.x - act.sx, pt.y - act.sy);
      return;
    }
    if (Math.abs(e.clientX - act.sx) > 2 || Math.abs(e.clientY - act.sy) > 2) act.moved = true;
    const n = node(act.id);
    if (!n) return;
    const el = stageEl.querySelector('[data-id="' + act.id + '"]');

    if (act.type === 'move') {
      n.x = Math.round(clamp(act.o.x + dx, -n.w + 8, spec.canvas.w - 8));
      n.y = Math.round(clamp(act.o.y + dy, -n.h + 8, spec.canvas.h - 8));
    } else if (act.type === 'resize') {
      const d = act.dir, o = act.o;
      let x = o.x, y = o.y, w = o.w, h = o.h;
      if (d.indexOf('e') >= 0) w = o.w + dx;
      if (d.indexOf('s') >= 0) h = o.h + dy;
      if (d.indexOf('w') >= 0) { w = o.w - dx; x = o.x + dx; }
      if (d.indexOf('n') >= 0) { h = o.h - dy; y = o.y + dy; }
      if (w < 12) { w = 12; if (d.indexOf('w') >= 0) x = o.x + o.w - 12; }
      if (h < 12) { h = 12; if (d.indexOf('n') >= 0) y = o.y + o.h - 12; }
      n.x = Math.round(x); n.y = Math.round(y); n.w = Math.round(w); n.h = Math.round(h);
    }
    if (el) {
      el.style.left = n.x + 'px';
      el.style.top = n.y + 'px';
      el.style.width = n.w + 'px';
      el.style.height = n.h + 'px';
    }
    syncPropNumbers(n);
  }

  function syncPropNumbers(n) {
    const set = (f, v) => {
      const el = propsEl.querySelector('[data-f="' + f + '"]');
      if (el && document.activeElement !== el) el.value = v;
    };
    set('x', Math.round(n.x)); set('y', Math.round(n.y));
    set('w', Math.round(n.w)); set('h', Math.round(n.h));
  }

  function onDocUp(e) {
    if (!act) return;
    const a = act;
    act = null;

    if (a.type === 'draw') {
      clearGhost();
      const x = Math.min(a.sx, a.cx), y = Math.min(a.sy, a.cy);
      const w = Math.abs(a.cx - a.sx), h = Math.abs(a.cy - a.sy);
      if (w < MIN_DRAW || h < MIN_DRAW) return;
      pendingDraw = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
      openKindMenu(e.clientX, e.clientY);
      return;
    }

    if (a.type === 'resize' || a.type === 'move') {
      if (a.moved) {
        renderCount();
        scheduleSave();
        if (selNode()) syncPropNumbers(selNode());
      } else {
        // 只是点了一下没拖动：把刚拍的快照撤掉，别污染撤销栈
        undoStack.pop();
        redoStack.length = 0;
      }
    }
  }

  /* ============ 类型选择浮层 ============ */

  function openKindMenu(clientX, clientY) {
    closeMenu();
    menuEl = document.createElement('div');
    menuEl.className = 'omc-d-menu';
    menuEl.innerHTML = '<div class="t">这块是什么？</div>'
      + KINDS.map(k => '<button data-kind="' + k.id + '"><i style="background:' + k.color + '"></i>' + k.label + '</button>').join('');
    document.body.appendChild(menuEl);

    const mw = 224, mh = menuEl.offsetHeight || 200;
    let left = clientX + 8, top = clientY + 8;
    if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, clientY - mh - 8);
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';

    menuEl.addEventListener('mousedown', (e) => { e.stopPropagation(); e.preventDefault(); });
    menuEl.addEventListener('click', (e) => {
      const b = e.target.closest('[data-kind]');
      if (!b) return;
      createNode(b.dataset.kind);
    });
    setTimeout(() => {
      document.addEventListener('mousedown', onOutsideMenu, true);
    }, 0);
  }

  function onOutsideMenu(e) {
    if (menuEl && menuEl.contains(e.target)) return;
    closeMenu();
    pendingDraw = null;
    // 点击浮层外面 = 放弃这次标注
  }

  function closeMenu() {
    if (menuEl) { menuEl.remove(); menuEl = null; }
    document.removeEventListener('mousedown', onOutsideMenu, true);
  }

  function createNode(kindId) {
    if (!pendingDraw) return;
    const k = KIND_MAP[kindId] || KINDS[0];
    const d = pendingDraw;
    closeMenu();
    snapshot();
    const cw = spec.canvas.w, ch = spec.canvas.h;
    const nx = clamp(Math.round(d.x), 0, Math.max(0, cw - 24));
    const ny = clamp(Math.round(d.y), 0, Math.max(0, ch - 20));
    const n = {
      id: uid('n'),
      kind: kindId,
      x: nx, y: ny,
      w: clamp(Math.round(d.w), 24, cw - nx),
      h: clamp(Math.round(d.h), 20, ch - ny),
      text: '',
      style: { color: k.color, fs: k.fs || 15, radius: k.radius || 0, align: k.align || 'center' },
    };
    if (kindId === 'nav') { n.x = 0; n.y = 0; n.w = cw; }
    const p = page();
    (p.nodes = p.nodes || []).push(n);
    pendingDraw = null;
    selId = n.id;
    renderStage();
    renderProps();
    renderCount();
    scheduleSave();
    // 建完直接进改字状态，省一次双击
    setTimeout(() => startEdit(n.id), 30);
  }

  /* ============ 改文字 ============ */

  function onStageDblClick(e) {
    const el = e.target.closest('.omc-d-node');
    if (!el) return;
    e.preventDefault();
    startEdit(el.dataset.id);
  }

  function startEdit(id) {
    const n = node(id);
    const el = stageEl.querySelector('[data-id="' + id + '"]');
    if (!n || !el || el.classList.contains('editing')) return;
    const lab = el.querySelector('.omc-d-label');
    if (!lab) return;
    const before = n.text || '';
    el.classList.add('editing');
    lab.setAttribute('contenteditable', 'true');
    lab.textContent = before;
    lab.focus();
    try {
      const r = document.createRange();
      r.selectNodeContents(lab);
      const s = window.getSelection();
      s.removeAllRanges(); s.addRange(r);
    } catch (err) { /* 忽略 */ }

    const finish = (commit) => {
      if (!el.classList.contains('editing')) return;
      el.classList.remove('editing');
      lab.removeAttribute('contenteditable');
      const now = (lab.innerText || '').replace(/\u00a0/g, ' ').replace(/\n+$/, '');
      if (commit && now !== before) {
        snapshot();
        n.text = now;
        scheduleSave();
      }
      const finalText = commit ? now : before;
      const emp = !finalText;
      lab.textContent = emp ? (KIND_MAP[n.kind] || KINDS[0]).label : finalText;
      lab.style.opacity = emp ? '.4' : '1';
      renderProps();
      renderCount();
    };
    lab.addEventListener('blur', () => finish(true), { once: true });
    lab.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); finish(true); }
    });
  }

  /* ============ 选中 / 删除 ============ */

  function markSelection() {
    stageEl.querySelectorAll('.omc-d-node').forEach(el => {
      el.classList.toggle('on', el.dataset.id === selId);
    });
  }

  function deleteNode() {
    if (!selId) return;
    const p = page();
    snapshot();
    p.nodes = (p.nodes || []).filter(x => x.id !== selId);
    selId = null;
    renderAll();
    scheduleSave();
    toast('已删除元素');
  }

  function onKeyDown(e) {
    if (!rootEl || !rootEl.isConnected) return;
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;

    if (mod && (e.key === 'z' || e.key === 'Z')) {
      if (typing) return;
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (mod && (e.key === 'y' || e.key === 'Y')) {
      if (typing) return;
      e.preventDefault();
      redo();
      return;
    }
    if (typing) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selId) { e.preventDefault(); deleteNode(); }
    }
    if (e.key === 'Escape') {
      if (menuEl) { closeMenu(); pendingDraw = null; return; }
      if (selId) { selId = null; markSelection(); renderProps(); }
    }
    // 方向键微调
    if (selId && /^Arrow/.test(e.key)) {
      const n = selNode();
      if (!n) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      if (e.key === 'ArrowLeft') n.x -= step;
      if (e.key === 'ArrowRight') n.x += step;
      if (e.key === 'ArrowUp') n.y -= step;
      if (e.key === 'ArrowDown') n.y += step;
      const el = stageEl.querySelector('[data-id="' + n.id + '"]');
      if (el) { el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
      syncPropNumbers(n);
      scheduleSave();
    }
  }

  /* ============ 渲染总入口 ============ */

  function renderAll() {
    if (!rootEl) return;
    const bgSel = rootEl.querySelector('[data-act="bg"]');
    if (bgSel) bgSel.value = spec.canvas.theme === 'light' ? 'light' : 'dark';
    renderPages();
    renderStage();
    renderProps();
    renderCount();
  }

  /* ============ 交给 AI ============ */

  function alignText(n) {
    const p = page();
    const cx = n.x + n.w / 2;
    const ratio = cx / spec.canvas.w;
    let h = '居中';
    if (ratio < 0.4) h = '靠左';
    else if (ratio > 0.6) h = '靠右';
    const wPct = Math.round((n.w / spec.canvas.w) * 100);
    return h + '，宽占 ' + wPct + '%';
  }

  function toPrompt() {
    if (!spec) return '';
    const total = spec.pages.reduce((a, x) => a + (x.nodes || []).length, 0);
    const out = [];
    out.push('【UI 设计稿】我画了一版界面，请按它实现，不要自己改布局');
    out.push('设计文件：design/ui_spec.json（里面是完整坐标、颜色、交互，请你先读它）');
    out.push('画布：' + spec.canvas.w + ' × ' + spec.canvas.h + '，共 ' + spec.pages.length + ' 个页面 / ' + total + ' 个元素');
    out.push('');

    spec.pages.forEach((p, pi) => {
      out.push('## 页面' + (pi + 1) + '：' + p.name + '（' + (p.nodes || []).length + ' 个元素）');
      if (!(p.nodes || []).length) { out.push('- （空）'); out.push(''); return; }
      (p.nodes || []).forEach(n => {
        const k = KIND_MAP[n.kind] || KINDS[0];
        const st = n.style || {};
        const bits = [];
        bits.push(k.label + (n.text ? '「' + n.text + '」' : ''));
        bits.push('位置 x=' + Math.round(n.x) + ' y=' + Math.round(n.y)
          + ' 尺寸 ' + Math.round(n.w) + '×' + Math.round(n.h));
        bits.push(alignText(n));
        if (st.fs) bits.push('字号 ' + st.fs);
        if (st.color) bits.push('主色 ' + st.color);
        if (st.radius) bits.push('圆角 ' + st.radius);
        if (n.action && n.action.type === 'nav') {
          const tp = spec.pages.find(x => x.id === n.action.to);
          bits.push('点击 → 跳到「' + (tp ? tp.name : '?') + '」');
        }
        if (n.note) bits.push('备注：' + n.note);
        out.push('- ' + bits.join('；'));
      });
      out.push('');
    });

    out.push('实现要求：');
    out.push('1. 按上面的视觉比例还原，优先用 flex / grid 排版，不要给每个元素写 position:absolute 钉死坐标；但如果这是固定尺寸的全屏游戏画面，可以按绝对坐标实现。');
    out.push('2. 元素类型要语义化：按钮用 <button>，输入框用 <input>，区域/卡片用带 class 的 div，标题用 <h1>~<h3>。');
    out.push('3. 页面上标了「点击 → 跳到 X」的，要真的能跳过去（多页面可以是多个 HTML 文件互相跳，也可以是同页切换视图）。');
    out.push('4. 每条「备注」是我对视觉和交互的额外要求，请照做。');
    out.push('5. 每个页面一个 HTML 文件，文件名用页面名的拼音，入口页叫 index.html。');
    out.push('先按这个排版写出来，视觉细节我后面再调。');
    return out.join('\n');
  }

  function sendToAI() {
    const total = spec.pages.reduce((a, x) => a + (x.nodes || []).length, 0);
    if (!total) {
      toast('画布还是空的，先拖几个框标一下布局', 'info', 4000);
      return;
    }
    saveNow();
    const text = toPrompt();
    if (opts && typeof opts.onSend === 'function') opts.onSend(text);
  }

  /* ============ 挂载 / 卸载 ============ */

  function mount(container, o) {
    if (rootEl && rootEl.isConnected) return;
    opts = o || {};
    injectStyle();
    loadSpec().then(() => {
      renderShell();
      container.innerHTML = '';
      container.appendChild(rootEl);
      renderAll();
      setSaveState('idle');
      setTimeout(fitScale, 60);
      setTimeout(fitScale, 260);
    }).catch(err => {
      container.innerHTML = '<div class="ws-empty">设计器加载失败：' + esc(err.message) + '</div>';
    });
  }

  function close() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    saveNow();
    unmount();
    if (opts && typeof opts.onClose === 'function') opts.onClose();
  }

  function unmount() {
    closeMenu();
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    document.removeEventListener('mousemove', onDocMove, true);
    document.removeEventListener('mouseup', onDocUp, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('resize', fitScale);
    if (rootEl) {
      if (rootEl.__ro) { try { rootEl.__ro.disconnect(); } catch (e) { /* 忽略 */ } }
      rootEl.remove();
    }
    rootEl = null; stageEl = null; pagesEl = null; propsEl = null; sizeEl = null; countEl = null;
    selId = null; act = null; pendingDraw = null;
  }

  window.OmcDesigner = {
    mount: mount,
    unmount: unmount,
    isOpen: function () { return !!(rootEl && rootEl.isConnected); },
    toPrompt: toPrompt,
    getSpec: function () { return spec; },
  };
})();
