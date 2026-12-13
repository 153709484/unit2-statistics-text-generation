/**
 * server/server.js — HTTP 入口
 * 零依赖：静态文件 + REST + SSE + 二维码 + 启动横幅
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const { buildModel, getCandidates, suggestStarts } = require('./corpus');
const { Room } = require('./room');
const { Hub } = require('./hub');
const netinfo = require('./net');
const { makeQr, toSvg } = require('./qrcode');
const { toCsv } = require('./export');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const SESSION_DIR = path.join(DATA_DIR, 'sessions');

const argv = process.argv.slice(2);
const argOf = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const NO_OPEN = argv.includes('--no-open');
const WANT_PORT = Number(argOf('port', 8080));

// ---------------- 语料 ----------------
const BUILTIN = [
  { id: 'unit2', file: 'corpus-unit2.txt', name: '第二单元正文（现代文）', granularity: 'word' },
  { id: 'textbook', file: 'corpus-textbook.txt', name: '课本表 6.1 古诗', granularity: 'char' },
  { id: 'demo', file: 'corpus-demo.txt', name: '长文演示语料', granularity: 'word' },
];

function safeName(s) {
  return String(s || '自定义语料')
    .replace(/[\\/:*?"<>|\r\n]/g, '')
    .slice(0, 20) || '自定义语料';
}

function loadCorpora() {
  const list = [];
  for (const d of BUILTIN) {
    const p = path.join(DATA_DIR, d.file);
    if (!fs.existsSync(p)) continue;
    const text = fs.readFileSync(p, 'utf8');
    const g = d.granularity === 'char' ? 'char' : 'word';
    const model = buildModel(text, d.name, { granularity: g });
    if (!model.sentences.length) continue;
    if (!model.uni.size) continue;
    list.push({ id: d.id, name: d.name, model, text, models: { [g]: model }, granularity: g, builtin: true });
  }
  // 曾经上传过的语料
  if (fs.existsSync(UPLOAD_DIR)) {
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      if (!f.endsWith('.txt')) continue;
      const p = path.join(UPLOAD_DIR, f);
      try {
        const text = fs.readFileSync(p, 'utf8');
        const model = buildModel(text, f.replace(/^\d+-/, '').replace(/\.txt$/, ''), { granularity: 'word' });
        if (model.sentences.length && model.stats.hanzi >= 20) {
          list.push({ id: 'u' + f.split('-')[0], name: model.name, model, text, models: { word: model }, granularity: 'word', builtin: false });
        }
      } catch (e) {}
    }
  }
  return list;
}

const corpora = loadCorpora();
if (!corpora.length) {
  console.error('[错误] 未找到任何可用语料（data/corpus-unit2.txt）');
  process.exit(1);
}
const room = new Room(corpora);
const hub = new Hub();

// ---------------- 事件 → 广播 ----------------
let persistTimer = null;
function persist() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    try {
      if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });
      const snap = room.snapshot('host');
      snap.exportRows = room.exportRows();
      fs.writeFileSync(
        path.join(SESSION_DIR, room.sessionId + '.json'),
        JSON.stringify(snap, null, 1),
        'utf8'
      );
    } catch (e) {}
  }, 800);
  persistTimer.unref && persistTimer.unref();
}

function pushState() {
  hub.broadcast('state', room.snapshot('host'), ['host']);
  hub.broadcast('state', room.snapshot('screen'), ['screen']);
  hub.broadcast('state', room.snapshot('student', null), ['student']);
}

room.onEvent((type, data) => {
  if (type === 'progress') {
    hub.broadcast('progress', data, ['host', 'screen']);
    // 学生只看到"已有多少人投"，看不到别人投给谁
    hub.broadcast(
      'progress',
      { v: data.v, round: data.round, total: data.total, counts: data.counts, serverNow: data.serverNow },
      ['student']
    );
    return;
  }
  if (type === 'students') {
    hub.broadcast('students', data, ['host']);
    return;
  }
  hub.broadcast(type, data);
  pushState();
  if (type === 'reveal' || type === 'ended' || type === 'idle') persist();
});

// ---------------- 工具 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function send(res, code, body, headers) {
  const h = Object.assign({ 'X-Content-Type-Options': 'nosniff' }, headers || {});
  res.writeHead(code, h);
  res.end(body);
}
const json = (res, code, obj) =>
  send(res, code, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });

function readBody(req, limit) {
  return new Promise((resolve) => {
    let len = 0;
    const chunks = [];
    req.on('data', (c) => {
      len += c.length;
      if (len > (limit || 4 * 1024 * 1024)) {
        req.destroy();
        resolve({});
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const s = Buffer.concat(chunks).toString('utf8');
      if (!s) return resolve({});
      try {
        resolve(JSON.parse(s));
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStatic(res, rel) {
  const p = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!p.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
  fs.readFile(p, (err, buf) => {
    if (err) return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
    send(res, 200, buf, {
      'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
  });
}

function hostAuth(req, u) {
  const t = req.headers['x-host-token'] || u.searchParams.get('t');
  return t === room.token;
}

/** 口令不对：统一成 JSON，带上人话，前端好提示 */
function denyHost(res) {
  return json(res, 401, { error: 'BAD_TOKEN', msg: '主持人口令已失效，请重新打开带口令的链接' });
}

