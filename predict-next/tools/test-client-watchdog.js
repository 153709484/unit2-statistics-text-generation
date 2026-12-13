#!/usr/bin/env node
/**
 * tools/test-client-watchdog.js — 学生端自愈能力验收（直接跑真实的 public/js/sse.js）
 *
 * 前面的 test-reconnect.js 验证的是服务端心跳行为；这个脚本更狠：
 * 用 Node 的 vm 把 public/js/sse.js 原样加载进来（配一个最小 DOM 垫片 + 真 EventSource），
 * 然后拔掉链路，看这份"要发到学生机上的代码"能不能自己发现、自己重连。
 *
 * 用法：node --experimental-eventsource tools/test-client-watchdog.js [端口] [口令]
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { createProxy } = require('./lib/proxy');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = process.argv[3] || '';
const PROXY_PORT = PORT + 101;
const BEAT_TIMEOUT_MS = 10000; // 与 sse.js 一致

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public/js/sse.js'), 'utf8');

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label + (extra ? '  ' + extra : ''));
  } else {
    fail++;
    console.log('  ✗ ' + label + (extra ? '  → ' + extra : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function health() {
  return new Promise((r) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: '/api/health' }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => r(res.statusCode === 200 ? s : null));
      })
      .on('error', () => r(null));
  });
}

(async function main() {
  console.log('\n学生端自愈验收（真实 sse.js）  →  服务端 :' + PORT + '  代理 :' + PROXY_PORT + '\n');
  if (!(await health())) {
    console.log('  ✗ 服务端没有响应，请先启动 start.bat / node server/server.js');
    process.exit(1);
  }
  if (typeof EventSource !== 'function') {
    console.log('  ✗ 需要 Node 22+ 的实验性 EventSource：加 --experimental-eventsource 再跑');
    process.exit(2);
  }

  const proxy = createProxy(PORT, PROXY_PORT);
  await proxy.listen();
  const BASE = 'http://127.0.0.1:' + PROXY_PORT;

  // ---------- 最小 DOM 垫片：只提供 sse.js 真正用到的那几个 API ----------
  const RealES = EventSource;
  const ESWrap = class extends RealES {
    constructor(u) {
      super(BASE + u);
    }
  };
  const noopEl = { style: {}, remove() {}, appendChild() {}, classList: { add() {}, remove() {} } };
  const doc = {
    hidden: false,
    querySelector: () => null,
    createElement: () => ({ ...noopEl, textContent: '' }),
    body: { appendChild() {} },
  };
  const win = { EventSource: ESWrap };
  const sandbox = {
    window: win,
    document: doc,
    EventSource: ESWrap,
    fetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'public/js/sse.js' });

  ok(!!(win.NCV && win.NCV.connect), 'sse.js 加载完成，NCV.connect 可用');

  // ---------- 观察器 ----------
  const modes = [];
  let states = 0;
  let lastV = null;
  const t0 = Date.now();
  const conn = win.NCV.connect({
    role: 'host',
    token: TOKEN,
    onState: (s) => {
      states++;
      lastV = s && s.v;
    },
    onMode: (m) => modes.push({ m, t: Date.now() - t0 }),
  });

  // 1. 正常连接
  await sleep(2500);
  ok(conn.mode === 'sse', '初始走长连接 SSE', 'mode=' + conn.mode);
  ok(states >= 1, '收到首个快照', 'states=' + states + ' v=' + lastV);
  ok(modes.filter((x) => x.m === 'offline').length === 0, '连接正常时不会误判离线');

  // 2. 心跳期间保持安静
  const modesBefore = modes.length;
  await sleep(6000);
  ok(modes.length === modesBefore, '6 秒内（跨 2 个心跳周期）没有误报离线', 'modes=' + modes.map((x) => x.m).join('>'));
  ok(modes.filter((x) => x.m === 'offline').length === 0, '心跳正常，看门狗不误杀');

  // 3. 拔线：旧连接黑洞（新连接可用）
  const n = proxy.killAll();
  const tKill = Date.now();
  ok(n > 0, '已切断 ' + n + ' 条连接（模拟 AP 重启 / 网线被静默丢包）');

  while (Date.now() - tKill < BEAT_TIMEOUT_MS + 6000 && modes.filter((x) => x.m === 'offline').length === 0) {
    await sleep(300);
  }
  const off = modes.find((x) => x.m === 'offline');
  const tDetect = off ? off.t - 0 : 0;
  ok(!!off, '看门狗发现断线', off ? '在 ' + (Date.now() - tKill) + 'ms 后切到 offline' : '超时未发现');
  ok(off && Date.now() - tKill <= BEAT_TIMEOUT_MS + 4000, '发现耗时在阈值附近（' + BEAT_TIMEOUT_MS + 'ms + 看门狗节拍）');

  // 4. 自动重连
  const statesAtOffline = states;
  const tOff = Date.now();
  while (Date.now() - tOff < 8000 && conn.mode !== 'sse') await sleep(200);
  const tBack = Date.now() - tOff;
  ok(conn.mode === 'sse', '自动重连回到 SSE', '耗时 ' + tBack + 'ms');
  ok(states > statesAtOffline, '重连后重新拿到快照（句子/轮次/票数不丢）', 'states ' + statesAtOffline + ' → ' + states);

  // 5. 重连后稳定
  const modesAfter = modes.length;
  await sleep(6000);
  ok(modes.length === modesAfter, '重连后不再抖动', modes.slice(-3).map((x) => x.m).join('>'));
  ok(conn.mode === 'sse', '最终稳定在长连接');

  console.log(
    '\n  时间线：' +
      modes.map((x) => x.m + '@' + (x.t / 1000).toFixed(1) + 's').join('  →  ') +
      '\n  断线检出 ' + (off ? Math.round(off.t - (tKill - t0)) : -1) + 'ms，重连 ' + tBack + 'ms'
  );

  conn.close();
  await proxy.close();
  console.log('\n' + (fail === 0 ? '全部通过：' : '有失败：') + pass + ' 项断言，' + fail + ' 项失败\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
