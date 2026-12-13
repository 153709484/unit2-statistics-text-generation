/**
 * server/corpus.js — 语料层
 * 职责：文本清洗 → 共现统计（字级 / 词级）→ 候选生成（严格/扩展/补干扰）
 * 纯同步、无依赖，便于单测。
 */

const HANZI = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

/** 中文分词器：Node 16+ 内置，零依赖 */
const SEG = (() => {
  try {
    return new Intl.Segmenter('zh', { granularity: 'word' });
  } catch (e) {
    return null;
  }
})();

/** 统一标点、换行；不断句 */
function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[！!]/g, '。')
    .replace(/[？?]/g, '。')
    .replace(/[；;]/g, '。')
    .replace(/[：:]/g, '。');
}

/** 断句（字级）：先按句末标点与换行切分，再只保留汉字 */
function splitSentences(text) {
  return normalizeText(text)
    .split(/[。\n]/)
    .map((s) => s.replace(/[^\u4E00-\u9FFF\u3400-\u4DBF]/g, ''))
    .filter((s) => s.length > 0);
}

/**
 * 按粒度断句并切分单位
 * @returns {string[][]} 每句一个单位数组（字级每项单字，词级每项一个词）
 */
function tokensOfSentences(text, granularity) {
  if (granularity !== 'word' || !SEG) {
    return splitSentences(text).map((s) => [...s]);
  }
  const out = [];
  let cur = [];
  for (const seg of SEG.segment(normalizeText(text))) {
    if (seg.isWordLike) {
      cur.push(seg.segment);
    } else if (/[。\n]/.test(seg.segment)) {
      if (cur.length) out.push(cur);
      cur = [];
    }
  }
  if (cur.length) out.push(cur);
  return out;
}

/** 稳定的字符串比较，替代码位比较（词是多字符，不能只比首字） */
function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 构建共现模型（字级或词级 bigram）
 * @param {string} text
 * @param {string} name
 * @param {{granularity?:'char'|'word'}} [opts]
 */
function buildModel(text, name, opts) {
  const o = opts || {};
  const granularity = o.granularity === 'word' ? 'word' : 'char';
  const sents = tokensOfSentences(text, granularity);
  const sentences = sents.map((t) => t.join(''));
  const uni = new Map();
  const next = new Map(); // 前项 -> Map(后项 -> 次数)
  let pairTotal = 0;
  let hanzi = 0;

  for (const toks of sents) {
    for (let i = 0; i < toks.length; i++) {
      const ch = toks[i];
      hanzi += ch.length;
      uni.set(ch, (uni.get(ch) || 0) + 1);
      if (i + 1 < toks.length) {
        const nx = toks[i + 1];
        pairTotal++;
        let m = next.get(ch);
        if (!m) next.set(ch, (m = new Map()));
        m.set(nx, (m.get(nx) || 0) + 1);
      }
    }
  }

  // 2 跳邻域（惰性：候选过少时才会用到）
  const next2 = new Map();
  for (const [a, m] of next) {
    const acc = new Map();
    for (const [b, cb] of m) {
      const m2 = next.get(b);
      if (!m2) continue;
      for (const [c, cc] of m2) {
        if (c === a) continue;
        acc.set(c, (acc.get(c) || 0) + Math.min(cb, cc));
      }
    }
    if (acc.size) next2.set(a, acc);
  }

  let maxOut = 0;
  for (const [, m] of next) maxOut = Math.max(maxOut, m.size);

  return {
    name: name || '自定义语料',
    granularity,
    sentences,
    uni,
    next,
    next2,
    stats: {
      sentences: sentences.length,
      hanzi,
      chars: uni.size,
      pairs: pairTotal,
      distinctPairs: [...next.values()].reduce((a, m) => a + m.size, 0),
      maxOut,
    },
  };
}

const TIERS = [
  { maxRank: 0, k: 0.25 },
  { maxRank: 4, k: 0.125 },
  { maxRank: 8, k: 0.095 },
  { maxRank: 16, k: 0.075 },
  { maxRank: 32, k: 0.058 },
  { maxRank: Infinity, k: 0.045 },
];

function tierOf(rank) {
  for (const t of TIERS) if (rank <= t.maxRank) return t.k;
  return 0.045;
}

/** 次数降序 → 词频降序 → 字符串升序（同票同频时结果稳定可复现） */
function makeCmp(model) {
  return (a, b) =>
    b.c - a.c ||
    (model.uni.get(b.ch) || 0) - (model.uni.get(a.ch) || 0) ||
    cmpStr(a.ch, b.ch);
}

