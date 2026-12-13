/**
 * server/room.js — 房间状态机 + 计票 + 轮次推进
 *
 * 状态： idle → voting → locked → revealed → (next) voting / ended
 * 规则： 一人一票，可改票；落屏 = 得票最多；平票按「语料共现 → 字频 → 码位」裁决
 */

const { getCandidates, suggestStarts, buildModel } = require('./corpus');

const PHASES = ['idle', 'voting', 'locked', 'revealed', 'ended'];

function randToken(n) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < n; i++) s += abc[(Math.random() * abc.length) | 0];
  return s;
}

function nowStr() {
  return Date.now();
}

class Room {
  constructor(corpora) {
    this.sessionId = newSessionId();
    this.v = 0;
    this.phase = 'idle';
    this.token = randToken(6);
    this.corpora = corpora; // [{id,name,model,builtin}]
    this.corpusId = corpora[0].id;
    this.config = {
      strictCandidates: true,
      minCandidates: 3,
      padDistractors: true,
      maxCloudChars: 100, // 词云默认显示多少字（含补位干扰字），最多 100
      maxLen: 30, // 一句最多接几个字；默认就给到上限，老师不用每次去调
      autoLockSec: 0, // 0 = 仅手动；主持人可设 60
      allowChangeVote: true,
      showSentence: false, // 学生端是否显示整句（由主持端开关，学生不能自己改）
      granularity: null, // null = 跟随语料；'char' 按字；'word' 按词
      invite: null, // {code, hits:Set}
    };
    this.config.maxLen = (corpora[0].granularity === 'word') ? 12 : 30; // 句子上限跟随首个语料的切分粒度
    this.sentence = [];
    this.round = null;
    this.history = [];
    this.students = new Map();

    this._live = new Map(); // sid -> 该学生当前活跃的 SSE 连接数
    this.startedAt = nowStr();
    this._timer = null;
    this._onEvent = () => {};
    // 轮询兜底的学生没有"断开"事件，靠定期巡检判离线
    this._sweep = setInterval(() => this.sweepPresence(), 10000);
    this._sweep.unref();
  }

  // ---------- 基础 ----------
  onEvent(fn) {
    this._onEvent = fn;
  }

  emit(type, data) {
    this.v++;
    this._onEvent(type, Object.assign({ v: this.v, serverNow: Date.now() }, data || {}));
  }

  get corpus() {
    return this.corpora.find((c) => c.id === this.corpusId) || this.corpora[0];
  }

  /** 当前切分粒度：房间设置优先，否则跟随语料自带 */
  get granularity() {
    return this.config.granularity || this.corpus.granularity || 'char';
  }

  /** 按当前粒度取模型；词级模型首次使用时才构建 */
  get model() {
    const c = this.corpus;
    const g = this.granularity;
    if (!c.models) c.models = {};
    if (!c.models[g]) {
      if (!c.text) return c.model;
      c.models[g] = buildModel(c.text, c.name, { granularity: g });
    }
    return c.models[g];
  }

  clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  // ---------- 学生 ----------
  join({ sid, name }) {
    if (sid && this.students.has(sid)) {
      const s = this.students.get(sid);
      s.online = true;
      s.lastSeenAt = Date.now();
      if (name && name !== s.name) s.name = name;
      this.emit('students', { counts: this.counts() });
      return s;
    }
    if (this.students.size >= 120) {
      const err = new Error('SESSION_FULL');
      err.code = 'SESSION_FULL';
      throw err;
    }
    const id = sid || 's' + Math.random().toString(36).slice(2, 10);
    const n = this.students.size + 1;
    const st = {
      sid: id,
      name: (name || '').trim().slice(0, 12) || '同学' + String(n).padStart(2, '0'),
      joinedAt: Date.now(),
      lastSeenAt: Date.now(),
      online: true,
      vote: null,
      wins: 0,
      rounds: 0,
    };
    this.students.set(id, st);
    this.emit('students', { counts: this.counts() });
    return st;
  }

