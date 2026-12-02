#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地路径配置读取（vendor 脚本共用）

**这个文件不存任何个人路径。** 所有机器相关的值都从同目录的
`_local_config.json` 读，该文件由 `scripts/setup_env.py` 自动生成，
不含在分发包里（见 vendor/.gitignore）。

读取优先级：
  1. `_local_config.json` 里的显式值
  2. 环境变量（IMDIAG_WX_DB_DIR / IMDIAG_WORK_DIR / IMDIAG_SELF_WXID）
  3. 自动探测 `xwechat_files/<wxid>_*/db_storage`
  4. 兜底：空字符串 + 打印引导提示

若拿到空值，脚本会提示先跑 `python scripts/setup_env.py`。
"""
import json
import os
import tempfile

_HERE = os.path.dirname(os.path.abspath(__file__))
_CFG_PATH = os.path.join(_HERE, '_local_config.json')


def _load():
    try:
        with open(_CFG_PATH, encoding='utf-8') as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


CFG = _load()


def _auto_wx_db_dir():
    """自动探测个人微信 db_storage 目录"""
    for root in ('D:\\', 'C:\\', 'E:\\', 'F:\\'):
        base = os.path.join(root, 'xwechat_files')
        if not os.path.isdir(base):
            continue
        try:
            entries = os.listdir(base)
        except OSError:
            continue
        for d in entries:
            p = os.path.join(base, d, 'db_storage')
            if os.path.isdir(p):
                return p
    return ''


def wx_db_dir():
    v = (CFG.get('wx_db_dir') or os.environ.get('IMDIAG_WX_DB_DIR') or '').strip()
    if v and os.path.isdir(v):
        return v
    if v:
        print('[!] _local_config.json 里的 wx_db_dir 不存在：%s' % v)
    auto = _auto_wx_db_dir()
    if auto:
        return auto
    return ''


def work_dir():
    """临时工作目录（解密产物、提取结果都落这里）

    默认落在系统临时目录 —— **绝不能放在技能目录内**，
    否则解密出的 1GB+ 明文库会跟着技能一起被打包分发。
    """
    v = (CFG.get('work_dir') or os.environ.get('IMDIAG_WORK_DIR') or '').strip()
    if not v:
        v = os.path.join(tempfile.gettempdir(), 'im-diagnosis-coach', 'wx')
    os.makedirs(v, exist_ok=True)
    return v


def sub(*parts):
    """work_dir 下的子路径，自动建父目录"""
    p = os.path.join(work_dir(), *parts)
    d = os.path.dirname(p)
    if d:
        os.makedirs(d, exist_ok=True)
    return p


def self_wxid():
    return (CFG.get('self_wxid') or os.environ.get('IMDIAG_SELF_WXID') or '').strip()


def require_db_dir():
    """取不到数据目录时给出可执行的引导"""
    d = wx_db_dir()
    if not d:
        raise SystemExit(
            '\n[X] 未找到个人微信数据目录。\n'
            '    请先运行：python scripts/setup_env.py\n'
            '    或手动设置环境变量 IMDIAG_WX_DB_DIR=<db_storage 路径>\n'
        )
    return d


def require_self_wxid():
    w = self_wxid()
    if not w:
        raise SystemExit(
            '\n[X] 未取到本机微信 wxid（用于区分"我发的"消息）。\n'
            '    请先运行：python scripts/setup_env.py\n'
        )
    return w
