# -*- coding: utf-8 -*-
"""
知识源解析 —— 回复生成引擎「第 0 步：定知识源」的自动化实现

用法:
    python pick_knowledge.py [技能根目录]
    python pick_knowledge.py --list            # 只列出知识库清单
    python pick_knowledge.py --dump "关键词"    # 检索含关键词的片段

规则:
  1. knowledge/四力沟通-核心知识库.md = 内置方法论骨架，始终启用
  2. knowledge/ 下其他 .md/.txt = 本机额外投放的资料（可选，没有也照常工作）
  3. references/ 下为方法文档，不是知识库

  注：本技能不依赖任何外部知识库（不含 IMA / 徐东华知识库）。四力沟通方法论
  已经蒸馏进内置知识库，离线可用。
"""
import os
import sys
import re

BUILTIN = '四力沟通-核心知识库.md'


def resolve(base):
    base = base or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    kdir = os.path.join(base, 'knowledge')
    user_kb, builtin_kb = [], None
    if os.path.isdir(kdir):
        for f in sorted(os.listdir(kdir)):
            if not f.lower().endswith(('.md', '.txt')):
                continue
            p = os.path.join(kdir, f)
            if f == BUILTIN:
                builtin_kb = p
            else:
                user_kb.append(p)
    refs = {}
    rdir = os.path.join(base, 'references')
    if os.path.isdir(rdir):
        for f in sorted(os.listdir(rdir)):
            if f.lower().endswith('.md'):
                refs[f[:-3]] = os.path.join(rdir, f)
    return base, user_kb, builtin_kb, refs


def main():
    args = [a for a in sys.argv[1:]]
    base_arg = None
    if args and not args[0].startswith('--'):
        base_arg = args.pop(0)
    base, user_kb, builtin_kb, refs = resolve(base_arg)

    print('技能根目录: %s' % base)
    print()
    print('[用户投放知识库] 优先级 1')
    if user_kb:
        for p in user_kb:
            print('  ✓ %s (%.1f KB)' % (os.path.basename(p), os.path.getsize(p) / 1024))
    else:
        print('  （无）→ 仅使用内置四力沟通知识库')
    print()
    print('[内置方法论骨架] 优先级 2 · 始终启用')
    if builtin_kb:
        print('  ✓ %s (%.1f KB)' % (os.path.basename(builtin_kb), os.path.getsize(builtin_kb) / 1024))
    else:
        print('  ✗ 缺失！技能不完整')
    print()
    print('[参考方法文档] 优先级 3')
    for k, p in refs.items():
        print('  · %s' % k)

    if '--dump' in args:
        kw = args[args.index('--dump') + 1]
        print()
        print('=' * 60)
        print('检索关键词: %s' % kw)
        print('=' * 60)
        for p in user_kb + ([builtin_kb] if builtin_kb else []):
            if not p:
                continue
            lines = open(p, encoding='utf-8').read().split('\n')
            hits = [(i + 1, l.strip()) for i, l in enumerate(lines) if kw in l]
            if hits:
                print('\n--- %s ---' % os.path.basename(p))
                for ln, txt in hits[:15]:
                    print('  L%-4d %s' % (ln, txt[:120]))
                if len(hits) > 15:
                    print('  ... 共 %d 处' % len(hits))

    print()
    if user_kb:
        print('结论: 本次生成使用【内置四力沟通骨架 + 本机投放资料】，两者冲突时以四力沟通红线为准')
    else:
        print('结论: 本次生成仅使用【内置四力沟通骨架】（离线可用，不依赖任何外部知识库）')


if __name__ == '__main__':
    main()