  leave(sid) {
    const st = this.students.get(sid);
    if (st) {
      st.online = false;
      st.lastSeenAt = Date.now();
      this.emit('students', { counts: this.counts() });
    }
  }

  // ---------- 在线状态（按"页面还开着吗"算，而不是"曾经加入过"） ----------
  /** 学生页面连上/断开一条 SSE 长连接 */
  noteConnect(sid) {
    if (!this.students.has(sid)) return;
    this._live.set(sid, (this._live.get(sid) || 0) + 1);
    this.touch(sid);
  }

  noteClose(sid) {
    const n = (this._live.get(sid) || 1) - 1;
    this._live.set(sid, Math.max(0, n));
    const t0 = Date.now();
    // 刷新页面会立刻重连，给 8 秒宽限；期间若有请求（轮询兜底）也不下线
    setTimeout(() => {
      if ((this._live.get(sid) || 0) > 0) return;
      const st = this.students.get(sid);
      if (!st) return;
      if (st.lastSeenAt > t0) return;
      this.setOnline(sid, false);
    }, 8000).unref();
  }

  /** 任何带 sid 的请求都算"人还在" */
  touch(sid) {
    const st = this.students.get(sid);
    if (!st) return;
    st.lastSeenAt = Date.now();
    if (!st.online) {
      st.online = true;
      this.emit('students', { counts: this.counts() });
    }
  }

  setOnline(sid, on) {
    const st = this.students.get(sid);
    if (!st || st.online === !!on) return;
    st.online = !!on;
    this.emit('students', { counts: this.counts() });
  }

  /** 巡检：只降不升，避免和 noteClose 打架 */
  sweepPresence() {
    const now = Date.now();
    let changed = false;
    for (const [sid, st] of this.students) {
      if (!st.online) continue;
      if ((this._live.get(sid) || 0) > 0) continue;
      if (now - (st.lastSeenAt || 0) < 90000) continue; // 最近还有请求，可能是轮询
      st.online = false;
      changed = true;
    }
    if (changed) this.emit('students', { counts: this.counts() });
  }

  counts() {
    let online = 0;
    let voted = 0;
    for (const s of this.students.values()) {
      if (s.online) online++;
      if (this.round && this.round.votes.has(s.sid)) voted++;
    }
    return { joined: this.students.size, online, voted, total: this.students.size };
  }

  // ---------- 投票 ----------
  vote(sid, roundIndex, ch) {
    const st = this.students.get(sid);
    if (!st) return { error: 'NOT_JOINED' };
    if (this.phase !== 'voting' || !this.round) return { error: 'ROUND_LOCKED' };
    if (Number(roundIndex) !== this.round.index) return { error: 'STALE_ROUND' };
    if (!this.round.candidates.some((c) => c.ch === ch)) return { error: 'INVALID_CHAR' };
    if (this.round.votes.has(sid) && !this.config.allowChangeVote) return { error: 'ALREADY_VOTED' };

    this.round.votes.set(sid, ch);
    st.vote = ch;
    st.rounds++;
    st.lastSeenAt = Date.now();
    this.throttledProgress();
    return { ok: true, myVote: ch, total: this.round.votes.size };
  }

  /** 学生给刚落下的字/词评价：value=1 重要，-1 不重要 */
  rate(sid, roundIndex, ch, value) {
    if (!this.round || this.round.index !== roundIndex) return { error: 'STALE_ROUND' };
    if (value !== 1 && value !== -1) return { error: 'BAD_VALUE' };
    const r = this.round;
    if (!r.candidates.some((c) => c.ch === ch)) return { error: 'INVALID_CHAR' };
    const prev = r.rated.get(sid);
    if (prev && prev.ch === ch && prev.value === value) return { ok: true, unchanged: true };
    if (prev) {
      const old = r.reviews.get(prev.ch);
      if (old) { if (prev.value === 1) old.up--; else old.down--; }
    }
    const rec = r.reviews.get(ch) || { up: 0, down: 0 };
    if (value === 1) rec.up++; else rec.down++;
    r.reviews.set(ch, rec);
    r.rated.set(sid, { ch, value });
    this.emit('rate', { round: r.index, ch, value, reviews: this.reviewSummary(r) });
    return { ok: true, reviews: this.reviewSummary(r) };
  }

