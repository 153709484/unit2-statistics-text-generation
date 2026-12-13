/**
 * public/js/solo.js — 单机练习页「自己造一句」
 *
 * 与课堂程序完全独立：不需要加入房间、不投票、不影响投屏。
 * 句子和"每个词的重要度"都存在浏览器这边；服务端只负责按倍率抽下一个词。
 */
(function () {
  const $ = (id) => document.getElementById(id);

  const S = {
    corpora: [],
    corpus: null,
    sentence: [],   // 已经接上的词
    levels: {},     // 词 -> 1|2|3（低/中/高）
    pending: null,  // 机器想接、等他确认的词
    level: 2,       // 当前选中的档位
    cands: [],
  };

  let cloud = null;

  function initCloud() {
    if (!window.WordCloud) return;
    cloud = new window.WordCloud($('cloud'), { seed: 3 });
    cloud.onPick(function (it) { pickWord(it.ch); });
  }

  async function post(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }

  // ---------------- 渲染 ----------------
  function renderSentence() {
    const box = $('sentence');
    if (!S.sentence.length) { box.innerHTML = '<span style="font-size:16px;color:#5b7288">先选起始词</span>'; return; }
    box.innerHTML = S.sentence.map((ch, i) => {
      const lv = S.levels[ch];
      const tag = lv === 3 ? '高' : lv === 2 ? '中' : lv === 1 ? '低' : '';
      const cls = lv === 1 ? ' lv1' : '';
      return '<span class="w">' + esc(ch) + (tag ? '<i class="s' + cls + '">' + tag + '</i>' : '') + '</span>';
    }).join('');
  }

  function renderCands() {
    if (!S.cands.length) {
      if (cloud) cloud.setData([]);
      const tip = document.querySelector('.cloud-tip');
      if (tip) tip.textContent = '没有候选了——这个语料走到头，点「重来」换个开头。';
      return;
    }
    if (!cloud) return;
    const items = S.cands.map((c, i) => ({
      ch: c.ch, c: c.c || 0, p: c.p || 0,
      k: c.k || (i === 0 ? 0.25 : i <= 4 ? 0.125 : 0.075),
      rank: c.rank || i + 1, tier: 1, zero: false,
    }));
    cloud.setData(items, { seed: S.sentence.length * 31 + 7 });
  }

  function renderPending() {
    const bar = $('pending');
    bar.classList.toggle('on', !!S.pending);
    if (S.pending) $('picked').textContent = S.pending.ch;
  }

  function renderNote() {
    const n = $('note');
    if (!S.pending) {
      n.innerHTML = S.sentence.length > 1
        ? '接着挑下一个词。挑完可以看机器想接什么，也可以自己换。'
        : '先挑一个词，再给它打分，然后看机器接什么。';
      return;
    }
    const boosted = (S.pending.mults || []).filter((m) => m.mult > 1);
    if (!boosted.length) {
      n.textContent = '这一轮没有相关字被提倍率。可以点「确认落屏」，也可以换一个。';
    } else {
      n.innerHTML = '因为你给「' + esc(S.pending.from || '') + '」打了高分，这些搭得上话的词更容易被选中：' +
        boosted.map((m) => esc(m.ch) + '×' + m.mult).join('、') + '。';
    }
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---------------- 请求 ----------------
  async function fetchNext(sample) {
    const body = {
      corpusId: S.corpus.id,
      sentence: S.sentence,
      levels: S.levels,
      sample: !!sample,
    };
    const r = await post('/api/solo/next', body);
    S.cands = r.candidates || [];
    if (r.deadEnd) {
      S.pending = null;
      S.cands = [];
    } else if (sample) {
      const boosted = (r.mults || []).some((m) => m.mult > 1);
      S.pending = { ch: r.picked, mults: r.mults || [], from: S.sentence[S.sentence.length - 1] };
      if (!boosted) S.pending.from = '';
    } else {
      S.pending = null;
    }
    renderCands(); renderPending(); renderNote();
  }

  function restart() {
    const start = ($('startWord').value || '').trim() || (S.corpus.starts && S.corpus.starts[0]) || '';
    if (!start) { $('hint').textContent = '这个语料没有可用的起始词，换一份语料试试。'; return; }
    S.sentence = [start];
    S.levels = {};
    S.pending = null;
    S.cands = [];
    renderSentence(); renderPending();
    $('hint').textContent = '从下面的候选里挑一个词，再给它打分。';
    fetchNext(false);
  }

  function pickWord(ch) {
    if (!ch) return;
    S.sentence.push(ch);
    S.levels[ch] = S.level;
    S.pending = null;
    renderSentence();
    $('hint').textContent = '你给「' + ch + '」打了' + (S.level === 3 ? '高' : S.level === 2 ? '中' : '低') + '分——看机器想接什么。';
    fetchNext(true);
  }

  function confirmPending() {
    if (!S.pending) return;
    S.sentence.push(S.pending.ch);
    S.pending = null;
    renderSentence(); renderPending();
    $('hint').textContent = '落屏了。接着挑下一个词。';
    fetchNext(false);
  }

  function reroll() {
    if (!S.pending) return;
    fetchNext(true);
  }

  // ---------------- 启动 ----------------
  async function boot() {
    const r = await fetch('/api/solo/corpora').then((x) => x.json());
    S.corpora = r.corpora || [];
    const sel = $('corpusSel');
    sel.innerHTML = S.corpora.map((c) =>
      '<option value="' + c.id + '">' + esc(c.name) + '（' + c.unit + '）</option>'
    ).join('');
    S.corpus = S.corpora[0] || null;
    if (!S.corpus) { $('hint').textContent = '没有可用语料。'; return; }
    $('startWord').value = (S.corpus.starts && S.corpus.starts[0]) || '';
    restart();

    sel.addEventListener('change', () => {
      S.corpus = S.corpora.find((c) => c.id === sel.value) || S.corpora[0];
      $('startWord').value = (S.corpus.starts && S.corpus.starts[0]) || '';
      restart();
    });
    $('btnRestart').addEventListener('click', restart);
    $('btnConfirm').addEventListener('click', confirmPending);
    $('btnReroll').addEventListener('click', reroll);

    initCloud();
    renderCands();   // 词云就绪后补渲染一次（首屏 restart 时 cloud 还没建）

    document.querySelector('.level').addEventListener('click', (e) => {
      const b = e.target.closest('.lv');
      if (!b) return;
      S.level = Number(b.dataset.lv) || 2;
      document.querySelectorAll('.level .lv').forEach((x) => x.classList.toggle('on', x === b));
    });
  }

  boot().catch((e) => {
    $('hint').textContent = '加载失败：' + e.message + '（确认服务已启动）';
  });
})();