/** 对外公开的网络信息：只给地址，不给口令 */
function publicNet(port) {
  const ips = netinfo.lanIPs();
  const primary = ips.length ? ips[0].ip : '127.0.0.1';
  return {
    port,
    primary,
    ips: ips.map((x) => ({ ip: x.ip, name: x.name })),
    student: `http://${primary}:${port}/s`,
  };
}

function lanUrls(port) {
  const ips = netinfo.lanIPs();
  const primary = ips.length ? ips[0].ip : '127.0.0.1';
  return {
    port,
    ips: ips.map((x) => ({ ip: x.ip, name: x.name })),
    student: `http://${primary}:${port}/s`,
    host: `http://127.0.0.1:${port}/host?t=${room.token}`,
    screen: `http://127.0.0.1:${port}/screen?t=${room.token}`,
    hostLan: `http://${primary}:${port}/host?t=${room.token}`,
  };
}

// ---------------- 自检短码 ----------------
const testCodes = new Map();
function newTestCode() {
  let code;
  do {
    code = Math.random().toString(36).slice(2, 6).toUpperCase();
  } while (testCodes.has(code));
  testCodes.set(code, { hits: new Set(), at: Date.now() });
  if (testCodes.size > 50) {
    const first = [...testCodes.keys()][0];
    testCodes.delete(first);
  }
  return code;
}

