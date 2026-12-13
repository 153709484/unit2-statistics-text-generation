/**
 * public/js/host.js — 主持端
 */
(function () {
  const CL = window.NCV;
  const $ = (id) => document.getElementById(id);
  const qs = new URLSearchParams(location.search);
  const token = qs.get('t') || '';

  let state = null;
  let net = null;
  let board = null;
  let authMask = null;

  if (!token) {
    document.body.innerHTML =
      '<div style="padding:40px;font-family:system-ui;line-height:1.8">' +
      '<h2>需要主持人口令</h2><p>请从启动窗口或服务器控制台复制带 <code>?t=</code> 的完整链接打开本页。</p></div>';
    return;
  }

  // 任何写接口（开始/确认/改配置/换语料）都要带口令，统一在请求层注入
  CL.setToken(token);

  // ---------- 连接 ----------
  board = new window.Board($('board'));

  CL.connect({
    role: 'host',
    token: token,
    onState: (s) => {
      state = s;
      board.render(s);
      renderControls(s);
      renderCorpora(s);
      renderRoster(s);
      renderBarLeft(s);
    },
    onEvent: (type, d) => {
      if (type === 'reveal') {
        board.showReveal(d);
        renderControls({ phase: 'revealed', round: state && state.round, sentence: d.sentence });
        if (d.canNext === false) {
          $('btnNext').textContent = d.endReason === 'deadEnd' ? '结束本句（无后继）' : '结束本句（已达上限）';
        } else {
          $('btnNext').textContent = '下一轮 →';
        }
      } else if (type === 'progress') {
        updateCounts(d);
      } else if (type === 'students') {
        if (d && d.counts) updateCounts({ counts: d.counts });
      } else if (type === 'notice' && d && d.msg) {
        CL.toast(d.msg);
      }
    },
    onMode: (m) => {
      const el = $('barLeft');
      if (m === 'poll') {
        el.textContent = '实时连接已降级为轮询（功能不受影响）';
      } else if (m === 'offline') {
        el.dataset.conn = 'off';
        el.textContent = '与服务器断开，正在自动重连…';
      } else if (m === 'sse' && el.dataset.conn === 'off') {
        // 状态栏文字交给下一次 state 刷新，这里只提示一句
        delete el.dataset.conn;
        CL.toast('已重新连上');
      }
    },
  });

  // ---------- 口令失效 ----------
  CL.onAuthFail = showAuthMask;
  // EventSource 的 error 事件拿不到状态码，必须自己探一次活，
  // 否则口令错了会一直显示"与服务器断开，正在自动重连…"，把口令问题误判成网络问题。
  CL.get('/api/state?role=host').then((r) => {
    if (r.status === 401) showAuthMask();
  });

  // ---------- 网络信息 ----------
  function loadNet() {
    CL.get('/api/net').then((r) => {
      if (!r.ok || !r.data) return;
      net = r.data;
      $('netUrl').textContent = net.net.student;
      $('qrImg').src = '/api/qr?text=' + encodeURIComponent(net.net.student) + '&s=6';
      const fw = net.firewall;
      $('netMsg').className = 'net-msg ' + (fw.ok ? 'ok' : 'warn');
      $('netMsg').textContent = fw.ok
        ? '防火墙已放行，学生扫码即可进入'
        : '若学生打不开：点「一键放行」，或允许 Windows 弹窗中的访问';
      $('netUrl').onclick = () => {
        navigator.clipboard && navigator.clipboard.writeText(net.net.student);
        CL.toast('已复制学生端网址');
      };
      if (net.net.ips.length > 1) {
        $('netMsg').textContent += '｜备用地址：' + net.net.ips.slice(1).map((x) => x.ip).join('、');
      }
    });
  }
  loadNet();
  setInterval(loadNet, 60000);

  $('btnSelftest').onclick = () => {
    CL.post('/api/net/selftest', {}).then((r) => {
      if (!r.ok || !r.data) return CL.toast('自检创建失败');
      const { code, url } = r.data;
      const mask = document.createElement('div');
      mask.className = 'modal-mask';
      mask.innerHTML =
        '<div class="modal" style="max-width:560px">' +
        '<h3>网络自检</h3>' +
        '<p class="small muted" style="line-height:1.7">让任意几台学生机打开下面的网址（或直接用手机扫二维码后再点这个链接）。' +
        '这里会实时显示已连通的机器数——如果有人打不开，说明机房网络隔离，需要换热点或换网段。</p>' +
        '<div style="font-size:17px;font-weight:900;color:var(--brand);word-break:break-all;margin:12px 0" id="stUrl">' +
        CL.esc(url) +
        '</div>' +
        '<div style="text-align:center"><div style="font-size:40px;font-weight:900" id="stCount">0</div>' +
        '<div class="small muted">台机器已连通</div></div>' +
        '<div class="up-actions"><button class="btn" id="stClose">关闭</button></div>' +
        '</div>';
      document.body.appendChild(mask);
      const close = () => {
        clearInterval(timer);
        mask.remove();
      };
      mask.querySelector('#stClose').onclick = close;
      mask.onclick = (e) => {
        if (e.target === mask) close();
      };
      const timer = setInterval(() => {
        CL.get('/api/net/selftest?code=' + encodeURIComponent(code)).then((rr) => {
          if (rr.ok && rr.data) {
            const el = mask.querySelector('#stCount');
            if (el) el.textContent = Math.max(0, rr.data.hits);
          }
        });
      }, 1200);
    });
  };

  $('btnFw').onclick = () => {
    CL.post('/api/host/firewall', {}).then((r) => {
      if (r.status === 401) return; // 遮罩已经说明原因
      if (r.ok && r.data) {
        CL.toast(r.data.msg || '已尝试放行');
        loadNet();
      } else {
        const msg = (r.data && r.data.msg) || '';
        CL.toast(msg || '放行失败：可右键 start.bat →「以管理员身份运行」再试', 4000);
      }
    });
  };

  // ---------- 控制 ----------
  function act(action, extra) {
    return CL.post('/api/host/action', Object.assign({ action }, extra || {})).then((r) => {
      if (r.status === 401) return r; // 口令问题由遮罩统一提示，不再叠一层 toast
      if (!r.ok) {
        const e = r.data && r.data.error;
        CL.toast(
          e === 'BAD_PHASE'
            ? '当前阶段不能执行这个操作'
            : e === 'INVALID_START'
            ? '这个起始词不在语料里，换一个试试'
            : '操作失败：' + (e || r.status)
        );
      } else if (r.data && r.data.snapshot) {
        state = r.data.snapshot;
        board.render(state);
        renderControls(state);
        renderRoster(state);
      }
      return r;
    });
  }

  $('btnStart').onclick = () => {
    const ch = ($('startChar').value || '').trim();
    if (!ch) return CL.toast('先输入一个起始字');
    act('start', { startChar: ch });
  };
  $('btnLock').onclick = () => act('lock');
  $('btnReveal').onclick = () => act('reveal');
  $('btnNext').onclick = () => {
    const btnText = $('btnNext').textContent;
    if (btnText.indexOf('结束本句') === 0) act('end', { reason: 'hostEnd' });
    else act('next');
  };
  $('btnReset').onclick = () => {
    if (confirm('确定重置本句？当前句子与记录会清空，学生名单保留。')) act('reset');
  };

  function renderControls(s) {
    if (!s) return;
    const phase = s.phase;
    const hasRound = !!s.round;
    $('btnStart').disabled = !(phase === 'idle' || phase === 'ended');
    $('btnLock').disabled = phase !== 'voting';
    $('btnReveal').disabled = !(phase === 'voting' || phase === 'locked');
    $('btnNext').disabled = phase !== 'revealed';
    if (phase === 'revealed' && s.canNext === false) {
      $('btnNext').textContent = s.endReasonNext === 'maxLen' ? '结束本句（已达上限）' : '结束本句（无后继）';
    } else {
      $('btnNext').textContent = '下一轮 →';
    }

    const hints = {
      idle: '先选起始字，点「开始本轮」。学生会看到第一轮词云。',
      voting: '学生投票中。可以「锁定投票」提前截止，或直接「确认落屏」。',
      locked: '投票已截止，点「确认落屏」公布票型，句子会追加得票最多的字。',
      revealed: '已揭晓。讲评完后点「下一轮」，用落屏的字继续预测。',
      ended: '本句结束。换一个起始字可以重新开始。',
    };
    $('flowHint').textContent = hints[phase] || '';
    if (s.round) $('startChar').value = s.round.prev || $('startChar').value;

    // 投屏模式下的浮条跟着一起变灰，避免按了没反应
    if ($('pbLock')) {
      $('pbLock').disabled = $('btnLock').disabled;
      $('pbReveal').disabled = $('btnReveal').disabled;
      $('pbNext').disabled = $('btnNext').disabled;
      $('pbNext').textContent = $('btnNext').textContent;
    }
  }

  function updateCounts(d) {
    if (!d || !state) return;
    if (d.counts) {
      state.counts = d.counts;
      const c = d.counts;
      const stats = document.querySelector('.board-stats');
      if (stats) {
        stats.innerHTML =
          '<span class="bs">已投 <b>' + c.voted + '</b> 人</span>' +
          '<span class="bs gray">在线 ' + c.online + ' 人</span>' +
          '<span class="bs gray">进入过 ' + c.joined + ' 人</span>';
      }
      $('rosterCount').textContent = c.joined + ' 人 / 在线 ' + c.online;
    }
  }

  function renderBarLeft(s) {
    if (!s) return;
    const c = s.counts || {};
    $('barLeft').textContent = '会话 ' + s.sessionId + '　在线 ' + (c.online || 0) + ' 人';
  }

  // ---------- 语料 ----------
  function renderCorpora(s) {
    const sel = $('corpusSelect');
    if (!s || !s.corpora) return;
    if (sel.dataset.built !== String(s.corpora.length) + s.corpus.id) {
      sel.innerHTML = s.corpora
        .map((c) => '<option value="' + c.id + '"' + (c.id === s.corpus.id ? ' selected' : '') + '>' + CL.esc(c.name) + '</option>')
        .join('');
      sel.dataset.built = String(s.corpora.length) + s.corpus.id;
    } else {
      sel.value = s.corpus.id;
    }
    const st = s.corpus.stats;
    const u = s.corpus.unit || '字';
    $('corpusStat').innerHTML =
      '共 ' + st.hanzi + ' 字　' + u + '表 ' + st.chars + ' 个' +
      '<br/>共现 ' + st.distinctPairs + ' 条　最长后继 ' + st.maxOut + ' 个';
    applyUnit(s.corpus.granularity);
    const inp = $('startChar');
    if (inp && document.activeElement !== inp) {
      const pool = s.corpus.startPool || s.corpus.starts || [];
      if (pool.length && pool.indexOf(inp.value) < 0) inp.value = s.corpus.starts[0] || pool[0];
    }
    $('startSuggests').innerHTML = (s.corpus.starts || [])
      .map((ch) => '<b data-ch="' + CL.esc(ch) + '" title="点一下填进起始' + (s.corpus.unit || '字') + '">' + CL.esc(ch) + '</b>')
      .join('');
    $('startSuggests').querySelectorAll('b').forEach((b) => {
      b.onclick = () => {
        $('startChar').value = b.dataset.ch;
      };
    });

    // "更多起始字"下拉：语料里所有能继续往下接的字，按后继多少排好序
    const all = $('startAll');
    const pool = s.corpus.startPool || s.corpus.starts || [];
    if (all && all.dataset.built !== s.corpus.id + ':' + pool.length) {
      all.innerHTML =
        '<option value="__none">更多' + (s.corpus.unit || '字') + '…（' + pool.length + '）</option>' +
        pool.map((ch) => '<option value="' + CL.esc(ch) + '">' + CL.esc(ch) + '</option>').join('');
      all.dataset.built = s.corpus.id + ':' + pool.length;
      all.value = '__none';
    }
    // 语料小的时候（课本 6.1 这份只有 17 个起始字），下拉里的字跟上面那排按钮完全一样，
    // 摆着反而让人以为"还有更多"。这种情况直接收起来，把整行留给"随机"。
    if (all) {
      const dup = pool.length <= (s.corpus.starts || []).length;
      all.style.display = dup ? 'none' : '';
      const wrap = $('startMore');
      if (wrap && wrap.classList) wrap.classList.toggle('solo', dup);
    }
  }

  // 选了下拉里的字 → 直接填进输入框，方便马上点「开始本轮」
  $('startAll').onchange = (e) => {
    const v = e.target.value;
    if (v && v !== '__none') $('startChar').value = v;
    e.target.value = '__none'; // 选完回到占位项，避免下拉一直显示上一次的选择
  };
  // 随机：从当前语料的起始字池里挑一个
  $('btnRandomStart').onclick = () => {
    const pool = (state && state.corpus && (state.corpus.startPool || state.corpus.starts)) || [];
    if (!pool.length) return CL.toast('当前语料还没有可用起始字');
    $('startChar').value = pool[(Math.random() * pool.length) | 0];
  };

  $('corpusSelect').onchange = (e) => {
    const id = e.target.value;
    const back = () => {
      e.target.value = state && state.corpus ? state.corpus.id : '';
    };
    if (!confirm('切换语料会重置当前句子与记录（学生名单保留），继续？')) return back();
    CL.post('/api/host/corpus/select', { id }).then((r) => {
      if (r.status === 401) return back();
      if (!r.ok) {
        back();
        CL.toast(
          r.data && r.data.error === 'NOT_FOUND' ? '服务器上已经没有这个语料了，请重新上传' : '切换语料失败，已恢复原来的选择',
          3000
        );
        return;
      }
      CL.toast('已切换语料');
    });
  };

  // ---------- 上传 ----------
  $('btnUpload').onclick = () => $('upMask').classList.remove('hidden');
  $('upCancel').onclick = () => $('upMask').classList.add('hidden');
  $('upMask').onclick = (e) => {
    if (e.target === $('upMask')) $('upMask').classList.add('hidden');
  };
  $('upFile').onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      $('upText').value = rd.result;
      if (!$('upName').value) $('upName').value = f.name.replace(/\.txt$/i, '');
    };
    rd.readAsText(f, 'utf-8');
  };
  $('upOk').onclick = () => {
    const text = $('upText').value.trim();
    if (text.replace(/[^\u4e00-\u9fa5]/g, '').length < 20) return CL.toast('至少要有 20 个汉字');
    const name = $('upName').value.trim() || '自定义语料';
    CL.post('/api/host/corpus', { name, text }).then((r) => {
      if (r.status === 401 || r.status === 0) {
        // 口令失效/断线时把草稿留住，重新进入后再点一次就行，别让老师白粘一段文本
        try {
          sessionStorage.setItem('pnc.upDraft', JSON.stringify({ name: name, text: text }));
        } catch (e) {}
        return;
      }
      if (!r.ok) {
        CL.toast(r.data && r.data.error === 'TOO_SHORT' ? '文本太短，至少 20 个汉字' : '导入失败', 3000);
        return;
      }
      try {
        sessionStorage.removeItem('pnc.upDraft');
      } catch (e) {}
      $('upMask').classList.add('hidden');
      $('upText').value = '';
      CL.toast('已导入「' + r.data.corpus.name + '」，点击语料下拉框切换使用');
      loadNet();
    });
  };

  // 上次因口令失效没导成功的草稿，重新进入后自动回填
  (function restoreDraft() {
    let d = null;
    try {
      d = JSON.parse(sessionStorage.getItem('pnc.upDraft') || 'null');
    } catch (e) {}
    if (!d || !d.text) return;
    $('upText').value = d.text;
    if (d.name) $('upName').value = d.name;
    $('upMask').classList.remove('hidden');
    CL.toast('上次上传没成功，内容已保留，口令恢复后再点一次「导入」', 4000);
  })();

  // ---------- 名单 ----------
  function renderRoster(s) {
    if (!s || !s.students) return;
    const list = s.students;
    const online = list.filter((x) => x.online).length;
    $('rosterCount').textContent = list.length + ' 人 / 在线 ' + online;
    const box = $('rosterList');
    if (!list.length) {
      box.innerHTML = '<div class="empty-tip">还没有学生进入<br />让他们扫码，或手动输入网址</div>';
      return;
    }
    box.innerHTML = list
      .slice()
      .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || b.wins - a.wins)
      .map(
        (x) =>
          '<div class="stu' + (x.online ? '' : ' off') + '">' +
          '<span class="nm">' + CL.esc(x.name) + '</span>' +
          (x.wins ? '<span class="w">' + x.wins + '✓</span>' : '') +
          '<span class="vt">' + CL.esc(x.vote || '') + '</span>' +
          '</div>'
      )
      .join('');
  }

  // ---------- 导出 ----------
  $('btnExport').onclick = () => window.open('/api/export.csv?t=' + encodeURIComponent(token), '_blank');
  $('btnExportJson').onclick = () => window.open('/api/export.json?t=' + encodeURIComponent(token), '_blank');
  $('btnScreen').onclick = () => window.open('/screen?t=' + encodeURIComponent(token), '_blank', 'width=1280,height=760');

  // ---------- 配置 ----------
  function applyCfg(c, force) {
    if (!c) return;
    const num = (id, v) => {
      if (force || document.activeElement !== $(id)) $(id).value = v;
    };
    num('cfgAutoLock', c.autoLockSec);
    num('cfgMaxLen', c.maxLen);
    num('cfgMaxChars', c.maxCloudChars);
    const u = $('cfgUnit');
    if (u && (force || document.activeElement !== u)) {
      u.value = c.granularity === 'char' || c.granularity === 'word' ? c.granularity : '';
    }
    $('cfgStrict').checked = !!c.strictCandidates;
    $('cfgPad').checked = !!c.padDistractors;
    $('cfgChange').checked = !!c.allowChangeVote;
    const ss = $('cfgShowSentence');
    if (ss) ss.checked = !!c.showSentence;
  }

  /** 粒度变化时同步：标题、输入框长度、流程提示 */
  function applyUnit(g) {
    const word = g === 'word';
    const lb = $('startLabel');
    if (lb) lb.textContent = word ? '起始词' : '起始字';
    const inp = $('startChar');
    if (inp) {
      inp.maxLength = word ? 8 : 1;
      if (word) inp.title = '可以输入一个词，如「语义」「自然语言」';
      else inp.title = '';
      if ([...inp.value].length > inp.maxLength) inp.value = [...inp.value].slice(0, inp.maxLength).join('');
    }
    const mu = $('maxLenUnit');
    if (mu) mu.textContent = word ? '词' : '字';
    const sel = $('cfgUnit');
    if (sel) sel.value = g === 'word' ? 'word' : g === 'char' ? 'char' : '';
  }

  function bindCfg(id, key, isCheck) {
    const el = $(id);
    el.onchange = () => {
      const strLike = key === 'granularity';
      const val = isCheck ? el.checked : strLike ? el.value : Number(el.value);
      CL.post('/api/host/config', { [key]: val }).then((r) => {
        // 失败时服务器不会推送 state，只能拿本地最后一份快照回滚，否则 UI 会一直说谎
        if (r.status === 401) return applyCfg(state && state.config, true);
        if (!r.ok || !r.data || !r.data.config) {
          CL.toast('设置没保存上，已恢复原来的值', 2600);
          return applyCfg(state && state.config, true);
        }
        if (state) state.config = r.data.config;
        applyCfg(r.data.config, true); // 服务器会做范围钳制，以它为准
      });
    };
  }
  bindCfg('cfgShowSentence', 'showSentence', true);
  bindCfg('cfgAutoLock', 'autoLockSec');
  bindCfg('cfgMaxLen', 'maxLen');
  bindCfg('cfgMaxChars', 'maxCloudChars');
  bindCfg('cfgStrict', 'strictCandidates', true);
  bindCfg('cfgPad', 'padDistractors', true);
  bindCfg('cfgChange', 'allowChangeVote', true);
  bindCfg('cfgUnit', 'granularity');

  function syncCfg(s) {
    if (!s || !s.config) return;
    applyCfg(s.config, false);
  }
  const origRender = renderCorpora;
  renderCorpora = function (s) {
    origRender(s);
    syncCfg(s);
  };

  // ---------- 投屏 ----------
  function toggleProj() {
    document.body.classList.toggle('proj');
    CL.toast(document.body.classList.contains('proj') ? '已进入投屏模式（按 P 退出）' : '已退出投屏模式');
  }
  $('btnProj').onclick = toggleProj;
  // 投屏浮条：转发到主控件，行为完全一致
  $('pbLock').onclick = () => $('btnLock').onclick();
  $('pbReveal').onclick = () => $('btnReveal').onclick();
  $('pbNext').onclick = () => $('btnNext').onclick();
  $('pbExit').onclick = toggleProj;
  $('btnFull').onclick = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen && document.documentElement.requestFullscreen();
    else document.exitFullscreen && document.exitFullscreen();
  };
  document.addEventListener('keydown', (e) => {
    // 口令失效遮罩开着时，空格绝不能把课推进下一轮
    if (document.body.classList.contains('auth-lock')) return;
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();
    if (k === 'p') toggleProj();
    else if (k === 'f') $('btnFull').onclick();
    else if (k === 'l') {
      if (!$('btnLock').disabled) $('btnLock').onclick();
    } else if (k === ' ') {
      e.preventDefault();
      if (!$('btnReveal').disabled) $('btnReveal').onclick();
      else if (!$('btnNext').disabled) $('btnNext').onclick();
      else if (!$('btnStart').disabled) $('btnStart').onclick();
    }
  });

  // ---------- 口令失效遮罩 ----------
  function showAuthMask() {
    if (authMask) return; // 幂等：无论多少请求失败，只弹一次
    authMask = document.createElement('div');
    authMask.className = 'modal-mask';
    authMask.style.zIndex = '500'; // 盖过上传弹窗
    authMask.innerHTML =
      '<div class="modal" style="max-width:520px">' +
      '<h3>主持人口令已失效</h3>' +
      '<p class="small muted" style="line-height:1.75">服务器重启后口令会重新生成，本页手里的旧口令不能再用。' +
      '回到启动的那个黑色窗口，复制「主持端（本机）」整条网址粘到下面即可。</p>' +
      '<input type="text" id="authInput" autocomplete="off" spellcheck="false" placeholder="粘贴新口令或整条链接，例如 KVQGMM" ' +
      'style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid var(--line);' +
      'background:var(--panel);color:var(--ink);font-size:16px;letter-spacing:1px" />' +
      '<div class="up-actions"><button class="btn btn-primary" id="authOk">用新口令重新进入</button></div>' +
      '<p class="small muted" style="margin-top:10px">课堂数据不会丢：句子、轮次、票数都存在服务器上。学生端也不用刷新。</p>' +
      '</div>';
    document.body.appendChild(authMask);
    document.body.classList.add('auth-lock');

    const inp = authMask.querySelector('#authInput');
    setTimeout(() => inp.focus(), 30);
    const go = () => {
      let v = String(inp.value || '').trim();
      const m = v.match(/[?&]t=([A-Za-z0-9]+)/); // 允许直接粘整条链接
      if (m) v = m[1];
      v = v.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (!v) return inp.focus();
      location.replace('/host?t=' + encodeURIComponent(v)); // replace：坏链接别留在历史里
    };
    authMask.querySelector('#authOk').onclick = go;
    inp.onkeydown = (e) => {
      if (e.key === 'Enter') go();
    };
  }
})();
