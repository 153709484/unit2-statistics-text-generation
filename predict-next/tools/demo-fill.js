#!/usr/bin/env node
/**
 * tools/demo-fill.js — 课堂演示/截图用：批量造学生并投票
 * 用法： node tools/demo-fill.js <port> <hostToken> <人数> [偏向强度]
 *   偏向强度 0~1，越大越集中在票数最高的候选字上（模拟"大多数人想法一致"）
 */
const http = require('http');
const PORT = Number(process.argv[2] || 8091);
const TOKEN = process.argv[3];
const N = Number(process.argv[4] || 30);
const BIAS = Number(process.argv[5] || 0.7);
const BASE = `http://127.0.0.1:${PORT}`;

function req(method, path, body, headers) {
  return new Promise((resolve) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request(
      BASE + path,
      {
        method,
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          data ? { 'Content-Length': data.length } : {},
          headers || {}
        ),
      },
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
    r.on('error', () => resolve({ status: 0, body: null }));
    if (data) r.write(data);
    r.end();
  });
}

(async function () {
  const st = (await req('GET', '/api/state?role=host&t=' + TOKEN)).body;
  if (!st || !st.round) {
    console.log('当前没有进行中的轮次');
    return;
  }
  const cands = st.round.candidates;
  let voted = 0;
  for (let i = 0; i < N; i++) {
    const j = await req('POST', '/api/join', { name: '同学' + String(i + 1).padStart(2, '0') });
    if (!j.body || !j.body.sid) continue;
    let pick;
    if (Math.random() < BIAS) pick = cands[0].ch;
    else pick = cands[Math.floor(Math.random() * Math.min(cands.length, 6))].ch;
    const v = await req('POST', '/api/vote', { sid: j.body.sid, round: st.round.index, ch: pick });
    if (v.status === 200) voted++;
  }
  console.log('已造 ' + voted + ' 票（轮次 ' + st.round.index + '，前字「' + st.round.prev + '」）');
})();
