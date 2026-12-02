#!/usr/bin/env node
// customer_lib.js — 客户盘点的**纯函数**（不碰浏览器，可离线单测）
//
// 口径（固定，便于跨月对比 —— 换口径就没法比了，别随手改）：
//   需求：买二手 / 租赁 / 买新房 / 需求待细化
//   活跃：近7天 / 30天内 / 90天内 / 90天以上沉默 / 无活跃记录
//   带看：0次 / 1-2次 / 3次及以上
//   意向：三星（高意向）/ 二星 / 一星 / 暂不关注
// 优先级 P0–P4 的判定顺序见 priorityOf()，**先匹配先赢**。

'use strict';

const DAY = 86400000;

/** 需求口径：delegateType 1=买二手 2=租赁 3=买新房 20=需求待细化 */
function demandOf(c) {
  const d = Array.isArray(c && c.demand) ? c.demand : [];
  const types = new Set();
  for (const x of d) {
    const t = Number(x && x.delegateType);
    if (t === 1) types.add('买二手');
    else if (t === 2) types.add('租赁');
    else if (t === 3) types.add('买新房');
  }
  if (!types.size) return '需求待细化';
  return Array.from(types).join('+');
}

/** 活跃口径 */
function activityOf(c, now = new Date()) {
  const ts = Number(c && c.lastActiveDate);
  if (!ts || ts <= 0) return { label: '无活跃记录', days: null };
  const days = Math.floor((now.getTime() - ts) / DAY);
  if (days <= 7) return { label: '近7天', days };
  if (days <= 30) return { label: '30天内', days };
  if (days <= 90) return { label: '90天内', days };
  return { label: '90天以上沉默', days };
}

/** 带看口径 */
function showingOf(c) {
  const n = Number(c && c.showingCount) || 0;
  if (n <= 0) return { label: '0次', n };
  if (n <= 2) return { label: '1-2次', n };
  return { label: '3次及以上', n };
}

/** 意向口径：willing 3/2/1/0 */
function willingOf(c) {
  const w = Number(c && c.willing);
  if (w === 3) return { label: '三星（高意向）', stars: 3 };
  if (w === 2) return { label: '二星', stars: 2 };
  if (w === 1) return { label: '一星', stars: 1 };
  return { label: '暂不关注', stars: 0 };
}

/** 标签名数组（接口 label[] 里取 labelName；容错各种形状） */
function labelsOf(c) {
  const raw = (c && (c.label || c.labels)) || [];
  const out = [];
  for (const l of raw) {
    if (!l) continue;
    if (typeof l === 'string') out.push(l);
    else if (l.labelName) out.push(String(l.labelName));
    else if (l.name) out.push(String(l.name));
  }
  return out;
}

/** 行动标签（派生，不是接口自带的） */
function actionTags(c, dims) {
  const t = [];
  if (dims.activity.label === '近7天' || dims.activity.label === '30天内') t.push('活跃客户');
  if (dims.activity.label === '90天内') t.push('即将掉落');
  if (dims.willing.stars >= 2 && dims.demand !== '租赁') t.push('高潜购房');
  if (dims.showing.n >= 1) t.push('已带看过');
  if (dims.showing.n >= 3 && dims.willing.stars <= 1) t.push('带看不转化');
  if (dims.activity.label === '90天以上沉默' && dims.showing.n >= 1) t.push('有流失风险');
  return t;
}

/**
 * 优先级 P0–P4，**先匹配先赢**：
 *   P0 流失预警：有带看经历 且 90天以上沉默        → 曾经走到带看还掉了，最值得救
 *   P1 立即跟进：近7天活跃 且 三星意向
 *   P2 本周回访：30天内活跃（或近7天活跃且二星以上）
 *   P3 购房潜客：有明确需求 且 一星以上（还没热起来，但方向对）
 *   P4 长线培育：其余（含"暂不关注"）
 */
