#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
verify_report.py — 诊断报告产出物自检（校 SKILL 包之外的"这一份 HTML"）

为什么需要它：verify_skill.py 检查的是技能包自身的完整性（文件在不在、文档对不对），
**不检查你刚生成的那一份报告**。而 诊断引擎.md 要求"生成后必须自检（会拦住超 100 字的情况）"，
所以这里补一个针对产出物的检查器。

用法:
    python scripts/verify_report.py <报告.html>
    python scripts/verify_report.py <报告.html> --quiet     # 只打印失败项

检查四类：
  [A] 字段字数是否超上限（按模板头部注释里的清单）
  [B] 必填字段是否都在
  [C] 五步链路条：五环同底色，必须有且只有一个 is-hit（"没做到"的那环），且与 cause_step 一致
  [D] 红线扫描（只看 reply / cause 两个正文块）：邀约看房 / 索要联系方式 / 问预算 / 承诺类 / 占位符
退出码: 0=全过  1=有失败
"""
import re
import sys

# data-field -> (字数上限, 说明)   与 assets/诊断报告模板.html 头部注释保持一致
LIMITS = {
    'customer': (10, '客户称呼'),
    'meta': (40, '来源·轮次·结束状态'),
    'date': (10, '诊断日期'),
    'i_score': (6, '认知洞察力 分数'),
    'i_ev': (25, '认知洞察力 证据'),
    'e_score': (6, '共情锚定力 分数'),
    'e_ev': (25, '共情锚定力 证据'),
    'p_score': (6, '专业稳定力 分数'),
    'p_ev': (25, '专业稳定力 证据'),
    'g_score': (6, '交互引导力 分数'),
    'g_ev': (25, '交互引导力 证据'),
    'total': (8, '综合分'),
    'total_note': (30, '综合评语'),
    'cause_step': (15, '断在哪一环'),
    'cause_type': (15, '归因类型'),
    'cause': (100, '★ 归因正文'),
    'logic': (60, '五步法逻辑概括'),
    'reply': (100, '★ 可直接发送的回复'),
    'step1': (45, '下一步 1'),
    'step2': (45, '下一步 2'),
    'ask': (30, '本阶段最该问的问题'),
    'dont': (30, '坚决不要做的'),
}
REQUIRED = list(LIMITS.keys())
CHAIN_TEXT = ['①响应破冰', '②专业呈现', '③挖掘需求', '④转化加私', '⑤持续复聊']

# 红线扫描：只用词表提示，不做语义判断（语义由模型在生成时自检）
REDLINES = [
    # 邀约动词要一起列上 —— 因为下面会先剥离"问状态"的短语，
    # 若不列动词，"还在看房吗，要不要来看看"剥离后会漏网（见 REDLINE_ALLOW）。
    ('邀约看房', ['看房', '带看', '约看', '来现场', '过来看看', '现场看',
                  '来看看', '去看看', '一起来看', '约个时间', '约时间',
                  '约您看', '带您看', '安排看', '方便来看', '要不要来']),
    ('索要联系方式', ['留个电话', '留个手机号', '留个号码', '电话多少', '手机号多少',
                      '您的手机号', '您的电话', '您的微信', '您的联系方式',
                      '方便留个', '加一下您', '加下您', '能留个联系方式',
                      '发我个电话', '把电话给我', '加个微信', '加个企微']),
    # 2026-10-10 补：口语里常插字（"您预算大概多少"），裸词表会漏 → 补上中间态
    ('问预算', ['预算多少', '您的预算', '首付多少', '总价预算',
                '预算大概', '预算够', '预算有', '能出多少']),
    # 承诺类只抓"经纪人主动承诺"的形态。裸词「底价/保证/一定能」会误伤——
    # 客户问底价、或"这我没法保证"这类反向表述，都不是承诺（2026-10-08 实测误报）。
    ('承诺类', ['保证底价', '承诺底价', '最底价', '保证最低', '保证能', '一定能买', '一定能办', '保证满足', '包您满意', '包您买到']),
    ('占位符', ['xxx', 'XXX', '待填', '以最新口径为准', 'TODO', '{{']),
]

# ⚠️ 剥离表：这些是「问客户状态」，不是「邀约」（2026-10-10 实测误报）。
# 「您还在看房吗」被判成"邀约看房"直接 FAIL —— 这是复聊里最自然的一句问候，必须放行。
# 做法同 guard_check.js 的 SELF_CONTACT：扫描前先剥离，再看剩下的话有没有邀约动词。
# 注意：正因为会剥离，REDLINES['邀约看房'] 里必须同时列上邀约动词，否则会造成绕过。
REDLINE_ALLOW = ['还在看房吗', '还在看房', '在看房吗', '看房进度', '看房情况',
                 '看房需求', '看房记录', '看房计划', '看房的进展', '看房怎么样',
                 # 2026-10-10 补：VR / 线上带看是**线上服务**，不是"约客户到现场"。
                 # 复聊里很自然的一句「我给您 VR 带看讲解一下，把同片区的小区介绍介绍」，
                 # 会裸撞 REDLINES['邀约看房'] 里的「带看」被直接判 FAIL。
                 'VR带看', 'vr带看', 'VR 带看', 'vr 带看', '线上带看', '在线带看',
                 '云带看', 'VR看房', 'vr看房', 'VR 看房', '在线看房', '线上看房',
                 # "带看量"是数据描述（复聊常写"最近带看量上来了"），也不是邀约
                 '带看量', '带看热度']


fails, warns = [], []


def nodes(html):
    """返回 {field: 纯文本}，去掉标签、把 <br> 当换行。

    注意：chain 字段里是嵌套的 <span>，用 `(.*?)</` 会被第一个 </span> 截断，
    所以对 chain 单独按 `</div>` 收口。
    """
    out = {}
    for m in re.finditer(r'data-field="([a-z0-9_]+)"[^>]*>(.*?)</', html, re.S):
        f, raw = m.group(1), m.group(2)
        t = re.sub(r'<br\s*/?>', '\n', raw)
        t = re.sub(r'<[^>]+>', '', t)
        t = t.replace('&nbsp;', ' ').replace('&amp;', '&').strip()
        out[f] = t
    m = re.search(r'data-field="chain"[^>]*>(.*?)</div>', html, re.S)
    if m:
        out['chain'] = m.group(1)
    return out


def main():
    args = [a for a in sys.argv[1:] if not a.startswith('--')]
    quiet = '--quiet' in sys.argv
    if not args:
        print('用法: python scripts/verify_report.py <报告.html>')
        return 1
    path = args[0]
    html = open(path, encoding='utf-8').read()
    fields = nodes(html)

    if not quiet:
        print('报告: %s' % path)
        print('-' * 68)

    # [B] 必填
    for f in REQUIRED:
        if f not in fields:
            fails.append('[B] 缺字段 %s（%s）' % (f, LIMITS[f][1]))

    # [A] 字数
    for f, lim in LIMITS.items():
        if f not in fields:
            continue
        n = len(fields[f].replace(' ', '').replace('\n', ''))
        ok = n <= lim[0]
        if not ok:
            fails.append('[A] %-11s %3d/%3d 超限  %s' % (f, n, lim[0], fields[f][:34]))
        elif not quiet:
            print(' OK  %-11s %3d/%3d  %s' % (f, n, lim[0], fields[f][:34].replace('\n', ' ')))

    # [C] 链路条（五环同色 + 只突出没做到的那环）
    chain = fields.get('chain', '')
    plain = len(re.findall(r'class="ch"', chain))          # 同色环（多数）
    hit = len(re.findall(r'class="ch is-hit"', chain))     # 没做到的那环
    weak = len(re.findall(r'class="ch is-weak"', chain))   # 勉强做到（可选）
    texts = re.findall(r'<span class="ch[^"]*">([^<]+)</span>', chain)
    if texts != CHAIN_TEXT:
        fails.append('[C] 链路条五个文字被改过：%s' % texts)
    if hit != 1:
        fails.append('[C] is-hit 数量应为 1（"没做到"的那一环），实际 %d' % hit)
    if plain + hit + weak != len(CHAIN_TEXT):
        fails.append('[C] 链路条 class 数量不齐：同色=%d is-hit=%d is-weak=%d（应合计 5）'
                     % (plain, hit, weak))
    # 不允许"五环全同色"—— 那样看不出卡点在哪（等于没诊断出问题）
    if plain == len(CHAIN_TEXT):
        fails.append('[C] 链路条五环全同色，没突出任何一环 —— 必须给"没做到"的那环加 is-hit')
    # 不允许残留旧的四档 class（on/break/off），模板已改成 is-hit 方案
    legacy = [c for c in ('class="ch on"', 'class="ch break"', 'class="ch off"') if c in chain]
    if legacy:
        fails.append('[C] 链路条残留旧 class：%s（已改成 is-hit 方案）' % '/'.join(legacy))
    step = fields.get('cause_step', '')
    if hit == 1 and step:
        # cause_step 形如 "② 专业呈现"，链路条里是 "②专业呈现"（无空格）
        if step.replace(' ', '') not in chain.replace(' ', ''):
            fails.append('[C] cause_step「%s」与链路条 is-hit 的环节不一致' % step)
    if not quiet:
        print(' OK  chain        同色=%d is-hit=%d is-weak=%d' % (plain, hit, weak))

    # [D] 红线 + 分数区间
    for f in ('reply', 'cause'):
        txt = fields.get(f, '')
        # 先剥离"问状态"的短语（"您还在看房吗" 不是邀约），再扫剩下的
        body = txt
        for w in REDLINE_ALLOW:
            body = body.replace(w, '')
        for name, words in REDLINES:
            hit = [w for w in words if w in body]
            if hit:
                fails.append('[D] %s 命中红线「%s」：%s' % (f, name, '/'.join(hit)))
    for f, lo, hi in (('i_score', 1, 10), ('e_score', 1, 10), ('p_score', 1, 10), ('g_score', 1, 10)):
        n0 = re.match(r'\s*(\d+)', fields.get(f, ''))
        if n0:
            v = int(n0.group(1))
            if not (lo <= v <= hi):
                fails.append('[D] %s = %d 不在 %d-%d' % (f, v, lo, hi))
    # 综合分应为四维平均（允许 0.1 误差）
    try:
        nums = [int(re.match(r'\s*(\d+)', fields[k]).group(1)) for k in ('i_score', 'e_score', 'p_score', 'g_score')]
        avg = sum(nums) / 4.0
        tot = float(re.match(r'\s*([\d.]+)', fields['total']).group(1))
        if abs(avg - tot) > 0.1:
            fails.append('[D] 综合分 %.1f 与四维平均 %.2f 不符' % (tot, avg))
        elif not quiet:
            print(' OK  total        %.1f = 四维平均' % tot)
    except Exception:
        pass

    # 结论
    print('-' * 68)
    for w in warns:
        print(' WARN ' + w)
    if fails:
        for x in fails:
            print(' FAIL ' + x)
        print('=> 未通过（%d 项失败）' % len(fails))
        return 1
    print('=> 通过：字数 / 必填 / 链路条 / 红线 全部 OK')
    return 0


if __name__ == '__main__':
    sys.exit(main())
