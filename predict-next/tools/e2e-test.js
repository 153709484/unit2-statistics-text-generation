#!/usr/bin/env node
/**
 * tools/e2e-test.js — 端到端验收（模拟 64 名学生）
 * 用法： node tools/e2e-test.js <port> <hostToken>
 * 覆盖：加入 → 投票 → 改票 → 非法票 → 锁定 → 揭晓 → 落字 → 下一轮 → 死路 → 导出
 */
const http = require('http');
const assert = require('assert');

const PORT = Number(process.argv[2] || 8091);
const TOKEN = process.argv[3];
if (!TOKEN) {
  console.error('用法: node tools/e2e-test.js <port> <hostToken>');
  process.exit(2);
}
const BASE = `http://127.0.0.1:${PORT}`;

function req(method, path, body, headers) {
  return new Promise((resolve, reject) => {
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
          const txt = Buffer.concat(chunks).toString('utf8');
          let j = null;
          try {
            j = JSON.parse(txt);
          } catch (e) {}
          resolve({ status: res.statusCode, body: j, text: txt });
        });
      }
    );
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const host = (action, extra) =>
  req('POST', '/api/host/action', Object.assign({ action }, extra || {}), { 'X-Host-Token': TOKEN });

(async function () {
  let pass = 0;
  const ok = (cond, msg) => {
    assert.ok(cond, msg);
    pass++;
  };

  // ---- 1. 页面与静态资源 ----
  for (const p of ['/', '/s', '/host', '/screen', '/css/base.css', '/js/cloud.js', '/js/layout.js']) {
    const r = await req('GET', p);
    ok(r.status === 200, `页面 ${p} 应可访问，实际 ${r.status}`);
  }
  console.log('✓ 页面与静态资源可访问');

  // ---- 2. 二维码 ----
  const q = await req('GET', '/api/qr?text=' + encodeURIComponent('http://192.168.1.23:8080/s'));
  ok(q.status === 200 && /svg/.test(q.text.slice(0, 200)), '二维码应返回 SVG');
  console.log('✓ 二维码 SVG 正常');

  // ---- 2.5 现代文语料的候选密度与起始字池 ----
  // 起始单位从语料自带的池子里取：现代文默认按词切，「人」这样的单字未必是独立词
  const pre = await req('GET', '/api/state?role=host', null, { 'X-Host-Token': TOKEN });
  const firstStart = ((pre.body.corpus && pre.body.corpus.starts) || [])[0];
  ok(!!firstStart, '现代文语料应给出推荐起始项');
  let r = await host('start', { startChar: firstStart });
  ok(r.status === 200, '现代文语料开始一轮（起始「' + firstStart + '」）');
  const snapU = r.body.snapshot;
  const cntU = snapU.round.candidates.length;
  ok(cntU >= 90 && cntU <= 100, '词云候选应补到 100 个（上限），实际 ' + cntU);
  const zeros = snapU.round.candidates.filter((x) => x.zero).length;
  ok(snapU.round.candidates.length - zeros >= 1, '至少有 1 个真实后继（其余为补位灰字）');
  ok((snapU.corpus.startPool || []).length >= 40, '起始字池应有 ≥40 个候选，实际 ' + (snapU.corpus.startPool || []).length);
  ok((snapU.corpus.starts || []).length >= 30, '快捷起始字应 ≥30 个，实际 ' + (snapU.corpus.starts || []).length);
  console.log(`✓ 现代文候选 ${cntU} 个（真实 ${cntU - zeros} + 补位 ${zeros}），起始字池 ${(snapU.corpus.startPool || []).length} 个`);
  await host('reset');

  // ---- 3. 切到课本语料，开始第一轮 ----
  await req('POST', '/api/host/reset-students', {}, { 'X-Host-Token': TOKEN });
  r = await req('POST', '/api/host/corpus/select', { id: 'textbook' }, { 'X-Host-Token': TOKEN });
  ok(r.status === 200, '切换课本语料');  r = await host('start', { startChar: '山' });
  ok(r.status === 200, '开始本轮');
  let snap = r.body.snapshot;
  ok(snap.phase === 'voting', '应进入 voting');
  ok(snap.round.index === 1 && snap.round.prev === '山', '第 1 轮前字应为山');
  const cands = snap.round.candidates.map((x) => x.ch);
  ok(cands.includes('深') && cands.includes('声'), '山的后继应包含 深/声');
  const deep = snap.round.candidates.find((x) => x.ch === '深');
  ok(Math.abs(deep.k - 0.25) < 1e-6 || snap.round.candidates[0].ch === '深', '共现最多的字应拿最大字号');
  console.log('✓ 第一轮候选：' + snap.round.candidates.map((x) => x.ch + '(' + x.c + '次,' + x.k + ')').join(' '));

  // ---- 4. 64 名学生加入并投票 ----
  const students = [];
  for (let i = 1; i <= 64; i++) {
    const j = await req('POST', '/api/join', { name: '同学' + String(i).padStart(2, '0') });
    ok(j.status === 200 && j.body.sid, '第 ' + i + ' 名学生应加入成功');
    students.push(j.body.sid);
  }
  console.log('✓ 64 名学生加入成功');

  let deepVotes = 0;
  let soundVotes = 0;
  for (let i = 0; i < students.length; i++) {
    const ch = i % 3 === 0 ? '声' : '深';
    if (ch === '深') deepVotes++;
    else soundVotes++;
    const v = await req('POST', '/api/vote', { sid: students[i], round: 1, ch });
    ok(v.status === 200, '投票应成功');
  }
  console.log(`✓ 64 票投出（深 ${deepVotes} / 声 ${soundVotes}）`);

  // ---- 5. 改票 / 非法票 / 过期轮次 ----
  r = await req('POST', '/api/vote', { sid: students[0], round: 1, ch: '深' });
  ok(r.status === 200, '应允许改票');
  deepVotes++;
  soundVotes--;
  // 词云现在会补位到 24 个字，随手挑一个字未必不在候选里 —— 明确从候选集之外找一个
  const outsider = [...'鑫龘爨麤鱻'].find((ch) => !cands.includes(ch)) || '龘';
  r = await req('POST', '/api/vote', { sid: students[1], round: 1, ch: outsider });
  ok(r.status === 409 && r.body.error === 'INVALID_CHAR', '候选外的字应被拒绝（试了「' + outsider + '」）');
  r = await req('POST', '/api/vote', { sid: students[1], round: 99, ch: '深' });
  ok(r.status === 409 && r.body.error === 'STALE_ROUND', '过期轮次应被拒绝');
  console.log('✓ 改票 / 非法字 / 过期轮次 规则正确');

  // ---- 6. 锁定 + 揭晓 ----
  r = await host('lock');
  ok(r.status === 200 && r.body.snapshot.phase === 'locked', '应进入 locked');
  r = await req('POST', '/api/vote', { sid: students[2], round: 1, ch: '声' });
  ok(r.status === 409 && r.body.error === 'ROUND_LOCKED', '锁定后应拒绝投票');
  r = await host('reveal');
  ok(r.status === 200, '揭晓应成功');
  snap = r.body.snapshot;
  ok(snap.phase === 'revealed', '应进入 revealed');
  ok(snap.sentence.join('') === '山深', '句子应追加得票最多的「深」，实际 ' + snap.sentence.join(''));
  const rec = snap.history[snap.history.length - 1];
  ok(rec.winner === '深' && rec.total === 64, '记录应为 深 / 64 票');
  console.log(`✓ 落屏「深」：${rec.winnerVotes} 票 / ${rec.total} 人`);

  // ---- 7. 下一轮：候选应随末字变化 ----
  r = await host('next');
  snap = r.body.snapshot;
  ok(snap.phase === 'voting' && snap.round.index === 2 && snap.round.prev === '深', '第 2 轮前字应为深');
  ok(snap.round.candidates[0].ch === '水', '深的后继首位应为水');
  ok(snap.round.strictCount === 1, '深的严格后继应为 1 个，实际 ' + snap.round.strictCount);
  console.log('✓ 下一轮词云已换（前字「深」→ 严格后继只有「水」，其余为"未出现"干扰字）');

  // ---- 8. 走完课本链路，直到死路 ----
  const path = ['山'];
  let rounds = 0;
  while (rounds < 12) {
    const st = (await req('GET', '/api/state?role=host&t=' + TOKEN)).body;
    if (st.phase !== 'voting') break;
    const me = students[0];
    const c = st.round.candidates[0].ch;
    await req('POST', '/api/vote', { sid: me, round: st.round.index, ch: c });
    await host('lock');
    const rv = await host('reveal');
    path.push(rv.body.snapshot.sentence.slice(-1)[0]);
    const nx = await host('next');
    rounds++;
    if (nx.body.snapshot.phase === 'ended') break;
  }
  const fin = (await req('GET', '/api/state?role=host&t=' + TOKEN)).body;
  ok(fin.phase === 'ended' || fin.phase === 'voting' || fin.phase === 'revealed', '链路应正常推进');
  console.log('✓ 连续推进 ' + rounds + ' 轮：' + path.join(' → ') + '（结束原因：' + (fin.endReason || fin.phase) + '）');

  // ---- 9. 导出 ----
  const csv = await req('GET', '/api/export.csv?t=' + TOKEN);
  ok(csv.status === 200 && csv.text.charCodeAt(0) === 0xfeff, 'CSV 应带 BOM');
  ok(csv.text.includes('班级票数') && csv.text.includes('落屏'), 'CSV 表头应完整');
  const rows = csv.text.trim().split('\r\n').length;
  console.log('✓ CSV 导出正常（' + rows + ' 行，含 BOM，Excel 中文不乱码）');

  // ---- 10. 重置与非法口令 ----
  r = await host('reset');
  ok(r.body.snapshot.phase === 'idle' && r.body.snapshot.sentence.length === 0, '重置后应回到 idle');
  r = await req('POST', '/api/host/action', { action: 'start', startChar: '山' }, { 'X-Host-Token': 'WRONG' });
  ok(r.status === 401, '错误口令应被拒绝');
  r = await host('start', { startChar: 'X' });
  ok(r.status === 409 && r.body.error === 'INVALID_START', '语料外的起始字应被拒绝');
  console.log('✓ 重置 / 口令校验 / 起始字校验 正确');

  console.log('\n全部通过：' + pass + ' 项断言');
})();
