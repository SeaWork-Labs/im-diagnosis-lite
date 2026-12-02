"""提取两个督导群近一个月的聊天记录，按时间顺序输出。

要点：
- message_content / compress_content 可能是 zstd(WCDB) 压缩数据，必须先解压缩
- local_type 高 32 位是子类型标志，真实类型取低 32 位
- 群消息发送者从内容前缀 "wxid_xxx:\n" 解析，再查 contact.db 映射为显示名
"""
import hashlib
import json
import sqlite3
import glob
import os
import re
from datetime import datetime

import zstandard as zstd

import _local_config  # noqa: E402

BASE = _local_config.sub("plain")
OUT_JSON = _local_config.sub("messages.json")

GROUPS = {
    "群A（示例）": "<chatroom_id_1>",
    "群B（示例）": "<chatroom_id_2>",
}

NOW = datetime.now()
START = datetime(2026, 8, 1, 0, 0, 0)
START_TS = int(START.timestamp())
END_TS = int(NOW.timestamp())

TYPE_MAP = {
    1: "文本", 3: "图片", 34: "语音", 43: "视频", 47: "表情",
    49: "应用消息", 10000: "系统消息", 51: "视频通话", 52: "视频通话",
    53: "语音通话", 570425393: "撤回/提示",
}

ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
_dctx = zstd.ZstdDecompressor()

# 本账号（群聊中自己发的消息不带 "wxid_xxx:\n" 前缀）
SELF_WXID = _local_config.self_wxid()
SELF_NAME = "（本人）"


def tname(username: str) -> str:
    return "Msg_" + hashlib.md5(username.encode()).hexdigest()


def raw_conn(path):
    """返回 BLOB 模式的连接，避免 text_factory 破坏二进制数据。"""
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
    """若是 zstd 数据则解压，否则原样返回。"""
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


PREFIX_RE = re.compile(rb"^([A-Za-z0-9_\-]+):\n")


def load_contacts():
    c = raw_conn(os.path.join(BASE, "contact/contact.db"))
    m = {}
    for u, nick, remark in c.execute("SELECT username, nick_name, remark FROM contact"):
        u = to_str(u)
        if u:
            m[u] = to_str(remark) or to_str(nick) or u
    c.close()
    return m


def build_sender_map(db_path):
    """real_sender_id 是「每个 message_N.db 独立」的本地索引，
    库内没有映射表。这里扫描全库文本消息，用内容前缀 wxid_xxx:\n 反推映射。"""
    c = raw_conn(db_path)
    tables = [r[0] for r in c.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")]
    votes = {}
    for t in tables:
        try:
            rows = c.execute(
                f'SELECT real_sender_id, message_content, compress_content FROM "{t}" '
                f'WHERE local_type & 0xFFFFFFFF = 1').fetchall()
        except Exception:
            continue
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
    """返回 (发送者显示名, 正文, 类型名)"""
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
        body = content.strip()
    elif ltype == 49:
        t = re.search(r"<title>(.*?)</title>", content, re.S)
        if t and t.group(1).strip():
            body = "[链接/文件] " + t.group(1).strip()
        else:
            app = re.search(r"<appname>(.*?)</appname>", content, re.S)
            sub = re.search(r"<type>(\d+)</type>", content, re.S)
            body = "[应用消息]" + (f" {sub.group(1)}" if sub else "") + \
                   (f" {app.group(1).strip()}" if app else "")
    else:
        body = f"[{tname_s}]" + (f" {content.strip()[:40]}" if content.strip() else "")

    body = re.sub(r"\s*\n\s*", " / ", body).strip()
    return sender, body, tname_s


def fetch(username):
    tbl = tname(username)
    rows = []
    for f in sorted(glob.glob(os.path.join(BASE, "message/message_*.db"))):
        c = raw_conn(f)
        exists = c.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (tbl,)).fetchone()
        if not exists:
            c.close()
            continue
        smap = build_sender_map(f)          # 该库独立的 本地ID -> wxid
        q = f"""SELECT local_id, local_type, real_sender_id, create_time,
                        message_content, compress_content
                 FROM "{tbl}" WHERE create_time >= ? AND create_time <= ?"""
        for r in c.execute(q, (START_TS, END_TS)):
            rows.append((f, smap) + tuple(r))
        c.close()
    return rows


def main():
    contacts = load_contacts()
    print(f"联系人: {len(contacts)}  时间范围: {START} ~ {NOW}")
    out = {}
    for gname, uname in GROUPS.items():
        rows = fetch(uname)
        msgs, seen = [], set()
        for src, smap, local_id, local_type, sender_id, create_time, content, comp in rows:
            raw = content if content else comp
            sender, text, tname_s = parse(local_type, raw, contacts)
            if not sender:
                # 内容无 wxid 前缀 -> 先查该库的本地ID映射；仍无则为本账号自己发的消息
                wxid = smap.get(sender_id)
                sender = contacts.get(wxid, wxid) if wxid else SELF_NAME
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
        out[gname] = msgs
        print(f"{gname}: {len(msgs)} 条")
    json.dump(out, open(OUT_JSON, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"saved -> {OUT_JSON}")


if __name__ == "__main__":
    main()
