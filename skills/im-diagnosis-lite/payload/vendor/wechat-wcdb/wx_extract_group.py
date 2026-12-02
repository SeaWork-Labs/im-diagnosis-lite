"""通用群聊/单聊消息提取：按群名（或 wxid）+ 时间范围导出消息。

用法:
    python wx_extract_group.py --group 花桥战队
    python wx_extract_group.py --group 花桥战队 --since 2026-08-01 --until 2026-09-11
    python wx_extract_group.py --list-groups            # 列出所有群（按消息量排序）

要点（沿用本技能已验证的实现）:
- message_content / compress_content 可能是 zstd 压缩，必须先解压
- local_type 高 32 位是子类型标志，真实类型取低 32 位
- 群消息发送者从内容前缀 "wxid_xxx:\n" 解析；real_sender_id 是每个
  message_N.db 独立的本地索引，用内容前缀实证反推映射
- 内容无前缀且反推不到 → 本人自己发的消息
"""
import argparse
import glob
import hashlib
import json
import os
import re
import sqlite3
import sys
from datetime import datetime

import zstandard as zstd

import _local_config  # noqa: E402

BASE = _local_config.sub("plain")
OUT_DIR = _local_config.work_dir()
SELF_WXID = _local_config.self_wxid()
SELF_NAME = "（我）"

TYPE_MAP = {
    1: "文本", 3: "图片", 34: "语音", 43: "视频", 47: "表情",
    49: "应用消息", 10000: "系统消息", 51: "视频通话", 52: "视频通话",
    53: "语音通话", 570425393: "撤回/提示",
}

ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
_dctx = zstd.ZstdDecompressor()
PREFIX_RE = re.compile(rb"^([A-Za-z0-9_\-]+):\n")


def tname(username: str) -> str:
    return "Msg_" + hashlib.md5(username.encode()).hexdigest()


def raw_conn(path):
    c = sqlite3.connect(path)
    c.text_factory = bytes
    return c


def to_str(b):
    if b is None:
        return None
    if isinstance(b, str):
        return b
    if isinstance(b, (int, float)):
        return str(b)
    return b.decode("utf-8", "replace")


def try_decompress(blob):
    if not blob:
        return None
    if isinstance(blob, str):
        return blob
    if blob[:4] == ZSTD_MAGIC:
        try:
            return _dctx.decompress(blob)
        except Exception:
            try:
                return _dctx.decompressobj().decompress(blob)
            except Exception:
                return None
    return blob


def load_contacts():
    c = raw_conn(os.path.join(BASE, "contact/contact.db"))
    m = {}
    for u, nick, remark in c.execute("SELECT username, nick_name, remark FROM contact"):
        u = to_str(u)
        if u:
            m[u] = to_str(remark) or to_str(nick) or u
    c.close()
    return m


def resolve_group(name_or_id):
    """群名/备注模糊匹配 -> (wxid, 显示名)；也支持直接给 xxx@chatroom"""
    if name_or_id.endswith("@chatroom"):
        return name_or_id, name_or_id
    c = raw_conn(os.path.join(BASE, "contact/contact.db"))
    key = f"%{name_or_id}%".encode()
    hits = []
    for u, nick, remark in c.execute(
            "SELECT username, nick_name, remark FROM contact "
            "WHERE (nick_name LIKE ? OR remark LIKE ?) AND username LIKE '%@chatroom'",
            (key, key)):
        u = to_str(u)
        hits.append((u, to_str(remark) or to_str(nick) or u))
    c.close()
    if not hits:
        print(f"[!] 未找到匹配群: {name_or_id}")
        sys.exit(1)
    if len(hits) > 1:
        print(f"[*] 匹配到 {len(hits)} 个群，取第一个（其余：{[h[1] for h in hits[1:4]]}）")
    return hits[0]


def build_sender_map(db_path, tbl):
    """real_sender_id -> wxid：用内容前缀实证反推（每个库独立）。"""
    c = raw_conn(db_path)
    votes = {}
    try:
        rows = c.execute(
            f'SELECT real_sender_id, message_content, compress_content FROM "{tbl}" '
            f'WHERE local_type & 0xFFFFFFFF = 1').fetchall()
    except Exception:
        c.close()
        return {}
    for sid, mc, comp in rows:
        raw = mc or comp
        if not raw:
            continue
        data = try_decompress(raw)
        if not data:
            continue
        m = PREFIX_RE.match(data)
        if not m:
            continue
        wxid = m.group(1).decode("utf-8", "replace")
        votes.setdefault(sid, {}).setdefault(wxid, 0)
        votes[sid][wxid] += 1
    c.close()
    return {sid: max(v.items(), key=lambda kv: kv[1])[0] for sid, v in votes.items()}


