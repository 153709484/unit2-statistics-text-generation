#!/usr/bin/env node
/**
 * tools/test-host-ui.js — 主持端 UI 层回归（无浏览器）
 *
 * 用 Node vm 加载真实的 public/js/sse.js + public/js/host.js，配一个最小 DOM 垫片，
 * 验证"点按钮真的会带口令发请求""口令失效会弹遮罩并锁住空格键"这两件事。
 * 这两条正是 401 事故里没人测到的部分（e2e 只直调接口，界面从没被点过）。
 *
 * 用法：node tools/test-host-ui.js [端口] [主持人口令]
 *
 * 注意：会执行一次 start（把实例推进到 voting）与一次 reset，请在专用测试实例上跑。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = String(process.argv[3] || '');
const BASE = 'http://127.0.0.1:' + PORT;
const ROOT = path.join(__dirname, '..');
const SSE_SRC = fs.readFileSync(path.join(ROOT, 'public/js/sse.js'), 'utf8');
const HOST_SRC = fs.readFileSync(path.join(ROOT, 'public/js/host.js'), 'utf8');

if (!TOKEN) {
  console.error('用法: node tools/test-host-ui.js <port> <hostToken>');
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

function raw(method, p) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: { 'X-Host-Token': TOKEN } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.end();
  });
}

// ---------------------------------------------------------------- 最小 DOM
function makeDom() {
  const els = {};
  const created = [];
  const replaces = [];
  const listeners = {};

  function makeEl(id) {
    const cl = new Set();
    const el = {
      id: id || '',
      value: '',
      textContent: '',
      innerHTML: '',
      className: '',
      src: '',
      checked: false,
      disabled: false,
      dataset: {},
      style: {},
      onclick: null,
      onchange: null,
      classList: {
        add: (c) => cl.add(c),
        remove: (c) => cl.delete(c),
        contains: (c) => cl.has(c),
        // 真实 DOM 的 toggle 第二个参数是 force；早先这里只写了一个参数，
        // 导致 toggle('solo', false) 反而把类加上（host.js 就是用 force 的）
        toggle: (c, force) => {
          if (force === true) {
            cl.add(c);
            return true;
          }
          if (force === false) {
            cl.delete(c);
            return false;
          }
          if (cl.has(c)) {
            cl.delete(c);
            return false;
          }
          cl.add(c);
          return true;
        },
      },
      _cl: cl,
      querySelectorAll: () => [],
      querySelector: () => null,
      appendChild: () => {},
      focus: () => {},
      addEventListener: () => {},
      remove: () => {},
    };
    return el;
  }

  const doc = {
    hidden: false,
    activeElement: null,
    getElementById: (id) => {
      if (!els[id]) els[id] = makeEl(id);
      return els[id];
    },
    querySelector: () => null,
    createElement: (tag) => {
      const el = makeEl('');
      el.tag = tag;
      // 遮罩里会 querySelector('#authInput') / ('#authOk')
      const input = makeEl('authInput');
      const btn = makeEl('authOk');
      el.querySelector = (sel) => (sel === '#authInput' ? input : sel === '#authOk' ? btn : null);
      el._input = input;
      el._btn = btn;
      created.push(el);
      return el;
    },
    addEventListener: (type, fn) => {
      (listeners[type] = listeners[type] || []).push(fn);
    },
    body: makeEl('body'),
    documentElement: makeEl('html'),
  };

  return { doc, els, created, replaces, listeners };
}

function makeSandbox(dom) {
  const rec = [];
  const win = {};
  const shimFetch = (p, init) => {
    rec.push({ path: p, method: (init && init.method) || 'GET', headers: (init && init.headers) || {} });
    return fetch(BASE + p, init);
  };
  // 不真的建 SSE 连接：给个立刻 open 的桩，避免测试脚本被动长连接
  const esPool = [];
  class FakeES {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this._h = {};
      esPool.push(this);
      setTimeout(() => this._fire('open', {}), 5);
    }
    addEventListener(t, fn) {
      (this._h[t] = this._h[t] || []).push(fn);
    }
    _fire(t, ev) {
      (this._h[t] || []).forEach((fn) => fn(ev));
    }
    close() {
      this.readyState = 2;
    }
  }
  const sb = {
    window: win,
    document: dom.doc,
    EventSource: FakeES,
    fetch: shimFetch,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    confirm: () => true,
    location: { search: '?t=' + TOKEN, replace: (u) => dom.replaces.push(u) },
    sessionStorage: {
      _d: {},
      getItem(k) {
        return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null;
      },
      setItem(k, v) {
        this._d[k] = String(v);
      },
      removeItem(k) {
        delete this._d[k];
      },
    },
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    FileReader: class {},
    URLSearchParams,
  };
  sb.window.EventSource = FakeES;
  sb.window.Board = class {
    constructor() {
      this.state = null;
    }
    render(s) {
      this.state = s;
    }
    showReveal() {}
  };
  vm.createContext(sb);
  vm.runInContext(SSE_SRC, sb, { filename: 'public/js/sse.js' });
  vm.runInContext(HOST_SRC, sb, { filename: 'public/js/host.js' });
  return {
    sb,
    rec,
    NCV: win.NCV,
    /** 手动把一条 SSE 事件塞给页面（等价于服务器推送） */
    fire: (type, body) => esPool.forEach((es) => es._fire(type, { data: body })),
  };
}

