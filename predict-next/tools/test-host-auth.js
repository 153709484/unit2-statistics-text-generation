#!/usr/bin/env node
/**
 * tools/test-host-auth.js — 主持人口令注入回归测试
 *
 * 背景：曾经因为 public/js/sse.js 的 post/get 不带口令，导致主持端 5 个写接口全部 401，
 * 而 e2e 用 curl 带请求头直调接口，完全测不出来。这个脚本专门堵这个盲区：
 * 用 Node vm 加载**真实的** public/js/sse.js，把 fetch 换成"先记账再转发"的垫片，
 * 于是既能验证行为（200/401），又能验证"请求头里到底有没有口令"。
 *
 * 用法：node tools/test-host-auth.js [端口] [主持人口令]
 *   node tools/test-host-auth.js 8091 KVQGMM
 *
 * 注意：会在该实例上执行一次 reset（清空当前轮次）并在结尾还原 config / 语料，
 *       所以请在专用测试实例上跑，别对着正在上课的实例跑。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = String(process.argv[3] || '');
const BASE = 'http://127.0.0.1:' + PORT;
const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public/js/sse.js'), 'utf8');

if (!TOKEN) {
  console.error('用法: node tools/test-host-auth.js <port> <hostToken>');
  console.error('口令在服务启动横幅「主持端（本机）: http://127.0.0.1:PORT/host?t=XXXXXX」里');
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

/** 直接走 node http，用来验证"绕过前端垫片"的真实响应 */
function raw(method, p, headers) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: headers || {} }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s }));
    });
    req.on('error', () => resolve({ status: 0, headers: {}, body: '' }));
    req.end();
  });
}

/** 最小 DOM 垫片 + 记账式 fetch；sse.js 原样跑在里面 */
function mkSandbox() {
  const rec = [];
  const win = {};
  let stub = null;
  const shimFetch = (p, init) => {
    rec.push({ path: p, method: (init && init.method) || 'GET', headers: (init && init.headers) || {} });
    if (stub) return stub(p, init);
    return fetch(BASE + p, init);
  };
  const noop = { className: '', textContent: '', style: {}, remove() {}, appendChild() {}, classList: { add() {}, remove() {} } };
  const doc = {
    hidden: false,
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => Object.assign({}, noop),
    body: { appendChild() {} },
  };
  const sb = { window: win, document: doc, fetch: shimFetch, setTimeout, clearTimeout, setInterval, clearInterval, console };
  vm.createContext(sb);
  vm.runInContext(SRC, sb, { filename: 'public/js/sse.js' });
  return {
    NCV: win.NCV,
    rec,
    setStub: (f) => {
      stub = f;
    },
  };
}

const hget = (h, name) => {
  const k = Object.keys(h || {}).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? h[k] : undefined;
};
const hostCalls = (rec) => rec.filter((x) => x.path.indexOf('/api/host/') === 0);

