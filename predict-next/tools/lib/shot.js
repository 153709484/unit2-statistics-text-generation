#!/usr/bin/env node
/**
 * tools/lib/shot.js — 无头浏览器截图（等到页面真的渲染出来再按快门）
 *
 * 为什么需要它：直接用 `msedge --headless --screenshot` 是在 load 事件后立刻抓图，
 * 而这个页面靠 SSE 推首屏快照，抓到的永远是"未连接 / 下拉框是空的"那种半成品，
 * 拿它验收界面等于没验。
 *
 * 这里用 CDP：导航 → 轮询一个 JS 条件（页面自己说"我好了"）→ 再截图。
 *
 * 命令行：
 *   node tools/lib/shot.js --url <url> --out <png> [--wait "<js>"] [--size 1366x900]
 *                          [--full] [--timeout 15000] [--keep]
 *
 * 作为库：
 *   const { shoot } = require('./lib/shot');
 *   await shoot({ url, out, wait, width, height, full, timeout });
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  for (const p of EDGE_CANDIDATES) if (fs.existsSync(p)) return p;
  throw new Error('找不到 Edge / Chrome 可执行文件');
}

async function getJson(url, method) {
  const r = await fetch(url, { method: method || 'GET' });
  const t = await r.text();
  try {
    return JSON.parse(t);
  } catch (e) {
    return null;
  }
}

/** 极简 CDP 客户端：只要 send(method, params) 与事件回调 */
function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const handlers = {};
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', (e) => reject(new Error('CDP 连接失败')));
  });
  ws.addEventListener('message', (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method && handlers[m.method]) {
      handlers[m.method].forEach((fn) => fn(m.params));
    }
  });
  return {
    ready,
    send(method, params) {
      const mid = ++id;
      return new Promise((resolve, reject) => {
        pending.set(mid, { resolve, reject });
        ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
        setTimeout(() => {
          if (pending.has(mid)) {
            pending.delete(mid);
            reject(new Error('CDP 超时: ' + method));
          }
        }, 20000);
      });
    },
    on(method, fn) {
      (handlers[method] = handlers[method] || []).push(fn);
    },
    close() {
      try {
        ws.close();
      } catch (e) {}
    },
  };
}

async function shoot(opt) {
  const url = opt.url;
  const out = path.resolve(opt.out);
  const width = opt.width || 1366;
  const height = opt.height || 900;
  const timeout = opt.timeout || 15000;
  const waitExpr = opt.wait || '';
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'shot-'));
  const dbgPort = 9500 + Math.floor(Math.random() * 400);

  const child = spawn(
    findBrowser(),
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--remote-debugging-port=' + dbgPort,
      '--user-data-dir=' + profile,
      '--window-size=' + width + ',' + height,
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true }
  );

  let browser = null;
  let page = null;
  try {
    // 等调试端口起来
    let ver = null;
    for (let i = 0; i < 60 && !ver; i++) {
      await sleep(150);
      try {
        ver = await getJson('http://127.0.0.1:' + dbgPort + '/json/version');
      } catch (e) {}
    }
    if (!ver) throw new Error('浏览器调试端口没起来');

    browser = cdp(ver.webSocketDebuggerUrl);
    await browser.ready;
    const tgt = await browser.send('Target.createTarget', { url: 'about:blank' });
    const list = await getJson('http://127.0.0.1:' + dbgPort + '/json/list');
    const target = (list || []).find((t) => t.id === tgt.targetId);
    if (!target) throw new Error('找不到新建的标签页');

    page = cdp(target.webSocketDebuggerUrl);
    await page.ready;
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    let loaded = false;
    page.on('Page.loadEventFired', () => {
      loaded = true;
    });
    await page.send('Page.navigate', { url });

    // 等 load（最多 8s，页面有长连接时 load 也可能很快触发）
    const t0 = Date.now();
    while (!loaded && Date.now() - t0 < 8000) await sleep(100);

    // 等页面自己说渲染好了
    if (waitExpr) {
      const t1 = Date.now();
      let ok = false;
      while (Date.now() - t1 < timeout) {
        const r = await page.send('Runtime.evaluate', {
          expression: '!!(' + waitExpr + ')',
          returnByValue: true,
        });
        if (r && r.result && r.result.value === true) {
          ok = true;
          break;
        }
        await sleep(150);
      }
      if (!ok) throw new Error('等待条件超时: ' + waitExpr);
      await sleep(400); // 留给动画/重排
    }

    let clip;
    if (opt.clipSel) {
      // 只拍某个元素，并放大，方便看清小字
      const r = await page.send('Runtime.evaluate', {
        expression:
          '(function(){var e=document.querySelector(' +
          JSON.stringify(opt.clipSel) +
          ');if(!e)return null;var b=e.getBoundingClientRect();' +
          'return {x:b.x,y:b.y,w:b.width,h:b.height};})()',
        returnByValue: true,
      });
      const b = r && r.result && r.result.value;
      if (!b) throw new Error('找不到元素: ' + opt.clipSel);
      const pad = opt.pad == null ? 8 : opt.pad;
      const scale = opt.scale || 2;
      clip = {
        x: Math.max(0, b.x - pad),
        y: Math.max(0, b.y - pad),
        width: b.w + pad * 2,
        height: b.h + pad * 2,
        scale,
      };
    } else if (opt.full) {
      const m = await page.send('Page.getLayoutMetrics');
      const h = Math.ceil((m.cssContentSize || m.contentSize).height);
      clip = { x: 0, y: 0, width, height: h, scale: 1 };
    }
    const shot = await page.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      clip,
      captureBeyondViewport: !!opt.full,
    });
    fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
    return { out, bytes: fs.statSync(out).size };
  } finally {
    if (page) page.close();
    if (browser) browser.close();
    try {
      child.kill();
    } catch (e) {}
    if (!opt.keep) {
      setTimeout(() => {
        try {
          fs.rmSync(profile, { recursive: true, force: true });
        } catch (e) {}
      }, 800);
    }
  }
}

// ---------------------------------------------------------------- CLI
if (require.main === module) {
  const argv = process.argv.slice(2);
  const arg = (name, dflt) => {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  const flag = (name) => argv.indexOf('--' + name) >= 0;
  const size = String(arg('size', '1366x900')).split('x');

  const url = arg('url', '');
  const out = arg('out', '');
  if (!url || !out) {
    console.error('用法: node tools/lib/shot.js --url <url> --out <png> [--wait "<js>"] [--size 1366x900] [--full]');
    process.exit(2);
  }
  shoot({
    url,
    out,
    wait: arg('wait', ''),
    width: Number(size[0]) || 1366,
    height: Number(size[1]) || 900,
    full: flag('full'),
    clipSel: arg('clip', ''),
    scale: Number(arg('scale', 2)) || 2,
    timeout: Number(arg('timeout', 15000)),
  })
    .then((r) => {
      console.log('✓ ' + r.out + '  ' + Math.round(r.bytes / 1024) + ' KB');
      process.exit(0);
    })
    .catch((e) => {
      console.error('✗ 截图失败：' + e.message);
      process.exit(1);
    });
}

module.exports = { shoot };
