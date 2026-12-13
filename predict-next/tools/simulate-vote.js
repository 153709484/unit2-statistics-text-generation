/**
 * tools/simulate-vote.js — 课堂投票十轮模拟 + 耗时测算
 *
 * 用途（公开课备课用）：
 *   1) 用程序真实的候选/概率逻辑，跑满 10 轮，看学生会投出什么、句子怎么长；
 *   2) 逐轮测算耗时，验证"两个��之间至少 5 秒"的硬约束下，10 轮装不装得进 45 分钟；
 *   3) 统计中奖率随轮次的变化，验证教案里"票数一边倒"的风险到底会不会出现。
 *
 * 跑法：node tools/simulate-vote.js [--seed 20261128] [--students 44] [--rounds 10]
 * 依赖：仅用程序自己的 server/corpus.js（候选、概率、干扰字全部同源），无外部依赖。
 */

const fs = require('fs');
const path = require('path');
const { buildModel, getCandidates } = require('../server/corpus.js');

// ---------------------------------------------------------------- 参数
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const SEED = Number(arg('seed', 20261128));
const N_STUDENT = Number(arg('students', 44));
const ROUNDS = Number(arg('rounds', 10));
// 教师干预：--steer 4:远 表示第 4 轮老师点一句，把全班引向"远"
const STEER = (arg('steer', '') || '').split(',').filter(Boolean).map((x) => {
  const [r, ch] = x.split('|');
  return { round: Number(r), ch };
});
const CORPUS_FILE = path.join(__dirname, '..', 'data', 'corpus-textbook.txt');
const CFG = { strictCandidates: true, minCandidates: 3, padDistractors: true, maxCloudChars: 100 };

// ---------------------------------------------------------------- 随机（可复现）
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const jitter = (base, span) => base + rnd() * span;

// ---------------------------------------------------------------- 学生的"顺"
/**
 * 搭配先验：学生在凭感觉时，脑子里浮现的是固定搭配与诗句记忆，
 * 不是语料里的统计表。这张表就是"直觉"，也是"顺"的来源。
 */
const PRIOR = {
  山: { 深: .34, 水: .24, 远: .17, 上: .08, 高: .07, 林: .05, 峰: .05 },
  深: { 水: .34, 山: .20, 夜: .14, 月: .10, 处: .08, 刻: .07, 流: .07 },
  水: { 流: .24, 深: .14, 清: .14, 远: .12, 月: .10, 空: .08, 落: .05, 影: .05, 中: .04, 山: .04 },
  流: { 水: .22, 远: .18, 云: .15, 风: .12, 深: .09, 转: .07, 行: .05, 淌: .04, 灯: .04 },
  远: { 风: .22, 方: .18, 山: .14, 水: .12, 近: .10, 遥: .08, 长: .07, 眺: .05, 客: .04 },
  风: { 起: .34, 云: .18, 声: .14, 景: .10, 雨: .09, 飘: .05, 吹: .05, 吹: .05 },
  起: { 云: .28, 随: .19, 来: .18, 始: .09, 头: .09, 身: .05, 点: .04, 床: .04 },
  云: { 自: .22, 影: .18, 淡: .16, 闲: .15, 深: .10, 暗: .06, 水: .05, 天: .04, 端: .04 },
  自: { 闲: .28, 远: .24, 行: .19, 己: .14, 由: .09, 然: .06 },
  闲: { 月: .22, 云: .22, 情: .19, 静: .16, 愁: .13, 散: .08 },
  月: { 落: .28, 影: .24, 随: .19, 云: .10, 夜: .08, 圆: .06, 光: .05 },
  落: { 空: .28, 深: .19, 月: .14, 花: .12, 山: .10, 影: .08, 雁: .05, 叶: .04 },
  空: { 山: .28, 林: .19, 灵: .14, 虚: .12, 气: .10, 白: .08, 月: .05, 谷: .04 },
  林: { 暗: .28, 影: .23, 深: .19, 木: .09, 中: .08, 里: .07, 溪: .06 },
  影: { 落: .28, 深: .24, 月: .19, 子: .10, 光: .08, 风: .06, 壁: .05 },
  暗: { 月: .24, 水: .19, 云: .18, 色: .14, 深: .10, 香: .09, 夜: .06 },
  随: { 云: .24, 流: .23, 风: .19, 心: .14, 水: .10, 手: .05, 意: .05 },
  声: { 自: .24, 随: .19, 明: .19, 音: .15, 色: .11, 影: .08, 息: .04 },
};
// 兜底先验：语料里出现得越多，学生越眼熟
function priorOf(prev, ch, uniCount) {
  const p = PRIOR[prev];
  if (p && p[ch] != null) return p[ch];
  return Math.min(0.06, 0.004 + uniCount * 0.0012);
}

