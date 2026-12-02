#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
mask_pii.py — 打码工具（姓名 / 联系方式）。

**用在哪（2026-10-10 用户更正，别搞反了）**：

| 场景 | 打码？ |
|---|---|
| **报告 HTML / PNG（经纪人自己用）** | ❌ **不打码** —— 报告是对着聊天记录核对的工具，打码了看不清是谁 |
| **技能安装包本体**（本文件所在的包） | ✅ **打码** —— 包里不许有本机记录、聊天截图、真实客户名 |
| 报告**要转发给外部**（发群 / 发学员 / 发客户） | ✅ 加 `--mask` 出一份打码版 |
| 本机 `reengage_replies.json` | ❌ 保留原名（发送脚本靠 `to` 定位会话） |

一句话：**给自己看的报告留真名；要离开这台电脑的内容才打码。**

用户原话（2026-10-10）：
    「隐私保护的意思是，用户自己使用时的报告不需要脱敏，但是你在这个技能安装包
      里面的内容需要脱敏，不要放我的电脑记录，也不要放聊天截图之类的。」

打码规则（只认能可靠识别的形态，不猜语义）：
    ┌ 类型 ────────┬ 打码后 ────────────┐
    │ 姓名          │ 张三 → 张*          │  保留姓，其余变 *
    │               │ 王女士 → 王女士      │  带称谓的原样保留
    │ 手机号        │ 13812345678 → 138****5678
    │ 座机          │ 0512-88886666 → 0512-****6666
    │ 微信号        │ wxid_ab12cd → wxid_****
    │ 邮箱          │ zhangsan@qq.com → zh***@qq.com
    │ 身份证        │ 320583199001011234 → 320583********1234
    │ 会话号/昵称码 │ ZKykNg463660 → ZKy****660
    └───────────────┴────────────────────┘

用法（当模块）：
    from mask_pii import mask_data, mask_name, mask_contacts, safe_filename
    out = mask_data(data)              # data 是 dict，返回打码后的新 dict
    out = mask_data(data, extra_names=["张三"])   # 额外要替换的全名

用法（当命令行，自测 / 给报告脚本的 --mask 调用）：
    python scripts/mask_pii.py --text "客户张三电话13812345678"
    python scripts/mask_pii.py --check            # 跑内置自测