def parse(local_type, raw, contacts):
    ltype = local_type & 0xFFFFFFFF
    tname_s = TYPE_MAP.get(ltype, f"类型{ltype}")
    content = try_decompress(raw)
    content = to_str(content) or ""
    sender = None
    m = re.match(r"^([A-Za-z0-9_\-]+(?:@[A-Za-z0-9_\-]+)?):\n", content)
    if m:
        sender = contacts.get(m.group(1), m.group(1))
        content = content[m.end():]
    if ltype == 1:
        body = content.strip()
    elif ltype == 3:
        body = "[图片]"
    elif ltype == 34:
        body = "[语音]"
    elif ltype == 43:
        body = "[视频]"
    elif ltype == 47:
        body = "[表情/贴纸]"
    elif ltype == 10000:
        # 系统消息：撤回提示 / 入群提示等，发送者是系统而非本人
        sender = "系统"
        inner = re.search(r"<content>(.*?)</content>", content, re.S)
        body = inner.group(1).strip() if inner else content.strip()
        body = body or "系统消息"
    elif ltype == 49:
        t = re.search(r"<title>(.*?)</title>", content, re.S)
        if t and t.group(1).strip():
            body = "[链接/文件] " + t.group(1).strip()
        else:
            app = re.search(r"<appname>(.*?)</appname>", content, re.S)
            body = "[应用消息]" + (f" {app.group(1).strip()}" if app else "")
    else:
        body = f"[{tname_s}]" + (f" {content.strip()[:60]}" if content.strip() else "")
    body = re.sub(r"\s*\n\s*", " / ", body).strip()
    return sender, body, tname_s


def fetch(username, start_ts, end_ts, contacts):
    tbl = tname(username)
    rows = []
    for f in sorted(glob.glob(os.path.join(BASE, "message/message_*.db"))):
        c = raw_conn(f)
        exists = c.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()
        if not exists:
            c.close()
            continue
        smap = build_sender_map(f, tbl)
        q = f"""SELECT local_id, local_type, real_sender_id, create_time,
                       message_content, compress_content
                FROM "{tbl}" WHERE create_time >= ? AND create_time <= ?"""
        for r in c.execute(q, (start_ts, end_ts)):
            rows.append((f, smap) + tuple(r))
        c.close()
    return rows


def list_groups():
    """列出所有群 + 消息量（跨所有 message 库汇总）。"""
    counts = {}
    for f in sorted(glob.glob(os.path.join(BASE, "message/message_*.db"))):
        c = raw_conn(f)
        for (t,) in c.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'"):
            t = to_str(t)
            n = c.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
            counts[t] = counts.get(t, 0) + n
        c.close()
    contacts = load_contacts()
    # 反查表名 -> 群 wxid
    inv = {}
    c = raw_conn(os.path.join(BASE, "contact/contact.db"))
    for (u,) in c.execute("SELECT username FROM contact WHERE username LIKE '%@chatroom'"):
        u = to_str(u)
        inv[tname(u)] = u
    c.close()
    out = []
    for t, n in counts.items():
        u = inv.get(t)
        if u:
            out.append((n, contacts.get(u, u), u))
    out.sort(reverse=True)
    for n, name, u in out[:60]:
        print(f"{n:>7}  {name}  ({u})")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--group", help="群名（模糊匹配）或 xxx@chatroom")
    ap.add_argument("--since", help="起始日期 YYYY-MM-DD（含）")
    ap.add_argument("--until", help="结束日期 YYYY-MM-DD（含，默认今天）")
    ap.add_argument("--out", help="输出文件前缀（默认按群名生成）")
    ap.add_argument("--list-groups", action="store_true", help="列出所有群")
    args = ap.parse_args()

    if args.list_groups:
        list_groups()
        return
    if not args.group:
        ap.print_help()
        sys.exit(1)

    wxid, disp = resolve_group(args.group)
    start_ts = int(datetime.strptime(args.since, "%Y-%m-%d").timestamp()) if args.since else 0
    if args.until:
        end = datetime.strptime(args.until, "%Y-%m-%d").replace(hour=23, minute=59, second=59)
        end_ts = int(end.timestamp())
    else:
        end_ts = int(datetime.now().timestamp())

    contacts = load_contacts()
    print(f"[*] 群: {disp} ({wxid})")
    print(f"[*] 时间: {datetime.fromtimestamp(start_ts) if start_ts else '最早'} ~ {datetime.fromtimestamp(end_ts)}")

    rows = fetch(wxid, start_ts, end_ts, contacts)
    msgs, seen = [], set()
    for src, smap, local_id, local_type, sender_id, create_time, content, comp in rows:
        raw = content if content else comp
        sender, text, tname_s = parse(local_type, raw, contacts)
        if not sender:
            w = smap.get(sender_id)
            sender = contacts.get(w, w) if w else SELF_NAME
        key = (local_id, create_time, sender, text)
        if key in seen:
            continue
        seen.add(key)
        msgs.append({
            "ts": create_time,
            "time": datetime.fromtimestamp(create_time).strftime("%Y-%m-%d %H:%M:%S"),
            "sender": sender,
            "type": tname_s,
            "text": text,
        })
    msgs.sort(key=lambda x: x["ts"])
    print(f"[+] 提取 {len(msgs)} 条消息")

    prefix = args.out or os.path.join(OUT_DIR, re.sub(r'[\\/:*?"<>|]', "_", disp) + "_messages")
    json.dump({"group": disp, "wxid": wxid, "count": len(msgs), "messages": msgs},
              open(prefix + ".json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    with open(prefix + ".txt", "w", encoding="utf-8") as f:
        for m in msgs:
            f.write(f"[{m['time']}] {m['sender']}：{m['text']}\n")
    print(f"[+] saved -> {prefix}.json / .txt")


if __name__ == "__main__":
    main()
