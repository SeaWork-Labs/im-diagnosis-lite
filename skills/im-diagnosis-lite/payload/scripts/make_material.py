#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
make_material.py — 一条命令出「简版资料包」（HTML + 手机竖版 PNG）。

为什么要有这个脚本（2026-10-10 用户要求）：
    用户原话：「**你的回复建议里面提到物料了，就可以做一个简版的资料包**，这个也要修改到技能里面去」。
    复聊/回复稿里只要写了「我整理了一份对照表先发您」这种话，**就得真有一份东西能发**。
    这个脚本把「内容 JSON → 一张能直接发微信的竖版长图」压成一条命令。

和 make_report.py 的区别：
    make_report.py  → **诊断报告**（给经纪人自己看的，A4，四力打分 / 归因 / 建议）
    make_material.py → **客户资料包**（发给客户的，手机竖版，只讲一个主题）

用法：
    python scripts/make_material.py --data 资料.json                 # 输出到 JSON 同目录
    python scripts/make_material.py --data 资料.json --out-dir <目录>
    python scripts/make_material.py --data 资料.json --no-png        # 只出 HTML
    python scripts/make_material.py --data 资料.json --name 资料_楼层怎么挑

资料.json 结构：
{
  "eyebrow": "给您的资料",              # 顶部小标签（可省，默认"给您的资料"）
  "title": "楼层怎么挑",                 # 必填：主题
  "subtitle": "您三次问的都是楼层……",     # 必填：一句"为什么发您"（对上他的诉求）
  "blocks": [                            # 必填：1–3 块，别堆
    { "title": "各楼层怎么回事",
      "columns": ["楼层", "采光/视野", "噪音/隐私", "适合谁"],
      "rows": [["低区 1–6 层", "易被前楼挡", "临路吵", "老人"]] },
    { "title": "一句话判断",
      "points": ["先定预算，再看楼层", "顶楼看防水和电梯"] }
  ],
  "tip": "您看的那几套分别是哪几层？发我，我对着帮您排个序。",   # 必填：下一步一句
  "sign": "小田 · 贝壳找房",              # 可省
  "brand": "ML 客户陪跑",                 # 可省
  "name": "资料_楼层怎么挑"                # 可省：输出文件名（不含扩展名）
}

退出码：
    0 = HTML 成功（PNG 跳过不算失败 —— 环境缺 playwright-core / 浏览器）
    1 = 内容 JSON 不合规 / 写文件失败
