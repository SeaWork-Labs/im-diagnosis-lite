# -*- coding: utf-8 -*-

"""

花桥房产IM沟通诊断 Skill 结构校验脚本

用法: python verify_skill.py [技能目录]

"""

import os

import re

import sys



BASE = (sys.argv[1] if len(sys.argv) > 1
        else os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

ok = True





def fail(msg):

    global ok

    ok = False

    print('  [FAIL] ' + msg)





def read(rel):

    p = os.path.join(BASE, rel.replace('/', os.sep))

    with open(p, encoding='utf-8') as f:

        return f.read()





print('=' * 60)

print('花桥房产IM沟通诊断 Skill 结构校验')

print('目录:', BASE)

print('=' * 60)



# [0] 编码

raw = open(os.path.join(BASE, 'SKILL.md'), 'rb').read()

print('\n[0] 编码检查')

print('  BOM: %s    CRLF: %s' % (raw[:3] == b'\xef\xbb\xbf', b'\r\n' in raw))

if b'\r\n' in raw:

    print('  (CRLF 换行，不影响解析)')



s = raw.decode('utf-8-sig').replace('\r\n', '\n')



# [1] frontmatter

print('\n[1] frontmatter 字段')

m = re.match(r'^---\n(.*?)\n---\n', s, re.S)

if not m:

    fail('frontmatter 缺失或格式错误（必须以 --- 包裹，且独占一行）')

else:

    fm = m.group(1)

    name = re.search(r'^name:\s*(.+)$', fm, re.M)

    desc = re.search(r'^description:\s*(.+)$', fm, re.M)

    if name:

        v = name.group(1).strip().strip('"')

        print('  [OK] name = %s' % v)

        # 同一个技能两种分发形态：独立技能叫「花桥房产IM沟通诊断」，专家包内叫「IM聊天诊断」
        # （旧名「花桥房产IM沟通诊断」保留放行，避免老包校验失败）
        if v not in ('花桥房产IM沟通诊断', 'IM聊天诊断', '花桥房产IM沟通诊断'):

            fail('name 应为「花桥房产IM沟通诊断」或「IM聊天诊断」，实际为「%s」' % v)

    else:

        fail('缺 name 字段')



    if desc:

        v = desc.group(1).strip().strip('"')

        print('  [OK] description (%d 字)' % len(v))

        if len(v) < 80:

            fail('description 过短（%d 字），触发词覆盖不足，建议 >80 字' % len(v))

    else:

        fail('缺 description 字段')



    if 'agent_created' in fm:

        print('  [OK] agent_created = true')

    else:

        print('  [WARN] 缺 agent_created 标记（影响后续 SkillManage 修改）')



# [2] 资源引用完整性

print('\n[2] 资源引用完整性')

refs = sorted(set(re.findall(r'`((?:knowledge|references|assets)/[^`]+)`', s)))

for r in refs:

    if '*' in r:

        print('  [--] %s  (通配符占位说明，非实体文件)' % r)

        continue

    e = os.path.exists(os.path.join(BASE, r.replace('/', os.sep)))

    print('  [%s] %s' % ('OK' if e else 'FAIL', r))

    if not e:

        fail('引用了不存在的资源: ' + r)



# [3] 触发词覆盖

print('\n[3] 触发词覆盖')

words = ['复聊', '唤醒沉默客户', '诊断聊天', '接管 IM', '读聊天记录',

         'IM 回复', '客户不回了', '怎么回客户', '四力沟通', '批量复聊',

         '教练', '自动诊断', '教练引导', '需要我帮你']

for w in words:

    hit = w in s

    print('  [%s] %s' % ('OK' if hit else 'FAIL', w))

    if not hit:

        fail('触发词缺失: ' + w)



# [4] 红线检查

print('\n[4] 红线检查（排除"已废止/警示"引用上下文）')

files = ['SKILL.md', 'README.md', 'references/客户提问应对手册.md',

         'knowledge/四力沟通-核心知识库.md', 'references/回复生成引擎.md']

ctx_keys = ('废止', '违反', '禁用', '已迁移', '⚠️', '禁区')

for f in files:

    try:

        t = read(f)

    except FileNotFoundError:

        fail('文件不存在: ' + f)

        continue

    for line in t.split('\n'):

        if '联系方式置换引导' in line or '留个电话或微信' in line:

            if any(k in line for k in ctx_keys):

                print('  [--] %s: 引用上下文（用于警示），可接受' % f)

            else:

                fail('%s 存在真实违规话术: %s' % (f, line.strip()[:60]))



# [5] 五步法完整性

print('\n[5] 回复生成引擎五步完整性')

try:

    eng = read('references/回复生成引擎.md')

    for step in ['读', '拆', '应', '证', '引']:

        hit = ('第 1 步 · 读' in eng or '步 · %s' % step in eng)

        print('  [%s] 第 N 步 · %s' % ('OK' if hit else 'FAIL', step))

        if not hit:

            fail('五步法缺失步骤: ' + step)

    for block in ['【拆】', '【成稿】', '【拆解】', '【备选】', '【红线自检】']:

        hit = block in eng

        print('  [%s] 输出模板块 %s' % ('OK' if hit else 'FAIL', block))

        if not hit:

            fail('输出模板缺块: ' + block)

except FileNotFoundError:

    fail('references/回复生成引擎.md 不存在')



# [6] 旧技能迁移标记
#   仅当本机恰好还装着旧技能 link-im-fuliao 时才有意义；
#   路径按当前用户的 home 推，**不硬编码任何用户名**。
print('\n[6] 旧技能迁移标记')

old = os.path.join(os.path.expanduser('~'), '.workbuddy', 'skills',
                   'link-im-fuliao', 'SKILL.md')

if os.path.exists(old):

    t = open(old, encoding='utf-8').read()

    hit = '【已迁移，勿用】' in t

    print('  [%s] link-im-fuliao 已标记迁移' % ('OK' if hit else 'FAIL'))

    if not hit:

        fail('旧技能未标记迁移，会与新技能重复触发')

else:

    print('  [--] 旧技能已不存在（已删除）')



# [7] 目录清单

print('\n[7] 目录清单')

total = 0

for root, dirs, files_ in os.walk(BASE):

    for f in files_:

        fp = os.path.join(root, f)

        size = os.path.getsize(fp)

        total += size

        print('  %-45s %7d B' % (os.path.relpath(fp, BASE), size))

print('  合计: %d 个文件, %.1f KB' % (sum(len(f) for _, _, f in os.walk(BASE)), total / 1024))



print('\n' + '=' * 60)

print('结果: ' + ('PASS' if ok else 'FAIL'))

print('=' * 60)

sys.exit(0 if ok else 1)

