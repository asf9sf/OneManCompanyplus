// 极简 CDP 客户端：navigate / eval / screenshot / console 收集
// 用法: node cdp.mjs <wsUrl> <action> [arg]
//   action: nav <url> | eval <expr> | shot <path> | logs | click <selector>
import fs from 'node:fs';

const [wsUrl, action, arg] = process.argv.slice(2);
const ws = new WebSocket(wsUrl);
let id = 0;
const pending = new Map();
const logs = [];

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    ws.send(JSON.stringify({ id: msgId, method, params }));
  });
}

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    logs.push(`[console.${msg.params.type}] ` + msg.params.args.map(a => a.value ?? a.description ?? a.type).join(' '));
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    logs.push('[exception] ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
  }
  if (msg.method === 'Log.entryAdded') {
    const e = msg.params.entry;
    if (e.level === 'error') logs.push(`[log.error] ${e.text} ${e.url || ''}`);
  }
});

ws.addEventListener('open', async () => {
  try {
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Log.enable');
    if (action === 'nav') {
      await send('Page.navigate', { url: arg });
      await new Promise(r => setTimeout(r, 4000));
      const r2 = await send('Runtime.evaluate', { expression: 'document.title + " | bodyLen=" + document.body.innerText.length', returnByValue: true });
      console.log('NAV OK:', r2.result.value);
    } else if (action === 'eval') {
      const r = await send('Runtime.evaluate', { expression: arg, returnByValue: true, awaitPromise: true, userGesture: true });
      console.log(JSON.stringify(r.result.value ?? r.result.description ?? null, null, 2));
    } else if (action === 'click') {
      const expr = `(() => { const el = document.querySelector(${JSON.stringify(arg)}); if (!el) return 'NOT_FOUND'; el.click(); return 'CLICKED:' + (el.textContent||'').trim().slice(0,40); })()`;
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, userGesture: true });
      console.log(r.result.value);
    } else if (action === 'mouse') {
      const [x, y] = arg.split(',').map(Number);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
      await new Promise(r => setTimeout(r, 2500));
      console.log('MOUSE CLICKED', x, y);
    } else if (action === 'shot') {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(arg, Buffer.from(r.data, 'base64'));
      console.log('SHOT:', arg);
    } else if (action === 'dev') {
      // dev <w>x<h> —— 设置移动端视口（含 touch / DPR 2），后续命令沿用
      const [w, h] = arg.split('x').map(Number);
      await send('Emulation.setDeviceMetricsOverride', {
        width: w, height: h, deviceScaleFactor: 2, mobile: true,
        screenWidth: w, screenHeight: h, positionX: 0, positionY: 0,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
        dontSetVisibleSize: false,
      });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      console.log(`DEV ${w}x${h}`);
    } else if (action === 'mobile') {
      // mobile <w>x<h> <url> <shotPath> —— 一条命令：设视口 → 打开 → 截图
      const [size, url, shotPath] = arg.split(' ');
      const [w, h] = size.split('x').map(Number);
      await send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      await send('Emulation.setDeviceMetricsOverride', {
        width: w, height: h, deviceScaleFactor: 2, mobile: true,
        screenWidth: w, screenHeight: h, positionX: 0, positionY: 0,
        screenOrientation: { type: 'portraitPrimary', angle: 0 },
        dontSetVisibleSize: false,
      });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await send('Page.navigate', { url });
      await new Promise(r => setTimeout(r, 5000));
      await send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }).catch(() => {});
      // 可选第 4 段：打开后先执行的 JS（用来切 tab / 展开卡片）
      const jsExpr = process.argv.slice(5).join(' ');
      if (jsExpr) {
        await send('Runtime.evaluate', { expression: jsExpr, awaitPromise: true, returnByValue: true, userGesture: true });
        await new Promise(r => setTimeout(r, 700));
      }
      const r2 = await send('Runtime.evaluate', {
        expression: 'JSON.stringify({title: document.title, vw: innerWidth, vh: innerHeight, clientW: document.documentElement.clientWidth, bodyW: document.body.scrollWidth, bodyH: document.body.scrollHeight, textLen: document.body.innerText.length})',
        returnByValue: true,
      });
      console.log('PAGE:', r2.result.value);
      const yOff = Number(process.argv[6] || 0) || 0;
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: yOff, width: w, height: h, scale: 2 } });
      fs.writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));
      console.log('SHOT:', shotPath);
    } else if (action === 'logs') {
      console.log(logs.join('\n') || '(no logs)');
    }
    ws.close();
  } catch (e) {
    console.error('ERR', e.message);
    ws.close();
    process.exitCode = 1;
  }
});
