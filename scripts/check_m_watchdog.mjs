// 验证手机看板(m.html)的过程透视：结构、可视性、横向溢出、自动刷新。
// 用法: node scripts/check_m_watchdog.mjs [project_id]
const HOME = 'F:/jubensha2/game7/omc/OneManCompany';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function conn() {
  const list = await (await fetch('http://127.0.0.1:9224/json/list')).json();
  const t = list.find((x) => x.type === 'page' && (x.url || '').includes('m.html'));
  if (!t) throw new Error('没找到 m.html 调试页');
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const w = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); }
  });
  const send = (method, params) => new Promise((r) => {
    const i = ++id; w.set(i, r);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true,
    });
    if (r.result?.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails));
    }
    return r.result?.result?.value;
  };
  return { ws, send, ev };
}

(async () => {
  const pid = process.argv[2] || '';
  const { ws, send, ev } = await conn();

  // iPhone 12/13 逻辑分辨率
  await send('Emulation.setDeviceMetricsOverride', {
    width: 390, height: 844, deviceScaleFactor: 3, mobile: true,
  });
  await sleep(1500);

  // 先看模块是否加载成功
  const boot = await ev(`(() => ({
    hasPanel: !!window.MobilePanel,
    view: window.MobilePanel && MobilePanel.state.view,
    projCount: (MobilePanel.state.projects || []).length,
    err: window.__lastErr || null
  }))()`);
  console.log('== 启动状态 ==');
  console.log(JSON.stringify(boot, null, 1));

  if (!boot.hasPanel) { console.log('模块未就绪，中止'); ws.close(); return; }

  // 切到项目 tab
  await ev(`MobilePanel.switchView('projects'); 'ok'`);
  await sleep(800);

  // 挑一个 in_progress 的项目（优先命令行传入）
  const pick = await ev(`(() => {
    const ps = MobilePanel.state.projects || [];
    const want = ${JSON.stringify(pid)};
    let p = want ? ps.find(x => x.project_id === want) : null;
    if (!p) p = ps.find(x => x.latest_iter_status === 'in_progress') || ps[0];
    return p ? { id: p.project_id, st: p.latest_iter_status, name: p.name } : null;
  })()`);
  console.log('\n== 选中项目 ==');
  console.log(JSON.stringify(pick, null, 1));
  if (!pick) { console.log('没有项目'); ws.close(); return; }

  // 点开项目卡（已在展开状态则先收起再展开，确保走一遍展开流程）
  await ev(`(() => {
    const card = document.querySelector('.proj[data-pid="${pick.id}"]');
    if (!card) return 'no-card';
    const h = card.querySelector('.proj-h');
    if (card.classList.contains('open')) h.click();   // 先收起
    return card.classList.contains('open') ? 'still-open' : 'collapsed';
  })()`);
  await sleep(500);
  await ev(`(() => {
    const h = document.querySelector('.proj[data-pid="${pick.id}"] .proj-h');
    if (h && !h.closest('.proj').classList.contains('open')) h.click();
    return h ? 'clicked' : 'no-head';
  })()`);
  await sleep(2800);

  const d1 = await ev(`(() => {
    const de = document.documentElement;
    const card = document.querySelector('.proj[data-pid="${pick.id}"]');
    if (!card) return { err: '卡片消失' };
    const body = card.querySelector('.proj-b');
    const out = {
      viewport: { w: innerWidth, h: innerHeight },
      pageOverflowX: de.scrollWidth > innerWidth + 2,
      pageScrollW: de.scrollWidth,
      cardOpen: card.classList.contains('open'),
      bodyHeight: body ? Math.round(body.getBoundingClientRect().height) : 0,
      secCount: card.querySelectorAll('.wd-sec').length,
      issueCardCount: card.querySelectorAll('.wd-issue').length,
      runNodeCount: card.querySelectorAll('.wd-node').length,
      fileRowCount: card.querySelectorAll('.fl').length,
      hasTip: !!card.querySelector('.wd-live-tip'),
      tipText: (card.querySelector('.wd-live-tip') || {}).textContent || '',
      issueTitles: [...card.querySelectorAll('.wd-issue-t')].map(e => e.textContent.trim()),
      nodeTitles: [...card.querySelectorAll('.wd-node-t')].map(e => e.textContent.trim()),
      rowTexts: [...card.querySelectorAll('.wd-row')].slice(0, 6).map(e => e.textContent.trim()),
      hasMore: [...card.querySelectorAll('.wd-more')].map(e => e.textContent.trim()),
      cdp: !!MobilePanel.state.watchdog[${JSON.stringify(pick.id)}],
    };
    // 横向溢出元素
    const over = [];
    card.querySelectorAll('*').forEach(el => {
      const r = el.getBoundingClientRect();
      if (r.width === 0) return;
      if (r.right > innerWidth + 2 || r.left < -2) {
        over.push({ cls: (el.className || '').toString().slice(0, 32), l: Math.round(r.left), r: Math.round(r.right) });
      }
    });
    out.overflowEls = over.slice(0, 8);
    out.overflowCount = over.length;
    return out;
  })()`);

  console.log('\n== 过程透视渲染结果 ==');
  console.log(JSON.stringify(d1, null, 1));

  // 等一轮 3 秒轮询，看时间戳是否变化
  const t1 = await ev(`MobilePanel.state.wdAt || ''`);
  await sleep(4500);
  const t2 = await ev(`MobilePanel.state.wdAt || ''`);
  console.log('\n== 自动刷新 ==');
  console.log('第一次时间戳:', t1, '| 4.5 秒后:', t2);
  console.log('轮询生效:', t1 && t2 ? (t1 !== t2 ? '是（时间戳已更新）' : '时间戳相同，可能数据未变') : '否');

  // 滚动到卡片再截图
  await ev(`(() => {
    const card = document.querySelector('.proj[data-pid="${pick.id}"]');
    if (card) card.scrollIntoView({ block: 'start' });
    return 'ok';
  })()`);
  await sleep(400);

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  const fs = await import('node:fs');
  const out = `${HOME}/m_watchdog.png`;
  fs.writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
  console.log('\n截图:', out);

  await send('Emulation.clearDeviceMetricsOverride', {});
  ws.close();
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });