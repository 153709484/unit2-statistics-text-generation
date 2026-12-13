/**
 * public/js/student.js — 学生端逻辑
 * 状态全部由服务端快照驱动；本地只保存"我投了哪个字"，用于判断是否猜中。
 */
(function () {
  const CL = window.NCV;
  const $ = (id) => document.getElementById(id);
  const lite = /[?&]lite=1/.test(location.search);
  if (lite) document.body.classList.add('lite');

  let sid = localStorage.getItem('pnc.sid') || null;
  let me = null;
  let state = null;
  let myVote = null;
  let myRound = -1;
  let clockOffset = 0;
  let shownResultRound = -1;
  let lastWinner = null;
  let wasOffline = false;

  const cloud = new window.WordCloud($('cloud'), { seed: 1 });
  cloud.onHover(onHover);
  cloud.onPick(onPick);

  // ---------- 启动 ----------
  CL.post('/api/join', { sid: sid }).then((r) => {
    if (r.ok && r.data && r.data.sid) {
      sid = r.data.sid;
      localStorage.setItem('pnc.sid', sid);
      applyState(r.data.snapshot);
      connect();
    } else {
      $('roundLabel').textContent = '进入失败，请刷新';
    }
  });

  function connect() {
    CL.connect({
      role: 'student',
      sid: sid,
      onState: applyState,
      onEvent: onEvent,
      onMode: (m) => {
        const chip = $('roundLabel');
        if (chip) chip.dataset.mode = m;
        if (m === 'offline') {
          if (!wasOffline) CL.toast('网络断了，正在自动重连…', 2600);
          wasOffline = true;
        } else if (wasOffline) {
          wasOffline = false;
          CL.toast('已重新连上', 1600);
        }
      },
    });
  }

  // ---------- 模式与评价按钮 ----------
  function initRate() {
    applyMode();
  }

  // ---------- 状态 ----------
  function applyState(s) {
    if (!s) return;
    state = s;
    if (s.serverNow) clockOffset = s.serverNow - Date.now();
    if (s.me) {
      me = s.me;
      $('meChip').textContent = me.name;
    }
    $('votedChip').textContent = (s.counts && s.counts.voted ? s.counts.voted : 0) + ' 人已投';

    applyMode();
    renderSentence(s);
    if (s.round) {
      if (s.round.myRating != null) myRating = s.round.myRating;
    }
    if (s.round && s.round.reviews) lastReviews = s.round.reviews;

    if (s.round) {
      const isNew = s.round.index !== myRound;
      if (isNew) {
        myRound = s.round.index;
        myVote = s.round.myVote || null;
        lastWinner = null;
        cloud.setData(s.round.candidates, { seed: s.round.index * 97 + 13 });
        cloud.setSelected(myVote);
      } else if (!myVote && s.round.myVote) {
        myVote = s.round.myVote;
        cloud.setSelected(myVote);
      }
    } else if (s.phase === 'idle') {
      myRound = -1;
      myVote = null;
      cloud.setData([]);
    }

    renderPhase(s);
  }

  function renderPhase(s) {
    const phase = s.phase;
    $('roundLabel').textContent =
      phase === 'idle'
        ? '等待老师开始'
        : phase === 'ended'
        ? '本句结束'
        : '第 ' + (s.round ? s.round.index : '?') + ' 轮 · 前字「' + (s.round ? s.round.prev : '') + '」';
    $('phaseChip').textContent =
      phase === 'voting' ? '投票中' : phase === 'locked' ? '已截止' : phase === 'revealed' ? '已揭晓' : phase === 'ended' ? '已结束' : '待开始';
    $('phaseChip').className =
      'chip ' + (phase === 'voting' ? '' : phase === 'locked' ? 'warn' : phase === 'revealed' ? 'ok' : 'gray');

    if (phase === 'voting') {
      cloud.setLocked(false);
      if (shownResultRound !== myRound) hideOverlay();
      setHint(
        myVote
          ? '你投了「' + myVote + '」，点别的字可以改投'
          : '点击词云里的字，为下一个字投票'
      );
    } else if (phase === 'locked') {
      cloud.setLocked(true);
      if (shownResultRound !== myRound) {
        showOverlay(
          '<div class="ov-card"><h2>投票已截止</h2>' +
            '<div class="sub">等老师揭晓结果…</div>' +
            '<div class="metrics"><div><b>' + (s.counts ? s.counts.voted : 0) + '</b><span>人已投票</span></div></div></div>'
        );
      }
      setHint('投票已截止，等老师揭晓');
    } else if (phase === 'revealed') {
      cloud.setLocked(true);
      if (shownResultRound !== myRound) {
        // 刷新/重连后补一张简洁的结果卡
        const last = s.sentence && s.sentence.length ? s.sentence[s.sentence.length - 1] : '';
        showOverlay(
          '<div class="ov-card"><h2>本轮落屏</h2>' +
            '<div class="bigword">' + CL.esc(last) + '</div>' +
            '<div class="sub">等老师点「下一轮」</div></div>'
        );
      }
    } else if (phase === 'idle') {
      cloud.setLocked(true);
      showOverlay(
        '<div class="ov-card"><h2>准备开始</h2>' +
          '<div class="sub">老师选定起始' + unit() + '后，第一轮词云就会出现在这里。</div>' +
          '<div class="why">玩法：看到「前字」后，点击你认为<strong>最可能接在后面</strong>的字。' +
          '全班投票最多的字会写进句子，猜中的人会看到烟花。</div></div>'
      );
      setHint('等待老师开始');
    } else if (phase === 'ended') {
      cloud.setLocked(true);
      if (lastWinner === null) showEndedFromState(s);
    }
    startTimer();
  }

  // ---------- 全句显示（由教师端控制）+ 重要度评价 ----------
  let showAll = false;   // 只读：跟随主持端开关，学生不能自己改
  let myRating = 0;
  let lastReviews = {};  // ch -> {up, down}，评价实时计数

  function applyMode() {
    const on = !!(state && state.config && state.config.showSentence);
    showAll = on;
    const chip = $('modeChip');
    if (chip) {
      chip.textContent = on ? '全句：开' : '全句：关';
      chip.classList.toggle('on', on);
      chip.title = on ? '老师已打开整句显示' : '老师暂时只让你看前一个字';
    }
    const box = $('sentence');
    if (box) box.classList.toggle('hide-all', !on);
    if (state) renderSentence(state);
  }

  /** 刷新结果卡片里的评价按钮与计数 */
  function paintRateBlock() {
    const up = $('ovRateUp'), down = $('ovRateDown'), sum = $('ovRateSum');
    if (!up || !down) return;
    up.classList.toggle('on', myRating === 1);
    down.classList.toggle('on', myRating === -1);
    const rv = lastWinner ? (lastReviews || {})[lastWinner] : null;
    if (sum) {
      if (rv && ((rv.up || 0) + (rv.down || 0)) > 0) {
        const total = (rv.up || 0) + (rv.down || 0);
        sum.innerHTML = '👍 ' + rv.up + '　👎 ' + rv.down +
          '　<b>' + Math.floor((rv.up / total) * 100) + '</b> 分';
      } else {
        sum.textContent = '还没人评';
      }
    }
  }

  function sendRating(value) {
    if (!state || !state.round || !lastWinner) return;
    myRating = value;
    paintRateBlock();          // 先本地回显，网络慢也不卡手
    CL.post('/api/rate', { sid: sid, round: state.round.index, ch: lastWinner, value: value })
      .then((r) => {
        if (r && r.reviews) { lastReviews = r.reviews; paintRateBlock(); }
        if (r && r.snapshot) applyState(r.snapshot);
      })
      .catch(() => { myRating = 0; paintRateBlock(); CL.toast('评价没发出去，再点一次'); });
  }

  function renderSentence(s) {
    const box = $('sentence');
    const arr = (s.sentence || []).slice();
    const canPredict = s.phase === 'voting' || s.phase === 'locked';
    if (!arr.length) {
      box.innerHTML = '<span class="ph">等待老师选起始' + unit() + '…</span>';
      return;
    }
    const scores = (s && s.sentenceScores) || [];
    let html = '';
    arr.forEach((ch, i) => {
      if (!showAll && i < arr.length - 1) return;   // 隐藏全句：只留最后一个
      const isLast = i === arr.length - 1;
      const sc = showAll ? scores[i] : null;        // 只有全句模式才显示"重要度"
      const pct = sc && sc.pct != null ? sc.pct : null;
      html += '<span class="ch' + (isLast ? ' last' : '') + '">' + CL.esc(ch) +
        (pct != null ? '<i class="score">' + pct + '</i>' : '') + '</span>';
    });
    if (canPredict) html += '<span class="slot"></span>';
    box.innerHTML = html;
  }

  /** 当前单位：字 or 词 */
  function unit() {
    return (state && state.corpus && state.corpus.unit) || '字';
  }

  function setHint(t) {
    $('hint').innerHTML = t;
  }

  // ---------- 倒计时 ----------
  let timerId = null;
  function startTimer() {
    clearInterval(timerId);
    const tick = () => {
      const s = state;
      if (!s || !s.round || s.phase !== 'voting' || !s.config || !s.config.autoLockSec) {
        $('phaseChip').title = '';
        return;
      }
      const serveNow = Date.now() + clockOffset;
      const left = Math.max(0, s.round.openedAt + s.config.autoLockSec * 1000 - serveNow);
      const sec = Math.ceil(left / 1000);
      $('phaseChip').title = '自动截止：' + sec + ' 秒';
      if (sec <= 10 && sec > 0) setHint('还剩 <b>' + sec + '</b> 秒，抓紧投票');
      else if (sec === 0) setHint('时间到，等老师揭晓');
    };
    timerId = setInterval(tick, 500);
    tick();
  }

  // ---------- 交互 ----------
  function onHover(it) {
    const mag = $('mag');
    if (!it) {
      mag.classList.remove('show');
      return;
    }
    mag.classList.add('show');
    $('magChar').textContent = it.ch;
    // 多字词按长度收字号，否则会撑破卡片
    const n = [...String(it.ch)].length;
    $('magChar').style.fontSize = n > 1 ? Math.max(28, 84 / Math.pow(n, 0.75)).toFixed(0) + 'px' : '';
    $('magChar').classList.toggle('zero', !!it.zero);
    const prev = state && state.round ? state.round.prev : '?';
    const total = state && state.round ? state.round.candidates.length : '?';
    const pct = Math.min(100, (it.p || 0) * 100);
    $('magStat').innerHTML =
      '<div class="row"><span>本轮共现</span><b>' + (it.zero ? '未出现' : it.c + ' 次') + '</b></div>' +
      '<div class="row"><span>P(' + CL.esc(it.ch) + '|' + CL.esc(prev) + ')</span><b>' +
      (it.zero ? '0%' : pct.toFixed(0) + '%') + '</b></div>' +
      '<div class="pbar"><i style="width:' + pct.toFixed(1) + '%"></i></div>' +
      '<div class="row"><span>候选排名</span><b>' + it.rank + ' / ' + total + '</b></div>' +
      (it.tier === 2 ? '<div class="row"><span>扩展候选</span><b>2 跳</b></div>' : '');
  }

  function onPick(it) {
    if (!state || state.phase !== 'voting' || !state.round) return;
    CL.post('/api/vote', { sid: sid, round: state.round.index, ch: it.ch }).then((r) => {
      if (r.ok) {
        myVote = it.ch;
        cloud.setSelected(it.ch);
        CL.toast('已投给「' + it.ch + '」，点别的字可改投');
        setHint('你投了「<b>' + it.ch + '</b>」，点别的字可以改投');
      } else {
        const e = r.data && r.data.error;
        CL.toast(
          e === 'INVALID_CHAR'
            ? '这个字不在本轮候选里哦'
            : e === 'ROUND_LOCKED'
            ? '投票已经截止啦'
            : e === 'STALE_ROUND'
            ? '这一轮已经结束了'
            : '投票失败，请重试'
        );
      }
    });
  }

  // ---------- 事件 ----------
  function onEvent(type, d) {
    if (type === 'config') {
      // 老师切换"显示整句"后，学生端立刻跟上
      if (state && d && d.config) state.config = d.config;
      applyMode();
    }
    else if (type === 'rate') {
      if (d && d.reviews) lastReviews = d.reviews;
      paintRateBlock();
    }
    else if (type === 'reveal') onReveal(d);
    else if (type === 'ended') {
      lastWinner = null;
      showEnded(d);
    } else if (type === 'idle') {
      shownResultRound = -1;
      lastWinner = null;
    } else if (type === 'progress' && d) {
      if (d.counts) $('votedChip').textContent = d.counts.voted + ' 人已投';
      else if (d.total !== undefined) $('votedChip').textContent = d.total + ' 人已投';
    }
  }

  function onReveal(d) {
    if (!d) return;
    shownResultRound = d.round;
    lastWinner = d.winner;
    myRating = 0;
    lastReviews = (d && d.reviews) || {};
    paintRateBlock();
    cloud.setLocked(true);
    markWinner(d.winner);
    const mine = myVote;
    const correct = !!mine && mine === d.winner && d.total > 0;

    setTimeout(() => {
      showResult(d, correct);
      if (correct) {
        if (window.Fireworks && !lite) window.Fireworks.play();
      }
    }, 900);
  }

  function markWinner(ch) {
    const btns = document.querySelectorAll('.wc-word');
    for (const b of btns) {
      if (b.dataset.ch === ch) b.classList.add('is-winner');
    }
  }

  function showResult(d, correct) {
    const winRow = (d.rows || []).find((r) => r.ch === d.winner) || { p: 0, c: 0, votes: 0 };
    const mineRow = myVote ? (d.rows || []).find((r) => r.ch === myVote) : null;
    const total = d.total || 0;
    const pct = Math.round((winRow.p || 0) * 100);

    let head, badge;
    if (correct) {
      badge = '<div class="badge-win">🎉 你猜中了</div>';
      head = '<h2>恭喜！和全班想到一块儿了</h2>';
    } else if (!myVote) {
      badge = '<div class="badge-miss">本轮未投票</div>';
      head = '<h2>本轮落屏</h2>';
    } else {
      badge = '<div class="badge-miss">差一点</div>';
      head = '<h2>本轮落屏</h2>';
    }

    let why = '';
    if (mineRow && !correct) {
      why =
        '你投的是<b>「' + CL.esc(myVote) + '」</b>，得 ' + mineRow.votes + ' 票；' +
        '落屏的是<b>「' + CL.esc(d.winner) + '」</b>，得 ' + winRow.votes + ' 票。';
    } else if (correct) {
      why = '全班共 ' + total + ' 人投票，你押中了得票最多的字。';
    }
    if (winRow.c > 0) {
      why +=
        '语料里「' + CL.esc(d.prev) + '→' + CL.esc(d.winner) + '」共出现 <b>' + winRow.c + '</b> 次，' +
        '占该字后续选择的 <b>' + pct + '%</b>。';
    } else {
      why +=
        '注意：这个字在语料里<b>从未</b>跟在「' + CL.esc(d.prev) + '」后面——模型几乎不会这么写。' +
        '这也是为什么"大家的选择"和"统计规律"有时会不一样。';
    }

    showOverlay(
      '<div class="ov-card">' +
        badge +
        head +
        '<div class="bigword' + (correct ? ' win' : '') + '">' + CL.esc(d.winner) + '</div>' +
        '<div class="metrics">' +
        '<div><b>' + winRow.votes + '</b><span>落屏字得票</span></div>' +
        '<div><b>' + total + '</b><span>本轮投票人数</span></div>' +
        '<div><b>' + pct + '%</b><span>语料中的占比</span></div>' +
        '</div>' +
        '<div class="why">' + why + '</div>' +
        '<div class="ov-rate" id="ovRate">' +
          '<div class="ov-rate-q">「' + CL.esc(d.winner) + '」这个词，重要吗？</div>' +
          '<div class="ov-rate-btns">' +
            '<button class="rb up" id="ovRateUp">👍 重要</button>' +
            '<button class="rb down" id="ovRateDown">👎 不重要</button>' +
          '</div>' +
          '<div class="ov-rate-sum" id="ovRateSum">还没人评</div>' +
        '</div>' +
        '<button class="btn" id="ovClose">看看当前句子</button>' +
        '</div>'
    );
    const btn = $('ovClose');
    if (btn) btn.onclick = hideOverlay;
    const upBtn = $('ovRateUp'), downBtn = $('ovRateDown');
    if (upBtn) upBtn.onclick = () => sendRating(1);
    if (downBtn) downBtn.onclick = () => sendRating(-1);
    paintRateBlock();
  }

  function showEnded(d) {
    const s = state || {};
    const sentence = (d && d.sentence) || s.sentence || [];
    const wins = (me && me.wins) || 0;
    showOverlay(
      '<div class="ov-card"><h2>本句完成</h2>' +
        '<div class="bigword" style="font-size:56px;letter-spacing:6px">' + CL.esc(sentence.join('')) + '</div>' +
        '<div class="sub">' +
        (d && d.reason === 'deadEnd'
          ? '模型走到这里没路了：语料里「' + CL.esc(sentence[sentence.length - 1] || '') + '」后面没有记录过任何字。'
          : d && d.reason === 'maxLen'
          ? '已经达到本句的字数上限。'
          : '老师结束了这一句。') +
        '</div>' +
        '<div class="metrics"><div><b>' + wins + '</b><span>你猜中的次数</span></div></div>' +
        '<div class="why">等老师换一个起始' + unit() + '，就能重新开始。</div></div>'
    );
    setHint('本句结束，等老师开始下一句');
  }

  function showEndedFromState(s) {
    showEnded({ sentence: s.sentence, reason: s.endReason });
  }

  function showOverlay(html) {
    const ov = $('ov');
    ov.innerHTML = html;
    ov.classList.remove('hidden');
  }
  function hideOverlay() {
    $('ov').classList.add('hidden');
    $('ov').innerHTML = '';
  }

  initRate();

  // 改昵称
  $('meChip').addEventListener('click', () => {
    const name = prompt('你的昵称（最多 12 个字）', me ? me.name : '');
    if (name === null) return;
    CL.post('/api/join', { sid: sid, name: name }).then((r) => {
      if (r.ok && r.data) {
        me = r.data;
        $('meChip').textContent = r.data.name;
        CL.toast('昵称已改为「' + r.data.name + '」');
      }
    });
  });
})();