"""
import argparse
import json
import re
import sys

# ---------------------------------------------------------------- 姓名

# 常见称谓尾缀 —— 带这些尾缀的称呼本身就是"半脱敏"形态，原样保留
NAME_SUFFIXES = (
    '先生', '女士', '小姐', '老师', '经理', '老板', '主任', '医生', '师傅',
    '同学', '总', '哥', '姐', '叔', '姨', '婶', '妹', '弟',
)
# 按长度倒序匹配，避免 "王女士" 先撞上 "女" 这类单字尾缀
NAME_SUFFIXES = tuple(sorted(NAME_SUFFIXES, key=len, reverse=True))

MAX_STARS = 3          # 星号最多 3 个 —— 名字再长也不撒一把星星


def _mask_head(h):
    """把"姓氏之外的部分"打码：保留首字，其余变 *。"""
    h = h.strip()
    if not h:
        return h
    if len(h) == 1:
        return h
    return h[0] + '*' * min(len(h) - 1, MAX_STARS)


def mask_name(s):
    """姓名打码：张三 → 张*；王女士 → 王女士（带称谓原样留）。已含 * 的直接返回。"""
    s = str(s or '').strip()
    if not s or '*' in s:
        return s
    for suf in NAME_SUFFIXES:
        if s.endswith(suf) and len(s) > len(suf):
            return _mask_head(s[:-len(suf)]) + suf
    return _mask_head(s)


def safe_filename(s):
    """把名字变成能当文件名的字符串（Windows 不允许 * : ? 等）。"""
    s = str(s or '').strip()
    s = re.sub(r'[\\/:*?"<>|\r\n\t]', '', s)
    s = s.strip(' .')
    return s or '客户'


# ---------------------------------------------------------------- 联系方式

RE_MOBILE = re.compile(r'(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)')
RE_TEL = re.compile(r'(?<!\d)(0\d{2,3})[-\s]?(\d{3,4})(\d{4})(?!\d)')
RE_IDCARD = re.compile(r'(?<!\d)(\d{6})\d{8}(\d{3}[\dXx])(?!\d)')
RE_EMAIL = re.compile(r'([A-Za-z0-9._%+-]{1,2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})')
RE_WXID = re.compile(r'(?i)(wxid_)[A-Za-z0-9_-]{4,}')
# "微信号：abc12345" / "vx: abc12345" / "企微 abc12345"
# ⚠️ 只在"后面的串含数字或下划线、且 ≥6 位"时才打码 —— 否则会把
#    "微信 Link""微信IM沟通诊断"这类普通英文词误伤（2026-10-10 收紧）。
RE_WX_CTX = re.compile(
    r'(微信号|微信|企微|企业微信|wechat|weixin|vx|v信|威信)\s*[:：]?\s*'
    r'(?=[A-Za-z0-9_-]{6,})(?=[A-Za-z0-9_-]*(?:\d|_))([A-Za-z0-9_-]{6,})',
    re.I)
# 会话号 / 昵称码：≥8 位、同时含字母和数字的连续串（如 ZKykNg463660）
RE_SESSION_ID = re.compile(
    r'(?<![A-Za-z0-9])(?=[A-Za-z0-9]{8,}(?![A-Za-z0-9]))'
    r'(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{8,}')


def _mask_session_id(m):
    s = m.group(0)
    return s[:3] + '****' + s[-3:]


def mask_contacts(s):
    """把一段文本里的手机号 / 座机 / 微信 / 邮箱 / 身份证 / 会话号打码。"""
    s = str(s or '')
    if not s:
        return s
    s = RE_MOBILE.sub(lambda m: m.group(1) + '****' + m.group(2), s)
    s = RE_TEL.sub(lambda m: m.group(1) + '-****' + m.group(3), s)
    s = RE_IDCARD.sub(lambda m: m.group(1) + '********' + m.group(2), s)
    s = RE_WXID.sub(lambda m: m.group(1) + '****', s)
    s = RE_WX_CTX.sub(lambda m: m.group(1) + '：****', s)
    s = RE_EMAIL.sub(lambda m: m.group(1) + '***@' + m.group(2), s)
    s = RE_SESSION_ID.sub(_mask_session_id, s)
    return s


# ---------------------------------------------------------------- 数据整体脱敏

def mask_data(data, extra_names=()):
    """对整个内容 dict 脱敏。

    规则：
      ① `customer` 字段 → mask_name
      ② 其余文本字段 → 先把它里面出现的**已知全名**换成打码名（可靠，因为名字是我们自己传进来的），
         再过一遍联系方式打码
    不做"猜名字"（会把"楼层""采光"这种两字词误伤）。
    """
    out = json.loads(json.dumps(data, ensure_ascii=False))     # 深拷贝
    raw_cust = str(out.get('customer', '') or '').strip()
    if raw_cust:
        out['customer'] = mask_name(raw_cust)

    names = [n for n in ([raw_cust] + list(extra_names)) if n and len(str(n)) >= 2]
    for key, val in list(out.items()):
        if not isinstance(val, str):
            continue
        s = val
        for n in names:
            n = str(n)
            if n and n != '*' * len(n) and n in s:
                s = s.replace(n, mask_name(n))
        out[key] = mask_contacts(s)
    return out


def mask_hits(data, extra_names=()):
    """数一下命中了几处（给日志用）：返回 (姓名是否打码, 联系方式命中数)。"""
    after = mask_data(data, extra_names)
    n_contact = 0
    for k, v in data.items():
        if isinstance(v, str) and v != after.get(k):
            n_contact += 1
    name_changed = after.get('customer') != data.get('customer')
    return name_changed, n_contact


# ---------------------------------------------------------------- 自测

SELF_TESTS = [
    # (输入, 期望, 走哪条)   'name' = mask_name / 'contact' = mask_contacts
    ('张三', '张*', 'name'),
    ('王女士', '王女士', 'name'),
    ('李先生', '李先生', 'name'),
    ('欧阳娜娜', '欧***', 'name'),
    ('李四', '李*', 'name'),
    ('13812345678', '138****5678', 'contact'),
    ('电话13812345678随时打', '电话138****5678随时打', 'contact'),
    ('0512-88886666', '0512-****6666', 'contact'),
    ('wxid_ab12cd', 'wxid_****', 'contact'),
    ('微信号：abc12345', '微信号：****', 'contact'),
    ('zhangsan@qq.com', 'zh***@qq.com', 'contact'),
    ('320583199001011234', '320583********1234', 'contact'),
    ('ZKykNg463660', 'ZKy****660', 'contact'),
    ('这套在17楼', '这套在17楼', 'contact'),          # 不许误伤普通数字
    ('2026-10-10', '2026-10-10', 'contact'),        # 不许误伤日期
    ('楼龄11年采光好', '楼龄11年采光好', 'contact'),   # 不许误伤普通文本
    ('微信 Link 打开二维码', '微信 Link 打开二维码', 'contact'),  # 不许误伤英文词
]


def _self_test():
    bad = 0
    for src, want, how in SELF_TESTS:
        got = mask_name(src) if how == 'name' else mask_contacts(src)
        ok = (got == want)
        print(' %s  %-24s -> %-24s %s' % ('OK ' if ok else 'FAIL', src, got,
                                          '' if ok else ('（期望 %s）' % want)))
        bad += 0 if ok else 1

    # mask_data 用例
    d = {'customer': '张三', 'meta': 'A+ 进线 · 张三已读不回',
         'cause': '张三三次点开卡片问楼层，电话 13812345678'}
    o = mask_data(d)
    assert o['customer'] == '张*', o
    assert '张三' not in o['meta'] and '张*' in o['meta'], o
    assert '138****5678' in o['cause'] and '张三' not in o['cause'], o
    print(' OK   mask_data 三字段一致脱敏')
    print(' %s   %d 个用例失败' % ('OK ' if bad == 0 else 'FAIL', bad))
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--text', help='直接脱敏这段文本')
    ap.add_argument('--check', action='store_true', help='跑内置自测')
    a = ap.parse_args()
    if a.check:
        return _self_test()
    if a.text is not None:
        print(mask_contacts(a.text))
        return 0
    ap.print_help()
    return 0


if __name__ == '__main__':
    sys.exit(main())