"""
import argparse
import html as _html
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
TPL = ROOT / "assets" / "资料卡模板.html"

# 资料里不许出现的占位（跟复聊红线一致）
FORBIDDEN = ("待确认", "以最新口径为准", "以实际为准", "TODO", "占位", "XXX")
FIELDS = ("eyebrow", "title", "subtitle", "blocks", "tip", "sign", "brand")


def esc(s):
    return _html.escape(str(s or ""), quote=False)


def _set_field(doc, field, inner):
    """把 data-field="X" 那个标签的**内部内容**换掉。

    ⚠️ 模板里这些字段的原始内容都是纯文本 / 空，没有嵌套同名标签，
    所以「找到开标签 → 找下一个同名闭合标签」是安全的。
    """
    hits = re.findall(r'<([a-zA-Z]+)\b[^>]*data-field="%s"[^>]*>' % re.escape(field), doc)
    assert len(hits) == 1, "字段 %s 命中 %d 次（应为 1）" % (field, len(hits))
    m = re.search(r'<([a-zA-Z]+)\b[^>]*data-field="%s"[^>]*>' % re.escape(field), doc)
    tag = m.group(1)
    start = m.end()
    close = re.search(r'</%s>' % tag, doc[start:])
    assert close, "字段 %s 找不到闭合标签 </%s>" % (field, tag)
    return doc[:start] + inner + doc[start + close.start():]


def render_block(b):
    """一个区块：表格 或 要点列表。"""
    title = b.get("title") or ""
    out = ['<div class="blk">', '<div class="blk-t">%s</div>' % esc(title)]

    cols, rows = b.get("columns"), b.get("rows")
    if cols and rows:
        out.append('<div class="tbl">')
        out.append('<div class="th">%s</div>'
                   % "".join("<span>%s</span>" % esc(c) for c in cols))
        for r in rows:
            cells = "".join("<span>%s</span>" % esc(c) for c in r)
            out.append('<div class="tr">%s</div>' % cells)
        out.append('</div>')

    pts = b.get("points") or []
    if pts:
        out.append('<ul class="pts">%s</ul>'
                   % "".join("<li>%s</li>" % esc(p) for p in pts))

    out.append('</div>')
    return "".join(out)


def check(data):
    """写盘前把明显不合规的拦下来，别让半成品发出去。"""
    errs = []
    for k in ("title", "subtitle", "tip"):
        if not str(data.get(k) or "").strip():
            errs.append("缺必填字段 `%s`" % k)

    blocks = data.get("blocks") or []
    if not blocks:
        errs.append("`blocks` 不能为空（至少 1 块）")
    if len(blocks) > 3:
        errs.append("`blocks` 有 %d 块 —— 简版资料包最多 3 块，多了客户不看" % len(blocks))
    for i, b in enumerate(blocks, 1):
        cols, rows = b.get("columns"), b.get("rows")
        if cols and rows:
            for j, r in enumerate(rows, 1):
                if len(r) != len(cols):
                    errs.append("第 %d 块第 %d 行有 %d 格，表头是 %d 列" % (i, j, len(r), len(cols)))
        elif not (b.get("points")):
            errs.append("第 %d 块既没有 columns+rows，也没有 points" % i)

    blob = json.dumps(data, ensure_ascii=False)
    for bad in FORBIDDEN:
        if bad in blob:
            errs.append("出现禁止的占位文案「%s」—— 资料不能留坑" % bad)
    return errs


def find_node():
    cands = []
    if os.environ.get("WB_NODE"):
        cands.append(os.environ["WB_NODE"])
    base = Path.home() / ".workbuddy" / "binaries" / "node" / "versions"
    if base.is_dir():
        for d in sorted(base.iterdir(), reverse=True):
            exe = d / ("node.exe" if os.name == "nt" else "bin/node")
            if exe.exists():
                cands.append(str(exe))
    w = shutil.which("node")
    if w:
        cands.append(w)
    return cands[0] if cands else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, help="资料内容 JSON 路径")
    ap.add_argument("--out-dir", help="输出目录（默认跟 JSON 同目录）")
    ap.add_argument("--name", help="输出文件名（不含扩展名），默认 资料_<title>")
    ap.add_argument("--no-png", action="store_true", help="只出 HTML，不截图")
    a = ap.parse_args()

    data_path = Path(a.data).resolve()
    if not data_path.exists():
        print("[X] 找不到内容 JSON：%s" % data_path)
        return 1
    data = json.loads(data_path.read_text(encoding="utf-8"))

    errs = check(data)
    if errs:
        print("[X] 内容不合规，先改 JSON：")
        for e in errs:
            print("    · %s" % e)
        return 1

    # ---- 渲染 ----
    doc = TPL.read_text(encoding="utf-8")
    doc = _set_field(doc, "eyebrow", esc(data.get("eyebrow") or "给您的资料"))
    doc = _set_field(doc, "title", esc(data["title"]))
    doc = _set_field(doc, "subtitle", esc(data["subtitle"]))
    doc = _set_field(doc, "blocks", "".join(render_block(b) for b in data["blocks"]))
    doc = _set_field(doc, "tip", esc(data["tip"]))
    doc = _set_field(doc, "sign", esc(data.get("sign") or "小田 · 贝壳找房"))
    doc = _set_field(doc, "brand", esc(data.get("brand") or "ML 客户陪跑"))

    out_dir = Path(a.out_dir).resolve() if a.out_dir else data_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)

    # 文件名：优先 --name > JSON 的 name > 资料_<title>
    raw = a.name or data.get("name") or ("资料_" + str(data["title"]))
    import importlib.util
    spec = importlib.util.spec_from_file_location("mask_pii", HERE / "mask_pii.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    base = m.safe_filename(raw)

    html_path = out_dir / (base + ".html")
    png_path = out_dir / (base + ".png")
    html_path.write_text(doc, encoding="utf-8")
    print("[1/3] HTML 已写出：%s（%d 字节）" % (html_path, len(doc)))
    print("[2/3] 内容自检：通过（%d 块 / %s）"
          % (len(data["blocks"]), "/".join(b.get("title", "") for b in data["blocks"])))

    if a.no_png:
        print("[3/3] 已跳过出图（--no-png）")
        return 0
    node = find_node()
    if not node:
        print("[3/3] SKIP 找不到 node，跳过出图（HTML 已生成，可直接用）")
        return 0
    env = dict(os.environ)
    ws = Path.home() / ".workbuddy" / "binaries" / "node" / "workspace" / "node_modules"
    if ws.is_dir():
        env["NODE_PATH"] = str(ws)
        env["WB_NODE_MODULES"] = str(ws)
    # 视口 390 = 手机竖版；截图是 780px @2x，微信里能直接放大看
    proc = subprocess.run(
        [node, str(HERE / "shot_report.js"), str(html_path), str(png_path), "390"],
        capture_output=True, env=env)
    out = proc.stdout.decode("utf-8", "replace").strip()
    if out:
        print("[3/3] " + out.replace("\n", "\n      "))
    if proc.returncode == 3:
        return 0
    if proc.returncode != 0:
        print("[X] 出图失败（HTML 已生成可用）\n" + proc.stderr.decode("utf-8", "replace")[-800:])
        return 1
    print("\n完成 —— 资料卡 HTML: %s\n       资料卡 PNG : %s" % (html_path, png_path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