/**
 * 生成某一轮的候选云
 * @param {object} model  buildModel 的返回值
 * @param {string} prev   当前句末单位（字或词）
 * @param {object} cfg    { strictCandidates, minCandidates, padDistractors, maxCloudChars }
 */
function getCandidates(model, prev, cfg) {
  const c = Object.assign(
    { strictCandidates: true, minCandidates: 3, padDistractors: true, maxCloudChars: 100 },
    cfg || {}
  );
  const ctx = model.next.get(prev);
  const cmp = makeCmp(model);
  const keep = c.keep || new Set();
  let list = ctx ? [...ctx.entries()].map(([ch, n]) => ({ ch, c: n, tier: 1 })) : [];
  // 被标"重要"的词重新回到候选里（注意力会"再看它一眼"），并排在最前
  if (keep.size) {
    for (const ch of keep) {
      if (!list.some((x) => x.ch === ch)) list.push({ ch, c: ctx && ctx.get(ch) ? ctx.get(ch) : 0, tier: 3, kept: true });
    }
  }
  list.sort(cmp);
  const strictCount = list.length;

  // 扩展候选：直接后继不足时并入 2 跳邻域（权重 0.25 衰减）
  if (!c.strictCandidates && strictCount < c.minCandidates) {
    const seen = new Set(list.map((x) => x.ch));
    const ext = [...(model.next2.get(prev) || new Map()).entries()]
      .filter(([ch]) => !seen.has(ch))
      .map(([ch, n]) => ({ ch, c: n * 0.25, tier: 2 }));
    ext.sort(cmp);
    list = list.concat(ext);
  }

  // 补零共现干扰项：撑起词云规格，同时承担"有候选≠会发生"的教学点
  const target = Math.max(6, Math.min(Number(c.maxCloudChars) || 100, 100));
  if (c.padDistractors && list.length > 0 && list.length < target) {
    const need = target - list.length;
    const pool = [];
    for (const [ch, n] of model.uni) if (ch !== prev) pool.push({ ch, n });
    pool.sort((a, b) => b.n - a.n || cmpStr(a.ch, b.ch));
    const used = new Set(list.map((x) => x.ch));
    let added = 0;
    const take = (idx) => {
      const x = pool[idx];
      if (!x || used.has(x.ch) || added >= need) return;
      list.push({ ch: x.ch, c: 0, tier: 3, zero: true });
      used.add(x.ch);
      added++;
    };
    // 第一轮从高频项里隔位取，避免全是"的了一是"；第二轮顺序补齐小语料
    for (let i = 0; i < pool.length; i += 3) take(i);
    for (let i = 0; i < pool.length; i++) take(i);
  }

  const capped = list.slice(0, c.maxCloudChars);
  const sumW = capped.reduce((a, x) => a + x.c, 0) || 1;

  // 同共现次数的项必须同档：整组按组内最末名次的档位取（宁小勿大），
  // 保证"1 个 1/4 + 最多 4 个 1/8"不被大量同频项撑破。
  const groupEnd = new Array(capped.length);
  for (let i = capped.length - 1, j = capped.length - 1; i >= 0; i--) {
    if (i < capped.length - 1 && capped[i].c !== capped[i + 1].c) j = i;
    groupEnd[i] = j;
  }
  const out = capped.map((x, i) => {
    // k 只用于"排序与分档"，不再直接决定字的大小：
    // 视觉上的字号差距由布局层 compressK() 压缩到 15%，防止学生挑最大的走捷径。
    const k = x.zero ? 0.045 : i === 0 ? 0.25 : i <= 4 ? 0.125 : tierOf(Math.max(5, groupEnd[i]));
    return {
      ch: x.ch,
      c: x.c,
      p: +(x.c / sumW).toFixed(4),
      rank: i + 1,
      k,
      tier: x.tier,
      zero: !!x.zero,
      uni: model.uni.get(x.ch) || 0,
    };
  });

  return {
    prev,
    candidates: out,
    strictCount,
    totalWeight: sumW,
    deadEnd: list.length === 0,
  };
}

/** 推荐起始项：出度大、能带出丰富词云 */
function suggestStarts(model, n) {
  const arr = [];
  for (const [ch, m] of model.next) {
    const out = m.size;
    const freq = model.uni.get(ch) || 0;
    arr.push({ ch, out, freq, score: out * 10 + Math.log2(1 + freq) });
  }
  arr.sort((a, b) => b.score - a.score || cmpStr(a.ch, b.ch));
  return arr.slice(0, n || 12).map((x) => x.ch);
}

module.exports = {
  buildModel,
  getCandidates,
  suggestStarts,
  splitSentences,
  tokensOfSentences,
  tierOf,
};
