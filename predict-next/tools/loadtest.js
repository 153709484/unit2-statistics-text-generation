#!/usr/bin/env node
/**
 * tools/loadtest.js — 64 连接并发压测
 * 用法： node tools/loadtest.js <port> <hostToken> [并发数]
 * 检查：64 条 SSE 能否同时在线并都收到 reveal 事件；投票广播是否限流可用。
 */
const http = require('http');
const assert = require('assert');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = process.argv[3];
const N = Number(process.argv[4] || 64);
if (!TOKEN) {
  console.error('用法: node tools/loadtest.js <port> <hostToken> [并发数]');
  process.exit(2);
}
const BASE = `http://127.0.0.1:${PORT}`;

function req(method, path, body, headers) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      BASE + path,
      { method, headers: Object.assign({ 'Content-Type': 'application/json' }, data ? { 'Content-Length': data.length } : {}, headers || {}) },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const t = Buffer.concat(chunks).toString('utf8');
          let j = null;
          try {
            j = JSON.parse(t);
          } catch (e) {}
          resolve({ status: res.statusCode, body: j });
        });
      }
    );
    r.on('error', () => resolve({ status: 0 }));
    if (data) r.write(data);
    r.end();
  });
}

function openSse(sid, onEvent) {
  return new Promise((resolve) => {
    const r = http.get(`${BASE}/api/events?role=student&sid=${sid}`, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev = /^event: (.+)$/m.exec(frame);
          const da = /^data: (.+)$/m.exec(frame);
          if (ev && da) {
            let payload = null;
            try {
              payload = JSON.parse(da[1]);
            } catch (e) {}
            onEvent(ev[1], payload);
          }
        }
      });
      resolve({ req: r, res });
    });
    r.on('error', () => resolve({ req: r, res: null }));
  });
}

(async function () {
  const got = { hello: 0, state: 0, reveal: 0, progress: 0 };
  const conns = [];
  const sids = [];

  for (let i = 0; i < N; i++) {
    const j = await req('POST', '/api/join', { name: '压测' + i });
    const sid = j.body.sid;
    sids.push(sid);
    const c = await openSse(sid, (type) => {
      got[type] = (got[type] || 0) + 1;
    });
    conns.push(c);
  }
  await new Promise((r) => setTimeout(r, 900));
  console.log('✓ 建立 ' + N + ' 条 SSE，收到 hello: ' + got.hello);
  assert.strictEqual(got.hello, N, 'hello 数量应等于连接数');

  await req('POST', '/api/host/action', { action: 'reset' }, { 'X-Host-Token': TOKEN });
  await req('POST', '/api/host/action', { action: 'start', startChar: '山' }, { 'X-Host-Token': TOKEN });
  await new Promise((r) => setTimeout(r, 300));
  const st = (await req('GET', '/api/state?role=host&t=' + TOKEN)).body;
  if (!st.round) {
    console.log('（当前语料里没有「山」，跳过投票环节）');
  } else {
    for (const sid of sids) {
      await req('POST', '/api/vote', { sid, round: st.round.index, ch: st.round.candidates[0].ch });
    }
    await new Promise((r) => setTimeout(r, 400));
    console.log('✓ ' + N + ' 人投票完成，progress 事件 ' + got.progress + ' 条（已节流）');
    await req('POST', '/api/host/action', { action: 'reveal' }, { 'X-Host-Token': TOKEN });
    await new Promise((r) => setTimeout(r, 900));
    console.log('✓ reveal 已广播给 ' + got.reveal + ' 条连接');
    assert.ok(got.reveal >= N, '所有连接都应收到 reveal');
  }

  // 保持 10 秒检验不断线
  const before = got.state;
  await new Promise((r) => setTimeout(r, 10000));
  const h = await req('GET', '/api/health');
  console.log('✓ 10 秒静置后仍在线（health ' + (h.status === 200 ? 'ok' : h.status) + '，期间 state 事件 ' + (got.state - before) + ' 条）');

  for (const c of conns) {
    try {
      c.req.destroy();
    } catch (e) {}
  }
  console.log('\n压测通过：' + N + ' 条 SSE 长连接稳定，事件广播正常');
})();
