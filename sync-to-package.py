# -*- coding: utf-8 -*-
"""
把工作区里的“最新原件”同步到「最新版材料包」。

规矩：
  · 编辑永远在原工作区做（output/、统计与文本生成-课件/、教学流程图-统计与文本生成/、predict-next/）
  · 材料包只是发布快照，不直接改它
  · 改完跑一次本脚本，同名文件被覆盖

用法：
  python sync-to-package.py            # 复制
  python sync-to-package.py --check    # 只比对，不改
"""
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.join(ROOT, '最新版材料包-20261213')

# 文件级映射：工作区原件 → 包内路径
FILES = [
    ('output/20261124-unit2-lesson/stage3/第二单元 统计与文本生成 教案（新）.docx',
     '01 教案 第二单元 统计与文本生成.docx'),
    ('output/20261126-unit2-studyguide/stage3/学案 跟全班一起把一句话接下去 v2.docx',
     '02 学案 跟全班一起把一句话接下去.docx'),
    ('output/20261126-unit2-script/stage3/课堂逐字稿 跟全班一起把一句话接下去.docx',
     '03 课堂逐字稿 跟全班一起把一句话接下去.docx'),
    ('统计与文本生成-课件/统计与文本生成-课件.pptx',
     '04 课件 统计与文本生成.pptx'),
    ('教学流程图-统计与文本生成/教学流程图-统计与文本生成.pptx',
     '05 教学流程图 统计与文本生成.pptx'),
    ('output/课堂叙事 山深水流远.docx',
     '06 课堂叙事 山深水流远.docx'),
    ('output/本节课因果树.xmind',
     '07 因果树 本节课.xmind'),
    ('output/课堂提问预设回答一览表.md',
     '08 课堂提问预设回答一览表.md'),
]

# 目录级映射：工作区目录 → 包内目录
DIRS = [
    ('统计与文本生成-课件/slides', '课件源文件/slides'),
    ('教学流程图-统计与文本生成/slides', '流程图源文件/slides'),
    ('predict-next/server', '课堂程序/server'),
    ('predict-next/public', '课堂程序/public'),
    ('predict-next/data', '课堂程序/data'),
    ('predict-next/tools', '课堂程序/tools'),
]

# 程序根目录下的散件
PROG_FILES = ['README.txt', '课前检查清单.txt', 'start.bat', 'start-elevate.bat', '学生端.url']

SKIP_DIRS = {'__pycache__', 'sessions', 'uploads', 'node_modules', '.git'}


def same(a, b):
    if not os.path.exists(b):
        return False
    if os.path.getsize(a) != os.path.getsize(b):
        return False
    with open(a, 'rb') as fa, open(b, 'rb') as fb:
        while True:
            x, y = fa.read(1 << 16), fb.read(1 << 16)
            if x != y:
                return False
            if not x:
                return True


def copy_file(src, dst, check):
    if not os.path.exists(src):
        print('  缺失  ', src)
        return 'missing'
    if check:
        if same(src, dst):
            print('  一致  ', os.path.basename(dst))
            return 'same'
        print('  待更新', os.path.basename(dst))
        return 'diff'
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    shutil.copy2(src, dst)
    print('  已复制', os.path.basename(dst))
    return 'copied'


def walk_copy(src_dir, dst_dir, check):
    n_same = n_diff = 0
    for base, dirs, files in os.walk(src_dir):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        rel = os.path.relpath(base, src_dir)
        target = dst_dir if rel == '.' else os.path.join(dst_dir, rel)
        for fn in files:
            if fn.endswith(('.pyc', '.log')):
                continue
            s = os.path.join(base, fn)
            d = os.path.join(target, fn)
            if check:
                if same(s, d):
                    n_same += 1
                else:
                    n_diff += 1
                    print('  待更新', os.path.join(rel, fn) if rel != '.' else fn)
            else:
                os.makedirs(target, exist_ok=True)
                shutil.copy2(s, d)
                n_diff += 1
    return n_same, n_diff


def main():
    check = '--check' in sys.argv
    if not os.path.isdir(PKG):
        print('找不到材料包目录：', PKG)
        return 2
    print(('【只比对】' if check else '【复制】') + ' → ' + PKG)

    print('\n[成品文档]')
    for src, dst in FILES:
        copy_file(os.path.join(ROOT, src), os.path.join(PKG, dst), check)

    print('\n[源文件]')
    for src, dst in DIRS[:2]:
        s, d = walk_copy(os.path.join(ROOT, src), os.path.join(PKG, dst), check)
        print('  %s：一致 %d / 需更新 %d' % (dst, s, d))

    print('\n[课堂程序]')
    for src, dst in DIRS[2:]:
        s, d = walk_copy(os.path.join(ROOT, src), os.path.join(PKG, dst), check)
        print('  %s：一致 %d / 需更新 %d' % (dst, s, d))
    for fn in PROG_FILES:
        copy_file(os.path.join(ROOT, 'predict-next', fn),
                  os.path.join(PKG, '课堂程序', fn), check)

    print('\n完成。' + ('（未改动任何文件）' if check else ''))
    return 0


if __name__ == '__main__':
    sys.exit(main())
