// 截取透视面板截图。用法: node scripts/shot_insight.mjs <out.png>
const CDP = 'http://127.0.0.1:9222';
const out = process.argv[2] || 'F:/jubensha2/game7/omc/OneManCompany/insight.png';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPage() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const t = list.find((x) => x.type === 'page' && (x.url || '').includes('8010'));
  if (!t) throw new Error('找不到 8010 页面');
  return t.webSocketDebuggerUrl;
}

(async () => {
  const ws = new WebSocket(await findPage());
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  let id = 0;
  const waiters = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
  });
  const send = (method, params) => new Promise((res) => {
    const i = ++id;
    waiters.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  await send('Page.enable', {});
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const b64 = r.result?.data;
  if (!b64) throw new Error('截图失败: ' + JSON.stringify(r).slice(0, 200));
  const fs = await import('node:fs');
  fs.writeFileSync(out, Buffer.from(b64, 'base64'));
  console.log('已保存:', out);
  ws.close();
})().catch((e) => { console.error(e.message); process.exit(1); });