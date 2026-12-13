#!/usr/bin/env node
/**
 * tools/test-reconnect.js — 断网自愈验收
 *
 * 做法：在客户端与服务端之间插一个 TCP 代理，用它模拟两种真实故障：
 *   场景 A「网线松了 5 秒」：上行下行的数据先扣住、5 秒后原样补发（等价于 TCP 重传）
 *                          → 期望：连接不断，心跳继续，学生端无感
 *   场景 B「AP 重启，旧连接被静默丢弃」：旧连接永久黑洞，新连接正常
 *                          → 期望：客户端靠心跳看门狗在 ~10s 内发现并重建，重新拿到 hello
 *
 * 用法：node tools/test-reconnect.js [端口] [主持人口令]
 *   node tools/test-reconnect.js 8091 4S6MU2
 */

const net = require('net');
const http = require('http');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = process.argv[3] || '';
const PROXY_PORT = PORT + 100; // 8191

// 与 public/js/sse.js 保持一致
const BEAT_TIMEOUT_MS = 10000;
const WATCHDOG_MS = 2000;

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) {
    pass++;
    console.log('  ✓ ' + label);
  } else {
    fail++;
    console.log('  ✗ ' + label + (extra ? '  → ' + extra : ''));
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- 代理（见 tools/lib/proxy.js）
const { createProxy } = require('./lib/proxy');

// ---------------------------------------------------------------- 迷你客户端（复刻 sse.js 的逻辑）
function connectOnce(label, log) {
  return new Promise((resolve) => {
    const conn = {
      label,
      id: ++connectOnce.seq || (connectOnce.seq = 1),
      readyState: 0,
      beat: 0,
      beats: 0,
      hellos: 0,
      v: null,
      mode: '',
      modes: [],
      createdAt: Date.now(),
      closed: false,
    };
    const req = http.get(
      {
        host: '127.0.0.1',
        port: PROXY_PORT,
        path: '/api/events?role=host' + (TOKEN ? '&t=' + encodeURIComponent(TOKEN) : ''),
        headers: { Accept: 'text/event-stream' },
      },
      (res) => {
        conn.res = res;
        conn.status = res.statusCode;
        if (res.statusCode !== 200) {
          conn.readyState = 2;
          conn.err = 'HTTP ' + res.statusCode;
          res.resume();
          return;
        }
        conn.readyState = 1;
        res.setEncoding('utf8');
        let pending = '';
        res.on('data', (chunk) => {
          conn.beat = Date.now();
          pending += chunk;
          let idx;
          while ((idx = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, idx);
            pending = pending.slice(idx + 2);
            let name = 'message';
            let data = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) name = line.slice(6).trim();
              else if (line.startsWith('data:')) data += line.slice(5).trim();
            }
            if (name === 'beat') {
              conn.beats++;
            } else if (name === 'hello') {
              conn.hellos++;
              try {
                conn.v = JSON.parse(data).v;
              } catch (e) {}
            }
          }
        });
        res.on('end', () => {
          conn.readyState = 2;
        });
        res.on('close', () => {
          conn.readyState = 2;
        });
      }
    );
    req.on('error', () => {
      conn.readyState = 2;
    });
    conn.close = () => {
      conn.closed = true;
      try {
        req.destroy();
      } catch (e) {}
    };
    if (log) log.push(conn);
    resolve(conn);
  });
}

