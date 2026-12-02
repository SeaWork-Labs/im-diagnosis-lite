#!/usr/bin/env node
/**
 * guard_check.js 离线单测 —— 联系方式「方向」判定 + 敏感词不误伤手机号
 *
 * 背景（2026-10-08）：
 *   1. 课件铁律禁的是「向客户索要」联系方式；**留自己的不算违规**。
 *      两者措辞极像（"留个电话" vs "我电话是"），必须能分开判。
 *   2. SENSITIVE 里原有裸数字 '12345'/'12315'，会被手机号 138**1234**5678 撞上，
 *      导致正常留资被误判转人工。已移除，这里加回归用例锁住。
 *
 * 运行：node scripts/test_guard_check.js
 * 退出码：0 = 全过；1 = 有失败
 */
'use strict';

const guard = require('./guard_check.js');

let pass = 0, fail = 0;

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}

function level(text, customerMsg) {
  return guard.checkText(text, customerMsg || '').level;
}

function blocks(text, customerMsg) {
  return guard.checkText(text, customerMsg || '').blocks.join(' | ');
}

console.log('\n== 护栏方向判定单测 ==\n');

/* ── A. 向客户索要 → BLOCK ───────────────────────────── */
console.log('[A] 向客户索要联系方式（应 BLOCK）');
[
  '王女士您好，方便留个手机号吗？',
  '方便留个电话吗？我把资料发您。',
  '您的联系方式是多少？',
  '能留个联系方式吗',
  '微信多少？我发资料给您',
  '把电话给我，我让同事联系您',
].forEach(t => ok('BLOCK: ' + t, level(t) === 'human', level(t)));

/* ── B. 留自己的 → 允许（不是 BLOCK） ─────────────────── */
console.log('\n[B] 留自己的联系方式（不该 BLOCK 在联系方式项上）');
[
  '我电话是 13812345678，随时喊我。',
  '这是我的微信，加我就行。',
  '我手机 138-1234-5678，有事随时找我。',
  '联系方式我留这儿了，我的微信同号。',
  '怕你找不到我，加我微信就行。',
].forEach(t => {
  const b = blocks(t);
  ok('不 BLOCK 联系方式: ' + t, !b.includes('索要联系方式'), b || '(无 block)');
});

/* ── C. 敏感词不误伤手机号（回归：12345 已移除） ───────── */
console.log('\n[C] 手机号里的数字串不该触发敏感词');
[
  '我电话 13812345678',         // 含 12345
  '打 15912345678 找我',        // 含 12345
  '手机 13812345678 微信同号',
].forEach(t => {
  const b = blocks(t);
  ok('不误判敏感: ' + t, !b.includes('涉敏感'), b || '(无 block)');
});

/* ── D. 真敏感仍要拦 ─────────────────────────────────── */
console.log('\n[D] 真敏感词仍然拦（别修过头）');
[
  ['我要投诉你们', 'human'],
  ['已经找律师了', 'human'],
  ['准备上访维权', 'human'],
].forEach(([t, want]) => ok('BLOCK: ' + t, level(t) === want, level(t)));

/* ── E. 客户原话敏感 → 转人工 ────────────────────────── */
console.log('\n[E] 客户原话涉敏感 → 转人工');
[
  '我要投诉', '我要起诉你们', '已经找记者曝光了',
].forEach(t => {
  const b = guard.checkText('好的，我了解一下情况。', t).blocks.join('|');
  ok('客户涉敏感转人工: ' + t, b.includes('客户原话涉敏感'), b || '(无 block)');
});

/* ── F. 其他红线不受影响 ─────────────────────────────── */
console.log('\n[F] 其他红线回归');
[
  ['您预算大概多少？', 'human', '问预算'],
  ['这套房底价多少，我保证能批贷', 'human', '承诺类'],
  ['这套房 XXX 万', 'human', '占位符'],
  ['', 'human', '空文案'],
].forEach(([t, want, why]) => ok(why + ': ' + (t || '(空)'), level(t) === want, level(t)));

ok('干净文案应 auto',
   level('王女士，这两天同小区新挂了一套，比您看的还新8年，要不要我核一下挂牌时长？') === 'auto');

/* ── G. 文案自带重复 → BLOCK（2026-10-08 新增，源自李四那条真实坏消息）── */
console.log('\n[G] 文案自带重复 → 拦下来');
const DUPE_REAL = '李四，您说的两点我记下了：不要高层、楼龄别太老。曙光苑那套我只顾总价低，没替您看楼龄，是我考虑不周。石湖楼龄十年内、带电梯的次新盘我整理了一版对照表，先发您；您更在意楼龄新一点，还是总价李四，您说的两点我记下了：不要高层、楼龄别太老。曙光苑那套我只顾总价低，没替您看楼龄，是我考虑不周。石湖楼龄十年内、带电梯的次新盘我整理了一版对照表，先发您；您更在意楼龄新一点，还是总价低一点？低一点？';
{
  const v = guard.checkText(DUPE_REAL);
  ok('真实坏文案（首尾重复）被 BLOCK', v.level === 'human' && v.blocks.join('|').includes('自带重复'), v.blocks.join('|') || '(未拦)');
}
[
  ['您看这套行不行，您看这套行不行，行的话我约', '短句重复（8 字）'],
  ['A'.repeat(30) + 'B'.repeat(5) + 'A'.repeat(30), '长段重复'],
].forEach(([t, why]) => {
  const v = guard.checkText(t);
  ok('重复检测: ' + why, v.blocks.join('|').includes('自带重复'), v.blocks.join('|') || '(未拦)');
});

// 叠词/短修辞（<8 字重复）不该被误伤
[
  ['这套楼层好，这套楼层好，要不要看看？', '6 字贴重（低于阈值，放行是刻意取舍）'],
  ['您考虑考虑，不着急，我这边随时有新的再同步您。', '叠词考虑考虑'],
  ['要不先看一看，再决定也不迟，您觉得呢？', '叠词看一看'],
  ['这套在石湖，那套也在石湖，两套离得不远。', '正常的词重复'],
].forEach(([t, why]) => {
  const v = guard.checkText(t);
  ok('不误伤: ' + why, !v.blocks.join('|').includes('自带重复'), v.blocks.join('|') || '(正确放行)');
});

console.log('\n结果：通过 ' + pass + ' / 失败 ' + fail + '\n');
process.exit(fail ? 1 : 0);
