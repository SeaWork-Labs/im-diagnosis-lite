"""快速密钥提取：dump Config.Cipher blob -> XOR 解码 -> 用内嵌 salt 定向 PBKDF2 校验。

相比 wcdb_key_tool_windows.py 的暴力实现（每个候选 x 25 个 salt 全做 PBKDF2），
这里先用内嵌 salt 定位目标数据库，只做 1 次 PBKDF2，约快 25 倍。
"""
import ctypes
import ctypes.wintypes as wt
import hashlib
import hmac as hmac_mod
import json
import os
import re
import struct
import subprocess
import sys

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPTS)
from wcdb_key_tool_windows import (  # noqa: E402
    collect_db_files, verify_enc_key, PAGE_SZ,
    WINDOWS_CONFIG_CIPHER_NAME, WINDOWS_CONFIG_XOR_MASK,
    WINDOWS_CONFIG_LITERAL_RE, WINDOWS_CONFIG_BLOB_MAX,
    WINDOWS_MAX_USER_ADDRESS,
)

import _local_config  # noqa: E402

DB_DIR = _local_config.wx_db_dir()
OUT_KEYS = _local_config.sub("all_keys.json")
BLOB_CACHE = _local_config.sub("blobs.json")

kernel32 = ctypes.windll.kernel32
MEM_COMMIT = 0x1000
READABLE = {0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80}
NEEDLE = WINDOWS_CONFIG_CIPHER_NAME


class MBI(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_uint64), ("AllocationBase", ctypes.c_uint64),
        ("AllocationProtect", wt.DWORD), ("_pad1", wt.DWORD),
        ("RegionSize", ctypes.c_uint64), ("State", wt.DWORD),
        ("Protect", wt.DWORD), ("Type", wt.DWORD), ("_pad2", wt.DWORD),
    ]


def read_mem(h, addr, sz):
    buf = ctypes.create_string_buffer(sz)
    n = ctypes.c_size_t(0)
    if kernel32.ReadProcessMemory(h, ctypes.c_uint64(addr), buf, sz, ctypes.byref(n)):
        return buf.raw[: n.value]
    return None


def enum_regions(h):
    regs, addr, mbi = [], 0, MBI()
    while addr < 0x7FFFFFFFFFFF:
        if kernel32.VirtualQueryEx(h, ctypes.c_uint64(addr), ctypes.byref(mbi), ctypes.sizeof(mbi)) == 0:
            break
        if mbi.State == MEM_COMMIT and mbi.Protect in READABLE and 0 < mbi.RegionSize < 500 * 1024 * 1024:
            regs.append((mbi.BaseAddress, mbi.RegionSize))
        nxt = mbi.BaseAddress + mbi.RegionSize
        if nxt <= addr:
            break
        addr = nxt
    return regs


def u64(d, o):
    return struct.unpack_from("<Q", d, o)[0] if o >= 0 and o + 8 <= len(d) else 0


def get_pids():
    r = subprocess.run(["tasklist", "/FI", "IMAGENAME eq Weixin.exe", "/FO", "CSV", "/NH"],
                       capture_output=True, text=True, errors="replace", encoding="mbcs")
    pids = []
    for line in r.stdout.strip().split("\n"):
        if not line.strip():
            continue
        p = line.strip('"').split('","')
        if len(p) >= 5:
            pids.append((int(p[1]), int(p[4].replace(",", "").replace(" K", "").strip() or "0")))
    pids.sort(key=lambda x: x[1], reverse=True)
    return pids


def dump_blobs():
    """扫描所有 Weixin.exe 进程，dump Config.Cipher blob（原始字节）。"""
    blobs = []
    for pid, _mem in get_pids():
        h = kernel32.OpenProcess(0x0010 | 0x0400, False, pid)
        if not h:
            print(f"[WARN] open pid={pid} failed")
            continue
        try:
            regions = enum_regions(h)
            needles = set()
            # 找 needle 地址
            for base, size in regions:
                data = read_mem(h, base, size) or b""
                pos = data.find(NEEDLE)
                while pos >= 0:
                    needles.add(base + pos)
                    pos = data.find(NEEDLE, pos + 1)
            print(f"[*] pid={pid} regions={len(regions)} needle hits={len(needles)}")
            if not needles:
                continue
            pairs = [struct.pack("<Q", a) + struct.pack("<Q", len(NEEDLE)) for a in needles]
            for base, size in regions:
                data = read_mem(h, base, size) or b""
                if not data:
                    continue
                for pat in pairs:
                    pos = data.find(pat)
                    while pos >= 0:
                        node = read_mem(h, base + pos - 0x10, 0x50)
                        if node and len(node) >= 0x40 and u64(node, 0x10) in needles \
                                and u64(node, 0x18) == len(NEEDLE):
                            cptr = u64(node, 0x28)
                            if 0x10000 <= cptr < WINDOWS_MAX_USER_ADDRESS:
                                obj = read_mem(h, cptr + 0x88, 0x28)
                                if obj and len(obj) >= 0x18:
                                    dptr, dlen = u64(obj, 0x8), u64(obj, 0x10)
                                    if 0 < dlen <= WINDOWS_CONFIG_BLOB_MAX and 0x10000 <= dptr < WINDOWS_MAX_USER_ADDRESS:
                                        blob = read_mem(h, dptr, int(dlen))
                                        if blob and len(blob) == dlen:
                                            blobs.append(blob.hex())
                        pos = data.find(pat, pos + 1)
            print(f"[*] pid={pid} blobs={len(blobs)}")
        finally:
            kernel32.CloseHandle(h)
    return blobs


