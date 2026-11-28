/**
 * OMC 工作区 UI 调试器
 * ---------------------------------------------------------------
 * 由主页面注入到「实时工作区」的 HTML 预览 iframe 内运行（同源，直接操作 DOM）。
 * 能力：
 *   - 把所有可见的视觉元素（按钮/背景板/卡片/文字块…）用绿色框标出
 *   - 单击选中 → 拖动移动、拖右下角手柄改尺寸、双击改文字
 *   - 右键 → 把该元素对应的代码送到 CEO 输入框，让 EA 去改
 *   - 底部浮条 → 一次性把所有调整发给 EA
 *
 * 与主页面的桥：window.parent.OmcInspectBridge
 */
(function () {
  'use strict';
  if (window.__OMC_INSPECT__) { window.__OMC_INSPECT__.start(); return; }

  const doc = document;
  const Z = 2147483000;
  const GREEN = '#22c55e';
  const GREEN_HI = '#4ade80';
  const GREEN_DIM = 'rgba(34,197,94,.55)';
  const GREEN_SOLID = 'rgba(34,197,94,.82)';

  let on = false;
  let allMode = false;
  let sel = null;          // 当前选中元素
  let drag = null;         // 拖动 / 缩放会话
  let changes = [];        // [{kind, sel, tag, label, before, after}]
  let elsFloat = [];       // 浮条元素
  let elsMenu = [];
  let boxEl = null;        // 选中框 overlay
  let hits = [];           // 被框出来的元素

  /* ---------------- 小工具 ---------------- */

  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  function parentBridge() {
    try { return window.parent && window.parent.OmcInspectBridge; } catch (e) { return null; }
  }

  /** 生成稳定的 CSS 选择器路径（优先用 id，其次 nth-of-type 链）。 */
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '#' + cssEscape(el.id);
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== doc.documentElement) {
      let part = cur.tagName.toLowerCase();
      const cls = (cur.getAttribute('class') || '').split(/\s+/)
        .filter(c => c && !/^omc-/.test(c)).slice(0, 2);
      if (cls.length) part += '.' + cls.map(cssEscape).join('.');
      const par = cur.parentElement;
      if (par) {
        const same = Array.from(par.children).filter(c => c.tagName === cur.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      if (parts.length >= 5) break;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  function cssEscape(s) {
    try { return CSS.escape(s); } catch (e) { return String(s).replace(/[^\w-]/g, '\\$&'); }
  }

  /** 去掉调试时临时加的 class/属性，别把 omc-x-hit 这种东西发给 EA。 */
  function cleanOuter(el) {
    let html = el.outerHTML || '';
    html = html.replace(/\s*omc-x-(?:hit|hover|sel)\b/g, '')
      .replace(/\s*contenteditable="true"/g, '')
      .replace(/\s*data-omc-editable="1"/g, '')
      .replace(/\sclass=""/g, '');
    return html.slice(0, 400);
  }

  /** 选中元素的「身份特征」，供主页面在源码里定位。 */
  function featureOf(el) {
    const classes = (el.getAttribute('class') || '').split(/\s+/).filter(c => c && !/^omc-/.test(c));
    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: classes.slice(0, 6),
      text: text,
      path: cssPath(el),
      outer: cleanOuter(el),
      rect: (function () {
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height) };
      })(),
    };
  }

  function labelOf(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id) return tag + '#' + el.id;
    const cls = (el.getAttribute('class') || '').split(/\s+/).filter(c => c && !/^omc-/.test(c))[0];
    const txt = (el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 18);
    return tag + (cls ? '.' + cls : '') + (txt ? ' 「' + txt + '」' : '');
  }

  /* ---------------- 样式 ---------------- */

  function ensureStyle() {
    let st = doc.getElementById('omc-inspect-style');
    if (st) return;
    st = doc.createElement('style');
    st.id = 'omc-inspect-style';
    st.textContent = `
      .omc-x-hit { outline: 1px solid ${GREEN_SOLID} !important; outline-offset: -1px !important; }
      .omc-x-hover { outline: 2px solid ${GREEN_HI} !important; outline-offset: -1px !important;
                     background-color: rgba(34,197,94,.06) !important; }
      .omc-x-sel { outline: 2px solid ${GREEN} !important; outline-offset: -1px !important; }
      #omc-x-box { position: fixed; pointer-events: none; z-index: ${Z};
        border: 2px solid ${GREEN}; box-shadow: 0 0 0 1px rgba(255,255,255,.5) inset;
        box-sizing: border-box; }
      #omc-x-box .omc-x-tag { position: absolute; left: -2px; top: -19px; height: 17px; line-height: 17px;
        padding: 0 5px; background: ${GREEN}; color: #04240f; font: 11px/17px ui-monospace, Menlo, Consolas, monospace;
        white-space: nowrap; max-width: 320px; overflow: hidden; text-overflow: ellipsis; border-radius: 2px 2px 0 0; }
      #omc-x-box .omc-x-h { position: absolute; width: 9px; height: 9px; background: #fff;
        border: 2px solid ${GREEN}; border-radius: 1px; pointer-events: auto; box-sizing: content-box; }
      #omc-x-box .omc-x-h[data-dir="se"] { right: -6px; bottom: -6px; cursor: nwse-resize; }
      #omc-x-box .omc-x-h[data-dir="e"]  { right: -6px; top: 50%; margin-top: -6px; cursor: ew-resize; }
      #omc-x-box .omc-x-h[data-dir="s"]  { bottom: -6px; left: 50%; margin-left: -6px; cursor: ns-resize; }
      #omc-x-box .omc-x-hint { position: absolute; right: 0; bottom: -20px; font: 11px ui-monospace, Menlo, monospace;
        color: ${GREEN}; background: rgba(0,0,0,.72); padding: 1px 5px; white-space: nowrap; border-radius: 2px; }
      .omc-x-bar { position: fixed; left: 50%; transform: translateX(-50%); bottom: 12px; z-index: ${Z};
        display: flex; flex-direction: column; align-items: stretch; gap: 5px; padding: 6px 8px;
        background: rgba(11,18,32,.96); color: #e6f4ea; border: 1px solid ${GREEN}; border-radius: 6px;
        font: 11px/1.35 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
        box-shadow: 0 6px 22px rgba(0,0,0,.45); max-width: calc(100% - 20px); box-sizing: border-box; }
      .omc-x-bar .omc-x-line { display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; }
      .omc-x-bar b { color: ${GREEN_HI}; font-weight: 600; }
      .omc-x-bar button { flex: 0 0 auto; font: inherit; padding: 3px 7px; border-radius: 4px; cursor: pointer;
        border: 1px solid #2f4a3a; background: #16241c; color: #d7f5e3; white-space: nowrap; }
      .omc-x-bar button:hover { background: #1e3527; border-color: ${GREEN}; }
      .omc-x-bar button.primary { background: ${GREEN}; border-color: ${GREEN}; color: #04240f; font-weight: 600; }
      .omc-x-bar button.primary:hover { background: ${GREEN_HI}; }
      .omc-x-bar button:disabled { opacity: .45; cursor: not-allowed; }
      .omc-x-bar .omc-x-count { opacity: .85; margin-left: auto; }
      .omc-x-menu { position: fixed; z-index: ${Z}; min-width: 216px; padding: 4px;
        background: #0b1220; border: 1px solid ${GREEN}; border-radius: 6px;
        box-shadow: 0 10px 28px rgba(0,0,0,.5);
        font: 12px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #e6f4ea; }
      .omc-x-menu .hdr { padding: 4px 8px 6px; color: ${GREEN_HI}; font-family: ui-monospace, Menlo, monospace;
        font-size: 11px; border-bottom: 1px solid #1d3327; margin-bottom: 3px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .omc-x-menu button { display: block; width: 100%; text-align: left; padding: 6px 8px; border: 0;
        background: transparent; color: #e6f4ea; font: inherit; cursor: pointer; border-radius: 4px; }
      .omc-x-menu button:hover { background: rgba(34,197,94,.18); }
      .omc-x-menu button.muted { color: #8aa79a; }
      .omc-x-toast { position: fixed; left: 50%; top: 16px; transform: translateX(-50%); z-index: ${Z};
        padding: 7px 14px; background: ${GREEN}; color: #04240f; border-radius: 5px;
        font: 12px/1.4 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; font-weight: 600;
        box-shadow: 0 6px 20px rgba(0,0,0,.35); }
    `;
    (doc.head || doc.documentElement).appendChild(st);
  }

  /* ---------------- 框选 ---------------- */

  function isVisual(el) {
    if (!el || el.nodeType !== 1) return false;
    if (/^(HTML|HEAD|SCRIPT|STYLE|LINK|META|TITLE|NOSCRIPT|BR|TEMPLATE)$/i.test(el.tagName)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    if (el === doc.body) return true;   // 整页背景板
    const bg = cs.backgroundColor;
    const hasBg = !!bg && bg !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(bg);
    let hasBorder = false;
    ['Top', 'Right', 'Bottom', 'Left'].forEach(s => {
      if (parseFloat(cs['border' + s + 'Width']) > 0 && cs['border' + s + 'Style'] !== 'none') hasBorder = true;
    });
    const ownText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim());
    const ctrl = /^(BUTTON|A|IMG|INPUT|SELECT|TEXTAREA|CANVAS|SVG|VIDEO|IFRAME|H1|H2|H3|H4|H5|H6|P|LABEL|LI|TD|TH)$/i.test(el.tagName);
    const hasBgImg = cs.backgroundImage && cs.backgroundImage !== 'none';
    if (allMode) return true;
    // 有自身视觉特征的（背景、边框、背景图、文字、表单/图形控件）一定要框
    if (hasBg || hasBorder || ownText || ctrl || hasBgImg) return true;
    // 叶子节点：哪怕没有背景/文字，也常常是画形状、占位的最后层（如绝对定位的装饰块）
    if (!el.children.length) return true;
    return false;
  }

  function paintAll() {
    hits = [];
    const walk = (root) => {
      const kids = root.children || [];
      for (const el of kids) {
        if (el.id && /^omc-x-/.test(el.id)) continue;
        if (el.classList && el.classList.contains('omc-x-own')) continue;
        if (isVisual(el)) { el.classList.add('omc-x-hit'); hits.push(el); }
        walk(el);
      }
    };
    walk(doc.body || doc.documentElement);
    // 内层元素把外层容器的框盖住很正常：hover/选中时才强调，视觉上仍是分层绿框
  }

  /** 页面跑起来后新插进来的元素（JS 动态渲染的 UI）也要补上框，不用等重开调试。 */
  function markNew(nodes) {
    const visit = (el) => {
      if (!el || el.nodeType !== 1) return;
      if (el.id && /^omc-x-/.test(el.id)) return;
      if (el.classList && el.classList.contains('omc-x-own')) return;
      if (isVisual(el) && hits.indexOf(el) < 0) { el.classList.add('omc-x-hit'); hits.push(el); }
      for (const c of el.children) visit(c);
    };
    for (const n of nodes) visit(n);
    renderBar();
  }

  function clearPaint() {
    doc.querySelectorAll('.omc-x-hit,.omc-x-hover,.omc-x-sel').forEach(el => {
      el.classList.remove('omc-x-hit', 'omc-x-hover', 'omc-x-sel');
    });
    hits = [];
  }

  /* ---------------- 选中框 overlay ---------------- */

  function ensureBox() {
    if (boxEl && boxEl.isConnected) return boxEl;
    boxEl = doc.createElement('div');
    boxEl.id = 'omc-x-box';
    boxEl.className = 'omc-x-own';
    boxEl.innerHTML = '<span class="omc-x-tag"></span>'
      + '<i class="omc-x-h" data-dir="e"></i><i class="omc-x-h" data-dir="s"></i>'
      + '<i class="omc-x-h" data-dir="se"></i>';
    boxEl.style.display = 'none';
    doc.body.appendChild(boxEl);
    boxEl.querySelectorAll('.omc-x-h').forEach(h => {
      h.addEventListener('mousedown', (e) => startResize(e, h.dataset.dir), true);
    });
    return boxEl;
  }

  function syncBox() {
    if (!sel || !sel.isConnected) { if (boxEl) boxEl.style.display = 'none'; return; }
    const b = ensureBox();
    const r = sel.getBoundingClientRect();
    b.style.display = 'block';
    b.style.left = r.left + 'px';
    b.style.top = r.top + 'px';
    b.style.width = r.width + 'px';
    b.style.height = r.height + 'px';
    const tagEl = b.querySelector('.omc-x-tag');
    tagEl.textContent = labelOf(sel);
    // 元素贴着视口顶部时，标签改放框内侧，否则会被裁掉
    if (r.top < 22) { tagEl.style.top = '0'; tagEl.style.borderRadius = '0'; tagEl.style.left = '0'; }
    else { tagEl.style.top = '-19px'; tagEl.style.borderRadius = '2px 2px 0 0'; tagEl.style.left = '-2px'; }
    const hint = b.querySelector('.omc-x-hint');
    if (!hint) {
      const h = doc.createElement('span');
      h.className = 'omc-x-hint';
      h.textContent = '拖动移动 · 右下角改尺寸 · 双击改文字 · 右键取代码';
      b.appendChild(h);
    }
  }

  function select(el) {
    if (sel) sel.classList.remove('omc-x-sel');
    sel = el;
    if (sel) { sel.classList.add('omc-x-sel'); syncBox(); }
    else if (boxEl) boxEl.style.display = 'none';
  }

  /* ---------------- 拖动移动 ---------------- */

  // 元素上可能已有 transform，记录基准后叠加 translate，撤销时还原
  function baseTransform(el) {
    if (el.__omcTf === undefined) el.__omcTf = el.style.transform || '';
    return el.__omcTf;
  }

  function applyOffset(el, dx, dy) {
    const base = baseTransform(el);
    const tf = 'translate(' + Math.round(dx) + 'px,' + Math.round(dy) + 'px)';
    el.style.transform = (base ? base + ' ' : '') + tf;
    el.__omcDx = Math.round(dx);
    el.__omcDy = Math.round(dy);
  }

  function startDrag(e) {
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (t.id && /^omc-x-/.test(t.id)) return;
    // 已选中 A 时按在 A 内部 → 拖整个 A；按在别处 → 拖被按的那个元素
    const el = (sel && sel !== t && sel.contains(t)) ? sel : t;
    drag = { mode: 'move', el, sx: e.clientX, sy: e.clientY, dx: el.__omcDx || 0, dy: el.__omcDy || 0, moved: false, target: t };
  }

  function startResize(e, dir) {
    if (!sel) return;
    const r = sel.getBoundingClientRect();
    drag = { mode: 'size', dir, el: sel, sx: e.clientX, sy: e.clientY, w: r.width, h: r.height, moved: false };
    e.preventDefault(); e.stopPropagation();
  }

  function onMouseMove(e) {
    if (!drag) return;
    const dx = e.clientX - drag.sx;
    const dy = e.clientY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    if (drag.mode === 'move') {
      applyOffset(drag.el, drag.dx + dx, drag.dy + dy);
    } else {
      const el = drag.el;
      if (drag.dir === 'se' || drag.dir === 'e') el.style.width = Math.max(8, drag.w + dx) + 'px';
      if (drag.dir === 'se' || drag.dir === 's') el.style.height = Math.max(8, drag.h + dy) + 'px';
      el.__omcSized = true;
    }
    syncBox();
    e.preventDefault();
  }

  function onMouseUp(e) {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.mode === 'move') {
      if (d.moved && (d.el.__omcDx || d.el.__omcDy)) {
        select(d.el);   // 拖完自动选中，方便接着右键/缩放
        recordChange(d.el, 'move',
          '未移动',
          'translate(' + (d.el.__omcDx || 0) + 'px,' + (d.el.__omcDy || 0) + 'px)');
      } else if (!d.moved) {
        // 视为点击：选中
        const t = d.target && d.target.nodeType === 1 ? d.target : d.el;
        select(t);
      }
    } else {
      if (d.moved) {
        const r = d.el.getBoundingClientRect();
        recordChange(d.el, 'resize', '原尺寸 ' + Math.round(d.w) + '×' + Math.round(d.h),
          '改为 ' + Math.round(r.width) + '×' + Math.round(r.height));
      }
    }
    syncBox();
  }

  function recordChange(el, kind, before, after) {
    const path = cssPath(el);
    // 同一元素同一类改动只保留最后一条
    changes = changes.filter(c => !(c.sel === path && c.kind === kind));
    changes.push({ kind, sel: path, tag: el.tagName.toLowerCase(), label: labelOf(el), before, after });
    renderBar();
  }

  /* ---------------- 文字编辑 ---------------- */

  function startEditText(el) {
    if (!el || !el.isContentEditable) {
      el.dataset.omcEditable = '1';
      el.setAttribute('contenteditable', 'true');
      el.style.outline = '2px dashed ' + GREEN;
      el.focus();
      try {
        const r = doc.createRange();
        r.selectNodeContents(el);
        const s = window.getSelection();
        s.removeAllRanges(); s.addRange(r);
      } catch (err) { /* 忽略 */ }
      el.addEventListener('blur', () => {
        el.removeAttribute('contenteditable');
        el.style.outline = '';
        const now = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (el.__omcOldText != null && now !== el.__omcOldText) {
          recordChange(el, 'text', '「' + el.__omcOldText.slice(0, 30) + '」', '「' + now.slice(0, 30) + '」');
        }
        el.__omcOldText = null;
        syncBox();
      }, { once: true });
      el.__omcOrigHTML = el.innerHTML;
      el.__omcOldText = (el.innerText || '').replace(/\s+/g, ' ').trim();
    }
    ding('双击后直接改文字，改完点空白处生效');
  }

  /* ---------------- 右键菜单 ---------------- */

  function closeMenu() {
    elsMenu.forEach(e => e.remove());
    elsMenu = [];
  }

  function openMenu(e, el) {
    closeMenu();
    const m = doc.createElement('div');
    m.className = 'omc-x-menu omc-x-own';
    const mine = changes.filter(c => c.sel === cssPath(el));
    m.innerHTML = '<div class="hdr">' + esc(labelOf(el)) + '</div>'
      + '<button data-act="code">📤 把这段代码放到 CEO 输入框</button>'
      + '<button data-act="code-with-changes">📤 连同我做的调整一起发（' + mine.length + ' 项）</button>'
      + '<button data-act="copy">📋 复制选择器</button>'
      + (mine.length ? '<button data-act="undo" class="muted">↩ 撤销这个元素的调整</button>' : '')
      + '<button data-act="close" class="muted">✖ 关闭</button>';
    doc.body.appendChild(m);
    const w = m.offsetWidth, h = m.offsetHeight;
    let x = e.clientX, y = e.clientY;
    if (x + w > window.innerWidth - 6) x = Math.max(6, window.innerWidth - w - 6);
    if (y + h > window.innerHeight - 6) y = Math.max(6, window.innerHeight - h - 6);
    m.style.left = x + 'px';
    m.style.top = y + 'px';
    elsMenu = [m];
    m.querySelectorAll('button').forEach(btn => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const act = btn.dataset.act;
        closeMenu();
        if (act === 'close') return;
        if (act === 'copy') {
          try { navigator.clipboard.writeText(cssPath(el)); ding('已复制选择器：' + cssPath(el)); }
          catch (err) { ding('复制失败，选择器：' + cssPath(el)); }
          return;
        }
        if (act === 'undo') { undoElement(el); return; }
        sendToCeo(el, act === 'code-with-changes' ? mine : []);
      });
    });
  }

  function undoElement(el) {
    delete el.__omcTf; delete el.__omcDx; delete el.__omcDy;
    el.style.transform = '';
    el.style.width = ''; el.style.height = '';
    if (el.__omcOrigHTML != null && !el.isContentEditable) {
      el.innerHTML = el.__omcOrigHTML;
      delete el.__omcOrigHTML;
    }
    const p = cssPath(el);
    changes = changes.filter(c => c.sel !== p);
    renderBar();
    syncBox();
    ding('已撤销该元素的调整');
  }

  function sendToCeo(el, mine) {
    const bridge = parentBridge();
    const payload = {
      file: window.__OMC_FILE__ || '',
      feat: featureOf(el),
      changes: (mine || []).slice(),
      allChanges: changes.slice(),
    };
    if (bridge && typeof bridge.toCeo === 'function') {
      try {
        bridge.toCeo(payload);
        ding('已放进 CEO 输入框，补一句「想怎么改」再回车');
        return;
      } catch (err) { /* 落到下面兜底 */ }
    }
    // 没有桥（比如独立窗口打开）时，把信息放到剪贴板
    try {
      navigator.clipboard.writeText('[UI] ' + payload.feat.path + '\n' + payload.feat.outer);
      ding('已复制元素信息');
    } catch (e) { ding('无法连接到 CEO 控制台'); }
  }

  function sendAll() {
    const bridge = parentBridge();
    if (!changes.length) { ding('还没有做任何调整'); return; }
    if (bridge && typeof bridge.toCeo === 'function') {
      try {
        bridge.toCeo({ file: window.__OMC_FILE__ || '', feat: null, changes: [], allChanges: changes.slice() });
        ding('全部调整已放进 CEO 输入框');
        return;
      } catch (e) { /* 忽略 */ }
    }
    ding('无法连接到 CEO 控制台');
  }

  /* ---------------- 底部浮条 ---------------- */

  function renderBar() {
    // 页面重渲染会把旧元素换掉，清掉已脱离文档的引用，数字才准
    if (hits.length) hits = hits.filter(e => e && e.isConnected);
    let bar = doc.getElementById('omc-x-bar');
    if (!on) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = doc.createElement('div');
      bar.id = 'omc-x-bar';
      bar.className = 'omc-x-bar omc-x-own';
      doc.body.appendChild(bar);
      elsFloat = [bar];
      bar.addEventListener('mousedown', e => e.stopPropagation(), true);
      bar.addEventListener('click', (e) => {
        const act = e.target && e.target.dataset ? e.target.dataset.act : '';
        if (act === 'send') sendAll();
        else if (act === 'all') { allMode = !allMode; repaint(); }
        else if (act === 'exit') stop();
      });
    }
    bar.innerHTML = '<div class="omc-x-line"><span>\u{1F41E} <b>调试中</b></span>'
      + '<span class="omc-x-count">框出 <b>' + doc.querySelectorAll('.omc-x-hit').length + '</b> · 已改 <b>' + changes.length + '</b></span></div>'
      + '<div class="omc-x-line">'
      + '<button data-act="all">' + (allMode ? '只看视觉' : '全部元素') + '</button>'
      + '<button data-act="send" class="primary"' + (changes.length ? '' : ' disabled') + '>发送调整给 EA</button>'
      + '<button data-act="exit">退出</button></div>';
  }

  function repaint() {
    clearPaint();
    paintAll();
    if (sel && sel.isConnected) sel.classList.add('omc-x-sel');
    renderBar();
    syncBox();
  }

  /* ---------------- 事件接管 ---------------- */

  function onOver(e) {
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    if (t.id && /^omc-x-/.test(t.id)) return;
    if (t.closest && t.closest('.omc-x-own')) return;
    if (t === lastHover) return;
    if (lastHover) lastHover.classList.remove('omc-x-hover');
    lastHover = t;
    if (t !== sel) t.classList.add('omc-x-hover');
  }
  let lastHover = null;

  function onDown(e) {
    const t = e.target;
    if (t && t.closest && t.closest('.omc-x-own')) return;   // 自己的 UI 不拦
    if (e.button === 2) return;                              // 右键走 contextmenu
    if (e.button !== 0) return;
    if (sel && sel.isContentEditable) return;
    // 拖动/选中都从按下开始；没移动就当点击
    startDrag(e);
    e.preventDefault();
    e.stopPropagation();
  }

  function onCtx(e) {
    const t = e.target;
    if (t && t.closest && t.closest('.omc-x-own')) return;
    e.preventDefault();
    e.stopPropagation();
    select(t);
    openMenu(e, t);
  }

  function onDbl(e) {
    const t = e.target;
    if (t && t.closest && t.closest('.omc-x-own')) return;
    e.preventDefault();
    e.stopPropagation();
    select(t);
    startEditText(t);
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      if (elsMenu.length) { closeMenu(); return; }
      if (sel) { select(null); return; }
      stop();
    }
  }

  function onScroll() { syncBox(); }

  /** 预览区隐藏时 iframe 是 0 尺寸，所有元素量不出大小 → 此时不框；等有尺寸了再补画。 */
  function onResize() {
    if (on && !hits.length && doc.documentElement.clientWidth > 0) repaint();
    syncBox();
  }

  /* ---------------- DOM 变化监听 ---------------- */

  let mo = null;
  let moTimer = null;

  function startObserver() {
    if (mo || !window.MutationObserver || !doc.body) return;
    mo = new MutationObserver((muts) => {
      if (!on) return;
      let added = null, removed = false;
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeType === 1) { (added = added || []).push(n); }
        }
        if (m.removedNodes.length) removed = true;
      }
      if (!added && !removed) return;
      clearTimeout(moTimer);
      moTimer = setTimeout(() => {
        if (!on) return;
        if (added) markNew(added);
        else renderBar();   // 只是删了元素：刷新计数
      }, 120);
    });
    mo.observe(doc.body, { childList: true, subtree: true });
  }

  function stopObserver() {
    if (mo) { mo.disconnect(); mo = null; }
    clearTimeout(moTimer);
    moTimer = null;
  }

  function ding(msg) {
    let t = doc.getElementById('omc-x-toast');
    if (!t) {
      t = doc.createElement('div');
      t.id = 'omc-x-toast';
      t.className = 'omc-x-toast omc-x-own';
      doc.body.appendChild(t);
    }
    t.textContent = msg;
    clearTimeout(t.__timer);
    t.__timer = setTimeout(() => t.remove(), 2600);
  }

  /* ---------------- 启停 ---------------- */

  function start() {
    if (on) return;
    // 页面还没解析出 body（脚本在解析过程中加载完），等 load 再来一次
    if (!doc.body) {
      window.addEventListener('load', () => start(), { once: true });
      return;
    }
    on = true;
    ensureStyle();
    doc.addEventListener('mouseover', onOver, true);
    doc.addEventListener('mousedown', onDown, true);
    doc.addEventListener('mousemove', onMouseMove, true);
    doc.addEventListener('mouseup', onMouseUp, true);
    doc.addEventListener('contextmenu', onCtx, true);
    doc.addEventListener('dblclick', onDbl, true);
    doc.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize, true);
    paintAll();
    renderBar();
    startObserver();
    // body 有了但资源/子节点还在解析：等 load 再重画一遍，避免只框到半个页面
    if (doc.readyState !== 'complete') {
      window.addEventListener('load', () => { if (on) repaint(); }, { once: true });
    }
    const b = parentBridge();
    if (b && b.onState) { try { b.onState(true); } catch (e) { /* 忽略 */ } }
  }

  function stop() {
    if (!on) { return; }
    on = false;
    doc.removeEventListener('mouseover', onOver, true);
    doc.removeEventListener('mousedown', onDown, true);
    doc.removeEventListener('mousemove', onMouseMove, true);
    doc.removeEventListener('mouseup', onMouseUp, true);
    doc.removeEventListener('contextmenu', onCtx, true);
    doc.removeEventListener('dblclick', onDbl, true);
    doc.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', onResize, true);
    closeMenu();
    clearPaint();
    stopObserver();
    select(null);
    if (boxEl) { boxEl.remove(); boxEl = null; }
    doc.getElementById('omc-x-bar')?.remove();
    doc.getElementById('omc-x-toast')?.remove();
    // 调试期的临时改动不自动回滚：用户可能还要对照；刷新预览即恢复
    const b = parentBridge();
    if (b && b.onState) { try { b.onState(false); } catch (e) { /* 忽略 */ } }
  }

  window.__OMC_INSPECT__ = {
    start: start,
    stop: stop,
    toggle: function () { on ? stop() : start(); },
    isOn: function () { return on; },
    getChanges: function () { return changes.slice(); },
    clearChanges: function () { changes = []; renderBar(); },
  };
})();
