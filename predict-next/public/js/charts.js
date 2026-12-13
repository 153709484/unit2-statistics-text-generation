/**
 * public/js/charts.js — 饼图（环图）与双系列柱状图
 * 纯 SVG / DOM，无依赖；投影下清晰、动画轻量。
 */
(function () {
  const PALETTE = [
    '#2f56d6', '#ff8a3d', '#0f9d8f', '#7048e8', '#1c7ed6',
    '#c2255c', '#2b8a3e', '#e8590c', '#5f3dc4', '#0b7285',
    '#d6336c', '#74b816', '#4c6ef5', '#f76707', '#12b886',
  ];

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /** 环图：rows 已按票数降序 */
  function pie(el, rows, total) {
    el.innerHTML = '';
    const W = 400;
    const H = 300;
    const cx = W / 2;
    const cy = H / 2;
    const R = 100;
    const thick = 30;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('class', 'pie-svg');

    const sum = rows.reduce((a, r) => a + r.votes, 0);
    if (!sum) {
      const t = document.createElementNS(svgNS, 'text');
      t.setAttribute('x', cx);
      t.setAttribute('y', cy);
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('class', 'pie-empty');
      t.textContent = '本轮无人投票';
      svg.appendChild(t);
      el.appendChild(svg);
      return;
    }

    const C = 2 * Math.PI * R;
    let acc = 0;
    const slices = [];
    rows.forEach((r, i) => {
      if (!r.votes) return;
      const len = (r.votes / sum) * C;
      const g = document.createElementNS(svgNS, 'g');
      g.setAttribute('transform', 'translate(' + cx + ',' + cy + ') rotate(-90)');
      const c = document.createElementNS(svgNS, 'circle');
      c.setAttribute('r', R);
      c.setAttribute('fill', 'none');
      c.setAttribute('stroke', PALETTE[i % PALETTE.length]);
      c.setAttribute('stroke-width', thick);
      c.setAttribute('stroke-dasharray', '0 ' + C);
      c.setAttribute('stroke-dashoffset', String(-acc));
      c.setAttribute('stroke-linecap', 'butt');
      g.appendChild(c);
      svg.appendChild(g);
      slices.push({ circle: c, len, start: acc, share: r.votes / sum, row: r, color: PALETTE[i % PALETTE.length] });
      acc += len;
    });

    // 中心数字
    const t1 = document.createElementNS(svgNS, 'text');
    t1.setAttribute('x', cx);
    t1.setAttribute('y', cy - 2);
    t1.setAttribute('text-anchor', 'middle');
    t1.setAttribute('class', 'pie-total');
    t1.textContent = String(sum);
    const t2 = document.createElementNS(svgNS, 'text');
    t2.setAttribute('x', cx);
    t2.setAttribute('y', cy + 20);
    t2.setAttribute('text-anchor', 'middle');
    t2.setAttribute('class', 'pie-sub');
    t2.textContent = '票';
    svg.appendChild(t1);
    svg.appendChild(t2);

    // 引线标签（只标占比 ≥8% 的，最多 6 个）
    const labelled = slices.filter((s) => s.share >= 0.08).slice(0, 6);
    labelled.forEach((s) => {
      const mid = ((s.start + s.len / 2) / C) * Math.PI * 2 - Math.PI / 2;
      const x1 = cx + Math.cos(mid) * (R + thick / 2 + 2);
      const y1 = cy + Math.sin(mid) * (R + thick / 2 + 2);
      const dir = Math.cos(mid) >= 0 ? 1 : -1;
      let x2 = cx + Math.cos(mid) * (R + thick / 2 + 16) + dir * 10;
      const y2 = cy + Math.sin(mid) * (R + thick / 2 + 16);
      // 收进画布，避免标签被裁掉
      x2 = dir > 0 ? Math.min(x2, W - 62) : Math.max(x2, 62);
      const line = document.createElementNS(svgNS, 'polyline');
      line.setAttribute('points', x1 + ',' + y1 + ' ' + x2 + ',' + y2);
      line.setAttribute('class', 'pie-lead');
      svg.appendChild(line);
      const tx = document.createElementNS(svgNS, 'text');
      tx.setAttribute('x', x2 + dir * 4);
      tx.setAttribute('y', y2 + 4);
      tx.setAttribute('text-anchor', dir > 0 ? 'start' : 'end');
      tx.setAttribute('class', 'pie-label');
      tx.textContent = s.row.ch + ' ' + s.row.votes;
      svg.appendChild(tx);
    });

    el.appendChild(svg);
    // 生长动画
    const dur = 620;
    const t0 = performance.now();
    (function grow(now) {
      const p = Math.min(1, (now - t0) / dur);
      for (const s of slices) {
        const eased = 1 - Math.pow(1 - p, 3);
        const len = s.len * eased;
        s.circle.setAttribute('stroke-dasharray', len + ' ' + (C - len));
      }
      if (p < 1) requestAnimationFrame(grow);
    })(t0);
  }

  /** 双系列横向柱状图：上=班级票数，下=语料概率 */
  function bars(el, rows, total, opts) {
    const maxVotes = Math.max(1, ...rows.map((r) => r.votes));
    const maxP = Math.max(0.0001, ...rows.map((r) => r.p || 0));
    const limit = (opts && opts.limit) || 12;
    const show = rows.slice(0, limit);
    let html = '<div class="bars">';
    show.forEach((r, i) => {
      const wv = (r.votes / maxVotes) * 100;
      const wp = ((r.p || 0) / maxP) * 100;
      const isWin = opts && opts.winner === r.ch;
      html +=
        '<div class="bar-row' + (isWin ? ' is-win' : '') + '">' +
        '<div class="bar-ch" style="color:' + PALETTE[i % PALETTE.length] + '">' + esc(r.ch) + '</div>' +
        '<div class="bar-stack">' +
        '<div class="bar-line"><i class="bar-votes" data-w="' + wv.toFixed(1) + '" style="width:0"></i></div>' +
        '<div class="bar-line"><i class="bar-prob" data-w="' + wp.toFixed(1) + '" style="width:0"></i></div>' +
        '</div>' +
        '<div class="bar-num"><b>' + r.votes + '</b> 票<span>' + ((r.p || 0) * 100).toFixed(0) + '%</span></div>' +
        '</div>';
    });
    if (rows.length > limit) {
      html += '<div class="bars-more">另有 ' + (rows.length - limit) + ' 个候选字未显示（票数很低）</div>';
    }
    html +=
      '</div><div class="bars-legend"><span><i class="lg-votes"></i>班级票数</span><span><i class="lg-prob"></i>语料概率 P(字|前字)</span></div>';
    el.innerHTML = html;
    // 依次生长
    const items = [...el.querySelectorAll('.bar-votes, .bar-prob')];
    items.forEach((it, i) => {
      setTimeout(() => {
        it.style.width = it.dataset.w + '%';
      }, 260 + i * 22);
    });
  }

  window.Charts = { pie, bars, PALETTE };
})();
