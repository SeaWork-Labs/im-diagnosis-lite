#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
fill_report.py — 把诊断内容填进 assets/诊断报告模板.html，产出一份报告 HTML。

为什么要有这个脚本：模板里字段内嵌了 <small>/<b>/<em>/<i> 四类标签，
用脚本填表时反复踩坑（2026-10-08 实测）：
  ① 只换标签之间的文字 → 残留 </small> </em> </b> </i>，页面上黏在文字后；
  ② 嵌套 re.sub + `.*$` → re.M 下把行尾整段吃掉，一行吞掉后面几行；
  ③ 未走到的 chip 删掉 class → verify_report.py 报「链路条五个文字被改过」。
本脚本把这四条都写死了，直接用就不会再踩。

用法：
    python scripts/fill_report.py --data <内容.json> [--out <报告.html>]
    python scripts/fill_report.py --init          # 生成一份内容.json 骨架

内容.json 结构（chain 只写"断点在第几个"，脚本自己算 class）：
{
  "customer": "张三",
  "meta": "A+ 贝壳进线 · 4 轮 · 客户已读不回",
  "date": "2026-10-08",
  "i_score": 4, "i_ev": "客户说“太老了”，你下一条就去要微信",
  "e_score": 4, "e_ev": "认了错，但没给任何补救动作",
  "p_score": 3, "p_ev": "两条推房只有小区名 + 面积 + 价格",
  "g_score": 2, "g_ev": "客户都说“有时间再说吧”了，你还要企微",
  "total_note": "客户给过两次偏好，两次都断在同一个地方。",
  "cause_step": "② 专业呈现",          # 必须与 break_index 指向的环节一致
  "cause_type": "策略问题",
  "cause": "……（≤100 字，可用 <em>……</em> 高亮）",
  "break_index": 2,                     # 1-5，断在五步的第几环（必填，有且只有一个）
  "weak_index": [],                     # 可选。勉强做到的那环，如 [1] 或 1
                                        # 五环默认同一底色；只有 break_index 那环突出。
                                        # weak_index 是次要突出，一般不用。
  "logic": "……（≤60 字，可用 <b>……</b>）",
  "reply": "……（≤100 字）",
  "step1": "……（≤45 字，可用 <i>→ 看什么结果</i>）",
  "step2": "……（≤45 字）",
  "ask": "……（≤30 字）",
  "dont": "……（≤30 字）"
}
"""
import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TPL = ROOT / "assets" / "诊断报告模板.html"

# 五步链路条的文字（不许改）
CHAIN_TEXT = ["①响应破冰", "②专业呈现", "③挖掘需求", "④转化加私", "⑤持续复聊"]

# 每个字段允许出现的「闭合标签」（= 我们有意写进去的）
ALLOWED_CLOSERS = {
    "i_score": ["</small>"], "e_score": ["</small>"],
    "p_score": ["</small>"], "g_score": ["</small>"],
    "total": ["</small>"],
    "logic": ["</b>"],
    "cause": ["</em>"],
    "step1": ["</i>"], "step2": ["</i>"],
}
CLOSERS = ["</small>", "</em>", "</b>", "</i>"]


def sub_line(html, field, inner):
    """整行替换 <div ... data-field="field"...>...</div>（单行）。

    ⚠️ 不要用 re.sub + 回调里再 re.sub —— re.M 下 `.*` 会把行尾一起吃掉。
    """
    pat = re.compile(r'^.*data-field="%s".*$' % field, re.M)
    hits = pat.findall(html)
    assert len(hits) == 1, "字段 %s 命中 %d 次（应为 1）" % (field, len(hits))
    old_line = hits[0]
    m = re.search(r'(data-field="%s"[^>]*>)(.*)(</[a-zA-Z]+>)\s*$' % field, old_line)
    assert m, "字段 %s 那一行拆不出「开标签 / 正文 / 收标签」：%r" % (field, old_line)
    new_line = old_line[:m.start(2)] + inner + old_line[m.start(3):]
    return html.replace(old_line, new_line, 1)


def _load_mask():
    """载入同目录的 mask_pii.py（不依赖 sys.path，两种调用方式都能用）。"""
    import importlib.util
    here = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location("mask_pii", here / "mask_pii.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def build(data, mask=False):
    """把内容填进模板。

    mask=False（默认）→ **不打码**：报告是给自己用的分析工具，保留客户真实姓名，
    否则没法对着聊天记录核对是谁。
    mask=True → 先打码：客户称呼、全文手机号/微信/邮箱/会话号。
    只在**报告要转发给外部**时才传 True。技能包本体的脱敏是另一回事，
    见 references/隐私与打码.md。
    """
    if mask:
        data = _load_mask().mask_data(data)

    html = TPL.read_text(encoding="utf-8")

    # ---- 四力分数 + 进度条宽度（分数 × 10%）----
    bars = re.findall(r'<div class="bar"><i style="width:(\d+)%"></i></div>', html)
    assert len(bars) == 4, "进度条锚点数量异常：%d" % len(bars)
    for old_w, score in zip(list(bars), [data["i_score"], data["e_score"],
                                         data["p_score"], data["g_score"]]):
        html = html.replace(
            '<div class="bar"><i style="width:%s%%"></i></div>' % old_w,
            '<div class="bar"><i style="width:%d%%"></i></div>' % (score * 10), 1)

    # ---- 文本字段 ----
    for key in ("customer", "meta", "date", "i_ev", "e_ev", "p_ev", "g_ev",
                "total_note", "cause_step", "cause_type", "cause",
                "logic", "reply", "step1", "step2", "ask", "dont"):
        html = sub_line(html, key, str(data[key]))
    for key in ("i_score", "e_score", "p_score", "g_score"):
        html = sub_line(html, key, "%d<small>/10</small>" % data[key])

    # ---- 综合分 = 四维平均（保留 1 位）----
    total = (data["i_score"] + data["e_score"] + data["p_score"] + data["g_score"]) / 4.0
    html = sub_line(html, "total", "%.1f<small> / 10</small>" % total)

    # ---- 链路条（五环同色 + 只突出没做到的那环）----
    # 2026-10-08 用户定：「12345 都是一样的颜色，哪一步没做到就突出显示」。
    #   break_index = 没做到 / 卡住的那一环（必填，1-5）→ 加 is-hit
    #   weak_index  = 可选的"勉强做到"（加 is-weak），一般不用
    #   其余环节一律不加 class，保持同一个底色
    br = int(data["break_index"])
    assert 1 <= br <= 5, "break_index 必须在 1-5"
    weak = data.get("weak_index", [])
    if isinstance(weak, int):
        weak = [weak]
    weak = set(int(x) for x in weak) - {br}

    pat = re.compile(r'<div class="chain" data-field="chain">.*?</div>', re.S)
    assert len(pat.findall(html)) == 1, "chain 锚点不唯一"

    def cls_of(i):
        if i == br:
            return 'class="ch is-hit"'
        if i in weak:
            return 'class="ch is-weak"'
        return 'class="ch"'

    parts = []
    for i, txt in enumerate(CHAIN_TEXT, start=1):
        parts.append("<span %s>%s</span>" % (cls_of(i), txt))
        if i < 5:
            parts.append('<span class="ar">→</span>')
    new_chain = ('<div class="chain" data-field="chain">\n      '
                 + "\n      ".join(parts) + "\n    </div>")
    html = pat.sub(lambda m: new_chain, html, count=1)

    # ---- 断言：字段内不得混入「多出来的」闭合标签 ----
    # 注意：只查「多出来」，不查「少」—— step2 本来就可能不写 <i>，
    # 而 ALLOWED_CLOSERS 是按「这个字段最多能带哪些标签」列的，不是必须带。
    for key, inner in data.items():
        if not isinstance(inner, str):
            continue
        for c in CLOSERS:
            n = inner.count(c)
            kept = ALLOWED_CLOSERS.get(key, []).count(c)
            assert n <= kept, "字段 %s 混入不该有的 %s（多 %d 个）" % (key, c, n - kept)

    # ---- 断言：cause_step 与链路条断点一致 ----
    step = str(data["cause_step"]).replace(" ", "")
    if step not in CHAIN_TEXT[br - 1].replace(" ", ""):
        raise AssertionError("cause_step「%s」与 break_index=%d（%s）不一致"
                             % (data["cause_step"], br, CHAIN_TEXT[br - 1]))
    return html


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", help="内容 JSON 路径")
    ap.add_argument("--out", help="输出 HTML 路径（默认 报告_<customer>.html）")
    ap.add_argument("--init", action="store_true", help="生成内容骨架")
    ap.add_argument("--mask", action="store_true",
                    help="打码姓名 / 联系方式 —— 只在报告要**转发给外部**时才加；默认不打码")
    a = ap.parse_args()

    if a.init:
        skel = {k: "" for k in ("customer", "meta", "date", "i_ev", "e_ev", "p_ev",
                                "g_ev", "total_note", "cause_step", "cause_type",
                                "cause", "logic", "reply", "step1", "step2",
                                "ask", "dont")}
        skel.update({"i_score": 5, "e_score": 5, "p_score": 5, "g_score": 5,
                     "break_index": 2})
        print(json.dumps(skel, ensure_ascii=False, indent=2))
        return 0

    if not a.data:
        print("用法: python scripts/fill_report.py --data 内容.json [--out 报告.html]")
        print("      python scripts/fill_report.py --init")
        return 1

    data = json.loads(Path(a.data).read_text(encoding="utf-8"))
    html = build(data, mask=a.mask)
    safe = _load_mask().safe_filename(data.get("customer") or "客户")
    out = Path(a.out) if a.out else Path(__file__).resolve().parent.parent / ("报告_%s.html" % safe)
    out.write_text(html, encoding="utf-8")
    print("已写出: %s（%d 字节）" % (out, len(html)))
    print("下一步: python scripts/verify_report.py %s" % out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