// ---------------------------------------------------------------- 行为模型
/**
 * 三种投票动机，按轮次配比（真实课堂会随"发现投次数最多的准赢"而改变）：
 *   直觉型：按搭配先验投（第一轮主力）
 *   读数型：读完悬停卡片（次数/概率/排名），投次数最多的那个
 *            （词云字号已压缩到 15% 差距，学生必须读数字才知道该投谁）
 *   随手型：整片候选里随便点一个
 */
function mixOf(round) {
  if (round === 1) return { 直觉: 0.52, 读数: 0.16, 随手: 0.32 };
  if (round === 2) return { 直觉: 0.34, 读数: 0.42, 随手: 0.24 };
  return { 直觉: 0.22, 读数: 0.58, 随手: 0.20 };
}

function weightedPick(cands, weights) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return cands[0];
  let x = rnd() * total;
  for (let i = 0; i < cands.length; i++) {
    x -= weights[i];
    if (x <= 0) return cands[i].ch;
  }
  return cands[cands.length - 1].ch;
}

function simulateRound(cands, round, prev, used, steerCh) {
  // 句子已经出现过的字，学生看见"又是它"会本能地躲开——这是真人课堂里
  // 打断"水流水流水流"循环的唯一力量，模型里没有。
  const tired = new Set(used || []);
  const mix = mixOf(round);
  const biggest = cands[0]; // 候选里次数最多的那个（排名 1）
  const votes = new Map();
  const tally = { 直觉: 0, 读数: 0, 随手: 0 };
  for (let s = 0; s < N_STUDENT; s++) {
    const r = rnd();
    let ch;
    if (steerCh && rnd() < 0.62) {
      // 老师点了一句（例如"山深水流远，下面该是什么"），多数人跟着走
      tally.直觉++;
      ch = steerCh;
    } else if (r < mix.直觉) {
      tally.直觉++;
      const w = cands.map((c) => {
        let base = priorOf(prev, c.ch, c.zero ? 0 : c.c);
        if (tired.has(c.ch)) base *= 0.22;
        if (steerCh && c.ch === steerCh) base *= 14;   // 老师点的那一句，权重放大
        return base;
      });
      ch = weightedPick(cands, w);
    } else if (r < mix.直觉 + mix.读数) {
      tally.读数++;
      ch = biggest.ch;
      // 读数的人也会腻：如果次数最多的那个字句子里已经有了，有一定比例改投次多的
      if (tired.has(biggest.ch) && cands.length > 1 && rnd() < 0.35) {
        ch = cands[1].ch;
      }
    } else {
      tally.随手++;
      ch = pick(cands).ch;
    }
    votes.set(ch, (votes.get(ch) || 0) + 1);
  }
  // 改投窗口（10 秒）：一部分人改成"投最大的那个"
  let switched = 0;
  const switchRate = round === 1 ? 0.20 : 0.12;
  for (const [ch, n] of [...votes.entries()]) {
    if (steerCh && ch === steerCh) continue;   // 跟着老师走的人不改票
    if (ch === biggest.ch) continue;
    const flip = Math.round(n * switchRate * (0.5 + rnd()));
    if (flip <= 0) continue;
    votes.set(ch, n - flip);
    votes.set(biggest.ch, (votes.get(biggest.ch) || 0) + flip);
    switched += flip;
  }
  return { votes, tally, switched, biggest };
}

// ---------------------------------------------------------------- 计时模型（秒）
const TIME = {
  task: [25, 12, 8, 8, 8, 8, 8, 8, 8, 10],   // 教师交代本轮任务
  hover: [8, 10, 8, 8, 8, 8, 8, 8, 8, 8],    // 学生悬停看候选（内有随机浮动）
  vote: 3,                                    // 点击投票
  change: 10,                                 // 程序固定的改投窗口
  reveal: 6,                                  // 锁定 + 落屏 + 图表动画
  react: 4,                                   // 学生看图反应
  talk: [25, 20, 25, 14, 12, 12, 12, 15, 18, 30], // 教师讲评/追问
  gap: 5,                                     // 两字之间的最小间隔（硬约束）
};

// ---------------------------------------------------------------- 主流程
const corpus = fs.readFileSync(CORPUS_FILE, 'utf8');
const model = buildModel(corpus, '课本表 6.1 古诗', { granularity: 'char' });

let prev = '山';
let sentence = ['山'];
let prevOfRound = '山';
const rowsOut = [];
let cum = 0;

console.log('='.repeat(96));
console.log(`课堂投票十轮模拟   语料：课本表 6.1 古诗（10 句五言 / ${model.uni.size} 个字）   学生：${N_STUDENT} 人   随机种子：${SEED}`);
console.log('='.repeat(96));

