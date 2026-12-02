#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
test_redline.py — verify_report.py 红线词表的回归测试（22 例）。

为什么要有：2026-10-10 实测，复聊里最自然的一句「您还在看房吗？」被判成
「邀约看房」直接 FAIL —— 词表裸列 `看房`，不区分"问状态"和"邀约"。
修法是加 REDLINE_ALLOW 剥离表，但**剥离会带来绕过风险**（"还在看房吗，要不要来看看"
剥离后可能什么都剩不下），所以这里专门放了几条**对抗样本**把绕过口子堵死。

⚠️ 改 REDLINES / REDLINE_ALLOW 之后必须跑一次：python scripts/test_redline.py
"""
import importlib.util
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent

spec = importlib.util.spec_from_file_location("vr", HERE / "verify_report.py")
vr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vr)

CASES = [
    # (文案, 期望是否命中红线, 说明)
    ("您这阵子还在看房吗？", False, "问状态 → 放行"),
    ("您还在看房吗，范围有变化没？", False, "问状态 → 放行"),
    ("想问下您的看房进度怎么样", False, "问状态 → 放行"),
    ("这套房子的看房情况我帮您问下", False, "问状态 → 放行"),
    # —— 对抗样本：剥离之后不能什么都拦不住 ——
    ("还在看房吗，要不要一起过来看看", True, "剥离后仍有『来看看/过来看看』 → 拦"),
    ("还在看房的话，咱约个时间", True, "剥离后仍有『约个时间』 → 拦"),
    ("您方便来看看这套吗", True, "邀约 → 拦"),
    ("要不要来现场转转", True, "邀约 → 拦"),
    ("这周末带您看看这套", True, "邀约 → 拦"),
    # —— 联系方式方向 ——
    ("方便留个电话吗", True, "向客户要 → 拦"),
    ("加一下您的微信", True, "向客户要 → 拦"),
    ("我微信同号，加我微信就行", False, "留自己的 → 放行"),
    ("我电话 13812345678，随时喊我", False, "留自己的 → 放行"),
    # —— 其他红线 ——
    ("您预算大概多少", True, "问预算（插字写法）→ 拦"),
    ("您预算多少", True, "问预算 → 拦"),
    ("我保证能帮您批下来", True, "承诺类 → 拦"),
    # —— VR / 线上带看（2026-10-10 补：线上服务 ≠ 约客户到现场）——
    ("我给您 VR 带看讲解一下，把同片区的小区介绍介绍", False, "VR 带看是线上服务 → 放行"),
    ("我给您VR带看讲解一下，您更直观", False, "VR带看 → 放行"),
    ("VR 带看的时候我帮您把同片区的小区都过一遍", False, "VR 带看 → 放行"),
    ("最近这个小区带看量上来了", False, "带看量是数据描述 → 放行"),
    # —— 对抗样本：剥离「VR 带看」之后不能把真邀约也一起放过去 ——
    ("我给您 VR 带看讲解一下，之后咱约个时间过来看看", True, "剥离后仍有『约个时间/过来看看』 → 拦"),
    ("线上带看不如您来现场看看", True, "剥离后仍有『来现场/来看看』 → 拦"),
]


def hits(txt):
    """复刻 verify_report.py 里 [D] 段的判定逻辑。"""
    body = txt
    for w in vr.REDLINE_ALLOW:
        body = body.replace(w, '')
    out = []
    for name, words in vr.REDLINES:
        h = [w for w in words if w in body]
        if h:
            out.append((name, h))
    return out


def main():
    ok = bad = 0
    for txt, should_hit, why in CASES:
        h = hits(txt)
        got = bool(h)
        if got == should_hit:
            ok += 1
            print("  ok   %s: %s" % ("命中" if got else "放行", txt))
        else:
            bad += 1
            print("  FAIL %s（期望%s，%s）← 实际 %s"
                  % (txt, "命中" if should_hit else "放行", why, h))
    print("\n结果：通过 %d / 失败 %d" % (ok, bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
