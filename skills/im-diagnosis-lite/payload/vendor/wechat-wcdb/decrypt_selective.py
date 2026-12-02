"""只解密需要的数据库：message_0..3 / contact / session。"""
import json
import os
import sys

SCRIPTS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SCRIPTS)
from wcdb_key_tool_windows import _decrypt_database, _strip_key_metadata, _get_key_info  # noqa: E402

import _local_config  # noqa: E402

KEYS = _local_config.sub("all_keys.json")
OUT = _local_config.sub("plain")

TARGETS = [
    r"message\message_0.db",
    r"message\message_1.db",
    r"message\message_2.db",
    r"message\message_3.db",
    r"contact\contact.db",
    r"session\session.db",
]

if not os.path.exists(KEYS):
    raise SystemExit(
        '\n[X] 未找到密钥文件：%s\n'
        '    请先运行 fast_extract.py 提取密钥：\n'
        '      python fast_extract.py\n' % KEYS)
DB_DIR = _local_config.require_db_dir()

keys = _strip_key_metadata(json.load(open(KEYS, encoding="utf-8")))
print(f"loaded {len(keys)} keys")

for rel in TARGETS:
    info = _get_key_info(keys, rel)
    if not info:
        print(f"SKIP (no key): {rel}")
        continue
    src = os.path.join(DB_DIR, rel.replace("\\", "/"))
    dst = os.path.join(OUT, rel.replace("\\", "/"))
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        print(f"EXISTS: {rel}")
        continue
    size_mb = os.path.getsize(src) / 1024 / 1024
    print(f"DECRYPT: {rel} ({size_mb:.1f}MB) ...", flush=True)
    ok = _decrypt_database(src, dst, bytes.fromhex(info["enc_key"]))
    print(f"  -> {'OK' if ok else 'FAIL'}: {dst}", flush=True)

print("DONE")
