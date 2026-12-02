#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
make_report.py — 一条命令出「HTML 报告 + PNG 图片」。

为什么要有这个脚本（2026-10-10 用户要求）：
    用户原话：「我需要你做图片和 HTML 啊，用户只要一发『诊断一下』，就需要进行这个的分析」。
    旧流程把「填表 → 自检 → 截图」拆成三步手工跑，容易漏、也慢。这里合成一条命令。

用法：
    python scripts/make_report.py --data <内容.json>                  # 输出到内容 JSON 同目录
    python scripts/make_report.py --data <内容.json> --out-dir <目录>
    python scripts/make_report.py --data <内容.json> --no-png         # 只出 HTML
    python scripts/make_report.py --data <内容.json> --mask           # 额外打码（要转发给外部时才用）

脱敏策略（2026-10-10 用户更正）：
    **报告是给自己用的分析工具 —— 默认不打码**，客户真实姓名、联系方式原样保留，
    打码了反而看不清是谁、也没法对着聊天记录核对。
    只有**明确要转发给外部**（发群 / 发学员 / 发客户）时，才加 `--mask` 出打码版。
    注意：这条只针对「报告」；**技能安装包本体**是另一回事 —— 见
    `references/隐私与打码.md`（包内不许有本机记录、聊天截图、真实客户名）。

退出码：
    0 = HTML + PNG 都成功
    0 = HTML 成功、PNG 跳过（环境缺 playwright-core / 浏览器，不算失败）
    1 = 内容 JSON 有问题 / HTML 自检不过 / 写文件失败
"""
import argparse
import importlib.util
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


def _load(mod_name):
    spec = importlib.util.spec_from_file_location(mod_name, HERE / (mod_name + ".py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def find_node():
    """找 node：先环境变量，再托管目录，最后 PATH。"""
    cands = []
    if os.environ.get("WB_NODE"):
        cands.append(os.environ["WB_NODE"])
    home = Path.home()
    base = home / ".workbuddy" / "binaries" / "node" / "versions"
    if base.is_dir():
        for d in sorted(base.iterdir(), reverse=True):
            exe = d / ("node.exe" if os.name == "nt" else "bin/node")
            if exe.exists():
                cands.append(str(exe))
    which = shutil.which("node")
    if which:
        cands.append(which)
    return cands[0] if cands else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, help="内容 JSON 路径")
    ap.add_argument("--out-dir", help="输出目录（默认跟内容 JSON 同目录）")
    ap.add_argument("--no-png", action="store_true", help="只出 HTML，不截图")
    ap.add_argument("--mask", action="store_true",
                    help="额外打码（姓名 / 联系方式）—— 只在报告要**转发给外部**时才加；"
                         "默认不打码（报告是给自己用的）")
    a = ap.parse_args()

    import json
    data_path = Path(a.data).resolve()
    if not data_path.exists():
        print("[X] 找不到内容 JSON：%s" % data_path)
        return 1
    data = json.loads(data_path.read_text(encoding="utf-8"))

    out_dir = Path(a.out_dir).resolve() if a.out_dir else data_path.parent
    out_dir.mkdir(parents=True, exist_ok=True)

    # ---- 0) 打码（默认关；只有要外发时才 --mask）----
    mask_mod = _load("mask_pii")
    if a.mask:
        raw = json.loads(json.dumps(data, ensure_ascii=False))
        data = mask_mod.mask_data(raw)
        changed = [k for k in raw if isinstance(raw.get(k), str) and raw[k] != data.get(k)]
        extra = [k for k in changed if k != "customer"]
        print("[0/3] 已打码（转发版）：称呼 %s → %s ｜ 另有 %d 个字段命中姓名 / 联系方式（%s）"
              % (raw.get("customer"), data.get("customer"), len(extra),
                 "、".join(extra) if extra else "无"))
    else:
        print("[0/3] 本机自用报告：保留客户真实姓名与联系方式（要转发请加 --mask）")

    name = mask_mod.safe_filename(data.get("customer") or "客户")
    html_path = out_dir / ("诊断报告_%s.html" % name)
    png_path = out_dir / ("诊断报告_%s.png" % name)

    # ---- 1) 填表 ----
    fill = _load("fill_report")
    try:
        html = fill.build(data, mask=False)      # 打码在上面第 0 步已做过（只有 --mask 时才做）
    except AssertionError as e:
        print("[X] 填表失败：%s" % e)
        return 1
    html_path.write_text(html, encoding="utf-8")
    print("[1/3] HTML 已写出：%s（%d 字节）" % (html_path, len(html)))

    # ---- 2) 自检 ----
    # 用子进程跑，行为跟手工执行 `python scripts/verify_report.py <html>` 完全一致
    rc = subprocess.call([sys.executable, str(HERE / "verify_report.py"), str(html_path)])
    if rc != 0:
        print("[X] 报告自检没过 —— 改内容 JSON 后重跑（上面有逐项明细）")
        return 1

    # ---- 3) 出图 ----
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
    proc = subprocess.run(
        [node, str(HERE / "shot_report.js"), str(html_path), str(png_path)],
        capture_output=True, env=env)
    out = proc.stdout.decode("utf-8", "replace").strip()
    if out:
        print("[3/3] " + out.replace("\n", "\n      "))
    if proc.returncode == 3:      # 环境缺东西，不算失败
        return 0
    if proc.returncode != 0:
        print("[X] 出图失败（HTML 已生成可用）\n" + proc.stderr.decode("utf-8", "replace")[-800:])
        return 1

    print("\n完成 —— HTML: %s\n        PNG : %s" % (html_path, png_path))
    return 0


if __name__ == "__main__":
    sys.exit(main())
