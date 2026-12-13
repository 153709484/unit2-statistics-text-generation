/**
 * public/js/layout.js — 词云布局（纯计算，无 DOM，可单测）
 *
 * 输入：items[{ch, k, c, p, rank, ...}]、容器宽高、measure(ch, fs)->px
 * 输出：placed[{..., fs, x, y, w, h}]  x/y 为元素中心点
 *
 * 规则：字号 = 压缩后的 k × min(W,H)；阿基米德螺线填充 + AABB 碰撞；
 *      放不下就缩（至 0.72×），再不行进 flow 兜底。
 *
 * 字号压缩（教学设计）：词云里各字大小差距控制在 50% 以内，
 *  避免学生"挑最大的那个"走捷径。次数与概率只能从学生端的悬停卡片里读，
 *  画面不再替学生做判断。k 仍保留原始档位，用于排序与颜色分配。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CloudLayout = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN_FS = 14;

  // —— 字号压缩：k ∈ [K_BOT, K_TOP] 线性映射到 [K_TOP×COMPRESS, K_TOP]
  const K_TOP = 0.25;      // 原始最大档
  const K_BOT = 0.045;     // 原始最小档（灰字）
  const COMPRESS = 0.5;    // 压缩后最小字号 = 最大字号 × 0.5（差距 50%，可看出差异但不至于一眼定输赢）

  function compressK(k) {
    if (!isFinite(k)) return K_TOP;
    if (k >= K_TOP) return K_TOP;
    if (k <= K_BOT) return K_TOP * COMPRESS;
    const t = (k - K_BOT) / (K_TOP - K_BOT);
    return K_TOP * (COMPRESS + (1 - COMPRESS) * t);
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function Grid(W, H, cell) {
    this.cell = cell;
    this.cols = Math.max(1, Math.ceil(W / cell));
    this.map = new Map();
    this.W = W;
    this.H = H;
  }
  Grid.prototype._cells = function (b, pad) {
    const c = this.cell;
    const x0 = Math.max(0, Math.floor((b.x - pad) / c));
    const x1 = Math.min(this.cols - 1, Math.floor((b.x + b.w + pad) / c));
    const y0 = Math.max(0, Math.floor((b.y - pad) / c));
    const y1 = Math.min(Math.ceil(this.H / c) - 1, Math.floor((b.y + b.h + pad) / c));
    return [x0, x1, y0, y1];
  };
  Grid.prototype.collide = function (b, pad) {
    const [x0, x1, y0, y1] = this._cells(b, pad);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const arr = this.map.get(y * 10000 + x);
        if (!arr) continue;
        for (const r of arr) {
          if (
            b.x < r.x + r.w + pad &&
            b.x + b.w + pad > r.x &&
            b.y < r.y + r.h + pad &&
            b.y + b.h + pad > r.y
          )
            return true;
        }
      }
    }
    return false;
  };
  Grid.prototype.add = function (b, pad) {
    const [x0, x1, y0, y1] = this._cells(b, pad);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const k = y * 10000 + x;
        let arr = this.map.get(k);
        if (!arr) this.map.set(k, (arr = []));
        arr.push(b);
      }
    }
  };

  /** 按行流式排布（兜底方案：保证可读，不重叠） */
  function flowLayout(items, W, H, measure, gap) {
    gap = gap || 10;
    let factor = 1;
    let best = null;
    for (; factor >= 0.3; factor -= 0.04) {
      const rows = [];
      let row = { items: [], w: 0, h: 0 };
      for (const it of items) {
        const fs = Math.max(10, it.fs * factor);
        const w = measure(it.ch, fs) + gap * 2;
        const h = fs * 1.18 + gap * 1.2;
        if (row.items.length && row.w + w > W) {
          rows.push(row);
          row = { items: [], w: 0, h: 0 };
        }
        row.items.push({ it, fs, w, h });
        row.w += w;
        row.h = Math.max(row.h, h);
      }
      if (row.items.length) rows.push(row);
      const totalH = rows.reduce((a, r) => a + r.h, 0);
      best = { rows, factor, totalH };
      if (totalH <= H) break;
    }

    const placed = [];
    const totalH = best.totalH;
    const gapV = Math.max(0, (H - totalH) / Math.max(1, best.rows.length + 1));
    let y = gapV;
    for (const r of best.rows) {
      const startX = (W - r.w) / 2 + gap;
      let x = startX;
      for (const cell of r.items) {
        placed.push(
          Object.assign({}, cell.it, {
            fs: cell.fs,
            x: x + cell.w / 2 - gap,
            y: y + r.h / 2,
            w: cell.w - gap * 2,
            h: r.h - gap * 1.2,
          })
        );
        x += cell.w;
      }
      y += r.h + gapV;
    }
    return { placed, mode: 'flow', factor: best.factor };
  }

  /**
   * 统一压平字号差：螺旋排布时个别字会被单独缩小（避免放不下），
   * 打破了"最大与最小相差 ≤20%"的约定。这里把所有字按同一比例缩小，
   * 只缩不放，既保住比例，也不会造成重叠。
   */
  function flattenSpread(placed, measure) {
    if (placed.length < 2) return placed;
    const sizes = placed.map((p) => p.fs);
    const mx = Math.max.apply(null, sizes);
    const mn = Math.min.apply(null, sizes);
    const LIMIT = 1 / COMPRESS;                 // = 1/0.85 ≈ 1.176
    if (mx / mn <= LIMIT + 1e-6) return placed;
    // 把 [mn, mx] 线性压到 [mn, mn×LIMIT]：小数不动，大数压下来，只缩不放
    const span = mx - mn;
    // 把 [mn, mx] 线性映射到 [mn, mn×LIMIT]：小数不动，大数压下来
    const k = span > 0 ? (mn * (LIMIT - 1)) / span : 0;
    return placed.map((p) => {
      const fs = Math.max(MIN_FS, mn + (p.fs - mn) * k);
      const w = measure(p.ch, fs) + 8;
      const h = fs * 1.16;
      return Object.assign({}, p, { fs, w, h });
    });
  }

  function computeLayout(items, W, H, measure, opts) {
    const o = opts || {};
    const pad = o.pad !== undefined ? o.pad : 6;
    const S = Math.min(W, H);
    const cx = W / 2;
    const cy = H * (o.cyRatio || 0.48);
    const rand = mulberry32((o.seed || 1) * 2654435761);
    const phase = rand() * Math.PI * 2;
    const b = Math.max(1.2, S / 260); // 螺线半径增长（px/rad）
    const grid = new Grid(W, H, Math.max(28, Math.round(S / 16)));
    const placed = [];
    const overflow = [];

    // ① 先把各字的"权重"压到 [COMPRESS, 1]（差距 ≤ 20%），画面不再替学生做判断
    // ② 再按候选数量自适应定一个全局字号：保证再多的字也装得下，且不会大到出框
    const weighted = items.slice().map((it) => {
      const len = Math.max(1, [...String(it.ch)].length);
      return { it, w: compressK(it.k) / K_TOP, len };
    });
    const budget = 0.45 * W * H;                       // 允许的"墨水面积"
    const denom = weighted.reduce((a, x) => a + Math.pow(x.w / Math.sqrt(x.len), 2), 0) || 1;
    // 再封顶：最大的字不超过 0.25×min(W,H)，避免字少时字大到出框
    const lambda = Math.min(Math.sqrt(budget / (1.16 * denom)), K_TOP * S);
    const list = weighted
      .map((x) => Object.assign({}, x.it, { fs: Math.max(MIN_FS, (lambda * x.w) / Math.sqrt(x.len)) }))
      .sort((a, b2) => b2.k - a.k || b2.c - a.c || a.rank - b2.rank);

    for (const it of list) {
      const base = it.fs;
      let done = false;
      for (const shrink of [1, 0.92, 0.85, 0.78, 0.72]) {
        const fs = Math.max(MIN_FS, base * shrink);
        const w = measure(it.ch, fs) + 8;
        const h = fs * 1.16;
        // 从"已占用面积的等效半径"起步，跳过必然撞车的中心区；
        // 半径越大步长越密（按弧长 5px 采样），避免外圈漏空。
        const occupied = placed.reduce((a, p) => a + p.w * p.h, 0);
        const rStart = Math.sqrt(occupied / Math.PI) * 0.75;
        let t = Math.max(0, (rStart - 6) / b);
        let guard = 0;
        while (t < Math.PI * 2 * 22 && guard++ < 4000) {
          const r = 6 + b * t;
          const ang = t + phase;
          const x = cx + r * Math.cos(ang) * 1.16;
          const y = cy + r * Math.sin(ang) * 0.84;
          t += Math.min(0.14, 5 / Math.max(10, r));
          if (x - w / 2 < pad || x + w / 2 > W - pad) continue;
          if (y - h / 2 < pad || y + h / 2 > H - pad) continue;
          const box = { x: x - w / 2, y: y - h / 2, w, h };
          if (grid.collide(box, 3)) continue;
          grid.add(box, 3);
          placed.push(Object.assign({}, it, { fs, x, y, w, h }));
          done = true;
          break;
        }
        if (done) break;
      }
      if (!done) overflow.push(it);
    }

    const cover = placed.reduce((a, p) => a + p.w * p.h, 0) / (W * H);
    // 放不下的太多，或过于拥挤 → 走流式布局，保证每个字都能看见
    if (overflow.length > 0 || cover > 0.62) {
      const flow = flowLayout(list, W, H, measure, 10);
      if (flow.placed.length >= placed.length) {
        return { placed: flattenSpread(flow.placed, measure), mode: 'flow', factor: flow.factor };
      }
    }
    return { placed: flattenSpread(placed, measure), mode: 'spiral', overflow };
  }

  return { computeLayout, flowLayout, mulberry32, compressK, K_TOP, K_BOT, COMPRESS, MIN_FS };
});
