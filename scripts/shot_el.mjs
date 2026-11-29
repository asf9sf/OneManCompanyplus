// 截取指定 DOM 元素的截图，避开其它弹窗遮挡。
// 用法: node scripts/shot_el.mjs <selector> <out.png>
const selector = process.argv[2] || '#flow-modal';
const out = process.argv[3] || 'F:/jubensha2/game7/omc/OneManCompany/el.png';

async function conn() {
  const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
  const t = list.find((x) => x.type === 'page' && (x.url || '').includes('8010'));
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
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
    return r.result?.result?.value;
  };
  return { ws, send, ev };
}

(async () => {
  const { ws, send, ev } = await conn();
  // 先把其它浮层藏掉，避免遮挡
  await ev(`document.querySelectorAll('.modal,.modal-mask,[id*="approve"],[class*="approval"]').forEach(el => {
    if (el.id !== 'flow-modal' && !el.closest('#flow-modal')) el.style.display = 'none';
  }); 'ok'`);

  const rect = await ev(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  if (!rect) throw new Error('找不到元素: ' + selector);
  console.log('截图区域:', JSON.stringify(rect));

  const shot = await send('Page.captureScreenshot', {
    format: 'png',
    clip: { ...rect, scale: 1 },
    captureBeyondViewport: true,
  });
  const b64 = shot.result?.data;
  if (!b64) throw new Error('截图失败');
  const fs = await import('node:fs');
  fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  console.log('已保存:', out);
  ws.close();
})().catch((e) => { console.error('失败:', e.message); process.exit(1); });