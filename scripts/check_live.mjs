// 验证「正在干（实时）」区块是否真的会自动刷新。
// 用法: node scripts/check_live.mjs <project_id> <iteration_id>
// 只读：不改业务数据，只在浏览器里切标签、读 DOM。

const CDP = 'http://127.0.0.1:9222';

const proj = process.argv[2] || 'bf70f4b76bed';
const iterId = process.argv[3] || 'iter_001';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function findPage() {
  const list = await (await fetch(`${CDP}/json/list`)).json();
  const t = list.find((x) => x.type === 'page' && (x.url || '').includes('8010'));
  if (!t) throw new Error('找不到 8010 页面，请先在浏览器打开');
  return t.webSocketDebuggerUrl;
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.waiters = new Map();
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.waiters.has(m.id)) {
        this.waiters.get(m.id)(m);
        this.waiters.delete(m.id);
      }
    });
  }

  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.waiters.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.result?.exceptionDetails) {
      return { __err: r.result.exceptionDetails.text };
    }
    return r.result?.result?.value;
  }
}

const SNAP = `(() => {
  const w = document.querySelector('#flow-insight .wg-live-wrap');
  const t = document.getElementById('wg-live-tip');
  return {
    titles: [...document.querySelectorAll('#flow-insight .fi-card-title')].map(e => e.textContent.trim()),
    tip: t ? t.textContent.trim() : null,
    hasWrap: !!w,
    nodes: w ? [...w.querySelectorAll('.wg-live-node')].map(n => ({
      title: (n.querySelector('.wg-live-title') || {}).textContent || '',
      status: (n.querySelector('.wg-live-status') || {}).textContent || '',
      rows: n.querySelectorAll('.wg-live-row').length,
      last: [...n.querySelectorAll('.wg-live-row')].slice(-1)[0]?.textContent?.trim() || '',
    })) : [],
    emptyText: w && !w.querySelector('.wg-live-node')
      ? (w.querySelector('.wg-live-none') || {}).textContent || '' : '',
    timer: !!window.app._wdLiveTimer,
  };
})()`;

(async () => {
  const url = await findPage();
  const ws = new WebSocket(url);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res);
    ws.addEventListener('error', rej);
  });
  const cdp = new Cdp(ws);

  await cdp.eval(`window.app._wsProjectId = ${JSON.stringify(`${proj}/${iterId}`)}; 'ok'`);
  await cdp.eval(`window.app._openFlowModal(); 'ok'`);
  await sleep(600);
  await cdp.eval(`document.querySelector('.flow-tab[data-view=insight]').click(); 'ok'`);
  await sleep(6000);

  const a = await cdp.eval(SNAP);
  console.log('第一次快照:');
  console.log(JSON.stringify(a, null, 1));

  await sleep(9000);

  const b = await cdp.eval(SNAP);
  console.log('\n第二次快照（9 秒后）:');
  console.log(JSON.stringify(b, null, 1));

  console.log('\n================ 判定 ================');
  const rowsA = (a.nodes || []).map((n) => n.rows);
  const rowsB = (b.nodes || []).map((n) => n.rows);
  console.log('面板区块:', (b.titles || []).join(' | '));
  console.log('定时器在跑:', b.timer);
  console.log('提示文案:', b.tip);
  console.log('行数变化:', JSON.stringify(rowsA), '→', JSON.stringify(rowsB));
  const changed = JSON.stringify(a) !== JSON.stringify(b);
  console.log('页面内容有变化:', changed);
  ws.close();
})().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});