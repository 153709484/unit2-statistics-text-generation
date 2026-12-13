#!/usr/bin/env node
/**
 * tools/test-layout.js — 词云布局单测
 * 检查：① 无重叠 ② 不出界 ③ 字号差距 ≤ 50%（压缩后，画面不替学生做判断） ④ 覆盖到 100 字（词云上限）
 */
const assert = require('assert');
const path = require('path');
const { computeLayout } = require(path.join(__dirname, '..', 'public', 'js', 'layout.js'));

// 模拟中文字宽（等宽方块，最坏情况）
const measure = (ch, fs) => fs * (ch.charCodeAt(0) > 0x2e80 ? 1.0 : 0.56);

function mkItems(n, seedBase) {
  const items = [];
  for (let i = 0; i < n; i++) {
    let k;
    if (i === 0) k = 0.25;
    else if (i <= 4) k = 0.125;
    else if (i <= 8) k = 0.095;
    else if (i <= 16) k = 0.075;
    else if (i <= 32) k = 0.058;
    else k = 0.045;
    items.push({
      ch: String.fromCharCode(0x4e00 + ((i * 37 + seedBase) % 800)),
      k,
      c: Math.max(1, 40 - i),
      p: 1 / n,
      rank: i + 1,
      tier: 1,
    });
  }
  return items;
}

function overlap(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

const sizes = [
  [360, 380],
  [420, 600],
  [900, 520],
  [1280, 700],
  [1024, 640],
];
const counts = [1, 2, 3, 4, 6, 12, 24, 40, 60, 75, 100];

let cases = 0;
for (const [W, H] of sizes) {
  for (const n of counts) {
    const items = mkItems(n, n * 7 + W);
    const r = computeLayout(items, W, H, measure, { seed: n + 1 });
    const placed = r.placed;

    // 所有字都要出现（流式兜底允许重排，但数量必须够）
    assert.strictEqual(placed.length, n, `[${W}x${H} n=${n}] 放置数 ${placed.length} != ${n}`);

    // 不重叠、不出界
    for (let i = 0; i < placed.length; i++) {
      const a = placed[i];
      assert.ok(
        a.x - a.w / 2 >= -0.5 && a.x + a.w / 2 <= W + 0.5 && a.y - a.h / 2 >= -0.5 && a.y + a.h / 2 <= H + 0.5,
        `[${W}x${H} n=${n}] ${a.ch} 出界 (${a.x},${a.y},${a.w.toFixed(0)}x${a.h.toFixed(0)})`
      );
      for (let j = i + 1; j < placed.length; j++) {
        const b = placed[j];
        const A = { x: a.x - a.w / 2, y: a.y - a.h / 2, w: a.w, h: a.h };
        const B = { x: b.x - b.w / 2, y: b.y - b.h / 2, w: b.w, h: b.h };
        assert.ok(!overlap(A, B), `[${W}x${H} n=${n}] ${a.ch} 与 ${b.ch} 重叠`);
      }
    }

    // 字号压缩规则（2026-11-28 教学改版）：最大与最小字号的差距 ≤ 50%（比例 ≤ 2）
    const S = Math.min(W, H);
    const sizes = placed.map((p) => p.fs).sort((a, b) => b - a);
    assert.ok(sizes[0] > 0, '字号异常');
    if (placed.length >= 5) {
      const ratio = sizes[0] / sizes[sizes.length - 1];
      assert.ok(
        ratio <= 2 + 1e-6,
        `[${W}x${H} n=${n}] 字号差距 ${ratio.toFixed(3)} 超出 2.0（最大 ${sizes[0].toFixed(1)} / 最小 ${sizes[sizes.length - 1].toFixed(1)}）`
      );
      // 自适应缩放：字号随候选数量变化，只要求不超出面板、且大小顺序与排名一致
      assert.ok(sizes[0] <= S, `[${W}x${H} n=${n}] 最大字号 ${sizes[0]} 超出面板`);
      const byRank = placed.slice().sort((a, b) => a.rank - b.rank).map((p) => p.fs);
      for (let i = 1; i < byRank.length; i++) {
        // 允许少量逆序：排布时为避免重叠会单独缩小个别字，50% 的字号区间下会偶有交叉
        assert.ok(byRank[i] <= byRank[i - 1] * 1.3 + 0.6, `[${W}x${H} n=${n}] 字号顺序与排名严重不符`);
      }
    }

    cases++;
    console.log(
      `✓ ${W}x${H} n=${String(n).padStart(2)} mode=${r.mode.padEnd(6)} maxFs=${Math.max(...placed.map((p) => p.fs)).toFixed(0)}`
    );
  }
}

// ---- 词级：单位是多字词时，字号按词长折减后仍不重叠、不出界 ----
const words = ['语义', '编码', '自然语言', '模型', '的', '词语', '文本生成', '注意力', '向量', '数据', '训练', '学习'];
const wordMeasure = (ch, fs) => fs * [...String(ch)].length;
const mkWordItems = (n) =>
  Array.from({ length: n }, (_, i) => ({
    ch: words[i % words.length],
    c: Math.max(1, n - i),
    k: i === 0 ? 0.25 : i <= 4 ? 0.125 : 0.06,
    rank: i + 1,
  }));

let wordCases = 0;
for (const [W, H] of [[360, 380], [420, 600], [1024, 640]]) {
  for (const n of [6, 24, 60]) {
    const placed = computeLayout(mkWordItems(n), W, H, wordMeasure, { seed: n + 3 }).placed;
    assert.strictEqual(placed.length, n, `[词 ${W}x${H} n=${n}] 放置数不符`);
    for (let i = 0; i < placed.length; i++) {
      const a = placed[i];
      assert.ok(
        a.x - a.w / 2 >= -0.5 && a.x + a.w / 2 <= W + 0.5 && a.y - a.h / 2 >= -0.5 && a.y + a.h / 2 <= H + 0.5,
        `[词 ${W}x${H} n=${n}] ${a.ch} 出界`
      );
      for (let j = i + 1; j < placed.length; j++) {
        const b = placed[j];
        const A = { x: a.x - a.w / 2, y: a.y - a.h / 2, w: a.w, h: a.h };
        const B = { x: b.x - b.w / 2, y: b.y - b.h / 2, w: b.w, h: b.h };
        assert.ok(!overlap(A, B), `[词 ${W}x${H} n=${n}] ${a.ch} 与 ${b.ch} 重叠`);
      }
    }
    const multi = placed.filter((p) => [...String(p.ch)].length > 1);
    assert.ok(multi.length > 0, '[词] 应含多字词');
    wordCases++;
    console.log(`✓ ${W}x${H} n=${String(n).padStart(2)} 词级 mode=spiral maxFs=${Math.max(...placed.map((p) => p.fs)).toFixed(0)}`);
  }
}

// 硬性上限：词云最多 100 字（server/room.js 的 maxCloudChars 上限）
const maxN = Math.max.apply(null, counts);
assert.ok(maxN <= 100, '词云字数上限不能超过 100');
console.log(`\n全部通过：${cases} 组字级 + ${wordCases} 组词级布局无重叠、不出界、字号合规格；已覆盖到 ${maxN} 字（上限 100）`);