  /** 本轮评价统计（按字汇总） */
  /**
   * 句子里每个位置的重要度分数（教材第 8 课的"分数分布"）：
   * 用该词落屏那一轮的全班 👍/👎 算出来，整数百分比 = 重要数 ÷（重要数＋不重要数）× 100
   * 第一位（起始词）没有评价，记 null。
   */
  sentenceScores() {
    const out = this.sentence.map(() => null);
    this.history.forEach((h, i) => {
      const idx = i + 1;                       // 第 1 轮落下的词在句子里的下标是 1
      if (idx >= out.length) return;
      const rv = h.reviewsRef ? h.reviewsRef.get(h.winner) : null;
      const up = rv ? rv.up || 0 : 0;
      const down = rv ? rv.down || 0 : 0;
      const total = up + down;
      out[idx] = total > 0 ? { up, down, pct: Math.floor((up / total) * 100) } : { up, down, pct: null };
    });
    return out;
  }

  reviewSummary(r) {
    const out = {};
    if (!r || !r.reviews) return out;
    for (const [ch, v] of r.reviews) out[ch] = { up: v.up, down: v.down };
    return out;
  }

  throttledProgress() {
    const t = Date.now();
    if (this._lastProgress && t - this._lastProgress < 250) {
      if (!this._progressTimer) {
        this._progressTimer = setTimeout(() => {
          this._progressTimer = null;
          this._lastProgress = Date.now();
          this.emitProgress();
        }, 260);
      }
      return;
    }
    this._lastProgress = t;
    this.emitProgress();
  }

  emitProgress() {
    if (!this.round) return;
    const byChar = {};
    for (const ch of this.round.votes.values()) byChar[ch] = (byChar[ch] || 0) + 1;
    this._onEvent('progress', {
      v: this.v,
      round: this.round.index,
      total: this.round.votes.size,
      byChar,
      counts: this.counts(),
      serverNow: Date.now(),
    });
  }

  // ---------- 轮次 ----------
  start(startChar) {
    if (!['idle', 'ended'].includes(this.phase)) return { error: 'BAD_PHASE' };
    const ch = String(startChar || '').trim().slice(0, 1);
    if (!ch || !this.model.uni.has(ch)) return { error: 'INVALID_START' };
    this.clearTimer();
    this.sentence = [ch];
    this.history = [];
    for (const s of this.students.values()) {
      s.vote = null;
      s.rounds = 0;
      s.wins = 0;
    }
    this.beginRound(ch);
    return { ok: true };
  }

  beginRound(prev) {
    // 注意力：上一轮被多数同学标为"重要"的字，本轮带 important 标记、重新进入候选并排到前面
    const lastRef = this.history.length ? this.history[this.history.length - 1].reviewsRef : null;
    const fav = new Set();
    if (lastRef) for (const [ch, v] of lastRef) if (v.up > v.down) fav.add(ch);
    const cfg = fav.size ? Object.assign({}, this.config, { keep: fav }) : this.config;
    const c = getCandidates(this.model, prev, cfg);
    if (c.deadEnd) {
      this.phase = 'ended';
      this.round = null;
      this.endReason = 'deadEnd';
      this.emit('ended', { reason: 'deadEnd', word: prev, sentence: this.sentence, history: this.history });
      return;
    }
    if (fav.size) {
      const withFlag = c.candidates.map((x) => (fav.has(x.ch) ? Object.assign({}, x, { important: true }) : x));
      withFlag.sort((a, b) => (b.important ? 1 : 0) - (a.important ? 1 : 0) || (b.c - a.c) || (a.rank - b.rank));
      withFlag.forEach((x, i) => { x.rank = i + 1; });
      c.candidates = withFlag;
    }
    this.round = {
      index: this.history.length + 1,
      prev,
      candidates: c.candidates,
      strictCount: c.strictCount,
      votes: new Map(),
      reviews: new Map(),      // ch -> {up:n, down:n}
      rated: new Map(),        // sid -> ch
      openedAt: Date.now(),
      lockedAt: null,
      revealedAt: null,
    };
    this.phase = 'voting';
    // 新一轮要把上一轮的个人投票痕迹清掉，否则名单里显示的还是上一轮的字，
    // 而"已投"已经归零，看起来就像人数算错了
    for (const s of this.students.values()) s.vote = null;
    this.emit('round', { round: this.publicRound(null), counts: this.counts() });
    if (this.config.autoLockSec > 0) {
      this.clearTimer();
      this._timer = setTimeout(() => {
        if (this.phase === 'voting') this.lock();
      }, this.config.autoLockSec * 1000);
    }
  }

