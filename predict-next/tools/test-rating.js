/**
 * tools/test-rating.js — 冒烟测试：重要度评价 + 注意力权重
 *
 * 验证三件事：
 *   1) 落屏后学生可以给刚落下的字/词打 👍 / 👎，每人每轮一次、可改；
 *   2) 评价统计会随广播下发；
 *   3) 被标为"重要"的字，下一轮会带 important 标记、重新回到候选里并排到最前（注意力）。
 *
 * 跑法：node tools/test-rating.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildModel } = require('../server/corpus');
const { Room } = require('../server/room');

function makeRoom(text, granularity, name) {
  const model = buildModel(text, name, { granularity });
  return new Room([{
    id: 't', name: name, model, text: '',
    models: { [granularity]: model }, granularity, builtin: true,
  }]);
}

function student(id) {
  return { id, name: id, vote: null, rounds: 0, wins: 0 };
}

// ---------- 用例 1：字级语料，重要词下一轮带★回到候选 ----------
{
  const corpus = fs.readFileSync(path.join(__dirname, '..', 'data', 'corpus-textbook.txt'), 'utf8');
  const room = makeRoom(corpus, 'char', '课本表 6.1 古诗');
  room.start('山');
  room.students.set('s1', student('s1'));
  room.students.set('s2', student('s2'));

  const r1 = room.round;
  const target = r1.candidates.find((c) => !c.zero && c.ch !== '山');
  assert.ok(target, '第一轮应有真候选');

  room.vote('s1', 1, target.ch);
  room.vote('s2', 1, target.ch);
  room.reveal();
  assert.strictEqual(room.history[0].winner, target.ch, '落屏字应是得票最多的');

  // 评价：s1 打 👍，s2 打 👎 → 平票，不该算"重要"
  assert.strictEqual(room.rate('s1', 1, target.ch, 1).ok, true, '👍 应成功');
  assert.strictEqual(room.rate('s2', 1, target.ch, -1).ok, true, '👎 应成功');
  const sum = room.reviewSummary(room.round);
  assert.ok(sum[target.ch].up === 1 && sum[target.ch].down === 1, '评价统计应为 1 赞 1 踩');

  // s2 改票：踩 → 赞
  room.rate('s2', 1, target.ch, 1);
  const sum2 = room.reviewSummary(room.round);
  assert.ok(sum2[target.ch].up === 2 && sum2[target.ch].down === 0, '改票后应为 2 赞 0 踩');

  // 下一轮：被标重要的字应带 important 标记并排到最前
  room.beginRound('山');
  const cands = room.round.candidates;
  const hit = cands.find((c) => c.ch === target.ch);
  assert.ok(hit, '重要的字应重新回到候选里');
  assert.strictEqual(hit.important, true, '应带 important 标记');
  assert.strictEqual(cands[0].ch, target.ch, '重要的字应排在候选最前');

  // 越权评价：不在候选里的字应被拒绝
  const bad = room.rate('s1', room.round.index, '龘', 1);
  assert.ok(bad.error, '不在候选里的字不能评价');
  console.log('✓ 用例 1：字级语料 —— 评价、改票、★标记、注意力排序 全部通过');
}

console.log('\n全部通过：重要度评价、注意力权重（字级语料）');
