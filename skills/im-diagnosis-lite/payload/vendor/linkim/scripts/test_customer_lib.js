#!/usr/bin/env node
// test_customer_lib.js — 客户盘点口径的离线单测（不碰浏览器、不碰网络）
// 跑法：node scripts/test_customer_lib.js   或   bash vendor/linkim/linkim.sh test

'use strict';
const lib = require('./customer_lib');

let pass = 0, fail = 0;
function eq(actual, expected, name) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a === b) { pass++; }
  else { fail++; console.log(`  [X] ${name}\n      期望 ${b}\n      实际 ${a}`); }
}
const now = new Date('2026-09-20T12:00:00+08:00');
const daysAgo = d => now.getTime() - d * 86400000;

console.log('== 客户盘点口径单测 ==');

// ---- 需求口径 ----
eq(lib.demandOf({ demand: [{ delegateType: 1 }] }), '买二手', '需求：买二手');
eq(lib.demandOf({ demand: [{ delegateType: 2 }] }), '租赁', '需求：租赁');
eq(lib.demandOf({ demand: [{ delegateType: 3 }] }), '买新房', '需求：买新房');
eq(lib.demandOf({ demand: [{ delegateType: 20 }] }), '需求待细化', '需求：待细化');
eq(lib.demandOf({ demand: [{ delegateType: 1 }, { delegateType: 3 }] }), '买二手+买新房', '需求：多需求合并');
eq(lib.demandOf({}), '需求待细化', '需求：缺字段 → 待细化（不猜）');
eq(lib.demandOf({ demand: [] }), '需求待细化', '需求：空数组 → 待细化');

// ---- 活跃口径（边界：正好 7 / 30 / 90 天）----
eq(lib.activityOf({ lastActiveDate: daysAgo(0) }, now).label, '近7天', '活跃：今天');
eq(lib.activityOf({ lastActiveDate: daysAgo(7) }, now).label, '近7天', '活跃：正好7天 → 近7天');
eq(lib.activityOf({ lastActiveDate: daysAgo(8) }, now).label, '30天内', '活跃：8天 → 30天内');
eq(lib.activityOf({ lastActiveDate: daysAgo(30) }, now).label, '30天内', '活跃：正好30天 → 30天内');
eq(lib.activityOf({ lastActiveDate: daysAgo(31) }, now).label, '90天内', '活跃：31天 → 90天内');
eq(lib.activityOf({ lastActiveDate: daysAgo(90) }, now).label, '90天内', '活跃：正好90天 → 90天内');
eq(lib.activityOf({ lastActiveDate: daysAgo(91) }, now).label, '90天以上沉默', '活跃：91天 → 沉默');
eq(lib.activityOf({ lastActiveDate: 0 }, now).label, '无活跃记录', '活跃：0 → 无记录');
eq(lib.activityOf({}, now).label, '无活跃记录', '活跃：缺字段 → 无记录');
eq(lib.activityOf({ lastActiveDate: daysAgo(3) }, now).days, 3, '活跃：天数换算');

// ---- 带看口径 ----
eq(lib.showingOf({ showingCount: 0 }).label, '0次', '带看：0');
eq(lib.showingOf({ showingCount: 2 }).label, '1-2次', '带看：2');
eq(lib.showingOf({ showingCount: 3 }).label, '3次及以上', '带看：3');
eq(lib.showingOf({}).label, '0次', '带看：缺字段 → 0次');

// ---- 意向口径 ----
eq(lib.willingOf({ willing: 3 }).label, '三星（高意向）', '意向：3');
eq(lib.willingOf({ willing: 0 }).label, '暂不关注', '意向：0');
eq(lib.willingOf({}).label, '暂不关注', '意向：缺字段 → 暂不关注');
eq(lib.willingOf({ willing: 2 }).stars, 2, '意向：星级数值');

// ---- 标签容错 ----
eq(lib.labelsOf({ label: [{ labelName: 'A' }, { name: 'B' }, 'C'] }), ['A', 'B', 'C'], '标签：三种形状都吃得下');
eq(lib.labelsOf({}), [], '标签：缺失 → 空数组');

// ---- 优先级（先匹配先赢）----
const mk = o => lib.classify(o, now);
eq(mk({ id: 1, name: 'A', showingCount: 2, lastActiveDate: daysAgo(200), willing: 3 }).priority.code, 'P0', 'P0：有带看+长期沉默（即使高意向也是P0）');
eq(mk({ id: 2, name: 'B', showingCount: 0, lastActiveDate: daysAgo(1), willing: 3 }).priority.code, 'P1', 'P1：近7天+三星');
eq(mk({ id: 3, name: 'C', showingCount: 0, lastActiveDate: daysAgo(20), willing: 1 }).priority.code, 'P2', 'P2：30天内');
eq(mk({ id: 4, name: 'D', showingCount: 0, lastActiveDate: daysAgo(5), willing: 2 }).priority.code, 'P2', 'P2：近7天+二星');
eq(mk({ id: 5, name: 'E', showingCount: 0, lastActiveDate: daysAgo(45), willing: 2, demand: [{ delegateType: 1 }] }).priority.code, 'P3', 'P3：有需求+一星以上');
eq(mk({ id: 6, name: 'F', showingCount: 0, lastActiveDate: 0, willing: 0 }).priority.code, 'P4', 'P4：其余 → 长线培育');

// ---- 行动标签 ----
eq(mk({ id: 7, name: 'G', lastActiveDate: daysAgo(1), willing: 2, demand: [{ delegateType: 1 }] }).actionTags.includes('活跃客户'), true, '标签：活跃客户');
eq(mk({ id: 8, name: 'H', showingCount: 3, willing: 1, lastActiveDate: daysAgo(10) }).actionTags.includes('带看不转化'), true, '标签：带看不转化');
eq(mk({ id: 9, name: 'I', showingCount: 1, lastActiveDate: daysAgo(5) }).actionTags.includes('有流失风险'), false, '标签：近期带看不算流失风险');

// ---- 分布统计与排序 ----
const rows = [
  mk({ id: 10, name: 'X', showingCount: 1, lastActiveDate: daysAgo(120), willing: 2 }),
  mk({ id: 11, name: 'Y', lastActiveDate: daysAgo(2), willing: 3 }),
  mk({ id: 12, name: 'Z', lastActiveDate: daysAgo(2), willing: 3 }),
];
eq(lib.tally(rows, 'priority')['P0 流失预警'], 1, '统计：P0 计数');
eq(lib.tally(rows, 'willing')['三星（高意向）'], 2, '统计：三星计数');
eq(lib.sortRows(rows)[0].name, 'X', '排序：P0 排最前');
eq(lib.sortRows(rows)[2].name, 'Z', '排序：同优先级按活跃天数再按星级');

// ---- 总览 Markdown ----
const md = lib.digest(rows, { date: '2026-09-20', privateCount: 2, publicCount: 1, notes: ['示例'] });
eq(md.includes('# 客户盘点 · 2026-09-20'), true, '总览：标题');
eq(md.includes('总量：**3** 位'), true, '总览：总量');
eq(md.includes('私客 2 / 公客 1'), true, '总览：公私客拆分');
eq(md.includes('| P0 流失预警 | X |'), true, '总览：优先级清单含 P0 行');
eq(md.includes('- 示例'), true, '总览：备注');

console.log('');
console.log(`结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