for (let r = 1; r <= ROUNDS; r++) {
  prevOfRound = prev;
  const c = getCandidates(model, prev, CFG);
  if (c.deadEnd) {
    const t = TIME.talk[r - 1] + TIME.gap;
    cum += t;
    console.log(`\n【第 ${r} 轮】前字「${prev}」—— 语料里它后面没有记录过任何字，模型走到这里就没路了。`);
    rowsOut.push({ r, prev, sentence: sentence.join(''), winner: '（无后继）', votes: 0, share: 0, grey: false, time: t, cum });
    break;
  }
  const cands = c.candidates;
  let steer = STEER.find((x) => x.round === r);
  if (steer && !cands.some((c) => c.ch === steer.ch)) steer = null;  // 干预字不在候选里就算了
  const steerCh = steer ? steer.ch : null;
  const sim = simulateRound(cands, r, prev, sentence, steerCh);
  // 与服务端一致的中奖判定：票数 → 共现次数 → 字频 → 码位
  const rows = cands.map((c2) => ({
    ch: c2.ch, c: c2.c, p: c2.p, zero: !!c2.zero, votes: sim.votes.get(c2.ch) || 0,
  }));
  rows.sort((a, b) =>
    b.votes - a.votes ||
    b.c - a.c ||
    (model.uni.get(b.ch) || 0) - (model.uni.get(a.ch) || 0) ||
    a.ch.codePointAt(0) - b.ch.codePointAt(0));
  const winner = rows[0].ch;
  const recent = rowsOut.slice(-3).map((x) => x.winner);
  const looping = recent.includes(winner);
  const total = rows.reduce((a, b) => a + b.votes, 0);
  const tie = total > 0 && rows.length > 1 && rows[0].votes === rows[1].votes;
  const greyWin = !!rows[0].zero;

  const t =
    TIME.task[r - 1] +
    Math.round(jitter(TIME.hover[r - 1], 4)) +
    TIME.vote + TIME.change + TIME.reveal + TIME.react +
    TIME.talk[r - 1] + TIME.gap;
  cum += t;
  sentence = sentence.concat(winner);

  const top = rows.filter((x) => x.votes > 0).slice(0, 5)
    .map((x) => `${x.ch}${x.votes}(${(x.p * 100).toFixed(0)}%)`).join(' ');
  const realCount = cands.filter((x) => !x.zero).length;

  console.log(
    `\n【第 ${r} 轮】前字「${prev}」  候选 ${cands.length} 个（真候选 ${realCount}，灰字 ${cands.length - realCount}）` +
    `\n   落屏：${winner}   得票 ${rows[0].votes}/${total}   命中概率 ${(rows[0].p * 100).toFixed(0)}%` +
    (tie ? '   ⚖ 平票' : '') + (greyWin ? '   ⚠ 该字在语料里从未跟在前面那个字后面' : ''));
  console.log(`   票型：${top}`);
  console.log(`   动机分布：直觉 ${sim.tally.直觉} · 读数 ${sim.tally.读数} · 随手 ${sim.tally.随手}   改投 ${sim.switched} 人`);
  console.log(`   句子：${sentence.join('')}      本轮耗时 ${t}s（累计 ${fmt(cum)}）` +
    (looping ? '\n   ⚠ 绕圈预警：这一字在最近三轮里已经出现过，模型开始原地打转' : '') +
    (steerCh ? `\n   ★ 教师干预：老师点了一句，全班投「${steerCh}」` : ''));

  rowsOut.push({
    r, prev, sentence: sentence.join(''), winner, votes: rows[0].votes, total, looping,
    share: rows[0].votes / total, grey: greyWin, tie, time: t, cum,
    switched: sim.switched, tally: sim.tally, realCount, candCount: cands.length,
  });
  prev = winner;
}

function fmt(sec) {
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + '分' + String(s).padStart(2, '0') + '秒';
}

// ---------------------------------------------------------------- 时间总结
const LESSON = { 情境导入: 5 * 60, 对比分析: 4 * 60, 归纳建构: 12 * 60, 总结提升: 8 * 60 };
const fixed = Object.values(LESSON).reduce((a, b) => a + b, 0);
const voteSec = rowsOut.reduce((a, b) => a + b.time, 0);
const budget = 45 * 60;

console.log('\n' + '='.repeat(96));
console.log('时间总结');
console.log('='.repeat(96));
console.log(`投票十轮合计        ${fmt(voteSec)}   （${(voteSec / 60).toFixed(1)} 分钟）`);
console.log(`其余教学环节        ${fmt(fixed)}   （情境导入 5 + 对比分析 4 + 归纳建构 12 + 总结提升 8）`);
console.log(`合计                ${fmt(voteSec + fixed)}   全课预算 ${fmt(budget)}`);
console.log(`余量                ${fmt(budget - voteSec - fixed)}`);