function priorityOf(c, dims) {
  const a = dims.activity.label, s = dims.willing.stars, n = dims.showing.n;
  if (n >= 1 && a === '90天以上沉默') return { code: 'P0', name: '流失预警' };
  if (a === '近7天' && s === 3) return { code: 'P1', name: '立即跟进' };
  if (a === '30天内' || (a === '近7天' && s >= 2)) return { code: 'P2', name: '本周回访' };
  if (dims.demand !== '需求待细化' && s >= 1) return { code: 'P3', name: '购房潜客' };
  return { code: 'P4', name: '长线培育' };
}

/** 一条客户记录 → 结构化盘点行 */
function classify(customer, now = new Date()) {
  const dims = {
    demand: demandOf(customer),
    activity: activityOf(customer, now),
    showing: showingOf(customer),
    willing: willingOf(customer),
  };
  return {
    id: customer && customer.id,
    name: (customer && customer.name) || '(未命名)',
    demand: dims.demand,
    activity: dims.activity.label,
    activityDays: dims.activity.days,
    showing: dims.showing.label,
    showingCount: dims.showing.n,
    willing: dims.willing.label,
    stars: dims.willing.stars,
    lastActiveDate: Number(customer && customer.lastActiveDate) || null,
    labels: labelsOf(customer),
    broker: (customer && (customer.broker || customer.brokerName)) || null,
    actionTags: actionTags(customer, dims),
    priority: priorityOf(customer, dims),
  };
}

/** 分布统计（给报告用） */
function tally(rows, key) {
  const m = {};
  for (const r of rows) {
    let v = r[key];
    if (v && typeof v === 'object') v = v.code ? `${v.code} ${v.name}` : String(v);
    m[v] = (m[v] || 0) + 1;
  }
  return m;
}

/** 排序：优先级 → 活跃新鲜度 → 意向星级 */
function sortRows(rows) {
  const pr = r => parseInt(String(r.priority.code).replace('P', ''), 10);
  return rows.slice().sort((a, b) => {
    if (pr(a) !== pr(b)) return pr(a) - pr(b);
    const da = a.activityDays == null ? 1e9 : a.activityDays;
    const db = b.activityDays == null ? 1e9 : b.activityDays;
    if (da !== db) return da - db;
    return b.stars - a.stars;
  });
}

/** 一页总览 Markdown */
function digest(rows, meta = {}) {
  const L = [];
  L.push('# 客户盘点 · ' + (meta.date || new Date().toISOString().slice(0, 10)));
  L.push('');
  L.push('> 口径由接口原值直接映射，**不做估算、不补全**；字段缺失写"无记录"。');
  L.push('> 分层与优先级是辅助判断，不是成交承诺。');
  L.push('');
  L.push(`总量：**${rows.length}** 位` + (meta.privateCount != null ? `（私客 ${meta.privateCount} / 公客 ${meta.publicCount}）` : ''));
  L.push('');
  const block = (title, obj) => {
    L.push(`## ${title}`);
    const keys = Object.keys(obj).sort((a, b) => obj[b] - obj[a]);
    for (const k of keys) L.push(`- ${k}：${obj[k]}`);
    L.push('');
  };
  block('需求分布', tally(rows, 'demand'));
  block('活跃分布', tally(rows, 'activity'));
  block('带看分布', tally(rows, 'showing'));
  block('意向分布', tally(rows, 'willing'));
  block('优先级分布', tally(rows, 'priority'));
  L.push('## 优先级清单');
  L.push('');
  L.push('| 优先级 | 客户 | 需求 | 活跃 | 带看 | 意向 | 行动标签 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of sortRows(rows)) {
    L.push(`| ${r.priority.code} ${r.priority.name} | ${r.name} | ${r.demand} | ${r.activity}${r.activityDays != null ? `（${r.activityDays}天）` : ''} | ${r.showing} | ${r.willing} | ${(r.actionTags || []).join('、') || '—'} |`);
  }
  L.push('');
  if (meta.notes && meta.notes.length) {
    L.push('## 备注');
    for (const n of meta.notes) L.push('- ' + n);
    L.push('');
  }
  return L.join('\n');
}

module.exports = {
  DAY, demandOf, activityOf, showingOf, willingOf, labelsOf,
  actionTags, priorityOf, classify, tally, sortRows, digest,
};