(async function main() {
  console.log('\n主持人口令注入回归  →  ' + BASE + '\n');

  const h = await raw('GET', '/api/health');
  if (h.status !== 200) {
    console.log('  ✗ 服务端没有响应，请先启动 start.bat / node server/server.js');
    process.exit(1);
  }
  console.log('  · 服务端在线 ' + h.body.replace(/\s+/g, ' '));

  // 记住原始状态，结尾要还原
  const s0 = await raw('GET', '/api/state?role=host', { 'X-Host-Token': TOKEN });
  if (s0.status !== 200) {
    console.log('  ✗ 口令不对（/api/state 返回 ' + s0.status + '），请用控制台横幅里的最新口令');
    process.exit(1);
  }
  const snap0 = JSON.parse(s0.body);
  const cfg0 = snap0.config;
  const corpus0 = snap0.corpus.id;
  console.log('  · 原始状态 phase=' + snap0.phase + ' corpus=' + corpus0 + ' maxLen=' + cfg0.maxLen + '\n');

  // ==================== A. 加载 ====================
  const box = mkSandbox();
  const NCV = box.NCV;
  ok(!!NCV && typeof NCV.post === 'function' && typeof NCV.get === 'function', 'sse.js 加载后 NCV.post / NCV.get 可用');
  ok(typeof NCV.setToken === 'function' && typeof NCV.getToken === 'function', '提供 setToken / getToken');

  let authHits = 0;
  NCV.onAuthFail = () => {
    authHits++;
  };

  // ==================== B. 没口令：必须全被拒 ====================
  console.log('\n[没带口令] 主持端写接口应全部 401');
  const r3 = await NCV.post('/api/host/action', { action: 'reset' });
  ok(r3.status === 401, 'POST /api/host/action → 401', 'status=' + r3.status);
  ok(r3.data && r3.data.error === 'BAD_TOKEN', '错误体是 {error:BAD_TOKEN}', JSON.stringify(r3.data));

  const r4 = await NCV.post('/api/host/config', { maxLen: 10 });
  ok(r4.status === 401, 'POST /api/host/config → 401');
  const r5 = await NCV.post('/api/host/corpus/select', { id: corpus0 });
  ok(r5.status === 401, 'POST /api/host/corpus/select → 401');
  const r6 = await NCV.post('/api/host/corpus', { name: 'x', text: '一二三四五六七八九十一二三四五六七八九十一二三' });
  ok(r6.status === 401, 'POST /api/host/corpus → 401');
  const r7 = await NCV.post('/api/host/firewall', {});
  ok(r7.status === 401, 'POST /api/host/firewall → 401（鉴权在 netsh 之前，不会真的改防火墙）');
  const r8 = await NCV.get('/api/state?role=host');
  ok(r8.status === 401, 'GET /api/state?role=host → 401');

  const ev = await raw('GET', '/api/events?role=host');
  ok(ev.status === 401, 'GET /api/events?role=host → 401');
  ok(/application\/json/.test(ev.headers['content-type'] || ''), 'SSE 的 401 也统一成 JSON', ev.headers['content-type']);

  ok(authHits === 1, '连续 6 次失败只通知一次（不刷屏）', 'onAuthFail 触发 ' + authHits + ' 次');

  // ==================== C. 带口令：必须全通 ====================
  console.log('\n[带上口令] 同一份 sse.js 应全部通过');
  box.rec.length = 0;
  NCV.setToken(TOKEN);
  ok(NCV.getToken() === TOKEN, 'setToken 生效', 'token=' + NCV.getToken());

  const c1 = await NCV.get('/api/state?role=host');
  ok(c1.status === 200 && c1.data && c1.data.phase, '探活 GET /api/state?role=host → 200', 'phase=' + (c1.data && c1.data.phase));

  const c2 = await NCV.post('/api/host/action', { action: 'reset' });
  ok(c2.status === 200 && c2.data && c2.data.snapshot, 'POST /api/host/action(reset) → 200', 'phase=' + (c2.data && c2.data.snapshot && c2.data.snapshot.phase));

  const c3 = await NCV.post('/api/host/config', { maxLen: 9 });
  ok(c3.status === 200 && c3.data && c3.data.config && c3.data.config.maxLen === 9, 'POST /api/host/config → 200，且返回服务器值', 'maxLen=' + (c3.data && c3.data.config && c3.data.config.maxLen));

  const c4 = await NCV.post('/api/host/config', { maxLen: 99 });
  ok(c4.status === 200 && c4.data.config.maxLen === 30, '服务器范围钳制生效（99 → 30）', 'maxLen=' + c4.data.config.maxLen);

  const c5 = await NCV.post('/api/host/config', { maxLen: cfg0.maxLen });
  ok(c5.status === 200 && c5.data.config.maxLen === cfg0.maxLen, '已把 maxLen 还原为 ' + cfg0.maxLen);

  const c6 = await NCV.post('/api/host/corpus/select', { id: corpus0 });
  ok(c6.status === 200, 'POST /api/host/corpus/select → 200');

  // 上传只走失败路径：19 个汉字触发 TOO_SHORT，既证明鉴权已过，又不会写 data/uploads 污染语料列表
  const short = '一二三四五六七八九十一二三四五六七八九';
  const c7 = await NCV.post('/api/host/corpus', { name: 'auth-test', text: short });
  ok(c7.status === 400 && c7.data && c7.data.error === 'TOO_SHORT', '上传鉴权已过（400 TOO_SHORT，且未落盘）', 'status=' + c7.status);
  ok(fs.readdirSync(path.join(ROOT, 'data/uploads')).filter((f) => f.indexOf('auth-test') >= 0).length === 0, 'data/uploads 里没有留下测试文件');

  const hc = hostCalls(box.rec);
  ok(hc.length >= 6, '本次共记录 ' + hc.length + ' 次 /api/host/* 请求');
  ok(
    hc.every((x) => hget(x.headers, 'x-host-token') === TOKEN),
    '每个 /api/host/* 请求头都带了 X-Host-Token',
    hc.map((x) => x.path).join(' ')
  );
  ok(
    box.rec.every((x) => x.path.indexOf('t=') < 0),
    '所有请求都没有把口令拼进 URL（只走请求头）'
  );

  const c8 = await NCV.get('/api/net');
  ok(c8.status === 200, 'GET /api/net 带头也无副作用 → 200');

  // ==================== D. 防火墙 / 导出（不真的动系统） ====================
  console.log('\n[不会误伤系统] 防火墙只验请求头，导出走真接口');
  box.rec.length = 0;
  box.setStub(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ ok: true, msg: 'DRY_RUN' }),
    })
  );
  const d1 = await NCV.post('/api/host/firewall', {});
  ok(d1.data && d1.data.msg === 'DRY_RUN', '防火墙调用被桩替换（未真的跑 netsh）');
  ok(hget(box.rec[0].headers, 'x-host-token') === TOKEN, '即便是桩，请求也已带口令');
  box.setStub(null);

  const d2 = await NCV.get('/api/export.csv');
  ok(d2.status === 200, 'GET /api/export.csv（带头）→ 200', 'status=' + d2.status);

  // ==================== E. 学生端绝不能带口令 ====================
  console.log('\n[学生端] 不得携带主持人口令');
  const stu = mkSandbox();
  let stuAuth = 0;
  stu.NCV.onAuthFail = () => {
    stuAuth++;
  };
  const e1 = await stu.NCV.get('/api/state?role=student');
  ok(e1.status === 200, '学生快照 GET /api/state?role=student → 200');
  ok(hget(stu.rec[0].headers, 'x-host-token') === undefined, '学生请求里没有 X-Host-Token 头');

  const e2 = await stu.NCV.post('/api/vote', { sid: 'auth-test-nobody', ch: '水' });
  ok(e2.status !== 401, '未加入者投票不会被当成口令问题', 'status=' + e2.status);
  ok(stuAuth === 0, '学生端不会触发口令失效提示', '触发 ' + stuAuth + ' 次');

  // ==================== F. 收尾 ====================
  console.log('\n[收尾] 清空口令后应重新被拒');
  NCV.setToken('');
  const f1 = await NCV.post('/api/host/action', { action: 'reset' });
  ok(f1.status === 401, 'setToken("") 后 → 401');

  const s1 = await raw('GET', '/api/state?role=host', { 'X-Host-Token': TOKEN });
  const snap1 = JSON.parse(s1.body);
  ok(snap1.corpus.id === corpus0, '语料已还原', snap1.corpus.id);
  ok(snap1.config.maxLen === cfg0.maxLen, '配置已还原', 'maxLen=' + snap1.config.maxLen);

  console.log('\n' + (fail === 0 ? '全部通过：' : '有失败：') + pass + ' 项断言，' + fail + ' 项失败\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
