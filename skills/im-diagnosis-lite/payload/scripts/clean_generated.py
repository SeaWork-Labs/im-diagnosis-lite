#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""打包分发前清理：删掉本机生成物与解密产物

为什么需要它：
  `vendor/` 下有几类文件是**本机专属**的 —— 个人微信数据目录、本机 wxid、
  企微 corpid、数据库密钥。这些不该跟着 zip 发给同事：
  轻则对方路径全错，重则把密钥和同事的账号暴露出去。

用法：
  python scripts/clean_generated.py            # 只列出会删什么（默认 dry-run，不删）
  python scripts/clean_generated.py --yes      # 真的删
  python scripts/clean_generated.py --with-tmp --yes   # 连解密产物一起删（更彻底）

删完再 zip，对方解压后跑一次 `python scripts/setup_env.py` 即可自用。
"""
import argparse
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL = os.path.normpath(os.path.join(HERE, '..'))

# 本机生成物（必须删）
# ⚠️ `_skillhub_meta.json` **不在删除名单里** —— 它是 skillhub 客户端安装时
#    自己写的（含 iconLocalPath 本机绝对路径），删了客户端可能重建，且删它
#    会把本地安装记录一起丢掉。正确做法是**打包时排除**，见 scan_leak.py 的
#    GENERATED 名单与 pack 脚本的 EXCLUDE 列表（已实测包内零命中）。
GENERATED_FILES = [
    'vendor/wechat-wcdb/_local_config.json',
    'vendor/wechat-wcdb/all_keys.json',
    'vendor/wechat-wcdb/blobs.json',
    'vendor/wxwork/config.json',
    'vendor/wxwork/wxwork_keys.json',
]

# 解密产物 / 缓存目录（--with-tmp 时删）
GENERATED_DIRS = [
    'vendor/wechat-wcdb/plain',
    'vendor/wechat-wcdb/decrypted',
    'vendor/wxwork/wxwork_decrypted',
    'vendor/wxwork/wxwork_export',
    'vendor/linkim/.chrome-profile',
    'vendor/linkim/.chrome-profile-new',
    'vendor/linkim/output',
    '_tmp',
    'vendor/wechat-wcdb/__pycache__',
    'vendor/wxwork/__pycache__',
    'scripts/__pycache__',
]

# 技能目录之外的运行产物（Link/A+ 登录态与输出）。
# 不在包里，但打包前顺手清掉更干净；--with-runtime 时删。
RUNTIME_DIRS = [
    os.path.join(os.path.expanduser('~'), '.workbuddy', 'im-diagnosis'),
]

# ⚠️ skillhub 平台**不允许点开头的文件**（2026-10-08 实测：提交报
#    「不允许的文件类型: vendor/.gitignore」）。这类隐藏文件不该进任何分发包。
#    → 打包脚本会剔除，这里也在清理时点名，避免下次又踩。
FORBIDDEN_DOTFILES = [
    'vendor/.gitignore',
    'vendor/.gitattributes',
    'vendor/.gitkeep',
    'vendor/.DS_Store',
]
# 平台元数据是**下划线**开头（_meta.json / _skillhub_meta.json / _icon.png），
# 与点开头完全不同，照常保留 —— 不要误删。


def size_of(p):
    if os.path.isfile(p):
        return os.path.getsize(p)
    t = 0
    for r, _d, fs in os.walk(p):
        for f in fs:
            try:
                t += os.path.getsize(os.path.join(r, f))
            except OSError:
                pass
    return t


def human(n):
    for u in ('B', 'KB', 'MB', 'GB'):
        if n < 1024:
            return '%.1f %s' % (n, u)
        n /= 1024.0
    return '%.1f TB' % n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--yes', action='store_true', help='真的执行删除')
    ap.add_argument('--with-tmp', action='store_true',
                    help='连解密产物与临时目录一起删')
    ap.add_argument('--with-runtime', action='store_true',
                    help='连技能目录之外的运行产物一起删（Link/A+ 登录态，删了要重新扫码）')
    args = ap.parse_args()

    targets = []
    for rel in GENERATED_FILES:
        p = os.path.join(SKILL, rel.replace('/', os.sep))
        if os.path.exists(p):
            targets.append((p, rel, False))
    # ⚠️ 平台禁用的隐藏文件（点开头）—— 一律清掉，否则 skillhub 上传会被拒
    for rel in FORBIDDEN_DOTFILES:
        p = os.path.join(SKILL, rel.replace('/', os.sep))
        if os.path.exists(p):
            targets.append((p, rel + '   ← skillhub 平台不允许的文件类型', False))
    if args.with_tmp:
        for rel in GENERATED_DIRS:
            p = os.path.join(SKILL, rel.replace('/', os.sep))
            if os.path.exists(p):
                targets.append((p, rel, True))
    if args.with_runtime:
        for p in RUNTIME_DIRS:
            if os.path.exists(p):
                targets.append((p, p + '   ← 技能目录之外：Link/A+ 登录态与输出', True))

    print('=' * 60)
    print('IM聊天诊断 · 分发前清理')
    print('技能目录：%s' % SKILL)
    print('=' * 60)

    if not targets:
        print('\n没有需要清理的文件 —— 已经可以直接打包。')
        return 0

    print('\n以下内容将被删除：')
    for p, rel, is_dir in targets:
        print('  %-12s %-46s %s' % ('[目录]' if is_dir else '[文件]',
                                    rel, human(size_of(p))))

    if not args.yes:
        print('\n当前是 dry-run（不会真删）。确认无误后加 --yes：')
        print('  python scripts/clean_generated.py --yes')
        print('连解密产物一起清（打包前推荐）：')
        print('  python scripts/clean_generated.py --with-tmp --yes')
        print('连 Link/A+ 登录态一起清（删了要重新扫码）：')
        print('  python scripts/clean_generated.py --with-runtime --yes')
        return 0

    print()
    failed = 0
    for p, rel, is_dir in targets:
        try:
            if is_dir:
                shutil.rmtree(p)
            else:
                os.remove(p)
            print('  已删除 %s' % rel)
        except Exception as e:
            failed += 1
            print('  删除失败 %s：%s' % (rel, e))

    print('\n' + '-' * 60)
    if failed:
        print('有 %d 项删除失败，请手工处理后再打包。' % failed)
        return 1
    print('清理完成。现在可以打包分发 ——')
    print('对方解压后跑一次：python scripts/setup_env.py')
    print('=' * 60)
    return 0


if __name__ == '__main__':
    sys.exit(main())