  lock() {
    if (this.phase !== 'voting') return { error: 'BAD_PHASE' };
    this.clearTimer();
    this.phase = 'locked';
    this.round.lockedAt = Date.now();
    this.emit('locked', { round: this.publicRound(null), counts: this.counts() });
    return { ok: true };
  }

  reveal() {
    if (this.phase !== 'voting' && this.phase !== 'locked') return { error: 'BAD_PHASE' };
    this.clearTimer();
    const r = this.round;
    r.lockedAt = r.lockedAt || Date.now();

    const counts = new Map();
    for (const c of r.candidates) counts.set(c.ch, 0);
    for (const ch of r.votes.values()) if (counts.has(ch)) counts.set(ch, counts.get(ch) + 1);

    const rows = r.candidates.map((c) => ({
      ch: c.ch,
      c: c.c,
      p: c.p,
      k: c.k,
      rank: c.rank,
      tier: c.tier,
      zero: c.zero,
      votes: counts.get(c.ch) || 0,
    }));
    rows.sort(
      (a, b) =>
        b.votes - a.votes ||
        b.c - a.c ||
        (this.model.uni.get(b.ch) || 0) - (this.model.uni.get(a.ch) || 0) ||
        a.ch.codePointAt(0) - b.ch.codePointAt(0)
    );

    const total = r.votes.size;
    const winner = rows[0].ch;
    const tie = total > 0 && rows.length > 1 && rows[0].votes === rows[1].votes;
    const zeroVote = total === 0;

    this.sentence.push(winner);

    // 猜中学生计分
    for (const s of this.students.values()) {
      if (total > 0 && r.votes.get(s.sid) === winner) s.wins++;
    }

    const rec = {
      index: r.index,
      prev: r.prev,
      winner,
      winnerVotes: rows[0].votes,
      total,
      tie,
      zeroVote,
      winnerZero: !!rows[0].zero,
      winnerP: rows[0].p,
      reviews: this.reviewSummary(r),
      candidates: rows.map((x) => ({ ch: x.ch, votes: x.votes, c: x.c, p: x.p, zero: x.zero })),
      reviews: this.reviewSummary(r),
      reviewsRef: r.reviews,
      sentenceAfter: this.sentence.join(''),
      at: Date.now(),
    };
    this.history.push(rec);

    r.revealedAt = Date.now();
    this.phase = 'revealed';
    this.round = r;

    const next = getCandidates(this.model, winner, this.config);
    const reachMax = this.sentence.length >= this.config.maxLen;
    const canNext = !next.deadEnd && !reachMax;

    this.emit('reveal', {
      round: r.index,
      prev: r.prev,
      winner,
      winnerVotes: rows[0].votes,
      total,
      tie,
      zeroVote,
      winnerZero: !!rows[0].zero,
      rows,
      sentence: this.sentence,
      sentenceScores: this.sentenceScores(),
      sentenceAfter: rec.sentenceAfter,
      canNext,
      nextCount: next.candidates.length,
      endReason: next.deadEnd ? 'deadEnd' : reachMax ? 'maxLen' : null,
      servedAt: Date.now(),
      counts: this.counts(),
    });
    return { ok: true, winner };
  }

