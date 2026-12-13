/** public/js/screen.js — 纯投屏页（无控件，双屏时单独开窗口） */
(function () {
  const CL = window.NCV;
  const qs = new URLSearchParams(location.search);
  const token = qs.get('t') || '';
  const board = new window.Board(document.getElementById('board'));

  if (!token) {
    document.body.innerHTML =
      '<div style="padding:40px;font-family:system-ui">缺少主持人口令：请用 <code>/screen?t=口令</code> 打开。</div>';
    return;
  }

  // 断线角标：投屏时老师一眼能看到"是我网络断了，不是程序坏了"
  const badge = document.createElement('div');
  badge.id = 'connBadge';
  badge.style.cssText =
    'position:fixed;right:16px;bottom:14px;z-index:99;padding:6px 12px;border-radius:999px;' +
    'font:500 13px/1.4 system-ui,sans-serif;background:#3a2a12;color:#ffd48a;border:1px solid #7a5a1e;' +
    'opacity:0;transition:opacity .25s;pointer-events:none';
  badge.textContent = '连接中断，正在重连…';
  document.body.appendChild(badge);

  CL.setToken(token);
  // 投屏页没有控件，不弹输入框（会挡住大屏），只把角标说清楚
  CL.onAuthFail = () => {
    badge.textContent = '主持人口令已失效：请在主持端重新打开投屏页';
    badge.style.opacity = '1';
  };
  // EventSource 拿不到状态码，探一次活才能分辨"口令错"和"网络断"
  CL.get('/api/state?role=screen').then((r) => {
    if (r.status === 401) CL.onAuthFail();
  });

  CL.connect({
    role: 'screen',
    token: token,
    onState: (s) => board.render(s),
    onEvent: (type, d) => {
      if (type === 'reveal') board.showReveal(d);
      else if (type === 'ended' && d) board.render(Object.assign({}, board.state || {}, { phase: 'ended', sentence: d.sentence, endReason: d.reason }));
    },
    onMode: (m) => {
      badge.style.opacity = m === 'offline' ? '1' : '0';
    },
  });
})();
