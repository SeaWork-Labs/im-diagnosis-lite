#!/usr/bin/env node
// test_reengage_lib.js — reengage_lib 的离线单测（不碰浏览器、不联网）
// 用法: node scripts/test_reengage_lib.js
// 退出码: 0=全过  1=有用例失败
'use strict';
const lib = require('./reengage_lib');

const NOW = new Date(2026, 8, 20, 15, 0, 0); // 2026-09-20 15:00
let pass = 0, fail = 0;

function eq(actual, expect, label) {
  const a = JSON.stringify(actual), e = JSON.stringify(expect);
  if (a === e) { pass++; console.log('  ok   ' + label); }
  else { fail++; console.log('  FAIL ' + label + '\n       got=' + a + '\n       exp=' + e); }
}

console.log('【1】时间文本 → 沉默天数');
eq(lib.timeToDays('刚刚', NOW), { days: 0, approx: true }, '刚刚');
eq(lib.timeToDays('5分钟前', NOW), { days: 0, approx: true }, '5分钟前');
eq(lib.timeToDays('3小时前', NOW), { days: 0, approx: true }, '3小时前');
eq(lib.timeToDays('14:32', NOW), { days: 0, approx: true }, '14:32=今天');
eq(lib.timeToDays('昨天', NOW), { days: 1, approx: false }, '昨天');
eq(lib.timeToDays('昨天 09:12', NOW), { days: 1, approx: false }, '昨天 09:12');
eq(lib.timeToDays('前天', NOW), { days: 2, approx: false }, '前天');
eq(lib.timeToDays('星期三', NOW), { days: 3, approx: true }, '星期三≈3天');
eq(lib.timeToDays('9月15日', NOW), { days: 5, approx: false }, '9月15日=5天');
eq(lib.timeToDays('9月1日', NOW), { days: 19, approx: false }, '9月1日=19天');
eq(lib.timeToDays('8月28日', NOW), { days: 23, approx: false }, '8月28日=23天');
eq(lib.timeToDays('2025-09-15', NOW), { days: 370, approx: false }, '2025-09-15 跨年');
eq(lib.timeToDays('', NOW), null, '空 → null');
eq(lib.timeToDays('嗯嗯好的', NOW), null, '非时间 → null');

console.log('【2】解析会话行');
eq(lib.parseConvRow(['王女士', '您好，这套房子还在', '9月15日']),
  { name: '王女士', preview: '您好，这套房子还在', timeText: '9月15日', fromMeHint: false }, '三行：名/预览/时间');
eq(lib.parseConvRow(['李先生', '好的，我考虑一下 14:32']),
  { name: '李先生', preview: '好的，我考虑一下', timeText: '14:32', fromMeHint: false }, '时间黏在预览尾部');
eq(lib.parseConvRow(['我：张哥', '这周新上了两套', '昨天']),
  { name: '张哥', preview: '这周新上了两套', timeText: '昨天', fromMeHint: false }, '剥掉 "我：" 前缀');
eq(lib.parseConvRow(['赵姐', '我: 在的，您说', '3天前']),
  { name: '赵姐', preview: '在的，您说', timeText: '3天前', fromMeHint: true }, '识别我方发言提示');
eq(lib.parseConvRow(['客户', '嗯', '已读', '9月18日']),
  { name: '客户', preview: '嗯', timeText: '9月18日', fromMeHint: false }, '剔除"已读"噪声行');
eq(lib.parseConvRow(['客户', '这是9月15日签的合同', '9月18日']),
  { name: '客户', preview: '这是9月15日签的合同', timeText: '9月18日', fromMeHint: false }, '优先整行时间，不误剥正文里的日期');
eq(lib.parseConvRow([]), null, '空行 → null');

console.log('【3】分类');
const opt = { days: 7, now: NOW, exclude: ['小助手', '系统'] };
eq(lib.classify({ name: '王女士', preview: 'p', timeText: '9月15日' }, opt).picked, false, '5天 < 7天 不进候选');
eq(lib.classify({ name: '王女士', preview: 'p', timeText: '9月1日' }, opt).picked, true, '19天 ≥ 7天 进候选');
eq(lib.classify({ name: '贝壳小助手', preview: 'p', timeText: '9月1日' }, opt).picked, false, '系统号被排除');
eq(lib.classify({ name: '无时间客户', preview: 'p', timeText: '' }, opt).picked, false, '没时间不算沉默（不猜）');
eq(lib.classify({ name: '老客户', preview: 'p', timeText: '9月1日' }, { ...opt, includeRecent: true }).picked, true, '--all 时最近客户也列');

console.log('【3b】时间窗 --within（月度批量体检）');
const w30 = { ...opt, within: 30 };
eq(lib.classify({ name: '近客户', preview: 'p', timeText: '9月15日' }, w30).picked, true, 'within=30：5天 入选');
eq(lib.classify({ name: '边界客户', preview: 'p', timeText: '8月21日' }, w30).picked, true, 'within=30：正好30天 入选（含边界）');
eq(lib.classify({ name: '远客户', preview: 'p', timeText: '8月1日' }, w30).picked, false, 'within=30：50天 落选');
eq(lib.classify({ name: '无时间客户', preview: 'p', timeText: '' }, w30).picked, false, 'within=30：时间读不出 不入选（不猜）');
eq(lib.classify({ name: '贝壳小助手', preview: 'p', timeText: '9月15日' }, w30).picked, false, 'within=30：系统号仍被排除');
eq(lib.classify({ name: '近客户', preview: 'p', timeText: '9月15日' }, w30).silent, false, 'within 不改沉默判定（5天仍不算沉默）');
eq(lib.classify({ name: '近客户', preview: 'p', timeText: '9月15日' }, w30).inWindow, true, 'inWindow 字段可用于盘面统计');

console.log(`\n结果：通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
