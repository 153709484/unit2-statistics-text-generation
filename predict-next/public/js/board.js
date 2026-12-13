/**
 * public/js/board.js — 公共大屏（主持端与投屏页共用）
 * 只负责"看见什么"：句子、轮次、候选预览、票型图表。
 */
(function () {
  const CL = window.NCV;
  const esc = CL.esc;

  function Board(root) {
    this.root = root;
    this.el = {
      round: root.querySelector('.board-round'),
      stats: root.querySelector('.board-stats'),
      sentence: root.querySelector('.board-sentence'),
      stage: root.querySelector('.board-stage'),
      foot: root.querySelector('.board-foot'),
    };
    this.unit = '字';
    this.shownRound = -1;
    this.frozenUntil = 0;
    this.phase = 'idle';
  }

  Board.prototype.paintSentence = function (arr, opts) {
    const o = opts || {};
    const list = arr || [];
    if (!list.length) {
      this.el.sentence.innerHTML = '<span class="ph">等待老师选定起始' + (this.unit || '字') + '…</span>';
      return;
    }
    const scores = o.scores || [];
    let html = '';
    list.forEach((ch, i) => {
      const isLast = i === list.length - 1;
      const just = o.justAdded && isLast;
      const sc = scores[i];
      const pct = sc && sc.pct != null ? sc.pct : null;
      html += '<span class="bch' + (isLast ? ' last' : '') + (just ? ' just-added' : '') + '">' + esc(ch) +
        (pct != null ? '<i class="bscore">' + pct + '</i>' : '') + '</span>';
    });
    if (o.pending) html += '<span class="bslot"></span>';
    // 按总字数收缩字号：词级下单位是多字词，同单位数会更长，不收就会溢出
    const total = list.reduce((a, ch) => a + [...String(ch)].length, 0) + (o.pending ? 1 : 0);
    const cl = this.el.sentence.classList;
    if (cl) {
      cl.remove('len-m');
      cl.remove('len-l');
      if (total > 14) cl.add('len-l');
      else if (total > 8) cl.add('len-m');
    }
    this.el.sentence.innerHTML = html;
  };

  Board.prototype.render = function (s) {
    if (!s) return;
    this.state = s;
    this.phase = s.phase;
    if (s.corpus && s.corpus.unit) this.unit = s.corpus.unit;

    // 轮次
    if (s.phase === 'idle') this.el.round.textContent = '等待开始';
    else if (s.round && s.phase !== 'ended') this.el.round.innerHTML = '第 <b>' + s.round.index + '</b> 轮 · 前字「<b>' + esc(s.round.prev) + '</b>」';
    else if (s.phase === 'ended') this.el.round.textContent = '本句结束';

    // 统计
    const c = s.counts || {};
    let st = '<span class="bs">已投 <b>' + (c.voted || 0) + '</b> 人</span>';
    st += '<span class="bs gray">在线 ' + (c.online || 0) + ' 人</span>';
    st += '<span class="bs gray">进入过 ' + (c.joined || 0) + ' 人</span>';
    if (s.corpus) st += '<span class="bs gray">语料：' + esc(s.corpus.name) + '</span>';
    this.el.stats.innerHTML = st;

    // 句子
    if (Date.now() > this.frozenUntil) {
      const pending = s.phase === 'voting' || s.phase === 'locked';
      this.paintSentence(s.sentence, { pending, scores: s.sentenceScores });
    }

    // 舞台
    if (s.phase === 'revealed' && this.shownRound === (s.round ? s.round.index : -1)) {
      /* 图表由 showReveal 绘制，这里不覆盖 */
    } else if (s.phase === 'revealed') {
      // 刷新/第二屏中途接入：用历史记录补画图表，避免空白
      const h = (s.history || []).slice(-1)[0];
      if (h) this.paintReveal(h, false);
      else this.el.stage.innerHTML = '<div class="stage-empty"><div class="stage-big">已揭晓</div></div>';
    } else if (s.phase === 'voting' || s.phase === 'locked') {
      this.renderCandidates(s);
    } else if (s.phase === 'idle') {
      this.el.stage.innerHTML =
        '<div class="stage-empty"><div class="stage-big">准备好了吗</div>' +
        '<p>老师选定起始' + this.unit + '后开始第一轮。学生机扫码进入，看到词云就可以投票。</p></div>';
      this.el.foot.textContent = '';
    } else if (s.phase === 'ended') {
      this.renderEnded(s);
    }
  };

  Board.prototype.renderCandidates = function (s) {
    const list = (s.round && s.round.candidates) || [];
    let html = '<div class="cand-wrap">';
    html += '<div class="cand-title">' + (s.phase === 'locked' ? '投票已截止，等待揭晓' : '本轮候选字（大小不代表概率，次数与概率在学生端悬停可见）') + '</div>';
    html += '<div class="cand-list">';
    list.slice(0, 12).forEach((x) => {
      const len = Math.max(1, [...String(x.ch)].length);
      const kk = (window.CloudLayout && window.CloudLayout.compressK) ? window.CloudLayout.compressK(x.k) : x.k;
      const size = Math.max(13, Math.min(40, (14 + kk * 90) / Math.pow(len, 0.5)));
      html += '<span class="cand" style="font-size:' + size.toFixed(0) + 'px' + (x.zero ? ';opacity:.55' : '') + '" title="' + (x.important ? '上一轮被多数同学标为重要' : '') + '">' + esc(x.ch) + (x.important ? '<i class="star">★</i>' : '') + '</span>';
    });
    html += '</div>';
    if (list.length > 12) html += '<div class="cand-more">…共 ' + list.length + ' 个候选字</div>';
    html += '<div class="cand-hint">学生端看到的是词云；这里只显示候选，避免提前影响判断。</div>';
    html += '</div>';
    this.el.stage.innerHTML = html;
    this.el.foot.textContent = s.phase === 'locked' ? '点「确认落屏」公布本轮票型' : '学生投票中…点「锁定投票」或等自动截止';
  };

  Board.prototype.renderEnded = function (s) {
    const reason = s.endReason;
    const txt =
      reason === 'deadEnd'
        ? '语料里「' + esc((s.sentence || []).slice(-1)[0] || '') + '」后面没有记录过任何字——模型走到这里就没路了。'
        : reason === 'maxLen'
        ? '已经达到本句的字数上限。'
        : '老师结束了这一句。';
    this.el.stage.innerHTML =
      '<div class="stage-empty"><div class="stage-big" style="font-size:clamp(28px,5vw,58px);letter-spacing:8px">' +
      esc((s.sentence || []).join('')) +
      '</div><p>' + txt + '</p></div>';
    this.el.foot.textContent = '可以换一个起始' + this.unit + '重新开始';
  };

  Board.prototype.showReveal = function (d) {
    this.frozenUntil = Date.now() + 1700;
    this.paintReveal(
      {
        round: d.round,
        prev: d.prev,
        winner: d.winner,
        winnerVotes: d.winnerVotes,
        total: d.total,
        tie: d.tie,
        zeroVote: d.zeroVote,
        winnerZero: d.winnerZero,
        candidates: d.rows,
        sentence: d.sentence,
        canNext: d.canNext,
        nextCount: d.nextCount,
        endReasonNext: d.endReason,
      },
      true
    );
    setTimeout(() => {
      this.paintSentence(d.sentence, { justAdded: true });
    }, 900);
  };

  /** 统一的揭晓绘制：animate=false 时用于重连补画 */
  Board.prototype.paintReveal = function (d, animate) {
    this.shownRound = d.round;
    const rows = d.candidates || [];
    this.el.stage.innerHTML =
      '<div class="reveal-grid">' +
      '<div class="reveal-pie"><div class="stage-title">本轮票型</div><div class="pie-box"></div></div>' +
      '<div class="reveal-bars"><div class="stage-title">票数 vs 语料概率</div><div class="bars-box"></div></div>' +
      '</div>';
    const pieBox = this.el.stage.querySelector('.pie-box');
    const barsBox = this.el.stage.querySelector('.bars-box');
    window.Charts.pie(pieBox, rows, d.total);
    window.Charts.bars(barsBox, rows, d.total, { winner: d.winner });

    let foot = '本轮落屏：<b class="hlchar">' + esc(d.winner) + '</b>（' + d.winnerVotes + ' 票 / ' + d.total + ' 人投票）';
    const rv = d.reviews && d.reviews[d.winner];
    if (rv) foot += '　<span class="tag">👍 ' + rv.up + ' ／ 👎 ' + rv.down + '</span>';
    if (d.tie) foot += '　<span class="tag">⚖ 平票，按语料共现次数裁决</span>';
    if (d.zeroVote) foot += '　<span class="tag">本轮无人投票，按语料概率落屏</span>';
    if (d.winnerZero) foot += '　<span class="tag">注意：这个字在语料里从未跟在「' + esc(d.prev) + '」后面</span>';
    if (d.canNext) foot += '　<span class="next-hint">下一轮候选 ' + d.nextCount + ' 个，点「下一轮」继续</span>';
    else if (d.endReasonNext) foot += '　<span class="next-hint">' + (d.endReasonNext === 'deadEnd' ? '这个字后面没有记录了，本句到此结束' : '已达句长上限') + '</span>';
    this.el.foot.innerHTML = foot;
    if (!animate) this.frozenUntil = 0;
  };

  window.Board = Board;
})();
