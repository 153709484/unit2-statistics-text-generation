#!/usr/bin/env node
/**
 * tools/fetch-dict.js — 抓取并清洗中文词表，生成课堂可用的最小词表
 *
 * 用法：
 *   node tools/fetch-dict.js                    抓 jieba（默认），写 data/dict/words.txt
 *   node tools/fetch-dict.js --source moe       抓教育部《现代汉语常用词表》
 *   node tools/fetch-dict.js --file x.txt       用已下载到本地的文件
 *   node tools/fetch-dict.js --min-freq 50      调频次门槛（默认 100）
 *   node tools/fetch-dict.js --must must.txt    补充必收词（每行一个，领域术语用）
 *
 * 输出：data/dict/words.txt，每行「词<TAB>频次」，按频次降序。
 * 同时打印对 data/corpus-*.txt 的覆盖率，用来判断这份表够不够用。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const OUT_DIR = path.join(DATA, 'dict');

const argv = process.argv.slice(2);
const argOf = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : d;
};
const SOURCE = argOf('source', 'jieba');
const LOCAL = argOf('file', '');
const MIN_FREQ = Number(argOf('min-freq', 100));
const MUST_FILE = argOf('must', '');

/** 各源：主地址 + 镜像。国内网络下 jsDelivr 常比 raw 通。 */
const SOURCES = {
  jieba: {
    name: 'jieba dict（349046 词，词频+词性，MIT）',
    urls: [
      'https://raw.githubusercontent.com/fxsjy/jieba/master/jieba/dict.txt',
      'https://cdn.jsdelivr.net/gh/fxsjy/jieba@master/jieba/dict.txt',
      'https://gitee.com/mirrors_fxsjy/jieba/raw/master/jieba/dict.txt',
    ],
    license: 'MIT',
  },
  moe: {
    name: '教育部《现代汉语常用词表》(56008 词，频级排名)',
    urls: [
      'https://raw.githubusercontent.com/liangqi/chinese-frequency-word-list/master/xiandaihaiyuchangyongcibiao.txt',
      'https://cdn.jsdelivr.net/gh/liangqi/chinese-frequency-word-list@master/xiandaihaiyuchangyongcibiao.txt',
    ],
    license: '未标注（教育用途，建议注明来源）',
  },
};

async function fetchAny(urls) {
  for (const u of urls) {
    try {
      process.stdout.write('  尝试 ' + u + ' … ');
      const r = await fetch(u, { redirect: 'follow' });
      if (!r.ok) {
        console.log('HTTP ' + r.status);
        continue;
      }
      const t = await r.text();
      if (t.length < 1000) {
        console.log('内容过短，跳过');
        continue;
      }
      console.log('OK ' + (t.length / 1024).toFixed(0) + ' KB');
      return t;
    } catch (e) {
      console.log('失败 ' + (e.message || e));
    }
  }
  return null;
}

const HAN = /^[\u4E00-\u9FFF]+$/;

/** 解析：jieba 是「词 频次 词性」，moe 是「词 拼音 频级号」 */
function parse(text, source) {
  const out = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const s = line.trim();
    if (!s) continue;
    // 兼容空格或制表符分隔
    const f = s.split(/\s+/);
    if (f.length < 2) continue;
    const word = f[0];
    if (!HAN.test(word)) continue; // 字母词、含数字或符号的全部丢弃
    const n = Number(f[1].replace(/[^\d]/g, ''));
    if (!Number.isFinite(n)) continue;
    if (source === 'moe') {
      // 频级号：数字越小越常用，转成"越大越常用"的权重
      out.push({ word, freq: Math.max(1, 60000 - n) });
    } else {
      out.push({ word, freq: n });
    }
  }
  // 同词取最大（多音字会有重复条目）
  const best = new Map();
  for (const it of out) {
    if (!best.has(it.word) || best.get(it.word) < it.freq) best.set(it.word, it.freq);
  }
  return [...best.entries()].map(([word, freq]) => ({ word, freq }));
}

/** 清洗：长度、频次、单字策略 */
function clean(list, minFreq) {
  const kept = [];
  for (const { word, freq } of list) {
    if (word.length > 6) continue;
    if (word.length === 1) {
      // 单字只留高频的，否则分词会被切得粉碎
      if (freq < 5000) continue;
    } else if (freq < minFreq) continue;
    kept.push({ word, freq });
  }
  kept.sort((a, b) => b.freq - a.freq);
  return kept;
}

/** 最大匹配分词；同时在词表里找不到的位置落单，供"未登录词"报告用 */
function cut(text, dict, maxLen) {
  const toks = [];
  const s = String(text).replace(/[^\u4E00-\u9FFF]/g, '');
  let i = 0;
  while (i < s.length) {
    let hit = '';
    for (let L = Math.min(maxLen, s.length - i); L >= 1; L--) {
      const w = s.slice(i, i + L);
      if (dict.has(w)) {
        hit = w;
        break;
      }
    }
    if (hit) {
      toks.push({ t: hit, hit: true });
      i += hit.length;
    } else {
      toks.push({ t: s[i], hit: false });
      i += 1;
    }
  }
  return toks;
}

