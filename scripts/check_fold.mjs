// 验证实时区的折叠/展开：默认最多 12 行，点「还有 N 条」后全部展开。
// 用法: node scripts/check_fold.mjs <project_id> <iteration_id>
const proj = process.argv[2] || 'bf70f4b76bed';
const iterId = process.argv[3] || 'iter_001';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function conn() {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const t = list.find((x) => x.type === 'page' && (x.url || '').includes('8010'));
  if (!t) throw new Error('no page');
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
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.result?.value;
  };
  return { ws, ev };
}

const SNAP = `(() => {
  const w = document.querySelector('#flow-insight .wg-live-wrap');
  if (!w) return { err: 'no wrap' };
  return {
    wrapH: w.clientHeight,
    scrollH: w.scrollHeight,
    nodes: [...w.querySelectorAll('.wg-live-node')].map(n => ({
      title: (n.querySelector('.wg-live-title') || {}).textContent || '',
      rows: n.querySelectorAll('.wg-live-row').length,
      more: (n.querySelector('.wg-live-more') || {}).textContent || '',
      hasOlder: !!n.querySelector('template.wg-live-older'),
    })),
  };
})()`;

(async () => {
  const { ws, ev } = await conn();
  await ev(`window.app._wsProjectId = ${JSON.stringify(`${proj}/${iterId}`)}; 'ok'`);
  await ev(`window.app._openFlowModal(); 'ok'`);
  await sleep(600);
  await ev(`document.querySelector('.flow-tab[data-view=insight]').click(); 'ok'`);
  await sleep(6000);

  const a = await ev(SNAP);
  console.log('折叠状态:');
  console.log(JSON.stringify(a, null, 1));

  const clicked = await ev(`(() => {
    const m = document.querySelector('#flow-insight .wg-live-more');
    if (!m) return { err: 'no more button' };
    m.click();
    const n = m.closest('.wg-live-node');
    return {
      expanded: n.classList.contains('wg-expanded'),
      rows: n.querySelectorAll('.wg-live-row').length,
      moreGone: !n.querySelector('.wg-live-more'),
      olderGone: !n.querySelector('template.wg-live-older'),
    };
  })()`);
  console.log('\n点击展开后:', JSON.stringify(clicked));

  await sleep(7000);
  const c = await ev(SNAP);
  console.log('\n7 秒后（轮询重绘后，应为已展开且行数不变）:');
  console.log(JSON.stringify(c, null, 1));
  ws.close();
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });