# -*- coding: utf-8 -*-
"""
tools/simulate-class.py — 课堂走台计时（按逐字稿逐段模拟）

做什么：
  1. 读课堂逐字稿，把每个环节拆成"步骤 + 段落"（教师话术 / 学生活动 / 操作提示 / 板书提示）；
  2. 给每一段发言配语速，按字数折算成秒（教师讲述 / 提问 / 学生回答 / 朗读分别不同语速）；
  3. 教师问句后面自动插入学生思考时间（5～30 秒）与学生回答（含回答本身的时长）；
  4. 逐步骤、逐环节与全课对预算（5′/8′/4′/8′/12′/8′＝45′）做校验，找出超时与余量；
  5. 输出走台时间线 + 时间总结。

跑法：
  python tools/simulate-class.py                       # 默认
  python tools/simulate-class.py --rate 180 --think 8 --seed 7
  python tools/simulate-class.py --out "走台报告.txt"

说明：思考时间用固定随机种子可复现；同一份逐字稿改一个字，重新跑即可看到影响。
"""
import argparse, random, re, zipfile, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SCRIPT_DOCX = os.path.join(ROOT, 'output', '20261126-unit2-script', 'stage3',
                            '课堂逐字稿 跟全班一起把一句话接下去.docx')

# ------------------------------------------------------------------ 语速与常量
RATE_TEACH = 100      # 教师讲述 字/分钟（上限：讲稿要保证按最慢的讲法也能讲完）
RATE_ASK = 95         # 教师提问 字/分钟（问句略慢，便于听清；同样不超过 100 的上限）
RATE_STUDENT = 170    # 学生回答 字/分钟
RATE_READ = 130       # 齐读/朗读 字/分钟
RATE_BOARD = 240      # 板书（按写下的字数折算，另加固定起手时间）

THINK_MIN, THINK_MAX = 5, 30     # 学生思考时间区间（秒）
BOARD_FIXED = 4                  # 每条板书的起手与收笔时间（秒）

# 学生活动没有写明时间时，按动作类型估
ACTION_EST = [
    (r'悬停|投票|改票|改投|落屏后', 48, '悬停查看 + 投票 + 改投窗口 + 落屏反应 + 字间隔≥5秒'),
    (r'扫码|打开|浏览器|加载|进入|确认', 25, '打开学生端 / 等待加载'),
    (r'默读|逐条阅读|独立阅读|读学案', 300, '独立阅读'),
    (r'书写|写第|写下|抄|完成第|勾选|填|记录|判断', 60, '填写学案'),
    (r'举手|齐答|全班', 12, '举手 / 齐答'),
    (r'分享|发言|回答|说', 45, '口头交流'),
    (r'巡视|教师环视', 15, '巡视'),
    (r'安静|等待|等待揭晓|保持', 20, '等待'),
]

# ------------------------------------------------------------------ 工具
def read_docx_paragraphs(path):
    z = zipfile.ZipFile(path)
    x = z.read('word/document.xml').decode('utf-8')
    x = x.replace('</w:p>', '\n').replace('</w:tc>', '\u0001')
    x = re.sub(r'<[^>]+>', '', x)
    return [l.strip() for l in x.split('\n') if l.strip()]

