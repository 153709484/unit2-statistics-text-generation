/**
 * public/js/fireworks.js — 猜中时的烟花
 * 只在本机播放，不广播；2.6 秒后移除 canvas，避免长期占用。
 */
(function () {
  const reduced =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function play(opts) {
    if (reduced) return confetti();
    const o = opts || {};
    const dur = o.duration || 2600;
    const cv = document.createElement('canvas');
    cv.className = 'fx-canvas';
    cv.style.cssText =
      'position:fixed;inset:0;pointer-events:none;z-index:9999;width:100%;height:100%';
    document.body.appendChild(cv);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = window.innerWidth;
    const H = window.innerHeight;
    cv.width = W * dpr;
    cv.height = H * dpr;
    const ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);

    const bursts = [
      { at: 0, x: W * 0.28, y: H * 0.34, hue: 46 },
      { at: 260, x: W * 0.72, y: H * 0.3, hue: 195 },
      { at: 520, x: W * 0.5, y: H * 0.24, hue: 330 },
      { at: 900, x: W * 0.42, y: H * 0.52, hue: 12 },
    ];
    const parts = [];
    const start = performance.now();

    function spawn(b) {
      const n = 78;
      for (let i = 0; i < n; i++) {
        const a = (Math.PI * 2 * i) / n + Math.random() * 0.16;
        const sp = 2.2 + Math.random() * 5.4;
        parts.push({
          x: b.x,
          y: b.y,
          px: b.x,
          py: b.y,
          vx: Math.cos(a) * sp,
          vy: Math.sin(a) * sp - 1.1,
          life: 1,
          decay: 0.008 + Math.random() * 0.008,
          hue: b.hue + (Math.random() * 26 - 13),
          w: 1.2 + Math.random() * 2.1,
        });
      }
    }

    let done = false;
    function frame(now) {
      const t = now - start;
      for (const b of bursts) {
        if (!b.done && t >= b.at) {
          b.done = true;
          spawn(b);
        }
      }
      ctx.clearRect(0, 0, W, H);
      ctx.globalCompositeOperation = 'lighter';
      for (const p of parts) {
        if (p.life <= 0) continue;
        p.px = p.x;
        p.py = p.y;
        p.vy += 0.035;
        p.vx *= 0.985;
        p.vy *= 0.985;
        p.x += p.vx;
        p.y += p.vy;
        p.life -= p.decay;
        ctx.strokeStyle = 'hsla(' + p.hue + ',100%,' + (58 + p.life * 22) + '%,' + Math.max(0, p.life) + ')';
        ctx.lineWidth = p.w;
        ctx.beginPath();
        ctx.moveTo(p.px, p.py);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
      ctx.globalCompositeOperation = 'source-over';
      if (t < dur) {
        requestAnimationFrame(frame);
      } else if (!done) {
        done = true;
        cv.remove();
      }
    }
    requestAnimationFrame(frame);
    setTimeout(() => cv.remove(), dur + 200);
  }

  /** 低动效偏好：用 CSS 彩带代替 */
  function confetti() {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9999;overflow:hidden';
    for (let i = 0; i < 26; i++) {
      const d = document.createElement('i');
      const hue = [46, 195, 330, 12][i % 4];
      d.style.cssText =
        'position:absolute;top:-20px;left:' +
        (Math.random() * 100).toFixed(1) +
        '%;width:8px;height:14px;background:hsl(' +
        hue +
        ',95%,60%);border-radius:2px;animation:fx-fall ' +
        (1.2 + Math.random() * 0.9).toFixed(2) +
        's linear forwards';
      wrap.appendChild(d);
    }
    const style = document.createElement('style');
    style.textContent = '@keyframes fx-fall{to{transform:translateY(105vh) rotate(540deg)}}';
    document.head.appendChild(style);
    document.body.appendChild(wrap);
    setTimeout(() => wrap.remove(), 2400);
  }

  window.Fireworks = { play };
})();