// ---------------- 路由 ----------------
let PORT = WANT_PORT;

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const m = req.method;

  // ---- SSE ----
  if (p === '/api/events') {
    const role = u.searchParams.get('role') || 'student';
    const sid = u.searchParams.get('sid');
    if (role === 'host' || role === 'screen') {
      if (!hostAuth(req, u)) return denyHost(res);
    }
    hub.add(req, res, {
      role,
      sid,
      hello: room.snapshot(role === 'screen' ? 'screen' : role, sid),
    });
    // 在线人数按"这条长连接还在不在"算，不再用"曾经加入过"的粘性标记
    if (role === 'student' && sid) {
      room.noteConnect(sid);
      let closed = false;
      const bye = () => {
        if (closed) return;
        closed = true;
        room.noteClose(sid);
      };
      req.on('close', bye);
      res.on('close', bye);
    }
    return;
  }

  // ---- 健康检查 ----
  if (p === '/api/health') {
    return json(res, 200, {
      ok: true,
      phase: room.phase,
      v: room.v,
      uptime: Math.round(process.uptime()),
      sse: hub.count(),
      students: room.students.size,
      sessionId: room.sessionId,
    });
  }

  // ---- 学生 ----
  if (p === '/api/join' && m === 'POST') {
    const body = await readBody(req);
    try {
      const st = room.join({ sid: body.sid, name: body.name });
      return json(res, 200, { sid: st.sid, name: st.name, snapshot: room.snapshot('student', st.sid) });
    } catch (e) {
      return json(res, 403, { error: e.code || 'JOIN_FAILED' });
    }
  }

  if (p === '/api/rate' && m === 'POST') {
    const b = await readBody(req);
    const r = room.rate(b.sid, Number(b.round), String(b.ch || ''), Number(b.value));
    if (r.error) return json(res, 409, r);
    return json(res, 200, Object.assign({ snapshot: room.snapshot('student', b.sid) }, r));
  }
  if (p === '/api/vote' && m === 'POST') {
    const b = await readBody(req);
    const r = room.vote(b.sid, b.round, b.ch);
    if (r.error) return json(res, 409, r);
    return json(res, 200, Object.assign({ snapshot: room.snapshot('student', b.sid) }, r));
  }

  // ---- 单机练习（自己造一句）：不需要房间，句子与重要度都由前端持有 ----
  if (p === '/api/solo/corpora') {
    return json(res, 200, {
      corpora: corpora.map((c) => ({
        id: c.id, name: c.name,
        unit: c.model.granularity === 'word' ? '词' : '字',
        starts: (suggestStarts(c.model, 6) || []),
      })),
    });
  }
  if (p === '/api/solo/next' && m === 'POST') {
    const b = await readBody(req);
    const c = corpora.find((x) => x.id === b.corpusId) || corpora[0];
    const sentence = Array.isArray(b.sentence) ? b.sentence.filter((x) => typeof x === 'string').slice(-40) : [];
    const levels = b.levels && typeof b.levels === 'object' ? b.levels : {};
    const cfg = { strictCandidates: true, minCandidates: 3, padDistractors: true, maxCloudChars: 100 };
    const prev = sentence.length ? sentence[sentence.length - 1] : '';
    const cand = getCandidates(c.model, prev, cfg);
    if (cand.deadEnd || !cand.candidates.length) {
      return json(res, 200, { deadEnd: true, candidates: [] });
    }
    // 相关字 = 语料里与"被标重要"的词相邻出现过的词
    const nextMap = c.model.next;
    const related = (a, bb) => {
      if (!nextMap || !nextMap.size) return false;
      const ma = nextMap.get(a), mb = nextMap.get(bb);
      return (ma && ma.has(bb)) || (mb && mb.has(a)) || false;
    };
    const scored = cand.candidates.map((x) => {
      let mult = 1;
      for (const [w, lv] of Object.entries(levels)) {
        const L = Number(lv) || 1;
        if (L < 2) continue;
        if (related(x.ch, w)) mult += L === 3 ? 1.0 : 0.5;
      }
      return { ch: x.ch, p: x.p, c: x.c, mult: +mult.toFixed(2), w: Math.max(1e-6, x.p || 0.01) * mult };
    });
    const K = (i) => (i === 0 ? 0.25 : i <= 4 ? 0.125 : 0.075);
    const out = {
      candidates: scored.slice(0, 20).map((x, i) => ({
        ch: x.ch, p: x.p, c: x.c, mult: x.mult,
        k: cand.candidates[i] && cand.candidates[i].k ? cand.candidates[i].k : K(i),
        rank: i + 1,
      })),
    };
    if (b.sample) {
      const total = scored.reduce((a, x) => a + x.w, 0);
      let r = Math.random() * total;
      let pick = scored[0].ch;
      for (const x of scored) { r -= x.w; if (r <= 0) { pick = x.ch; break; } }
      out.picked = pick;
      out.mults = scored.slice(0, 8).map((x) => ({ ch: x.ch, mult: x.mult }));
    }
    return json(res, 200, out);
  }

  if (p === '/api/state') {
    const role = u.searchParams.get('role') || 'student';
    const sid = u.searchParams.get('sid');
    if ((role === 'host' || role === 'screen') && !hostAuth(req, u)) return denyHost(res);
    if (sid) room.touch(sid); // 轮询兜底的学生也靠这个保持"在线"
    return json(res, 200, room.snapshot(role, sid));
  }

  if (p === '/api/net') {
    return json(res, 200, {
      net: publicNet(PORT),
      firewall: netinfo.firewallStatus(PORT),
      admin: netinfo.isAdmin(),
      sessionId: room.sessionId,
      qr: `/api/qr?text=${encodeURIComponent(publicNet(PORT).student)}`,
    });
  }

  if (p === '/api/net/selftest' && m === 'POST') {
    const code = newTestCode();
    const base = publicNet(PORT).student.replace('/s', '');
    return json(res, 200, { code, url: `${base}/p/${code}` });
  }

  if (p === '/api/net/selftest' && m === 'GET') {
    const code = (u.searchParams.get('code') || '').toUpperCase();
    const it = testCodes.get(code);
    return json(res, 200, { hits: it ? it.hits.size : -1, names: it ? [...it.hits] : [] });
  }

  if (p === '/api/net/hit' && m === 'POST') {
    const b = await readBody(req);
    const it = testCodes.get(String(b.code || '').toUpperCase());
    if (!it) return json(res, 404, { error: 'NO_CODE' });
    const who = (b.name || '').trim().slice(0, 12) || String(b.ip || '匿名');
    it.hits.add(who);
    return json(res, 200, { ok: true, hits: it.hits.size });
  }

  // ---- 主持端 ----
  if (p.startsWith('/api/host/')) {
    if (!hostAuth(req, u)) return denyHost(res);

    if (p === '/api/host/action' && m === 'POST') {
      const b = await readBody(req);
      let r = { error: 'BAD_ACTION' };
      switch (b.action) {
        case 'start':
          r = room.start(b.startChar || (room.corpus.model && room.publicCorpus().starts[0]));
          break;
        case 'lock':
          r = room.lock();
          break;
        case 'reveal':
          r = room.reveal();
          break;
        case 'next':
          r = room.next();
          break;
        case 'end':
          r = room.end(b.reason || 'manual');
          break;
        case 'reset':
          r = room.reset();
          break;
        case 'undo':
          r = room.undoRound();
          break;
        default:
          break;
      }
      return json(res, r.error ? 409 : 200, Object.assign({ snapshot: room.snapshot('host') }, r));
    }

    if (p === '/api/host/config' && m === 'POST') {
      const b = await readBody(req);
      const r = room.setConfig(b);
      return json(res, 200, Object.assign({ snapshot: room.snapshot('host') }, r));
    }

    if (p === '/api/host/corpus' && m === 'POST') {
      const b = await readBody(req);
      const text = String(b.text || '');
      const model = buildModel(text, safeName(b.name), { granularity: 'word' });
      if (model.stats.hanzi < 20) return json(res, 400, { error: 'TOO_SHORT', stats: model.stats });
      const item = room.addCorpus({ name: model.name, model, text, granularity: 'word' });
      // 落盘，下次启动仍可用
      try {
        if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        fs.writeFileSync(path.join(UPLOAD_DIR, `${Date.now()}-${model.name}.txt`), text, 'utf8');
      } catch (e) {}
      return json(res, 200, {
        ok: true,
        corpus: { id: item.id, name: item.name, stats: model.stats },
        snapshot: room.snapshot('host'),
      });
    }

    if (p === '/api/host/corpus/select' && m === 'POST') {
      const b = await readBody(req);
      const r = room.setCorpus(b.id);
      return json(res, r.error ? 404 : 200, Object.assign({ snapshot: room.snapshot('host') }, r));
    }

    if (p === '/api/host/firewall' && m === 'POST') {
      const r = netinfo.addFirewallRule(PORT);
      return json(res, 200, { ok: r.ok, msg: r.msg, firewall: netinfo.firewallStatus(PORT) });
    }

    if (p === '/api/host/reset-students' && m === 'POST') {
      room.students.clear();
      room.emit('students', { counts: room.counts() });
      return json(res, 200, { ok: true, snapshot: room.snapshot('host') });
    }
  }

  if (p === '/api/export.csv') {
    if (!hostAuth(req, u)) return denyHost(res);
    const csv = toCsv(room.exportRows());
    return send(res, 200, csv, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="predict-next-${room.sessionId}.csv"`,
    });
  }

  if (p === '/api/export.json') {
    if (!hostAuth(req, u)) return denyHost(res);
    const snap = room.snapshot('host');
    snap.exportRows = room.exportRows();
    return send(res, 200, JSON.stringify(snap, null, 1), {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="predict-next-${room.sessionId}.json"`,
    });
  }

  if (p === '/api/qr') {
    const text = u.searchParams.get('text') || lanUrls(PORT).student;
    try {
      const qr = makeQr(text);
      const svg = toSvg(qr, { moduleSize: Number(u.searchParams.get('s')) || 8, margin: 3 });
      return send(res, 200, svg, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'max-age=600' });
    } catch (e) {
      return send(res, 400, 'text too long', { 'Content-Type': 'text/plain' });
    }
  }

  // ---- 自检落地页 ----
  if (p.startsWith('/p/')) {
    const html = fs
      .readFileSync(path.join(PUBLIC_DIR, 'ping.html'), 'utf8')
      .replace('__CODE__', p.slice(3).slice(0, 12));
    return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
  }

  // ---- 页面 ----
  if (p === '/' ) return serveStatic(res, 'index.html');
  if (p === '/s' || p === '/s/') return serveStatic(res, 'student.html');
  if (p === '/host' || p === '/host/') return serveStatic(res, 'host.html');
  if (p === '/screen' || p === '/screen/') return serveStatic(res, 'screen.html');
  if (p === '/solo' || p === '/solo/') return serveStatic(res, 'solo.html');

  // ---- 静态 ----
  if (MIME[path.extname(p).toLowerCase()]) return serveStatic(res, p);
  return send(res, 404, 'not found', { 'Content-Type': 'text/plain; charset=utf-8' });
}