/** 把连续落单的字拼起来，就是词表没覆盖、但语料里可能是词的东西 */
function unknownWords(toks) {
  const freq = new Map();
  let buf = '';
  const flush = () => {
    if (buf.length >= 2) {
      for (let L = Math.min(6, buf.length); L >= 2; L--) {
        for (let i = 0; i + L <= buf.length; i++) {
          const w = buf.slice(i, i + L);
          freq.set(w, (freq.get(w) || 0) + 1);
        }
      }
    }
    buf = '';
  };
  for (const x of toks) {
    if (x.hit) flush();
    else buf += x.t;
  }
  flush();
  const cand = [...freq.entries()].filter(([, n]) => n >= 2);
  // 去重叠：「注意力」已经报出来了，就不该再报它的子串「意力」「注意」
  const kept = [];
  cand.sort((a, b) => b[0].length - a[0].length || b[1] - a[1]);
  for (const [w, n] of cand) {
    const covered = kept.some(([w2, n2]) => w2.length > w.length && w2.includes(w) && n2 >= n * 0.9);
    if (!covered) kept.push([w, n]);
  }
  return kept.sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, 20);
}

function report(kept, label) {
  const dict = new Map(kept.map((x) => [x.word, x.freq]));
  const maxLen = kept.reduce((a, x) => Math.max(a, x.word.length), 1);
  console.log('\n词表：' + kept.length + ' 条（最长 ' + maxLen + ' 字）');
  const lens = {};
  for (const x of kept) lens[x.word.length] = (lens[x.word.length] || 0) + 1;
  console.log(
    '词长分布：' +
      Object.keys(lens)
        .sort()
        .map((k) => k + '字 ' + lens[k])
        .join('　')
  );

  const files = fs.readdirSync(DATA).filter((f) => /^corpus-.*\.txt$/.test(f));
  for (const f of files) {
    const txt = fs.readFileSync(path.join(DATA, f), 'utf8');
    const toks = cut(txt, dict, maxLen);
    const chars = toks.reduce((a, t) => a + t.t.length, 0);
    const single = toks.filter((t) => t.t.length === 1).length;
    const multi = toks.length - single;
    const avg = chars / toks.length;
    console.log(
      '  ' +
        f.padEnd(24) +
        ' 切出 ' +
        String(toks.length).padStart(5) +
        ' 个单位（词 ' +
        multi +
        ' / 单字 ' +
        single +
        '），平均 ' +
        avg.toFixed(2) +
        ' 字/单位'
    );
    const unk = unknownWords(toks);
    if (unk.length) {
      console.log(
        '    未登录词建议补充：' + unk.map(([w, n]) => w + '(' + n + ')').join('　')
      );
    }
  }
  console.log('\n单字占比越低、平均词长越接近 2，说明词表越贴合这份语料。');
  console.log('未登录词里出现 2 次以上的，多半是领域术语，用 --must 补进去。');
}

(async () => {
  const src = SOURCES[SOURCE];
  if (!src && !LOCAL) {
    console.error('未知来源：' + SOURCE + '（可选 jieba / moe，或用 --file）');
    process.exit(2);
  }
  console.log((LOCAL ? '读取本地文件：' + LOCAL : '抓取：' + src.name) + '\n');

  let text;
  if (LOCAL) {
    if (!fs.existsSync(LOCAL)) {
      console.error('文件不存在：' + LOCAL);
      process.exit(2);
    }
    text = fs.readFileSync(LOCAL, 'utf8');
    console.log('  本地文件 ' + (text.length / 1024).toFixed(0) + ' KB');
  } else {
    text = await fetchAny(src.urls);
  }
  if (!text) {
    console.error('\n全部地址都取不到。请手动下载后重跑：');
    console.error('  node tools/fetch-dict.js --file 你下载的文件.txt');
    (src ? src.urls : []).forEach((u) => console.error('  ' + u));
    process.exit(1);
  }

  const raw = parse(text, LOCAL ? SOURCE : SOURCE);
  console.log('解析出 ' + raw.length + ' 条汉字词');

  // 补充词表：领域术语频次低，会被门槛误杀，这里强制收录
  if (MUST_FILE && fs.existsSync(MUST_FILE)) {
    const must = fs
      .readFileSync(MUST_FILE, 'utf8')
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => HAN.test(x));
    const have = new Set(raw.map((x) => x.word));
    let added = 0;
    for (const w of must) {
      if (!have.has(w)) {
        raw.push({ word: w, freq: MIN_FREQ });
        added++;
      }
    }
    console.log('补充词表：+' + added + ' 条');
  }

  const kept = clean(raw, MIN_FREQ);
  if (!kept.length) {
    console.error('清洗后为空，检查文件格式或降低 --min-freq');
    process.exit(1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const outFile = path.join(OUT_DIR, 'words.txt');
  fs.writeFileSync(outFile, kept.map((x) => x.word + '\t' + x.freq).join('\n') + '\n', 'utf8');
  console.log('已写入 ' + outFile);
  if (src && !LOCAL) console.log('许可证：' + src.license + '（对外分享时请注明来源）');

  report(kept, SOURCE);
})();