const hget = (h, name) => {
  const k = Object.keys(h || {}).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? h[k] : undefined;
};

function hostAction(body) {
  return fetch(BASE + '/api/host/action', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Host-Token': TOKEN },
    body: JSON.stringify(body),
  }).then((r) => r.status);
}

(async function main() {
  console.log('\n主持端 UI 回归（真实 host.js + sse.js）  →  ' + BASE + '\n');

  const h = await raw('GET', '/api/health');
  if (h.status !== 200) {
    console.log('  ✗ 服务端没有响应，请先启动 start.bat / node server/server.js');
    process.exit(1);
  }

  // ---------- 0. 前置：把实例退回 idle ----------
  // 本脚本只在结尾 reset，所以上一次跑到一半失败、或别的脚本（e2e/presence）把房间
  // 留在 locked/ended，都会让下面"点开始本轮应进入 voting"假失败。
  // reset 在任何阶段都安全，先无条件做一次，测试就与上一轮遗留状态无关了。
  const pre = await raw('GET', '/api/state?role=host');
  let prePhase = '';
  try {
    prePhase = JSON.parse(pre.body).phase;
  } catch (e) {}
  const preReset = await hostAction({ action: 'reset' });
  ok(preReset === 200, '前置 reset 成功（测试不依赖上一轮遗留状态）', '进入时 phase=' + prePhase);

  const dom = makeDom();
  let box = null;
  let throwErr = null;
  try {
    box = makeSandbox(dom);
  } catch (e) {
    throwErr = e;
  }
  ok(!throwErr, 'host.js 加载并初始化成功', throwErr ? String(throwErr && throwErr.message) : '');

  const $ = (id) => dom.doc.getElementById(id);
  await sleep(200);

  // 真 SSE 在被测环境里换成了桩，这里手工补一条 hello，等价于页面刚连上收到快照
  const st0 = await raw('GET', '/api/state?role=host');
  box.fire('hello', st0.body);
  await sleep(200); // 等首次 state 渲染

  ok(!!$('corpusSelect').innerHTML && $('corpusSelect').innerHTML.indexOf('<option') === 0, '语料下拉框已由 state 渲染');
  const startOpts = ($('startAll').innerHTML.match(/<option/g) || []).length;
  ok(/更多/.test($('startAll').innerHTML) && startOpts >= 10, '「更多」下拉已填充（文案随字/词变）', startOpts + ' 个选项');
  ok($('startSuggests').innerHTML.split('<b').length - 1 >= 10, '起始字快捷按钮已渲染', ($('startSuggests').innerHTML.split('<b').length - 1) + ' 个');
  ok(/会话/.test($('barLeft').textContent), '状态栏显示会话信息', $('barLeft').textContent);

  // ---------- 1. 点「开始本轮」应带口令发出并成功 ----------
  $('startChar').value = '水';
  box.rec.length = 0;
  $('btnStart').onclick();
  await sleep(600);
  const act = box.rec.find((x) => x.path === '/api/host/action');
  ok(!!act, '点「开始本轮」发出了 POST /api/host/action');
  ok(act && hget(act.headers, 'x-host-token') === TOKEN, '请求头里带了 X-Host-Token');
  ok(act && act.path.indexOf('t=') < 0, '口令没有拼进 URL');

  const st = await raw('GET', '/api/state?role=host');
  const snap = JSON.parse(st.body);
  ok(snap.phase === 'voting', '服务器真的进入 voting（不是只弹了个错）', 'phase=' + snap.phase);

  // ---------- 1b. 锁定投票按钮（曾经在小屏上被挤到看不见） ----------
  ok($('btnLock').disabled === false, 'voting 阶段「锁定投票」按钮可用');
  box.rec.length = 0;
  $('btnLock').onclick();
  await sleep(500);
  const st2 = await raw('GET', '/api/state?role=host');
  const snap2 = JSON.parse(st2.body);
  ok(snap2.phase === 'locked', '点「锁定投票」后服务器进入 locked', 'phase=' + snap2.phase);
  const lockReq = box.rec.find((x) => x.path === '/api/host/action');
  ok(lockReq && hget(lockReq.headers, 'x-host-token') === TOKEN, '锁定请求也带了口令');

  // ---------- 2. 改配置：成功应采用服务器值 ----------
  box.rec.length = 0;
  const originalMaxLen = snap.config.maxLen;
  $('cfgMaxLen').value = '99';
  $('cfgMaxLen').onchange();
  await sleep(500);
  ok($('cfgMaxLen').value === '30' || $('cfgMaxLen').value === 30, '超范围输入被服务器钳制后回填（99 → 30）', 'value=' + $('cfgMaxLen').value);
  $('cfgMaxLen').value = String(originalMaxLen);
  $('cfgMaxLen').onchange();
  await sleep(400);

  // 词云字数：上限 100（曾经是 99），超了要钳到 100 再回填
  const originalMaxChars = snap.config.maxCloudChars;
  $('cfgMaxChars').value = '200';
  $('cfgMaxChars').onchange();
  await sleep(500);
  ok(String($('cfgMaxChars').value) === '100', '词云字数超上限被钳制后回填（200 → 100）', 'value=' + $('cfgMaxChars').value);
  $('cfgMaxChars').value = String(originalMaxChars);
  $('cfgMaxChars').onchange();
  await sleep(400);

  // ---------- 3. 口令失效：遮罩 + 锁键盘 + 粘贴新口令 ----------
  box.NCV.setToken('WRONG1');
  box.rec.length = 0;
  $('btnReveal').onclick();
  await sleep(500);
  const mask = dom.created.find((e) => /modal-mask/.test(e.className));
  ok(!!mask, '口令失效后弹出遮罩');
  ok(mask && /主持人口令已失效/.test(mask.innerHTML), '遮罩文案说明"口令已失效"');
  ok(dom.doc.body._cl.has('auth-lock'), '遮罩打开时给 body 加了 auth-lock');
  ok(!/操作失败/.test(mask ? mask.innerHTML : '') && mask, '没有再把口令问题说成"操作失败：BAD_TOKEN"');

  // 键盘守卫：遮罩开着按空格不能把课推进
  const before = box.rec.length;
  (dom.listeners.keydown || []).forEach((fn) => fn({ key: ' ', preventDefault() {}, target: { tagName: 'BODY' } }));
  ok(box.rec.length === before, '遮罩开着时空格键被拦下（不会误触确认落屏）');

  // 粘贴整条链接 → 应跳到 /host?t=新口令
  mask._input.value = 'http://127.0.0.1:' + PORT + '/host?t=' + TOKEN;
  mask._btn.onclick();
  ok(dom.replaces.length === 1, '粘贴整条链接后触发跳转');
  ok(dom.replaces[0] === '/host?t=' + TOKEN, '从链接里正确解析出口令并跳转', dom.replaces[0]);

  // 恢复成正确口令，别把后续测试带偏
  box.NCV.setToken(TOKEN);
  await raw('GET', '/api/health');

  // ---------- 3b. 小语料：下拉要和上方按钮一样时收起来 ----------
  // 课本 6.1 只有 17 个起始字，下拉里跟快捷按钮完全重复，摆着只会让人以为"还有更多"。
  const selectCorpus = (id) =>
    fetch(BASE + '/api/host/corpus/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Host-Token': TOKEN },
      body: JSON.stringify({ id }),
    }).then((x) => x.status);

  const sw = await selectCorpus('textbook');
  const stB = await raw('GET', '/api/state?role=host');
  box.fire('hello', stB.body);
  await sleep(400);
  ok(
    sw === 200 && $('startAll').style.display === 'none' && $('startMore')._cl.has('solo'),
    '小语料时收起「更多起始字」（与上方按钮重复）',
    'display=' + $('startAll').style.display
  );

  await selectCorpus('unit2');
  const stU = await raw('GET', '/api/state?role=host');
  box.fire('hello', stU.body);
  await sleep(400);
  ok($('startAll').style.display !== 'none', '大语料时下拉重新出现', 'display=' + ($('startAll').style.display || '(默认)'));

  // ---------- 4. 收尾：把实例退回 idle ----------
  const r = await hostAction({ action: 'reset' });
  ok(r === 200, '收尾 reset 成功', 'status=' + r);

  console.log('\n' + (fail === 0 ? '全部通过：' : '有失败：') + pass + ' 项断言，' + fail + ' 项失败\n');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
