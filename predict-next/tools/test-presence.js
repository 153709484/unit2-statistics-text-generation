#!/usr/bin/env node
/**
 * tools/test-presence.js — 在线人数 / 投票人数 真实性验收
 *
 * 老逻辑：学生一 join 就 online=true，只有人主动 leave 才置 false，而 leave 从没被调用过，
 * 结果"在线人数"= 曾经进来过的总人数（关了页面、换教室、刷新残留都算在内）。
 * 新逻辑：在线 = 该学生的 SSE 长连接还在（刷新有 8 秒宽限），轮询兜底的靠 90 秒静默兜底。
 *
 * 用法：node tools/test-presence.js [端口] [主持人口令]
 * 注意：开头会清空学生名单，请在专用测试实例上跑。
 */

const http = require('http');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = String(process.argv[3] || '');
const BASE = 'http://127.0.0.1:' + PORT;

if (!TOKEN) {
  console.error('用法: node tools/test-presence.js <port> <hostToken>');
  process.exit(2);
}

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

function call(method, path, body, token) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(data);
    }
    if (token) headers['X-Host-Token'] = TOKEN;
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method, headers }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => {
        let d = null;
        try {
          d = JSON.parse(s);
        } catch (e) {}
        resolve({ status: res.statusCode, data: d });
      });
    });
    req.on('error', () => resolve({ status: 0, data: null }));
    if (data) req.write(data);
    req.end();
  });
}

const state = () => call('GET', '/api/state?role=host', null, true).then((r) => (r.data || {}));
const counts = () => state().then((s) => s.counts || {});

/** 建一条真实 SSE，返回 { close } */
function openSSE(sid) {
  let req = null;
  const p = new Promise((resolve) => {
    req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/events?role=student&sid=' + encodeURIComponent(sid) }, (res) => {
      res.setEncoding('utf8');
      let got = false;
      res.on('data', (c) => {
        if (!got && c.indexOf('event:') >= 0) {
          got = true;
          resolve({ close: () => req.destroy(), status: 200 });
        }
      });
      res.on('end', () => {});
    });
    req.on('error', () => {});
    setTimeout(() => resolve({ close: () => req.destroy(), status: 0 }), 1500);
  });
  return p;
}

(async function main() {
  console.log('\n在线/投票人数真实性  →  ' + BASE + '\n');

  const h = await call('GET', '/api/health');
  if (h.status !== 200) {
    console.log('  ✗ 服务端没有响应，请先启动 start.bat / node server/server.js');
    process.exit(1);
  }

  // 干净的名单
  await call('POST', '/api/host/action', { action: 'reset' }, true);
  await call('POST', '/api/host/reset-students', {}, true);
  let c = await counts();
  ok(c.joined === 0 && c.online === 0, '清空后：进入 0 人 / 在线 0 人', JSON.stringify(c));

  // 三个学生进来
  const sids = [];
  for (let i = 1; i <= 3; i++) {
    const r = await call('POST', '/api/join', { name: '测试' + i });
    sids.push(r.data.sid);
  }
  c = await counts();
  ok(c.joined === 3, '3 人进入 → 进入过 3 人', 'joined=' + c.joined);
  ok(c.online === 3, '刚进来 3 人都算在线', 'online=' + c.online);

  // A、B 建长连接
  const a = await openSSE(sids[0]);
  const b = await openSSE(sids[1]);
  ok(a.status === 200 && b.status === 200, 'A、B 建立 SSE 长连接');

  // 开一轮，A 投一票
  const s = await state();
  const startChar = (s.corpus && s.corpus.starts && s.corpus.starts[0]) || '人';
  const st = await call('POST', '/api/host/action', { action: 'start', startChar }, true);
  ok(st.status === 200 && st.data.snapshot.phase === 'voting', '开始一轮（voting）', 'phase=' + (st.data && st.data.snapshot && st.data.snapshot.phase));
  const cand = st.data.snapshot.round.candidates[0].ch;

  await call('POST', '/api/vote', { sid: sids[0], round: st.data.snapshot.round.index, ch: cand });
  await sleep(300);
  c = await counts();
  ok(c.voted === 1, 'A 投完 → 已投 1 人', 'voted=' + c.voted);
  ok(c.online === 3, '投票不会改变在线数', 'online=' + c.online);

  // A 关掉页面（断开 SSE）→ 8 秒宽限后下线，票要保留
  a.close();
  await sleep(9500);
  c = await counts();
  ok(c.online === 2, 'A 关页面 → 在线掉到 2', 'online=' + c.online);
  ok(c.voted === 1, 'A 掉线但他的票还在（已投 1）', 'voted=' + c.voted);
  ok(c.joined === 3, '进入过的人数不减少（3）', 'joined=' + c.joined);

  // A 重新打开（刷新）→ 立刻回到在线
  const a2 = await openSSE(sids[0]);
  await sleep(500);
  c = await counts();
  ok(c.online === 3, 'A 刷新回来 → 在线恢复 3', 'online=' + c.online);

  // B 也关掉
  b.close();
  await sleep(9500);
  c = await counts();
  ok(c.online === 2, 'B 也关掉 → 在线 2', 'online=' + c.online);

  // 剩余在线的 C 投一票，票数应为 2
  await call('POST', '/api/vote', { sid: sids[2], round: st.data.snapshot.round.index, ch: cand });
  await sleep(300);
  c = await counts();
  ok(c.voted === 2, 'C 再投 → 已投 2 人（A 的票不因掉线消失）', 'voted=' + c.voted);
  ok(c.online === 2, '在线 2（A、C）', 'online=' + c.online);

  // 进入下一轮：已投应归零，名单里也不该再挂着上一轮投的字
  await call('POST', '/api/host/action', { action: 'lock' }, true);
  await call('POST', '/api/host/action', { action: 'reveal' }, true);
  const nx = await call('POST', '/api/host/action', { action: 'next' }, true);
  ok(nx.status === 200, '推进到下一轮', 'phase=' + (nx.data && nx.data.snapshot && nx.data.snapshot.phase));
  c = await counts();
  ok(c.voted === 0, '新一轮已投归零', 'voted=' + c.voted);
  const s2 = await state();
  const stale = (s2.students || []).filter((x) => x.vote);
  ok(stale.length === 0, '新一轮名单里没有残留的上一轮投票', '残留 ' + stale.length + ' 人');

  // 收尾
  a2.close();
  await call('POST', '/api/host/action', { action: 'reset' }, true);
  await call('POST', '/api/host/reset-students', {}, true);
  c = await counts();
  ok(c.joined === 0, '收尾已清空名单', JSON.stringify(c));

  console.log('\n' + (fail === 0 ? '全部通过：' : '有失败：') + pass + ' 项断言，' + fail + ' 项失败\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