  next() {
    if (this.phase !== 'revealed') return { error: 'BAD_PHASE' };
    const winner = this.sentence[this.sentence.length - 1];
    if (this.sentence.length >= this.config.maxLen) return this.end('maxLen');
    const c = getCandidates(this.model, winner, this.config);
    if (c.deadEnd) return this.end('deadEnd');
    this.beginRound(winner);
    return { ok: true };
  }

  end(reason) {
    this.clearTimer();
    this.phase = 'ended';
    this.endReason = reason;
    this.round = null;
    this.emit('ended', { reason, sentence: this.sentence, history: this.history });
    return { ok: true, reason };
  }

  reset() {
    this.clearTimer();
    this.phase = 'idle';
    this.sentence = [];
    this.round = null;
    this.history = [];
    this.endReason = null;
    for (const s of this.students.values()) {
      s.vote = null;
      s.rounds = 0;
      s.wins = 0;
    }
    this.emit('idle', {});
    return { ok: true };
  }

  undoRound() {
    if (this.phase !== 'voting') return { error: 'BAD_PHASE' };
    this.clearTimer();
    this.round.votes.clear();
    this.emit('round', { round: this.publicRound(null), counts: this.counts(), notice: '本轮已重置' });
    return { ok: true };
  }

  setConfig(patch) {
    const p = Object.assign({}, patch);
    const num = (k, lo, hi, def) => {
      if (p[k] === undefined) return;
      const n = Number(p[k]);
      p[k] = Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
    };
    num('maxLen', 3, 30, 30);
    num('autoLockSec', 0, 600, 0);
    num('maxCloudChars', 6, 100, 100);
    num('minCandidates', 1, 20, 3);
    if (p.strictCandidates !== undefined) p.strictCandidates = !!p.strictCandidates;
    if (p.padDistractors !== undefined) p.padDistractors = !!p.padDistractors;
    if (p.allowChangeVote !== undefined) p.allowChangeVote = !!p.allowChangeVote;
    if (p.showSentence !== undefined) p.showSentence = !!p.showSentence;
    if (p.granularity !== undefined) {
      // 切粒度等于换一套切分单位，句子里的旧单位全部作废
      p.granularity = p.granularity === 'char' || p.granularity === 'word' ? p.granularity : null;
      // 比"生效粒度"：null 表示跟随语料，要用语料自带的值去算
      const oldG = this.granularity;
      const newG = p.granularity || this.corpus.granularity || 'char';
      if (newG !== oldG) {
        // 单位换了，句子上限也要跟着换：30 个词约等于 60 字，投屏放不下
        if (patch.maxLen === undefined) p.maxLen = newG === 'word' ? 12 : 30;
        this.clearTimer();
        this.phase = 'idle';
        this.sentence = [];
        this.round = null;
        this.history = [];
        this.endReason = null;
        for (const st of this.students.values()) {
          st.vote = null;
          st.rounds = 0;
          st.wins = 0;
        }
      }
    }
    delete p.invite;
    Object.assign(this.config, p);
    this.emit('config', { config: this.publicConfig() });
    return { ok: true, config: this.publicConfig() };
  }

  setCorpus(id) {
    const c = this.corpora.find((x) => x.id === id);
    if (!c) return { error: 'NOT_FOUND' };
    const oldG = this.granularity;
    this.clearTimer();
    this.corpusId = id;
    this.phase = 'idle';
    this.sentence = [];
    this.round = null;
    this.history = [];
    this.config.granularity = null; // 换语料后回到该语料自带的粒度
    const newG = c.granularity || 'char';
    if (newG !== oldG) this.config.maxLen = newG === 'word' ? 12 : 30;
    this.emit('idle', { corpus: this.publicCorpus(), notice: '已切换语料：' + c.name });
    return { ok: true, corpus: this.publicCorpus() };
  }

