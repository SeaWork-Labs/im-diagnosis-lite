#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""修复 SKILL.md 的 frontmatter（被 Markdown 格式化工具吃掉时用）

背景（2026-09-14 实测踩到）：
  某些 Markdown 格式化/索引过程会重写技能目录里的 .md —— 把表格列宽填充对齐，
  并**顺手删掉 SKILL.md 顶部的 YAML frontmatter**。
  frontmatter 一丢，技能就不会被触发（name/description 都不见了），
  但文件看起来"内容都在"，很容易漏掉。

canonical frontmatter 存在 `assets/_frontmatter.yaml`。
本脚本对比 SKILL.md 与它：缺失就补回顶部，不一致就提示差异。

用法：
  python scripts/fix_frontmatter.py            # 检查，缺失则自动补回
  python scripts/fix_frontmatter.py --check    # 只检查，不改文件
"""
import argparse
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.normpath(os.path.join(HERE, '..'))
SKILL_MD = os.path.join(SKILL, 'SKILL.md')
FM_FILE = os.path.join(SKILL, 'assets', '_frontmatter.yaml')

FM_RE = re.compile(r'^---\n.*?\n---\n', re.S)


def read(p):
    with open(p, encoding='utf-8') as f:
        return f.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='只检查，不改文件')
    args = ap.parse_args()

    if not os.path.exists(FM_FILE):
        print('[X] 找不到 canonical frontmatter：%s' % FM_FILE)
        return 2
    canon = read(FM_FILE).replace('\r\n', '\n')
    if not canon.endswith('\n'):
        canon += '\n'

    if not os.path.exists(SKILL_MD):
        print('[X] 找不到 SKILL.md：%s' % SKILL_MD)
        return 2

    body = read(SKILL_MD).replace('\r\n', '\n')
    m = FM_RE.match(body)

    print('=' * 58)
    print('SKILL.md frontmatter 检查')
    print('=' * 58)

    if m:
        cur = m.group(0)
        if cur == canon:
            print('  [OK] frontmatter 完整且与 canonical 一致')
            return 0
        print('  [WARN] frontmatter 存在但与 canonical 不一致')
        cur_l = cur.split('\n')
        can_l = canon.split('\n')
        for i in range(max(len(cur_l), len(can_l))):
            a = cur_l[i] if i < len(cur_l) else '<缺>'
            b = can_l[i] if i < len(can_l) else '<缺>'
            if a != b:
                print('    第 %d 行：' % (i + 1))
                print('      现在: %s' % a[:110])
                print('      应为: %s' % b[:110])
        if args.check:
            print('\n  （--check 模式，未修改。去掉 --check 可强制覆盖为 canonical）')
            return 1
        fixed = canon + body[len(cur):]
        with open(SKILL_MD, 'w', encoding='utf-8', newline='\n') as f:
            f.write(fixed)
        print('\n  [FIXED] 已覆盖为 canonical frontmatter')
        return 0

    print('  [FAIL] SKILL.md 顶部没有 frontmatter —— 技能不会被触发！')
    print('         正文长度: %d 字' % len(body))
    if args.check:
        print('\n  （--check 模式，未修改。去掉 --check 即可补回）')
        return 1

    # 顺带把开头多余的空行/横线清掉，避免出现两个 ---
    stripped = body.lstrip('\n')
    if stripped.startswith('---\n'):
        stripped = stripped[4:].lstrip('\n')
    with open(SKILL_MD, 'w', encoding='utf-8', newline='\n') as f:
        f.write(canon + '\n' + stripped)
    print('\n  [FIXED] 已补回 frontmatter（来源：%s）' % os.path.relpath(FM_FILE, SKILL))
    print('  现在可以重跑：python scripts/verify_skill.py')
    return 0


if __name__ == '__main__':
    sys.exit(main())