const fit = voteSec + fixed <= budget;
console.log(`结论：${fit ? '十轮装得进 45 分钟，但余量只剩 ' + fmt(budget - voteSec - fixed) + '，一次网络抖动或冷场就会超时' : '十轮装不进 45 分钟，必须砍轮次'}`);

// 压缩方案：讲评压到 8 秒
const lean = rowsOut.reduce((a, b) => a + b.time - (TIME.talk[b.r - 1] - 8), 0);
console.log(`压缩方案（每轮讲评压到 8 秒）：投票十轮 ${fmt(lean)}，合计 ${fmt(lean + fixed)}，余量 ${fmt(budget - lean - fixed)}`);

// 逐轮明细
console.log('\n逐轮明细');
console.log('轮次  前字  落屏  得票/参与  占比   真候选/总候选  改投  本轮耗时  累计');
for (const r of rowsOut) {
  console.log(
    `${String(r.r).padStart(3)}   ${r.prev}     ${r.winner}    ${String(r.votes).padStart(2)}/${r.total}   ` +
    `${(r.share * 100).toFixed(0).padStart(3)}%   ${String(r.realCount).padStart(2)}/${String(r.candCount).padStart(2)}        ` +
    `${String(r.switched ?? '-').padStart(2)}   ${fmt(r.time).padStart(8)}  ${fmt(r.cum)}`);
}

const shares = rowsOut.filter((r) => r.total).map((r) => r.share);
if (shares.length) {
  console.log(`\n中奖率：第 1 轮 ${(shares[0] * 100).toFixed(0)}% → 第 ${shares.length} 轮 ${(shares[shares.length - 1] * 100).toFixed(0)}%` +
    `　（票数一边倒的风险是否出现：${shares[shares.length - 1] >= 0.6 ? '已出现' : '未出现'}）`);
}
const loopRounds = rowsOut.filter((r) => r.looping);
console.log(`绕圈轮次：${loopRounds.length}${loopRounds.length ? '（第 ' + loopRounds.map((r) => r.r).join('、') + ' 轮）' : ''}` +
  (loopRounds.length ? '　← 从这一轮起，投票不再产生新信息' : ''));
const greyRounds = rowsOut.filter((r) => r.grey);
console.log(`灰字当众落屏次数：${greyRounds.length}${greyRounds.length ? '（第 ' + greyRounds.map((r) => r.r).join('、') + ' 轮）' : ''}`);
// 课堂处置建议（按模拟结果自动生成）
console.log('\n课堂处置建议');
if (loopRounds.length) {
  const first = loopRounds[0].r;
  console.log(`  1. 第 ${first} 轮起句子开始原地打转（落屏字在近三轮里出现过）。建议不要纠错，直接问一句：`);
  console.log('     “你们发现了吗？它一直在同一个字之间来回跳——因为它只认次数，不认句子。”');
}
if (greyRounds.length) {
  console.log(`  2. 第 ${greyRounds.map((r) => r.r).join('、')} 轮出现过灰字落屏（该字在语料里从没跟在前面那个字后面），`);
  console.log('     这就是“机器露怯”的现场，可顺势点出：它不认识这个字，可它照写。');
}
console.log('  3. 十轮投票只占约 ' + (voteSec / 60).toFixed(1) + ' 分钟，第 4 轮之后不再产生新信息；');
console.log('     真正要留时间的是归纳建构（12 分钟），投票超过 5 轮就该收。');
console.log('='.repeat(96));

// 存一份报告
const outFile = path.join(__dirname, '..', '..', 'output', arg('out', '十轮投票模拟结果.txt'));
fs.mkdirSync(path.dirname(outFile), { recursive: true });
const report = [];
report.push('课堂投票十轮模拟结果（模拟脚本 tools/simulate-vote.js 生成）');
report.push(`生成时间：${new Date().toLocaleString('zh-CN')}   种子：${SEED}   学生：${N_STUDENT} 人`);
report.push('');
for (const r of rowsOut) {
  report.push(`第${r.r}轮 前字「${r.prev}」→ 落屏「${r.winner}」  ${r.votes}/${r.total} 票（${(r.share * 100).toFixed(0)}%）  耗时 ${r.time}s  累计 ${fmt(r.cum)}` + (r.grey ? '  ⚠ 灰字落屏' : ''));
}
report.push('');
report.push(`投票十轮合计 ${fmt(voteSec)}；其余环节 ${fmt(fixed)}；合计 ${fmt(voteSec + fixed)} / 预算 ${fmt(budget)}`);
report.push(`压缩讲评后：投票 ${fmt(lean)}，合计 ${fmt(lean + fixed)}，余量 ${fmt(budget - lean - fixed)}`);
report.push(`中奖率 ${(shares[0] * 100).toFixed(0)}% → ${(shares[shares.length - 1] * 100).toFixed(0)}%`);
fs.writeFileSync(outFile, report.join('\n'), 'utf8');
console.log('报告已写入：' + outFile);