  addCorpus(entry) {
    const id = 'u' + Date.now().toString(36);
    const g = entry.granularity || 'word';
    const item = {
      id,
      name: entry.name,
      model: entry.model,
      text: entry.text,
      models: { [g]: entry.model },
      granularity: g,
      builtin: false,
    };
    this.corpora.push(item);
    return item;
  }

  // ---------- 对外快照 ----------
  publicConfig() {
    const c = Object.assign({}, this.config);
    delete c.invite;
    return c;
  }

  publicCorpus() {
    const m = this.model;
    const g = this.granularity;
    return {
      id: this.corpus.id,
      name: this.corpus.name,
      builtin: !!this.corpus.builtin,
      granularity: g,
      unit: g === 'word' ? '词' : '字',
      stats: m.stats,
      starts: suggestStarts(m, 40), // 起始项快捷按钮
      startPool: suggestStarts(m, 120), // "更多起始项"下拉用的池子
    };
  }

  /** 单轮公开信息；sid 用于回填"我投了哪个字" */
  publicRound(sid) {
    if (!this.round) return null;
    const r = this.round;
    return {
      index: r.index,
      prev: r.prev,
      candidates: r.candidates,
      strictCount: r.strictCount,
      openedAt: r.openedAt,
      lockedAt: r.lockedAt,
      autoLockSec: this.config.autoLockSec,
      myVote: sid ? r.votes.get(sid) || null : null,
      myRating: sid && r.rated.get(sid) ? r.rated.get(sid).value : null,
      reviews: this.reviewSummary(r),
    };
  }

  snapshot(role, sid) {
    const base = {
      v: this.v,
      phase: this.phase,
      sessionId: this.sessionId,
      corpus: this.publicCorpus(),
      corpora: this.corpora.map((c) => ({
        id: c.id,
        name: c.name,
        builtin: !!c.builtin,
        stats: c.model.stats,
      })),
      config: this.publicConfig(),
      sentence: this.sentence,
      sentenceScores: this.sentenceScores(),
      round: this.publicRound(sid || null),
      history: this.history,
      counts: this.counts(),
      serverNow: Date.now(),
      endReason: this.endReason || null,
    };
    if (this.phase === 'revealed') {
      const last = this.sentence[this.sentence.length - 1];
      const nx = getCandidates(this.model, last, this.config);
      base.nextCount = nx.candidates.length;
      base.endReasonNext = nx.deadEnd
        ? 'deadEnd'
        : this.sentence.length >= this.config.maxLen
        ? 'maxLen'
        : null;
      base.canNext = !base.endReasonNext;
    }
    if (role === 'host') {      base.students = [...this.students.values()].map((s) => ({
        sid: s.sid,
        name: s.name,
        online: s.online,
        vote: this.round ? this.round.votes.get(s.sid) || null : null,
        wins: s.wins,
      }));
      base.host = { token: this.token };
    }
    if (role === 'student') {
      const st = sid ? this.students.get(sid) : null;
      base.me = st ? { sid: st.sid, name: st.name, wins: st.wins } : null;
      delete base.history;
    }
    return base;
  }

  exportRows() {
    const rows = [['轮次', '前字', '候选字', '班级票数', '占比', '语料共现次数', 'P(字|前字)', '是否落屏', '当前句子', '时间']];
    for (const h of this.history) {
      for (const c of h.candidates) {
        rows.push([
          h.index,
          h.prev,
          c.ch,
          c.votes,
          h.total ? ((c.votes / h.total) * 100).toFixed(1) + '%' : '0%',
          c.c === 0 ? '0（未出现）' : c.c,
          (c.p * 100).toFixed(1) + '%',
          c.ch === h.winner ? '落屏' : '',
          h.sentenceAfter,
          new Date(h.at).toLocaleTimeString('zh-CN', { hour12: false }),
        ]);
      }
    }
    return rows;
  }
}

function newSessionId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

module.exports = { Room, PHASES };
