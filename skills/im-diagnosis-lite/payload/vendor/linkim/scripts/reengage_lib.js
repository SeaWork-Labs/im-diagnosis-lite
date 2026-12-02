// reengage_lib.js — 批量复聊「盘点」用的纯函数（不碰浏览器，可单测）
//
// 拆出来的原因：时间文本 → 沉默天数 这一步最容易出错，而它一旦错了，
// 后面就会给"刚聊过"的客户重复打扰，或者漏掉真正沉默的人。
// 所以这部分必须能脱离浏览器单独测（scripts/test_reengage_lib.js）。

'use strict';

// 会话列表里"纯时间"整行（Link/A+ 列表的时间列）
const TIME_ONLY = /^(刚刚|刚才|\d+\s*(?:分钟|小时|天)前|昨天(?:\s*\d{1,2}:\d{2})?|前天(?:\s*\d{1,2}:\d{2})?|(?:星期|周)[一二三四五六日天](?:\s*\d{1,2}:\d{2})?|\d{1,2}:\d{2}|\d{4}[年\-/.]\d{1,2}[月\-/.]\d{1,2}日?|\d{1,2}月\d{1,2}日|\d{1,2}[-/.]\d{1,2})$/;

// 附着在预览文本末尾的时间
const TIME_TAIL = /(刚刚|刚才|\d+\s*(?:分钟|小时|天)前|昨天(?:\s*\d{1,2}:\d{2})?|前天(?:\s*\d{1,2}:\d{2})?|(?:星期|周)[一二三四五六日天](?:\s*\d{1,2}:\d{2})?|\d{1,2}:\d{2}|\d{4}[年\-/.]\d{1,2}[月\-/.]\d{1,2}日?|\d{1,2}月\d{1,2}日)$/;

const NOISE = /^(已读|未读|撤回|草稿|\[草稿\]|📣|📢)$/;

/** 两个日期相差的整天数 */
function dayDiff(d, now) {
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const b = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.round((b - a) / 86400000));
}

/**
 * 把列表里的时间文本折算成"距今几天"。
 * @returns {{days:number, approx:boolean}|null}  approx=true 表示只能给个估计（星期X / 时间不足）
 */
function timeToDays(t, now) {
  const s = String(t == null ? '' : t).trim();
  if (!s) return null;
  let m;

  if (/^(刚刚|刚才)$/.test(s)) return { days: 0, approx: true };
  if (/^\d+\s*(?:分钟|秒)前/.test(s)) return { days: 0, approx: true };
  if (/^\d+\s*小时前/.test(s)) return { days: 0, approx: true };
  if ((m = s.match(/^(\d+)\s*天前/))) return { days: +m[1], approx: false };
  if (/^昨天/.test(s)) return { days: 1, approx: false };
  if (/^前天/.test(s)) return { days: 2, approx: false };
  // 「星期三」只知道在一周内，取个中位，标 approx
  if (/^(?:星期|周)[一二三四五六日天]/.test(s)) return { days: 3, approx: true };
  // 只有时分 = 今天
  if (/^\d{1,2}:\d{2}$/.test(s)) return { days: 0, approx: true };

  // 带年份
  if ((m = s.match(/^(\d{4})[年\-/.](\d{1,2})[月\-/.](\d{1,2})/))) {
    return { days: dayDiff(new Date(+m[1], +m[2] - 1, +m[3]), now), approx: false };
  }
  // 月日（不带年）：未来日期视为去年
  if ((m = s.match(/^(\d{1,2})月(\d{1,2})日/))) {
    let d = new Date(now.getFullYear(), +m[1] - 1, +m[2]);
    if (d.getTime() > now.getTime() + 86400000) d = new Date(now.getFullYear() - 1, +m[1] - 1, +m[2]);
    return { days: dayDiff(d, now), approx: false };
  }
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})$/))) {
    let d = new Date(now.getFullYear(), +m[1] - 1, +m[2]);
    if (d.getTime() > now.getTime() + 86400000) d = new Date(now.getFullYear() - 1, +m[1] - 1, +m[2]);
    return { days: dayDiff(d, now), approx: false };
  }
  return null;
}

/**
 * 解析一行会话。输入是该行元素的 innerText 按行拆开的数组，例如：
 *   ['王女士', '您好，这套房子…', '9月15日']
 *   ['李先生', '好的，我考虑一下 14:32']
 * @returns {{name,preview,timeText,fromMeHint}|null}
 */
function parseConvRow(lines) {
  const ls = (lines || []).map(s => String(s == null ? '' : s).trim()).filter(Boolean).filter(l => !NOISE.test(l));
  if (!ls.length) return null;
  const name = ls[0];
  if (!name || name.length > 30) return null;

  const rest = ls.slice(1);
  let timeText = '';

  // ① 优先找"整行就是时间"的那一行（从后往前）
  for (let i = rest.length - 1; i >= 0; i--) {
    if (TIME_ONLY.test(rest[i])) { timeText = rest[i]; rest.splice(i, 1); break; }
  }
  // ② 没有 → 从最后一行里剥出尾部时间
  let preview = rest.join(' ');
  if (!timeText) {
    const m = preview.match(TIME_TAIL);
    if (m) { timeText = m[1]; preview = preview.slice(0, preview.length - m[0].length).trim(); }
  } else {
    preview = rest.join(' ');
  }

  const fromMeHint = /^我\s*[:：]/.test(preview);
  return {
    name: String(name).replace(/^我\s*[:：]/, '').trim(),
    preview: preview.replace(/^我\s*[:：]\s*/, '').trim(),
    timeText,
    fromMeHint,
  };
}

/** 是否是被明确排除的会话（系统号/同事/平台推送） */
function isExcluded(name, patterns) {
  const n = String(name || '');
  return (patterns || []).some(p => p && n.includes(p));
}

/**
 * 综合成候选条目。
 * @param opts.days         沉默阈值（最后一条距今 ≥ days 天算沉默）
 * @param opts.within       时间窗：只保留「最后互动在 within 天内」的客户（月度批量体检用）
 * @param opts.includeRecent true = 不做沉默过滤，全部纳入（--all）
 */
function classify(row, opts) {
  const { days = 7, now = new Date(), exclude = [], includeRecent = false } = opts || {};
  const within = (opts && opts.within != null) ? opts.within : null;
  const td = timeToDays(row.timeText, now);
  const age = td ? td.days : null;
  const silent = age == null ? false : age >= days;
  const excluded = isExcluded(row.name, exclude);
  const inWindow = within == null ? null : (age != null && age <= within);
  return {
    name: row.name,
    preview: row.preview,
    timeText: row.timeText,
    days: age,
    daysApprox: td ? td.approx : false,
    fromMeHint: !!row.fromMeHint,
    excluded,
    silent,
    inWindow,
    // 时间读不出来的（age == null）在 --within 模式下不入选 —— 不猜，宁可漏
    picked: within != null ? (!excluded && inWindow === true) : (!excluded && (includeRecent || silent)),
  };
}

module.exports = { TIME_ONLY, TIME_TAIL, dayDiff, timeToDays, parseConvRow, isExcluded, classify };
