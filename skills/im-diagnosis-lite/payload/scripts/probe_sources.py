#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
probe_sources.py — 取数前置探针（跨平台 · 零第三方依赖）

为什么要有这个脚本：
    本地记录提取的工具链（密钥提取 / 解密）是在 Windows 上实测打磨出来的，
    换一台电脑（尤其是 macOS）不能上来就说"读不了"—— 也不能瞎试半天。
    本脚本在任何电脑上先跑一遍，把三条通道的真实状态探清楚：
      ① 企业微信本地库（wxSQLite3）
      ② 个人微信本地库（WCDB 4.x）
      ③ 贝壳 A+ 网页端（im.ke.com，任何平台都能走）
    然后给出**结论 + 下一步**：
      - 能读   → 直接给命令，照着跑；
      - 不能读 → **明确列出"需要用户提供什么"**（粘贴 / 截图 / 换通道 / 换电脑），
                 绝不允许只回一句"我读不了"。

用法：
    python scripts/probe_sources.py            # 人类可读报告
    python scripts/probe_sources.py --json     # 机器可读（agent 用）
    python scripts/probe_sources.py --quiet    # 只输出一行结论

退出码：0 = 至少一条通道就绪；1 = 有数据但密钥缺（需用户提供/换通道）；2 = 什么都没找到
"""
import glob
import json
import os
import platform
import subprocess
import sys
import tempfile

SYSTEM = platform.system().lower()          # windows / darwin / linux
HOME = os.path.expanduser("~")
SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# ──────────────────────────────────────────────────────────────────────
# 小工具
# ──────────────────────────────────────────────────────────────────────
def _env_path(*names):
    """按顺序取环境变量里的路径覆盖，存在目录才返回。"""
    for n in names:
        v = os.environ.get(n)
        if v:
            v = os.path.expanduser(os.path.expandvars(v))
            if os.path.isdir(v):
                return v
    return None


def _process_running(names):
    """best-effort 探测进程是否在运行（跨平台，失败不报错）。

    ⚠️ 子进程输出必须按字节拿、再 errors="ignore" 解码 ——
    Windows 的 tasklist 输出是本地编码（GBK），按 UTF-8 读会直接崩掉读线程。
    """
    try:
        if SYSTEM == "windows":
            out = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq %s" % names[0]],
                capture_output=True, timeout=10).stdout or b""
            out = out.decode("utf-8", errors="ignore") + out.decode("gbk", errors="ignore")
            return names[0].lower() in out.lower()
        else:
            for n in names:
                r = subprocess.run(["pgrep", "-x", n],
                                   capture_output=True, timeout=10)
                if r.returncode == 0:
                    return True
    except Exception:
        pass
    return False


def _first_dir(candidates, must_contain=()):
    """返回第一个既存在、又含 must_contain 任一文件的目录。"""
    for c in candidates:
        if c and os.path.isdir(c):
            if not must_contain or any(os.path.exists(os.path.join(c, f)) for f in must_contain):
                return c
    return None


def _work_dir():
    """运行时产出落点（与 vendor/wxwork/config.py 的约定保持一致）。"""
    v = os.environ.get("WXWORK_WORK_DIR") or os.environ.get("IMDIAG_WORK_DIR")
    if v:
        return os.path.expanduser(os.path.expandvars(v))
    return os.path.join(tempfile.gettempdir(), "im-diagnosis-coach")


# ──────────────────────────────────────────────────────────────────────
# ① 个人微信 4.x（WCDB）
# ──────────────────────────────────────────────────────────────────────
def find_wechat_db_dirs():
    """返回 [(db_storage 路径, 来源说明)]，按可信度排序。"""
    hits = []

    env = _env_path("IMDIAG_WECHAT_DB", "IMC_WECHAT_DB")
    if env:
        hits.append((env, "环境变量指定"))

    if SYSTEM == "windows":
        # 微信自己的 ini 最权威
        appdata = os.environ.get("APPDATA", os.path.join(HOME, "AppData", "Roaming"))
        cfg_dir = os.path.join(appdata, "Tencent", "xwechat", "config")
        if os.path.isdir(cfg_dir):
            for ini in sorted(glob.glob(os.path.join(cfg_dir, "*.ini"))):
                try:
                    content = None
                    for enc in ("utf-8", "gbk"):
                        try:
                            with open(ini, "r", encoding=enc) as f:
                                content = f.read(1024).strip()
                            break
                        except UnicodeDecodeError:
                            continue
                    if not content or any(c in content for c in "\n\r\x00"):
                        continue
                    if os.path.isdir(content):
                        for m in glob.glob(os.path.join(content, "xwechat_files", "*", "db_storage")):
                            hits.append((m, "微信配置 ini"))
                except OSError:
                    continue
        for drive in ("D", "C", "E", "F"):
            for p in glob.glob("%s:/xwechat_files/*/db_storage" % drive):
                hits.append((p, "常见盘符"))
        hits += [(p, "文档目录") for p in glob.glob(os.path.join(HOME, "Documents", "xwechat_files", "*", "db_storage"))]

    elif SYSTEM == "darwin":
        base = os.path.join(HOME, "Library", "Containers", "com.tencent.xinWeChat",
                            "Data", "Documents", "xwechat_files")
        for m in glob.glob(os.path.join(base, "*", "db_storage")):
            hits.append((m, "mac 沙盒容器"))
        for m in glob.glob(os.path.join(HOME, "Documents", "xwechat_files", "*", "db_storage")):
            hits.append((m, "文档目录"))

    else:  # linux
        base = os.path.join(HOME, "Documents", "xwechat_files")
        for m in glob.glob(os.path.join(base, "*", "db_storage")):
            hits.append((m, "文档目录"))
        old = os.path.join(HOME, ".local", "share", "weixin", "data", "db_storage")
        if os.path.isdir(old):
            hits.append((old, "旧版路径"))

    # 只留装着消息库的有效库；同路径去重。
    # 微信 4.x 实测布局：db_storage/message/message_0.db（分库子目录）；
    # 旧构建是平铺的 db_storage/message_0.db —— 两种都认。
    seen, out = set(), []
    for p, src in hits:
        key = os.path.normcase(os.path.normpath(p))
        if key in seen:
            continue
        seen.add(key)
        if any(os.path.exists(os.path.join(p, f)) for f in
               (os.path.join("message", "message_0.db"), "message_0.db")):
            out.append((p, src))
    return out


# ──────────────────────────────────────────────────────────────────────
# ② 企业微信（wxSQLite3）
# ──────────────────────────────────────────────────────────────────────
def find_wxwork_data_dirs():
    """返回 [(企微 Data 目录, 来源说明)]，按活跃度排序。"""
    hits = []
    env = _env_path("IMDIAG_WXWORK_DB", "IMC_WXWORK_DB")
    if env:
        hits.append((env, "环境变量指定"))

    if SYSTEM == "windows":
        # 企微安装位：不写死盘符 —— 从「本机有哪些盘」动态取，
        # 再叠加常见安装名（WXWork / 企业微信 / WeCom）。
        # 只探固定几个盘符会漏掉装在非 C/D 盘的用户。
        roots = []
        drives = []
        for letter in "CDEFGH":
            p = letter + ":/"
            if os.path.isdir(p):
                drives.append(p)
        for d in drives:
            roots += [os.path.join(d, name) for name in
                      ("WXWork", "企业微信", "WeCom", "wxwork")]
        roots.append(os.path.join(HOME, "Documents", "WXWork"))
        roots.append(os.path.join(HOME, "Documents", "企业微信"))
        for root in roots:
            hits += [(p, "常见安装位") for p in glob.glob(os.path.join(root, "*", "Data"))]
            hits += [(p, "常见安装位") for p in glob.glob(os.path.join(root, "*", "*", "Data"))]
    else:
        # mac 企微沙盒容器（best-effort，容器名随版本可能变化）
        for container in ("com.tencent.WeWork", "com.tencent.wework",
                          "WXWork", "com.tencent.WeWorkMac"):
            base = os.path.join(HOME, "Library", "Containers", container)
            for p in glob.glob(os.path.join(base, "**", "Data"), recursive=True)[:5]:
                hits.append((p, "mac 沙盒容器"))

    DB_FILES = ("message.db", "session.db", "crm.db")
    scored = []
    for p, src in hits:
        if not os.path.isdir(p):
            continue
        mt = 0.0
        has_db = False
        for f in DB_FILES:
            fp = os.path.join(p, f)
            if os.path.exists(fp):
                has_db = True
                try:
                    mt = max(mt, os.path.getmtime(fp + "-wal") if os.path.exists(fp + "-wal") else os.path.getmtime(fp))
                except OSError:
                    pass
        if has_db:
            scored.append((p, src, mt))
    scored.sort(key=lambda x: x[2], reverse=True)
    return [(p, s) for p, s, _ in scored]


# ──────────────────────────────────────────────────────────────────────
# ③ 贝壳 A+ 网页端（任何平台都能走的兜底通道）
# ──────────────────────────────────────────────────────────────────────
def probe_ke_web():
    if SYSTEM == "windows":
        node_cands = sorted(glob.glob(os.path.join(HOME, ".workbuddy", "binaries", "node",
                                                   "versions", "*", "node.exe")), reverse=True) + \
            ["C:/Program Files/nodejs/node.exe"]
        browser_cands = [
            "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
            "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
            os.path.join(HOME, "AppData/Local/Google/Chrome/Application/chrome.exe"),
            "C:/Program Files/Google/Chrome/Application/chrome.exe",
        ]
        nm_cands = [os.path.join(HOME, ".workbuddy", "binaries", "node", "workspace", "node_modules")]
        nm_cands += sorted(glob.glob(os.path.join(HOME, ".workbuddy", "binaries", "node", "versions", "*", "node_modules")), reverse=True)
    elif SYSTEM == "darwin":
        node_cands = ["/opt/homebrew/bin/node", "/usr/local/bin/node",
                      os.path.join(HOME, ".workbuddy/binaries/node/versions")]
        node_cands += sorted(glob.glob(os.path.join(HOME, ".workbuddy", "binaries", "node", "versions", "*", "bin", "node")), reverse=True)
        browser_cands = [
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
        nm_cands = [os.path.join(HOME, ".workbuddy", "binaries", "node", "workspace", "node_modules")]
    else:
        node_cands = ["/usr/local/bin/node", "/usr/bin/node", "/snap/bin/node"]
        browser_cands = ["/usr/bin/msedge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
        nm_cands = [os.path.join(HOME, ".workbuddy", "binaries", "node", "workspace", "node_modules")]

    node = next((c for c in node_cands if os.path.exists(c)), None)
    browser = next((c for c in browser_cands if os.path.exists(c)), None)
    nm = next((c for c in nm_cands if os.path.isdir(os.path.join(c, "playwright-core"))), None)
    profile = os.path.join(HOME, ".workbuddy", "im-diagnosis", "linkim-edge-profile")
    return {
        "node": node, "browser": browser, "playwright_core": nm,
        "profile_exists": os.path.isdir(profile),
    }


# ──────────────────────────────────────────────────────────────────────
# 汇总判定
# ──────────────────────────────────────────────────────────────────────
def _keys_present(patterns):
    for pat in patterns:
        for p in glob.glob(pat):
            try:
                if os.path.getsize(p) > 0:
                    return p
            except OSError:
                continue
    return None


def probe():
    wd = _work_dir()
    py = sys.executable or "python"

    # —— 个人微信 ——
    wx_dbs = find_wechat_db_dirs()
    wx_keys = _keys_present([
        os.path.join(wd, "**", "all_keys.json"),
        os.path.join(SKILL_DIR, "vendor", "wechat-wcdb", "**", "all_keys.json"),
    ])
    wx_proc = _process_running(["Weixin.exe", "WeChat", "wechat"]) if wx_dbs else False
    if not wx_dbs:
        wx_status, wx_needs = "not_installed", []
    elif wx_keys:
        wx_status, wx_needs = "ready", []
    elif SYSTEM == "windows":
        wx_status = "ready" if wx_proc else "need_process"
        wx_needs = [] if wx_proc else [
            "请先在这台电脑上打开并登录微信（桌面版），保持运行 —— 提取密钥需要读运行中的微信进程",
        ]
    else:
        wx_status = "db_found_key_missing"
        wx_needs = [
            "这台是 %s：微信的聊天库找到了，但**密钥提取目前只有 Windows 实现**（mac 的进程内存受系统保护）" % ("macOS" if SYSTEM == "darwin" else SYSTEM),
            "★ **推荐直接走 A+ 网页端**（下方通道③）—— 这台电脑就能用，不需要碰本地库和密钥；客户在贝壳系统里就行",
            "不想走 A+：① 把和客户的聊天记录**直接复制成文字**粘贴给我；② **截图**发我（按时间顺序，一屏一张）",
            "确实需要本地库全量记录：在 **Windows 电脑**上登录同一微信账号后让我重新探测（mac 上强行提密钥需要关系统保护/改签名，不建议普通用户操作）",
        ]

    # —— 企业微信 ——
    ww_dbs = find_wxwork_data_dirs()
    ww_keys = _keys_present([
        os.path.join(wd, "**", "wxwork_keys.json"),
        os.path.join(SKILL_DIR, "vendor", "wxwork", "**", "wxwork_keys.json"),
    ])
    ww_proc = _process_running(["WXWork.exe", "WXWork"]) if ww_dbs else False
    if not ww_dbs:
        ww_status, ww_needs = "not_installed", []
    elif ww_keys:
        ww_status, ww_needs = "ready", []
    elif SYSTEM == "windows":
        ww_status = "ready" if ww_proc else "need_process"
        ww_needs = [] if ww_proc else [
            "请先在这台电脑上打开并登录企业微信（桌面版），保持运行 —— 提取密钥需要读运行中的企微进程",
        ]
    else:
        ww_status = "db_found_key_missing"
        plat = "macOS" if SYSTEM == "darwin" else SYSTEM
        ww_needs = [
            "这台是 %s：企微的本地库找到了，但**密钥提取目前只有 Windows 实现**（mac 企微连成熟的开源提取工具都还没有）" % plat,
            "★ **推荐直接走 A+ 网页端**（下方通道③）—— 这台电脑就能用，客户在贝壳系统里就行",
            "不想走 A+：① 把和客户的聊天记录**直接复制成文字**粘贴给我；② **截图**发我",
            "确实需要本地库记录：在 **Windows 电脑**上登录同一企微账号后让我重新探测",
        ]

    # —— A+ 网页端 ——
    ke = probe_ke_web()
    if not ke["browser"]:
        ke_status = "not_installed"
        ke_needs = ["这台电脑没找到 Edge / Chrome，装一个即可（走 A+ 网页端通道用）"]
    elif not ke["node"] or not ke["playwright_core"]:
        ke_status = "need_setup"
        ke_needs = [
            "浏览器有了，还差运行环境 —— 跑一次 `python scripts/setup_env.py` 按提示补齐（会自动装 playwright-core）",
        ]
    else:
        ke_status = "ready"
        ke_needs = [] if ke["profile_exists"] else [
            "首次使用需要在弹出的浏览器窗口里登录贝壳账号（扫码约 30 秒寿命，**必须在窗口里直接扫**，别截图转发）",
        ]

    channels = {
        "wxwork": {"status": ww_status, "dbs": [p for p, _ in ww_dbs[:5]],
                   "keys_file": ww_keys, "process_running": ww_proc, "needs": ww_needs},
        "wechat": {"status": wx_status, "dbs": [p for p, _ in wx_dbs[:5]],
                   "keys_file": wx_keys, "process_running": wx_proc, "needs": wx_needs},
        "ke_web": {"status": ke_status, **ke, "needs": ke_needs},
    }

    statuses = [c["status"] for c in channels.values()]
    if "ready" in statuses:
        code = 0
    elif any(s in ("db_found_key_missing", "need_process", "need_setup") for s in statuses):
        code = 1
    else:
        code = 2

    return {"platform": SYSTEM, "python": py, "work_dir": wd,
            "channels": channels, "exit_code": code}


# ──────────────────────────────────────────────────────────────────────
# 输出
# ──────────────────────────────────────────────────────────────────────
STATUS_CN = {
    "ready": "✅ 就绪",
    "need_process": "🟡 差一步：客户端没在运行",
    "need_setup": "🟡 差一步：环境没装齐",
    "db_found_key_missing": "🔴 有库没密钥（本平台解不了 → 推荐走 A+ 网页端）",
    "not_installed": "⚪ 没装 / 没有本地库",
}

def render(r):
    lines = []
    lines.append("=" * 62)
    lines.append("取数前置探针 · 本机通道状态（平台：%s）" % r["platform"])
    lines.append("=" * 62)
    for name, title in (("wxwork", "企业微信本地库"), ("wechat", "个人微信本地库"), ("ke_web", "贝壳 A+ 网页端")):
        c = r["channels"][name]
        lines.append("")
        lines.append("[%s] %s" % (title, STATUS_CN.get(c["status"], c["status"])))
        if c.get("dbs"):
            for d in c["dbs"][:3]:
                lines.append("  库位置   %s" % d)
        if c.get("keys_file"):
            lines.append("  密钥     %s" % c["keys_file"])
        if name == "ke_web":
            lines.append("  浏览器   %s" % (c.get("browser") or "未找到"))
            lines.append("  node     %s" % (c.get("node") or "未找到"))
            lines.append("  playwright-core %s" % ("✓" if c.get("playwright_core") else "✗（跑 setup_env.py 装）"))
            lines.append("  登录态   %s" % ("✓ 已有" if c.get("profile_exists") else "（首次需扫码）"))
        for n in c["needs"]:
            lines.append("  → %s" % n)
    lines.append("")
    lines.append("-" * 62)
    if r["exit_code"] == 0:
        lines.append("结论：至少一条通道就绪，按上面 ✅ 的通道开工。")
    elif r["exit_code"] == 1:
        lines.append("结论：有数据但还差关键一步 —— **把上面每条「→」的需求原样告诉用户，让用户选一条**。")
        lines.append("      绝不允许只回「读不了」：粘贴 / 截图 / A+ 网页端 / 换 Windows 电脑，四条路总要给全。")
    else:
        lines.append("结论：本机三条通道都没有数据。向用户说明并给出选项：")
        lines.append("      ① 直接把聊天记录粘贴/截图给我；② 走 A+ 网页端（需登录）；③ 在常用工作电脑上再让我探测一次。")
    return "\n".join(lines)


def main():
    r = probe()
    if "--json" in sys.argv:
        print(json.dumps(r, ensure_ascii=False, indent=2))
    elif "--quiet" in sys.argv:
        ready = [n for n, c in r["channels"].items() if c["status"] == "ready"]
        print("ready=%s exit=%d" % (",".join(ready) or "none", r["exit_code"]))
    else:
        print(render(r))
    sys.exit(r["exit_code"])


if __name__ == "__main__":
    main()