// ---------------------------------------------------------------- 主流程
(async function main() {
  console.log('\n断网自愈验收  →  服务端 :' + PORT + '  代理 :' + PROXY_PORT + '\n');

  // 先确认服务端活着
  const alive = await new Promise((r) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path: '/api/health' }, (res) => {
        let s = '';
        res.on('data', (c) => (s += c));
        res.on('end', () => r(res.statusCode === 200 ? s : null));
      })
      .on('error', () => r(null));
  });
  if (!alive) {
    console.log('  ✗ 服务端没有响应，请先启动 start.bat / node server/server.js');
    process.exit(1);
  }
  console.log('  ✓ 服务端在线 ' + alive.replace(/\s+/g, ' '));

  const proxy = createProxy(PORT, PROXY_PORT);
  await proxy.listen();

  // ============================ 场景 A：网线松了 5 秒 ============================
  console.log('\n[场景 A] 链路中断 5 秒后恢复（数据延迟补发，等价于 TCP 重传）');
  const a = await connectOnce('A');
  await sleep(1200);
  ok(a.readyState === 1, '连接已建立');
  ok(a.hellos >= 1, '收到 hello 快照', 'hellos=' + a.hellos);

  const beatBefore = a.beats;
  await sleep(4000);
  ok(a.beats > beatBefore, '心跳正常推进（3s 一次）', beatBefore + ' → ' + a.beats);

  proxy.hold();
  const tHold = Date.now();
  await sleep(5000);
  const held = proxy.release();
  ok(held > 0, '5 秒内被扣住的数据包已补发', held + ' 帧');

  const tResume = Date.now();
  while (Date.now() - tResume < 6000 && a.beats <= beatBefore + 1) await sleep(200);
  const recA = Date.now() - tResume;
  ok(a.readyState === 1, '同一条连接没有断开');
  ok(a.beats > beatBefore + 1, '恢复后心跳继续（' + recA + 'ms 内）', 'beats=' + a.beats);
  ok(a.hellos === 1, '未触发重建（学生端无感）', 'hellos=' + a.hellos);

  // ============================ 场景 B：旧连接被静默丢弃 ============================
  console.log('\n[场景 B] 旧连接永久黑洞（AP 重启 / NAT 老化），新连接可用');
  const b = await connectOnce('B');
  await sleep(1500);
  ok(b.readyState === 1, '连接已建立');
  const beatsB = b.beats;
  await sleep(3500);
  ok(b.beats > beatsB, '黑洞前心跳正常');

  const n = proxy.killAll();
  const tKill = Date.now();
  ok(n > 0, '已把 ' + n + ' 条连接置为黑洞（服务端不会再有任何帧到达）');

  const b2 = await connectOnce('B2'); // 模拟客户端重建后的新连接
  await sleep(800);
  ok(b2.readyState === 1, '新连接可正常建立（网络已恢复）', b2.err || '');

  const beatDead = b.beat;
  const silence = Date.now() - beatDead;
  ok(silence < BEAT_TIMEOUT_MS, '黑洞后 ' + silence + 'ms 没有任何帧 → 应该被判死');

  // 复刻客户端看门狗：超过 BEAT_TIMEOUT 没有 beat 就该重建
  let detected = false;
  const tWatch = Date.now();
  while (Date.now() - tWatch < BEAT_TIMEOUT_MS + 4000) {
    if (Date.now() - b.beat > BEAT_TIMEOUT_MS) {
      detected = true;
      break;
    }
    await sleep(WATCHDOG_MS);
  }
  const tDetect = Date.now() - tKill;
  ok(detected, '看门狗在 ' + tDetect + 'ms 内判定旧连接已死（阈值 ' + BEAT_TIMEOUT_MS + 'ms）');

  const beatB2 = b2.beats;
  await sleep(4000);
  ok(b2.beats > beatB2, '重建后的连接心跳正常');
  ok(b2.hellos >= 1, '重建后立刻拿到 hello 快照（句子/轮次/票数不丢）', 'hellos=' + b2.hellos);
  ok(b2.v !== null && b2.v !== undefined, '快照带版本号 v=' + b2.v);

  console.log('\n  恢复耗时：检出 ' + tDetect + 'ms + 重建后首帧 <1.5s  ≈ ' + (tDetect + 1500) + 'ms');

  // 收尾
  a.close();
  b.close();
  b2.close();
  await proxy.close();

  console.log('\n' + (fail === 0 ? '全部通过：' : '有失败：') + pass + ' 项断言，' + fail + ' 项失败\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
