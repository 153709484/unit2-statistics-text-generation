/**
 * public/js/sse.js — 连接层
 * SSE 优先，连续失败自动降级为轮询；顺带提供 POST / toast 等小工具
 */
(function () {
  const NCV = (window.NCV = window.NCV || {});

  // ---------- 主持人口令 ----------
  // 写接口一律用请求头带上（不进 URL：不污染历史/Referer/截图）。
  // 学生端从不调用 setToken，因此学生请求永远不会带这个头。
  let hostToken = '';
  let authNotified = false;

  NCV.setToken = function (t) {
    hostToken = String(t == null ? '' : t).trim();
    authNotified = false; // 换了新口令，允许再提示一次
    return NCV;
  };
  NCV.getToken = function () {
    return hostToken;
  };
  /** 页面注册：() => void；未注册时退化为一条 toast */
  NCV.onAuthFail = null;

  function withToken(h) {
    h = h || {};
    if (hostToken) h['X-Host-Token'] = hostToken;
    return h;
  }

  function notifyAuthFail() {
    if (authNotified) return; // 全局只打扰一次
    authNotified = true;
    if (typeof NCV.onAuthFail === 'function') {
      try {
        return NCV.onAuthFail();
      } catch (e) {}
    }
    NCV.toast('主持人口令已失效，请重新打开带口令的链接', 4000);
  }

  function readJson(r) {
    if (r && r.status === 401) notifyAuthFail();
    return r
      .json()
      .then((d) => ({ ok: r.ok, status: r.status, data: d }))
      .catch(() => ({ ok: r.ok, status: r.status, data: null }));
  }

  NCV.post = function (path, body) {
    return fetch(path, {
      method: 'POST',
      headers: withToken({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body || {}),
    })
      .then(readJson)
      .catch(() => ({ ok: false, status: 0, data: null }));
  };

  NCV.get = function (path) {
    return fetch(path, { cache: 'no-store', headers: withToken() })
      .then(readJson)
      .catch(() => ({ ok: false, status: 0, data: null }));
  };

  NCV.toast = function (msg, ms) {
    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), ms || 1800);
  };

  NCV.esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  };

  // ---------- 连接层参数 ----------
  // 服务端每 3s 发一个 beat；10s 收不到任何消息即判定链路已死。
  // 之所以要自己判定：拔网线/切 WiFi 时 TCP 不会报错，浏览器可能几分钟都发现不了。
  const BEAT_TIMEOUT_MS = 10000;
  const WATCHDOG_MS = 2000;
  const UPGRADE_MS = 20000; // 轮询模式下多久试着升级回长连接
  const REOPEN_DELAY_MS = 600;
  const EVENTS = ['hello','state','round','locked','reveal','ended','idle','config','progress','students','notice','beat'];

  /**
   * @param {{role:string, sid?:string, token?:string, onState:Function, onEvent?:Function, onMode?:Function}} o
   * onMode 取值：'sse' 长连接 / 'poll' 轮询兜底 / 'offline' 断线中
   */
  NCV.connect = function (o) {
    let es = null;
    let polling = false;
    let pollTimer = null;
    let lastV = -1;
    let lastBeat = 0;
    let lastTryAt = 0;
    let reopening = false;
    let fails = 0;
    let mode = '';
    const url =
      '/api/events?role=' +
      encodeURIComponent(o.role) +
      (o.sid ? '&sid=' + encodeURIComponent(o.sid) : '') +
      (o.token ? '&t=' + encodeURIComponent(o.token) : '');

    function setMode(m) {
      if (m === mode) return;
      mode = m;
      o.onMode && o.onMode(m);
    }

    function dispatch(type, data) {
      if (type === 'beat') return;
      if (type === 'hello') {
        lastV = data && data.v;
        o.onState && o.onState(data);
        return;
      }
      if (type === 'state') {
        if (data && data.v !== undefined) lastV = data.v;
        o.onState && o.onState(data);
        return;
      }
      o.onEvent && o.onEvent(type, data);
    }

    function stopPolling() {
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
      polling = false;
    }

    function startPolling() {
      if (polling) return;
      polling = true;
      if (es) {
        try {
          es.close();
        } catch (e) {}
        es = null;
      }
      setMode('poll');
      const q =
        '/api/state?role=' +
        encodeURIComponent(o.role) +
        (o.sid ? '&sid=' + encodeURIComponent(o.sid) : '') +
        (o.token ? '&t=' + encodeURIComponent(o.token) : '');
      const tick = function () {
        if (!polling) return;
        NCV.get(q).then(function (r) {
          if (!polling) return;
          if (r.ok && r.data) {
            setMode('poll');
            if (r.data.v !== lastV) {
              lastV = r.data.v;
              o.onState && o.onState(r.data);
            }
          } else {
            setMode('offline');
          }
          pollTimer = setTimeout(tick, 1500);
        });
      };
      tick();
    }

    /** 判定当前连接已死 → 关掉重建（不等浏览器自己慢慢超时） */
    function reopen() {
      if (reopening) return;
      reopening = true;
      if (es) {
        try {
          es.close();
        } catch (e) {}
        es = null;
      }
      fails = 0;
      setMode('offline');
      setTimeout(function () {
        reopening = false;
        lastTryAt = Date.now();
        open();
      }, REOPEN_DELAY_MS);
    }

    function open() {
      if (!window.EventSource) return startPolling();
      let src = null;
      try {
        src = new EventSource(url);
      } catch (e) {
        return startPolling();
      }
      es = src;
      lastBeat = Date.now();
      src.addEventListener('open', function () {
        if (src !== es) return;
        fails = 0;
        lastBeat = Date.now();
        stopPolling();
        setMode('sse');
      });
      EVENTS.forEach(function (type) {
        src.addEventListener(type, function (ev) {
          if (src !== es) return;
          lastBeat = Date.now();
          let data = null;
          try {
            data = JSON.parse(ev.data);
          } catch (e) {}
          dispatch(type, data);
        });
      });
      src.addEventListener('error', function () {
        if (src !== es) return;
        fails++;
        if (src.readyState === 2) {
          // CLOSED：浏览器已放弃重连，由我们接管
          try {
            src.close();
          } catch (e) {}
          if (es === src) es = null;
          if (fails >= 3) startPolling();
          else reopen();
        } else if (fails >= 2) {
          // CONNECTING：还在重试，先标记离线，超时仍不通由看门狗处理
          setMode('offline');
        }
      });
    }

    // 看门狗：只负责三件小事，其余交给 EventSource
    const watchdog = setInterval(function () {
      if (document.hidden) return; // 后台标签页定时器被节流，别误判
      // ① 显示"已连接"却收不到心跳 → 链路已断（拔网线、切 WiFi、路由器重启）
      if (es && es.readyState === 1 && Date.now() - lastBeat > BEAT_TIMEOUT_MS) return reopen();
      // ② 一直卡在 CONNECTING → 不让浏览器无限期地"静默重试"
      if (es && es.readyState === 0 && !reopening && Date.now() - lastBeat > BEAT_TIMEOUT_MS * 2) return reopen();
      // ③ 正用轮询兜底 → 每隔一会儿试着升回长连接
      if (polling && !reopening && Date.now() - lastTryAt > UPGRADE_MS) {
        lastTryAt = Date.now();
        stopPolling();
        open();
      }
    }, WATCHDOG_MS);

    open();
    return {
      close: function () {
        clearInterval(watchdog);
        stopPolling();
        if (es) es.close();
        es = null;
      },
      get polling() {
        return polling;
      },
      get mode() {
        return mode;
      },
    };
  };
})();