// ---------------- 启动 ----------------
(async function main() {
  const port = await netinfo.findPort(WANT_PORT, WANT_PORT + 12);
  if (!port) {
    console.error(`[错误] ${WANT_PORT}~${WANT_PORT + 12} 端口都被占用，请关闭占用程序后重试`);
    process.exit(3);
  }
  PORT = port;
  if (port !== WANT_PORT) {
    console.log(`\n[提示] 端口 ${WANT_PORT} 已被占用（可能已有一个实例在运行），本次改用 ${port}。`);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((e) => {
      try {
        json(res, 500, { error: 'INTERNAL', msg: String(e && e.message) });
      } catch (x) {}
    });
  });
  server.headersTimeout = 60000;
  server.requestTimeout = 300000;
  server.keepAliveTimeout = 65000;

  server.on('error', (e) => {
    console.error('[错误]', e.message);
    process.exit(4);
  });

  server.listen(PORT, '0.0.0.0', () => {
    const info = lanUrls(PORT);
    const fw = netinfo.firewallStatus(PORT);
    const ips = info.ips.length
      ? info.ips.map((x) => `${x.ip}(${x.name})`).join('   ')
      : '未检测到局域网地址';
    const line = '='.repeat(63);
    console.log('\n' + line);
    console.log('  预测下一个字 · 课堂投票      端口 ' + PORT + '      会话 ' + room.sessionId);
    console.log(line);
    console.log('  学生端（发网址 / 扫码）:  ' + info.student);
    console.log('  主持端（本机）:           ' + info.host);
    console.log('  投屏页（双屏时用）:       ' + info.screen);
    console.log('  网卡: ' + ips);
    console.log('  防火墙: ' + (fw.ok ? '已放行' : '未放行 —— 学生打不开时请看主持页的「一键放行」'));
    console.log(
      '  语料: ' +
        corpora
          .map((c) => {
            const u = c.model.granularity === 'word' ? '词' : '字';
            return c.name + '(' + c.model.stats.chars + u + ')';
          })
          .join(' / ')
    );
    console.log(line);
    console.log('  按 Ctrl+C 结束服务\n');

    if (!NO_OPEN) {
      exec(`start "" "${info.host}"`, { windowsHide: true }, () => {});
    }
  });

  const bye = () => {
    hub.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800).unref();
  };
  process.on('SIGINT', bye);
  process.on('SIGTERM', bye);
})();
