#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""打包分发前的泄漏扫描（宁可精确，不要宽泛）

为什么要有「生成物白名单」：
  `vendor/` 下有几类文件是**本机运行时生成**的 —— `_local_config.json`、
  `config.json`、`all_keys.json`。它们天然带本机用户名 / wxid / 企微 corpid，
  这是设计如此，**不算泄漏**；打包前由 `clean_generated.py` 统一删除。
  如果不加白名单，每扫一次都报十几条 → 人会被训练成"忽略这个扫描器"，
  防护反而失效（2026-10-08 的教训：扫描闸门宁可精确，不要宽泛）。

  所以本脚本分两类输出：
    [真泄漏]  —— 代码/文档里写死了真实用户名、wxid、手机号、corpid。必须修。
    [生成物]  —— 只在 GENERATED 名单里的文件命中，打包时会删，不算问题（仅提示）。

用法：
  python scripts/scan_leak.py <技能目录>            # 默认 warn-only，退出码只看真泄漏
  python scripts/scan_leak.py <技能目录> --strict   # 生成物命中也算失败

  顺带查「真实客户名」（技能包本体不许出现本机真实客户名）：
  IM_REAL_NAMES="某客户甲,某客户乙" python scripts/scan_leak.py <技能目录>
"""
import argparse
import os
import re
import sys

# 本机运行时生成物：它们的本机信息由 clean_generated.py 负责清掉
GENERATED = {
    'vendor/wechat-wcdb/_local_config.json',
    'vendor/wechat-wcdb/all_keys.json',
    'vendor/wechat-wcdb/blobs.json',
    'vendor/wxwork/config.json',
    'vendor/wxwork/wxwork_keys.json',
    # 下面这个不是我们生成的，是 **skillhub 客户端安装时自己写的** ——
    # 里面的 iconLocalPath 指向本机绝对路径。打包脚本会排除它（已实测包内零命中），
    # 但它在磁盘上永远存在，扫到就报一条噪声，所以归到「宿主生成物」。
    '_skillhub_meta.json',
}
GENERATED_PREFIX = (
    'vendor/wechat-wcdb/plain/',
    'vendor/wechat-wcdb/decrypted/',
    'vendor/wxwork/wxwork_decrypted/',
    'vendor/wxwork/wxwork_export/',
)

SKIP_DIRS = {'__pycache__', '.git'}
SKIP_SUFFIX = {'.pyc', '.png', '.jpg', '.jpeg', '.zip', '.ico'}
# 图片单独统计（技能包体里**不该有聊天截图**，列出来人工确认）
IMG_SUFFIX = {'.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'}
# 允许存在的图片（技能图标等），其余都要人工过一眼
IMG_ALLOW = {'_icon.png'}

# 本机真实用户名（打包前必须全盘 grep —— 别人机器的用户名也会被一起发出去）
# ⚠️ 2026-10-08 修：**不要把真实用户名硬编码在这里** ——
#    这个文件本身会被打进分发包，硬编码等于把用户名发出去（pack_skill.py 会当场拦下）。
#    改成「从本机路径自动推导」，脚本里就永远不含具体用户名。
#    想加别人的用户名，用环境变量：IM_EXTRA_USERS="alice,bob"
def _derive_users():
    import getpass
    users = set()
    for p in (os.path.expanduser('~'), os.environ.get('USERPROFILE', ''),
              os.environ.get('HOME', ''), os.getcwd(), __file__):
        if not p:
            continue
        # C:\Users\<name>\...  或  /home/<name>/...
        m = re.search(r'[\\/](?:Users|home)[\\/]([^\\/]+)', p, re.I)
        if m:
            users.add(m.group(1))
    try:
        u = getpass.getuser()
        if u:
            users.add(u)
    except Exception:
        pass
    # 太短/太通用的名字不当作"识别特征"（会天天误报）
    users = {u for u in users if u and len(u) >= 4 and u.lower() not in
             ('public', 'default', 'users', 'home', 'admin', 'root')}
    for extra in (os.environ.get('IM_EXTRA_USERS') or '').split(','):
        extra = extra.strip()
        if extra:
            users.add(extra)
    return sorted(users)


REAL_USERS = _derive_users()

# 自我豁免：扫描器自己要写这些用户名和假号，不能命中自己。
# （这是个经典的自指悖论 —— 不改的话每跑一次都有两条噪声，
#   最后人会习惯性忽略这个扫描器。2026-10-08 踩过。）
# 现在用户名改成动态推导了，这份豁免主要防"测试用假号"和"未来的硬编码兜底"。
SELF_EXEMPT = {'scripts/scan_leak.py', 'scripts/scan_leak.pyc'}
# 测试脚本里的演示号码（138/159 + 12345678 这类一眼是假的），在测试文件里放行
TEST_ONLY_FAKE_PHONES = {'13812345678', '15912345678', '13912345678', '18612345678'}
TEST_FILE_HINTS = ('test_', 'mock_', '_test.')
# 「打码工具」的说明书与自测**必须**写样例号码（不然没法演示怎么打码）。
# 只放行这两个文件里那几个**一眼是假的**号码 —— 精确到「文件 + 具体串」。
#   · scripts/mask_pii.py        —— 工具本体
#   · references/隐私与打码.md    —— 说明书（展示打码前后的对照）
DEMO_FAKE_FILES = {'scripts/mask_pii.py', 'references/隐私与打码.md'}


def build_pats():
    pats = {
        '真实用户名': re.compile(r'\b(%s)\b' % '|'.join(map(re.escape, REAL_USERS))),
        '真实 wxid': re.compile(r'wxid_(?!your_wxid)[a-z0-9]{8,}'),
        '真实手机号': re.compile(r'\b1[3-9]\d{9}\b'),
        '真实企微corpid': re.compile(r'\b168885[0-9]\d{8}\b'),
    }
    # 真实客户名：只有调用者知道是哪几个（写死在包里等于又漏一次），
    # 所以走环境变量 —— 专治「文档注释里把真名当示例写进去」。
    extra = [n.strip() for n in (os.environ.get('IM_REAL_NAMES') or '').split(',') if n.strip()]
    if extra:
        pats['真实客户名'] = re.compile('|'.join(re.escape(n) for n in extra))
    return pats


def is_generated(rel):
    rel = rel.replace(os.sep, '/')
    if rel in GENERATED:
        return True
    return any(rel.startswith(p) for p in GENERATED_PREFIX)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('root', help='技能目录')
    ap.add_argument('--strict', action='store_true',
                    help='生成物命中也算失败（默认不算）')
    a = ap.parse_args()
    root = os.path.abspath(a.root)
    pats = build_pats()

    real, gen = [], []
    images = []                                # 包内图片清单（人工确认不是聊天截图）
    scanned = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            ext = os.path.splitext(fn)[1].lower()
            fp = os.path.join(dirpath, fn)
            rel = os.path.relpath(fp, root)
            rel_unix = rel.replace(os.sep, '/')
            if ext in IMG_SUFFIX:
                # 技能包默认不该有截图；这里只**列出来给人看**，不做失败判定
                images.append(rel_unix)
                continue
            if ext in SKIP_SUFFIX:
                continue
            if rel_unix in SELF_EXEMPT:
                continue                       # 扫描器自己：写用户名是本职，豁免
            try:
                txt = open(fp, encoding='utf-8', errors='replace').read()
            except OSError:
                continue
            scanned += 1
            is_test_file = any(h in fn.lower() for h in TEST_FILE_HINTS)
            for label, pat in pats.items():
                for m in pat.finditer(txt):
                    hit = m.group(0)
                    if 'your_wxid' in txt[max(0, m.start() - 40):m.end() + 40]:
                        continue               # 明显的占位写法
                    # 测试文件里的演示号码：一眼是假的（138 1234 5678），放行
                    if is_test_file and hit in TEST_ONLY_FAKE_PHONES:
                        continue
                    # 打码工具文档里的样例号码：同理放行（精确到文件 + 具体串）
                    if rel_unix in DEMO_FAKE_FILES and hit in TEST_ONLY_FAKE_PHONES:
                        continue
                    ln = txt[:m.start()].count('\n') + 1
                    line = txt.splitlines()[ln - 1].strip()[:140]
                    if '<用户>' in line:
                        continue
                    rec = (rel, ln, label, hit, line)
                    (gen if is_generated(rel) else real).append(rec)

    print('扫描 %d 个文本文件（目录：%s）' % (scanned, root))
    print('=' * 70)
    if real:
        print('【真泄漏】必须修掉再打包：')
        for rel, ln, label, matched, line in real:
            print('  [%s] %s:%d' % (label, rel, ln))
            print('      命中: %s' % matched)
            print('      上下文: %s' % line)
    else:
        print('【真泄漏】零命中 ✓')
    print('-' * 70)
    if gen:
        print('【生成物】运行时生成，打包前由 clean_generated.py 删除（不算泄漏）：')
        for rel, ln, label, matched, line in gen:
            print('  [%s] %s:%d' % (label, rel, ln))
    else:
        print('【生成物】无')
    print('-' * 70)
    # 图片清单：技能包体里不该有聊天截图（2026-10-10 用户要求）
    odd = [p for p in images if os.path.basename(p) not in IMG_ALLOW]
    if odd:
        print('【图片】包内非图标图片 —— 逐张确认**不是聊天截图**（要示例请用文字描述）：')
        for p in odd:
            print('  %s' % p)
    else:
        print('【图片】除图标外无图片 ✓（%d 个）' % len(images))
    print('=' * 70)
    print('真泄漏 %d 条 / 生成物 %d 条 / 非图标图片 %d 个' % (len(real), len(gen), len(odd)))

    bad = len(real) + (len(gen) if a.strict else 0)
    sys.exit(1 if bad else 0)


if __name__ == '__main__':
    sys.exit(main())
