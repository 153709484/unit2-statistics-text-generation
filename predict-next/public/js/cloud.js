/**
 * public/js/cloud.js — 词云渲染（DOM + 布局引擎）
 * 每个字是一个 <button>：天然可 hover、可聚焦、可读屏、投影下矢量清晰
 */
(function () {
  const KIT = window.CloudLayout;
  const PALETTE = [
    '#2f56d6', '#0f9d8f', '#d9480f', '#7048e8', '#1c7ed6',
    '#c2255c', '#2b8a3e', '#e8590c', '#5f3dc4', '#0b7285',
  ];

  function debounce(fn, ms) {
    let t = null;
    return function () {
      clearTimeout(t);
      t = setTimeout(fn, ms);
    };
  }

  function Cloud(container, opts) {
    this.el = container;
    this.opts = opts || {};
    this.items = [];
    this.placed = [];
    this.selected = null;
    this.locked = false;
    this._canvas = document.createElement('canvas');
    this._ctx = this._canvas.getContext('2d');
    this._onHover = function () {};
    this._onPick = function () {};
    this._touch = window.matchMedia && window.matchMedia('(hover: none)').matches;

    this.measure = this.measure.bind(this);
    this._relayout = debounce(() => this.layout(), 160);
    window.addEventListener('resize', this._relayout);
    window.addEventListener('orientationchange', this._relayout);
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(this._relayout);
      this._ro.observe(container);
    }
  }

  Cloud.prototype.measure = function (ch, fs) {
    this._ctx.font = '900 ' + fs + 'px "Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';
    return this._ctx.measureText(ch).width;
  };

  Cloud.prototype.setData = function (items, opts) {
    this.items = (items || []).slice();
    this.el.innerHTML = '';
    this.selected = null;
    this.layout();
    if (opts && opts.seed !== undefined) this.seed = opts.seed;
  };

  Cloud.prototype.layout = function () {
    const rect = this.el.getBoundingClientRect();
    const W = Math.round(rect.width);
    const H = Math.round(rect.height);
    if (!W || !H || !this.items.length) return;
    const r = KIT.computeLayout(this.items, W, H, this.measure, {
      seed: this.opts.seed || 1,
    });
    this.placed = r.placed;
    this.mode = r.mode;
    this.render();
  };

  Cloud.prototype.render = function () {
    const frag = document.createDocumentFragment();
    const ordered = this.placed.slice().sort((a, b) => a.fs - b.fs); // 小的先入 DOM，大的在上层
    ordered.forEach((it, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wc-word' + (it.zero ? ' is-zero' : '');
      btn.textContent = it.ch;
      btn.dataset.ch = it.ch;
      btn.dataset.c = it.c;
      btn.dataset.p = it.p;
      btn.dataset.rank = it.rank;
      btn.dataset.tier = it.tier;
      btn.dataset.zero = it.zero ? '1' : '0';
      btn.style.fontSize = it.fs.toFixed(1) + 'px';
      btn.style.left = it.x.toFixed(1) + 'px';
      btn.style.top = it.y.toFixed(1) + 'px';
      btn.style.color = it.zero ? '#a3abbd' : PALETTE[(it.rank - 1) % PALETTE.length];
      if (it.fs < 22) btn.style.fontWeight = '700';
      btn.title = it.zero
        ? `「${it.ch}」在该语料中从未出现在此字之后`
        : `「${it.ch}」共现 ${it.c} 次，占 ${(it.p * 100).toFixed(0)}%`;
      if (this.selected === it.ch) btn.classList.add('is-selected');

      btn.addEventListener('mouseenter', () => {
        this.el.classList.add('has-hover');
        this._onHover(it, btn);
      });
      btn.addEventListener('mouseleave', () => {
        this.el.classList.remove('has-hover');
        this._onHover(null, btn);
      });
      btn.addEventListener('focus', () => this._onHover(it, btn));
      btn.addEventListener('blur', () => this._onHover(null, btn));
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.locked) return;
        if (this._touch && this.selected !== it.ch) {
          this.select(it);
          return;
        }
        this.select(it);
        this._onPick(it);
      });

      frag.appendChild(btn);
    });
    this.el.innerHTML = '';
    this.el.appendChild(frag);
    this._buttons = this.el.querySelectorAll('.wc-word');
  };

  Cloud.prototype.select = function (it) {
    this.selected = it.ch;
    const btns = this.el.querySelectorAll('.wc-word');
    for (const b of btns) b.classList.toggle('is-selected', b.dataset.ch === it.ch);
    this._onHover(it, null);
  };

  Cloud.prototype.setSelected = function (ch) {
    this.selected = ch;
    const btns = this.el.querySelectorAll('.wc-word');
    for (const b of btns) b.classList.toggle('is-selected', b.dataset.ch === ch);
  };

  Cloud.prototype.setLocked = function (v) {
    this.locked = !!v;
    this.el.classList.toggle('is-locked', this.locked);
  };

  Cloud.prototype.onHover = function (fn) {
    this._onHover = fn;
  };
  Cloud.prototype.onPick = function (fn) {
    this._onPick = fn;
  };

  window.WordCloud = Cloud;
})();