def xor_repeat(data, mask):
    return bytes(b ^ mask[i % len(mask)] for i, b in enumerate(data))


def candidates_from_blob(blob: bytes):
    """XOR 解码后提取 (32B候选密钥/口令, 16B内嵌salt) 对。"""
    if not blob or len(blob) > WINDOWS_CONFIG_BLOB_MAX:
        return []
    decoded = xor_repeat(blob, WINDOWS_CONFIG_XOR_MASK)
    out, seen = [], set()
    for m in WINDOWS_CONFIG_LITERAL_RE.finditer(decoded):
        run = m.group(1).decode("ascii").lower()
        starts = [0]
        if len(run) > 96:
            starts.extend(range(0, len(run) - 63, 32))
            starts.append(len(run) - 64)
        for st in dict.fromkeys(starts):
            if st < 0 or st + 64 > len(run):
                continue
            key_hex = run[st:st + 64]
            emb = run[st + 64:st + 96] if st + 96 <= len(run) else None
            item = (key_hex, emb)
            if item not in seen:
                seen.add(item)
                out.append(item)
    return out


def main():
    db_dir = _local_config.require_db_dir()
    print(f"[*] 数据目录: {db_dir}")
    db_files, salt_to_dbs = collect_db_files(db_dir)
    page1_by_salt = {s: p1 for _r, _p, _z, s, p1 in db_files}
    rel_by_salt = {s: r for r, _p, _z, s, _p1 in db_files}
    print(f"[*] db files={len(db_files)} salts={len(salt_to_dbs)}")

    if os.path.exists(BLOB_CACHE):
        blobs = [bytes.fromhex(x) for x in json.load(open(BLOB_CACHE))]
        print(f"[*] loaded {len(blobs)} blobs from cache")
    else:
        blobs = dump_blobs()
        json.dump(blobs, open(BLOB_CACHE, "w"))
        blobs = [bytes.fromhex(b) for b in blobs]   # 统一为 bytes
        print(f"[*] dumped {len(blobs)} blobs")

    # 汇总所有候选
    cands, seen = [], set()
    for b in blobs:
        for item in candidates_from_blob(b):
            if item not in seen:
                seen.add(item)
                cands.append(item)
    print(f"[*] candidates={len(cands)}")

    found = {}      # salt -> enc_key hex
    remaining = set(salt_to_dbs.keys())

    # 阶段1：直接密钥（廉价校验，全量 salt）
    for key_hex, _emb in cands:
        if not remaining:
            break
        try:
            k = bytes.fromhex(key_hex)
        except ValueError:
            continue
        if len(k) != 32:
            continue
        for s in list(remaining):
            if verify_enc_key(k, page1_by_salt[s]):
                found[s] = key_hex
                remaining.discard(s)
                print(f"  [DIRECT] {rel_by_salt[s]}")
    print(f"[*] after direct: {len(found)}/{len(salt_to_dbs)}")

    # 阶段2：PBKDF2 —— 优先用内嵌 salt 定向（每候选 1 次派生）
    for key_hex, emb in cands:
        if not remaining:
            break
        try:
            passphrase = bytes.fromhex(key_hex)
        except ValueError:
            continue
        if len(passphrase) != 32:
            continue
        if emb and emb in remaining:
            salt = bytes.fromhex(emb)
            derived = hashlib.pbkdf2_hmac("sha512", passphrase, salt, 256000, dklen=32)
            if verify_enc_key(derived, page1_by_salt[emb]):
                found[emb] = derived.hex()
                remaining.discard(emb)
                print(f"  [PBKDF2-embed] {rel_by_salt[emb]}")
    print(f"[*] after embedded PBKDF2: {len(found)}/{len(salt_to_dbs)}")

    # 阶段3：PBKDF2 兜底（用数据库自身 salt 派生）
    for key_hex, _emb in cands:
        if not remaining:
            break
        try:
            passphrase = bytes.fromhex(key_hex)
        except ValueError:
            continue
        if len(passphrase) != 32:
            continue
        for s in list(remaining):
            derived = hashlib.pbkdf2_hmac("sha512", passphrase, bytes.fromhex(s), 256000, dklen=32)
            if verify_enc_key(derived, page1_by_salt[s]):
                found[s] = derived.hex()
                remaining.discard(s)
                print(f"  [PBKDF2-brute] {rel_by_salt[s]}")
    print(f"[*] after brute PBKDF2: {len(found)}/{len(salt_to_dbs)}")

    if not found:
        print("[!] 无命中")
        sys.exit(1)

    result = {}
    for r, _p, z, s, _p1 in db_files:
        if s in found:
            result[r] = {"enc_key": found[s], "salt": s, "size_mb": round(z / 1024 / 1024, 1)}
    os.makedirs(os.path.dirname(OUT_KEYS), exist_ok=True)
    json.dump(result, open(OUT_KEYS, "w", encoding="utf-8"), indent=2, ensure_ascii=False)
    print(f"[+] saved {len(result)} keys -> {OUT_KEYS}")


if __name__ == "__main__":
    main()