CN_NUM = {'一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8}

def minutes_to_sec(txt):
    if not txt:
        return None
    # "4′30″" / "4′" / "4分30秒"
    m = re.search(r'(\d+(?:\.\d+)?)\s*[′分]\s*(\d+)\s*[″秒]', txt)
    if m:
        return round(float(m.group(1)) * 60) + int(m.group(2))
    m = re.search(r'(\d+(?:\.\d+)?)\s*[′分]', txt)
    if m:
        return round(float(m.group(1)) * 60)
    m = re.search(r'(\d+(?:\.\d+)?)\s*秒', txt)
    if m:
        return round(float(m.group(1)))
    return None

def find_time_in(text):
    """从一段文字里找第一个时间描述，返回秒"""
    if not text:
        return None
    for pat in (r'约\s*(\d+(?:\.\d+)?)\s*[′分]', r'约\s*(\d+(?:\.\d+)?)\s*秒',
                r'(\d+(?:\.\d+)?)\s*[′分](?![钟])', r'(\d+)\s*秒',
                r'([一二三四五六七八九十]+)\s*秒'):
        m = re.search(pat, text)
        if m:
            g = m.group(1)
            if g in CN_NUM:
                return CN_NUM[g] if g != '十' else 10
            try:
                v = float(g)
            except ValueError:
                continue
            if '秒' in pat:
                return round(v)
            return round(v * 60)
    return None

def action_estimate(text):
    for pat, sec, label in ACTION_EST:
        if re.search(pat, text):
            return sec, label
    return 20, '一般学生活动'

# ------------------------------------------------------------------ 学生回答库
# 命中关键词 -> (回答列表, 说几个人)
ANSWERS = [
    ('起个名字', (['统计。', '投票。', '举手表决。'], 3)),
    ('最想在它后面接哪个字', (['深。', '水。', '远。'], 3)),
    ('票数最高的字是哪个', (['都是深。'], 1)),
    ('是一条线吗', (['多数时候是重合的，可有的字上对不上。', '远那个字对不上。'], 2)),
    ('投词云里最大的那个字', (['对，大的字中得多。', '对。'], 2)),
    ('是在猜，还是在算', (['算，因为我在看次数。', '还是猜，我只是觉得它大。', '算，看的是概率。'], 3)),
    ('更接近猜，还是更接近算', (['算，因为屏幕上写着它跟过几次。', '我猜的，我就是觉得顺。'], 2)),
    ('哪一条最像', (['相邻字词共同出现的次数。'], 1)),
    ('哪一条最不像', (['反向传播，因为我只是换个字投。'], 1)),
    ('谁来读一读', (['我勾的是猜对了。它数过，山后面深出现得最多；可它不知道山是什么。',
                    '它接得对，是靠次数和概率；它不懂，因为它没读过诗。'], 2)),
    ('为什么这个字最大', (['因为它跟前面那个字一起出现过。'], 1)),
    ('灰色的字', (['这些字程序没见过。'], 1)),
]

def find_answer(text):
    for key, val in ANSWERS:
        if key in text:
            return val
    return None

# ------------------------------------------------------------------ 解析逐字稿
def parse_script(path):
    lines = read_docx_paragraphs(path)
    start = next(i for i, l in enumerate(lines) if re.match(r'^[二三四五六七八]、环节', l))
    sections = []
    cur = None
    for l in lines[start:]:
        m = re.match(r'^[二三四五六七八]、环节([一二三四五六七八])\u3000(.+?)（([^）]+)）$', l)
        if m:
            bud = minutes_to_sec(m.group(3)) or 0
            cur = {'no': CN_NUM[m.group(1)], 'name': m.group(2), 'budget': bud,
                   'steps': [], 'notes': []}
            sections.append(cur)
            continue
        m = re.match(r'^(\d+)\.\s*(.+?)（约\s*([^）]+)）$', l)
        if m and cur is not None:
            cur['steps'].append({'no': int(m.group(1)), 'name': m.group(2),
                                 'budget': minutes_to_sec(m.group(3)) or 0, 'blocks': []})
            continue
        if cur is None:
            continue
        if not cur['steps']:
            cur['notes'].append(('说明', l))
            continue
        tag = None
        for t in ('教师话术', '学生活动', '操作提示', '板书提示'):
            if l.startswith('【' + t + '】'):
                tag = t
                break
        if tag:
            cur['steps'][-1]['blocks'].append({'kind': tag, 'text': l[len(tag) + 2:].strip()})
        else:
            cur['steps'][-1]['blocks'].append({'kind': '备注', 'text': l})
    return sections

# ------------------------------------------------------------------ 模拟
def simulate(sections, rate_teach, rate_ask, rate_student, think_lo, think_hi, rnd):
    timeline = []
    for sec in sections:
        sec['sim'] = 0
        sec['steps_sim'] = []
        for st in sec['steps']:
            items = []
            for b in st['blocks']:
                kind, text = b['kind'], b['text']
                if kind == '备注':
                    continue
                if kind == '教师话术':
                    chars = len(re.sub(r'[\s，。；：、「」“”？！…—《》]', '', text))
                    is_q = ('？' in text)
                    rate = rate_ask if is_q else rate_teach
                    dur = round(chars / rate * 60, 1)
                    items.append({'type': '教师', 'text': text, 'chars': chars, 'rate': rate, 'dur': dur})
                    if is_q:
                        written = bool(re.search(r'写在|写一写|写一句|怎么写|怎么想就怎么写|抄|不用给我看|先别说话'
                                                r'|不要求现在说出口|填|学案第\s*\d+\s*题', text))
                        think = rnd.randint(think_lo, think_hi)
                        if written:
                            think = min(think, 8)
                        items.append({'type': '学生思考', 'text': '思考时间' + ('（书面作答）' if written else ''),
                                      'chars': 0, 'rate': 0, 'dur': think})
                        ans = None if written else find_answer(text)
                        if ans:
                            answers, cnt = ans
                            for a in answers[:cnt]:
                                ac = len(re.sub(r'[\s，。；：、「」“”？！]', '', a))
                                ad = round(ac / rate_student * 60, 1)
                                items.append({'type': '学生', 'text': a, 'chars': ac, 'rate': rate_student, 'dur': ad})
                elif kind == '学生活动':
                    t = find_time_in(text)
                    label = '（原文已给时长）'
                    if t is None:
                        t, label = action_estimate(text)
                    items.append({'type': '学生活动', 'text': text, 'chars': 0, 'rate': 0, 'dur': t, 'note': label})
                elif kind == '操作提示':
                    t = find_time_in(text)
                    if t is None:
                        t = 10 if re.search(r'锁定|落屏|点【|点击|输入|选择', text) else 6
                    items.append({'type': '操作', 'text': text, 'chars': 0, 'rate': 0, 'dur': t})
                    if re.search(r'锁定|落屏', text):
                        items.append({'type': '字间隔', 'text': '落屏到下一轮开投（硬约束≥5秒）',
                                      'chars': 0, 'rate': 0, 'dur': 5})
                elif kind == '板书提示':
                    chars = len(re.sub(r'[\s，。；：、「」“”？！…—《》]', '', text))
                    t = round(chars / RATE_BOARD * 60, 1) + BOARD_FIXED
                    items.append({'type': '板书', 'text': text, 'chars': chars, 'rate': RATE_BOARD, 'dur': t})
            sim = round(sum(i['dur'] for i in items), 1)
            st['items'] = items
            st['sim'] = sim
            sec['sim'] += sim
            sec['steps_sim'].append(st)
            timeline.append((sec, st))
    return timeline

def fmt(sec):
    if sec is None:
        return '—'
    m = int(sec // 60)
    s = int(round(sec - m * 60))
    if s == 60:
        m, s = m + 1, 0
    return '%d′%02d″' % (m, s)

def hr(t):
    print('\n' + '=' * 100)
    print(t)
    print('=' * 100)

# ------------------------------------------------------------------ 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--rate', type=int, default=RATE_TEACH, help='教师讲述语速 字/分钟')
    ap.add_argument('--ask-rate', type=int, default=RATE_ASK, help='教师提问语速')
    ap.add_argument('--student-rate', type=int, default=RATE_STUDENT, help='学生回答语速')
    ap.add_argument('--think', type=int, default=THINK_MIN, help='学生思考时间下限 秒')
    ap.add_argument('--think-max', type=int, default=THINK_MAX, help='学生思考时间上限 秒')
    ap.add_argument('--seed', type=int, default=20261128)
    ap.add_argument('--out', default='课堂走台计时报告.txt')
    args = ap.parse_args()
    rnd = random.Random(args.seed)

    sections = parse_script(SCRIPT_DOCX)
    simulate(sections, args.rate, args.ask_rate, args.student_rate, args.think, args.think_max, rnd)

    lines = []
    def out(s=''):
        print(s)
        lines.append(s)

    out('课堂走台计时报告　——　依据《课堂逐字稿 跟全班一起把一句话接下去》')
    out(f'生成时间 {__import__("datetime").datetime.now():%Y-%m-%d %H:%M}　教师讲述 {args.rate} 字/分　提问 {args.ask_rate} 字/分　'
        f'学生 {args.student_rate} 字/分　思考 {args.think}～{args.think_max} 秒　种子 {args.seed}')
    out('=' * 100)

    total_sim = 0.0
    total_budget = 0
    warn = []
    for sec in sections:
        total_sim += sec['sim']
        total_budget += sec['budget']
        diff = sec['sim'] - sec['budget']
        flag = '' if diff <= 0 else '  ⚠ 超时 ' + fmt(diff)
        out('')
        out(f"【环节{sec['no']} {sec['name']}】　预算 {fmt(sec['budget'])}　模拟 {fmt(sec['sim'])}　"
            f"余量 {fmt(-diff) if diff <= 0 else '−'+fmt(diff)}{flag}")
        if sec['notes']:
            for k, n in sec['notes']:
                out(f'    · 备课备注（不计时）：{n[:60]}')
        for st in sec['steps']:
            sdiff = st['sim'] - st['budget']
            sflag = '' if sdiff <= 0 else f'  ⚠ 超时 {fmt(sdiff)}'
            out(f"  ── 步骤{st['no']} {st['name']}　预算 {fmt(st['budget'])}　模拟 {fmt(st['sim'])}"
                f"　余量 {fmt(-sdiff) if sdiff <= 0 else '−'+fmt(sdiff)}{sflag}")
            if sdiff > 0:
                warn.append((f"环节{sec['no']} {sec['name']}·步骤{st['no']}", sdiff))
            for it in st['items']:
                if it['type'] == '教师':
                    out(f"       教师　{it['chars']:>3}字 @ {it['rate']}字/分 → {it['dur']:>5.1f}秒　{it['text'][:38]}")
                elif it['type'] == '学生':
                    out(f"       学生　{it['chars']:>3}字 @ {it['rate']}字/分 → {it['dur']:>5.1f}秒　「{it['text'][:30]}」")
                elif it['type'] == '学生思考':
                    out(f"       学生思考　　　　　　 → {it['dur']:>5.1f}秒")
                elif it['type'] == '学生活动':
                    out(f"       学生活动　　　　　　 → {it['dur']:>5.1f}秒　{it.get('note','')}")
                elif it['type'] == '操作':
                    out(f"       教师操作　　　　　　 → {it['dur']:>5.1f}秒")
                elif it['type'] == '字间隔':
                    out(f"       字间隔　　　　　　 → {it['dur']:>5.1f}秒　{it['text']}")
                elif it['type'] == '板书':
                    out(f"       板书　{it['chars']:>3}字 @ {it['rate']}字/分 → {it['dur']:>5.1f}秒")

    hr('时间总结')
    out(f"{'环节':<16}{'预算':>8}{'模拟':>10}{'差额':>12}")
    for sec in sections:
        d = sec['sim'] - sec['budget']
        out(f"环节{sec['no']} {sec['name']:<10}{fmt(sec['budget']):>10}{fmt(sec['sim']):>12}"
            f"{('+' if d > 0 else '') + fmt(d) if d else '0':>12}")
    diff = total_sim - total_budget
    out('-' * 100)
    out(f"{'合计':<16}{fmt(total_budget):>10}{fmt(total_sim):>12}"
        f"{('+' if diff > 0 else '') + fmt(diff) if diff else '0':>12}")
    out('')
    out(f'全课模拟 {fmt(total_sim)}　/　预算 {fmt(total_budget)}（{total_budget/60:.0f} 分钟）　'
        f'{"装得下，余量 " + fmt(-diff) if diff <= 0 else "超出 " + fmt(diff)}')
    out('')

    # 各口径构成
    comp = {'教师讲话': 0.0, '学生思考': 0.0, '学生回答': 0.0, '学生活动': 0.0, '操作板书': 0.0, '字间隔': 0.0}
    for sec in sections:
        for st in sec['steps_sim']:
            for it in st['items']:
                if it['type'] == '教师':
                    comp['教师讲话'] += it['dur']
                elif it['type'] == '学生思考':
                    comp['学生思考'] += it['dur']
                elif it['type'] == '学生':
                    comp['学生回答'] += it['dur']
                elif it['type'] == '学生活动':
                    comp['学生活动'] += it['dur']
                elif it['type'] == '字间隔':
                    comp['字间隔'] += it['dur']
                else:
                    comp['操作板书'] += it['dur']
    out('时间构成（模拟合计 %s）：' % fmt(total_sim))
    for k, v in comp.items():
        out(f'  {k:<8}{fmt(v):>8}　{v / total_sim * 100:>5.1f}%')
    out('')
    if warn:
        out('超时预警（按当前语速与思考时间）：')
        for name, d in sorted(warn, key=lambda x: -x[1]):
            out(f'  · {name}　超时 {fmt(d)}')
        out('')
        out('处置建议：')
        out('  1. 超时最严重的那一步，先压教师讲话——把讲解改成一句提问加一次追问；')
        out('  2. 学生活动里"独立阅读/书写"的部分不压缩，它是"先做后命名"的地基；')
        out('  3. 思考时间不要压到 5 秒以下，学生一旦没想好就答"猜"，这一问就废了；')
        out('  4. 若总时长仍超，把归纳建构里的"十条逐条点破"改为点破学生抄下的那两条。')
    else:
        out('没有步骤超时。')
    out('=' * 100)

    outFile = os.path.join(ROOT, 'output', args.out)
    os.makedirs(os.path.dirname(outFile), exist_ok=True)
    with open(outFile, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines))
    print('\n报告已写入：' + outFile)

if __name__ == '__main__':
    main()
