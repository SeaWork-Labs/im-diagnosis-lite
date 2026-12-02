// conv_read.js — 读「单个客户」的完整会话（可复用模块，不单独当命令用）
//
// 位置说明：这是**库**，CLI 入口有两处：
//   · vendor/linkim/linkim.sh conv "<客户名>"        → scripts/read_conv.js（单客户）
//   · vendor/linkim/linkim.sh batch --dump           → scripts/reengage_scan.js（批量，逐个复用本库）
//
// 为什么要收进技能本体：2026-09-20 那次「李四」诊断，读取脚本是临时写在
// ~/.workbuddy/im-diagnosis/read_conv3.js / read_conv4.js 的 —— 技能包外的文件，
// 换台电脑、发给同事就没了，下次还得重写一遍。这是流程"长"的头号来源。
//
// 三件容易踩的事（都已在代码里处理）：
//   ① 搜索框会保留上一次的关键词 → 输入前必须清空，否则「李四」变「李四李四」，
//      搜不到人 → 回退列表匹配 → 打开一个空会话。
//   ② 气泡方向只能按「消息容器中线」判：中心在中线右侧 = 我方。
//   ③ 「已读」标记挂在**我方气泡下方**，必须归属给"上方最近的那条我方气泡"，
//      归属错了就会把「已读不回」误判成「没送达」——两者归因完全不同。
'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const sleep = cdp.sleep;

// 气泡 hover 时冒出来的操作项，不参与正文
const SKIP = new Set(['引用', '复制', '撤回', '删除', '转发', '编辑', '重新编辑', '多选', '翻译']);

// ---------------- 页面侧 JS ----------------

const JS_SEARCH_BOX = `(() => {
  const ins = Array.from(document.querySelectorAll('input'));
  const el = ins.find(i => /搜索/.test(i.placeholder || '')) || ins.find(i => i.type === 'text' || !i.type);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 40 || r.height < 10) return null;
  return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), ph: el.placeholder || '' });
})()`;

const JS_SEARCH_VALUE = `(() => {
  const ins = Array.from(document.querySelectorAll('input'));
  const el = ins.find(i => /搜索/.test(i.placeholder || '')) || ins.find(i => i.type === 'text' || !i.type);
  return el ? String(el.value || '') : '';
})()`;

// 精确匹配「名字整行等于客户名」的那一行。优先限定在左侧会话列表内，避免误点搜索联想里的同名部门/公司。
function jsFindRow(name) {
  return `(() => {
  const NAME = ${JSON.stringify(name)};
  const inList = (e) => {
    const c = document.querySelector('.im-conv-list');
    if (!c) return true;
    return c.contains(e);
  };
  const all = Array.from(document.querySelectorAll('div,span,p,a,li'));
  const cands = [];
  for (const e of all) {
    if ((e.innerText || '').trim() !== NAME) continue;
    const r = e.getBoundingClientRect();
    if (r.width < 20 || r.height < 12) continue;
    if (r.width > 520 || r.height > 64) continue;      // 排除整块容器
    if (e.querySelector('div,li')) continue;           // 只认叶子，避免点到外层
    cands.push({ e: e, y: r.y, x: r.x + r.width / 2, cy: r.y + r.height / 2, inList: inList(e) });
  }
  if (!cands.length) return null;
  const pool = cands.filter(function (c) { return c.inList; });
  const pick = (pool.length ? pool : cands).sort(function (a, b) { return a.y - b.y; })[0];
  if (!pick) return null;
  const r = pick.e.getBoundingClientRect();
  if (r.y < -40 || r.y > 1200) return null;
  return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), inList: pick.inList });
})()`;
}

const JS_TITLE = `(() => {
  const el = document.querySelector('.chat-head-left .nameTxt');
  return el ? (el.innerText || '').trim() : '';
})()`;

const JS_SCROLL_TOP = `(() => {
  const c = document.querySelector('.msg-list-container');
  if (!c) return -1;
  c.scrollTop = 0;
  return (c.innerText || '').length;
})()`;

const JS_SCROLL_BOTTOM = `(() => {
  const c = document.querySelector('.msg-list-container');
  if (!c) return -1;
  c.scrollTop = c.scrollHeight;
  return (c.innerText || '').length;
})()`;

// 取气泡：只收叶子节点；时间戳单独抽出来（HH:MM:SS）；按中线判方向
const JS_BUBBLES = `(() => {
  const root = document.querySelector('.msg-list-container');
  if (!root) return JSON.stringify({ error: 'no-msg-list' });
  const rootRect = root.getBoundingClientRect();
  const all = Array.from(root.querySelectorAll('*'));
  const stamps = [], leaves = [];
  all.forEach(e => {
    if (e.children.length !== 0) return;
    const t = (e.innerText || '').trim();
    if (!t) return;
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    if (/^\\d{1,2}:\\d{2}(:\\d{2})?$/.test(t)) { stamps.push({ t: t, top: Math.round(r.top) }); return; }
    if (t.length > 1200) return;
    leaves.push({ t: t, top: Math.round(r.top), cx: r.left + r.width / 2 });
  });
  return JSON.stringify({
    midX: rootRect.left + rootRect.width / 2,
    scrollH: root.scrollHeight, clientH: root.clientHeight,
    stamps: stamps.sort((a, b) => a.top - b.top),
    leaves: leaves.sort((a, b) => a.top - b.top || a.cx - b.cx),
  });
})()`;

// ---------------- 流程函数 ----------------

/** 清空顶部搜索框（Link 会保留上一次查询词，不清就拼出「李四李四」） */
async function clearSearchBox(page) {
  const before = String(await page.evaluate(JS_SEARCH_VALUE).catch(() => '') || '');
  if (!before) return '';
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Delete').catch(() => {});
  await sleep(250);
  let after = String(await page.evaluate(JS_SEARCH_VALUE).catch(() => '') || '');
  if (after) {
    // React 受控组件兜底：走原生 value setter + input 事件
    await page.evaluate(() => {
      const ins = Array.from(document.querySelectorAll('input'));
      const el = ins.find(i => /搜索/.test(i.placeholder || '')) || ins.find(i => i.type === 'text' || !i.type);
      if (!el) return;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }).catch(() => {});
    await sleep(250);
    after = String(await page.evaluate(JS_SEARCH_VALUE).catch(() => '') || '');
  }
  return before;
}

/**
 * 把顶部搜索框清空并收起联想。
 * ⚠️ 为什么必须有这个：搜索框里的词会**过滤左侧会话列表**。读完某个客户后若不清理，
 * 下一次「批量盘点」扫到的就不是全部会话，而是被那个词过滤后的结果 —— 候选池直接失真。
 * （2026-09-20 实测踩到：读完「李四」后盘点，只扫到 3 个会话，另两个还是因为
 *   正文里含「李四庭云」才被匹配上的。）
 */
async function resetSearchBox(page) {
  const raw = await page.evaluate(JS_SEARCH_BOX).catch(() => null);
  if (!raw) return '';
  const box = JSON.parse(raw);
  await page.mouse.click(box.x, box.y).catch(() => {});
  await sleep(300);
  const before = await clearSearchBox(page);
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(500);
  return before;
}

/**
 * 搜索并打开某个客户的会话。
 * @returns {Promise<{ok:boolean, title?:string, reason?:string, cleared?:string}>}
 */
async function openConversation(page, name, { clickDelay = 5000 } = {}) {
  const raw = await page.evaluate(JS_SEARCH_BOX).catch(() => null);
  if (!raw) return { ok: false, reason: 'no_search_box' };
  const box = JSON.parse(raw);

  await page.mouse.click(box.x, box.y);
  await sleep(400);
  const cleared = await clearSearchBox(page);

  await page.keyboard.type(String(name), { delay: 110 });
  await sleep(4000);

  const rowRaw = await page.evaluate(jsFindRow(name)).catch(() => null);
  if (!rowRaw) return { ok: false, reason: 'row_not_found', cleared };
  const pos = JSON.parse(rowRaw);

  // 实测：虚拟列表里 el.click() 无效，必须真实坐标点击
  await page.mouse.click(pos.x, pos.y);
  await sleep(clickDelay);

  const title = String(await page.evaluate(JS_TITLE).catch(() => '') || '');
  return { ok: true, title, cleared };
}

/** 上翻加载历史，直到文本长度不再增长（虚拟列表按需渲染） */
async function loadHistory(page, { maxRounds = 40, pause = 1200, stableRounds = 3 } = {}) {
  let last = -1, same = 0, rounds = 0;
  for (let i = 0; i < maxRounds; i++) {
    const len = await page.evaluate(JS_SCROLL_TOP).catch(() => -1);
    if (len < 0) break;
    if (len === last) { same++; if (same >= stableRounds) break; } else same = 0;
    last = len;
    rounds = i + 1;
    await sleep(pause);
  }
  return { rounds, textLen: last };
}

/** 读当前会话的气泡（含方向与已读归属） */
async function readBubbles(page) {
  const raw = await page.evaluate(JS_BUBBLES).catch(() => null);
  if (!raw) return { error: 'evaluate_failed' };
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { error: 'parse_failed' }; }
  if (data.error) return data;

  const bubbles = [], readMarks = [];
  for (const l of data.leaves) {
    if (/^已读$/.test(l.t)) { readMarks.push(l); continue; }
    if (SKIP.has(l.t)) continue;
    const side = l.cx > data.midX ? 'ME' : 'CLIENT';
    const prev = bubbles[bubbles.length - 1];
    // 同一条消息被拆成多行 → 合并
    if (prev && prev.side === side && Math.abs(prev.top - l.top) < 22) {
      // ⚠️ 去重纪律（2026-10-08 修）：DOM 里父容器与子叶子会产出**同一段文本**，
      //    长消息还可能产出"大段 + 它的前缀/后缀"这种**近似重复**。
      //    只判 includes 一个方向会漏，必须双向判 + 命中就取更长的那份，别拼接。
      const a = prev.text.trim(), b = l.t.trim();
      if (a === b) { continue; }
      if (a.includes(b)) { continue; }                        // 新的更短或是子串 → 丢新的
      if (b.includes(a)) { prev.text = b; continue; }         // 旧的是新的子串 → 用新的替换
      // 近似重复兜底：去掉空白后一方包含另一方，或公共前缀占比过高 → 取长的那份
      const na = a.replace(/\s/g, ''), nb = b.replace(/\s/g, '');
      if (na.includes(nb) || nb.includes(na)) {
        prev.text = na.length >= nb.length ? a : b;
        continue;
      }
      const k = Math.min(na.length, nb.length);
      let same = 0;
      while (same < k && na[same] === nb[same]) same++;
      if (same / k >= 0.85) { prev.text = na.length >= nb.length ? a : b; continue; }
      prev.text += '\n' + l.t;
      continue;
    }
    bubbles.push({ side, top: l.top, text: l.t, read: false });
  }
  // 「已读」在我的气泡下方 → 归属到「上方最近的我方气泡」
  for (const m of readMarks) {
    let best = null;
    for (const b of bubbles) {
      if (b.side !== 'ME') continue;
      if (b.top <= m.top + 4) { if (!best || b.top > best.top) best = b; }
    }
    if (best) best.read = true;
  }
  const title = String(await page.evaluate(JS_TITLE).catch(() => '') || '');
  return { title, midX: data.midX, bubbles, readMarks, stamps: data.stamps };
}

/** 从气泡序列里提炼诊断要用的关键信号 */
function summarize(conv) {
  const bub = (conv.bubbles || []).filter(b => b.text);
  const me = bub.filter(b => b.side === 'ME');
  const cust = bub.filter(b => b.side === 'CLIENT');
  const lastBubble = bub[bub.length - 1] || null;
  const lastCust = cust[cust.length - 1] || null;
  const idxLastCust = lastCust ? bub.lastIndexOf(lastCust) : -1;
  const meAfterCust = idxLastCust >= 0 ? bub.slice(idxLastCust + 1).filter(b => b.side === 'ME') : [];
  return {
    bubbleCount: bub.length,
    meCount: me.length,
    customerCount: cust.length,
    lastFromMe: lastBubble ? lastBubble.side === 'ME' : null,
    myLastMsg: me.length ? me[me.length - 1].text : null,
    lastCustomerMsg: lastCust ? lastCust.text : null,
    // 客户说完之后我方又发过 → 上次复聊没打动他，这次必须换打法
    pingedAfterCustomerSilence: meAfterCust.length > 0,
    // 我方最后一条已读、且客户之后再没说话 = 典型的「已读不回」
    readButNotReplied: (() => {
      if (idxLastCust < 0) return false;
      const after = bub.slice(idxLastCust + 1).filter(b => b.side === 'ME');
      return after.length > 0 && after[after.length - 1].read === true;
    })(),
    tail: bub.slice(-8).map(b => (b.side === 'ME' ? '我：' : '客：') + b.text.replace(/\n/g, ' ')),
    stamps: (conv.stamps || []).map(s => s.t),
  };
}

/** 落盘：conv_<名>.txt（给人/AI 读）+ conv_<名>.json（给脚本读） */
function writeConvFiles(name, conv, dir) {
  const safe = String(name).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);
  const sum = summarize(conv);
  const txt = [
    `# 会话：${name}`,
    `读取时间：${new Date().toLocaleString('zh-CN')}`,
    `气泡 ${sum.bubbleCount} 条（我方 ${sum.meCount} / 客户 ${sum.customerCount}）`,
    `最后发言：${sum.lastFromMe === null ? '未知' : (sum.lastFromMe ? '我方' : '客户')}` +
      `${sum.readButNotReplied ? '　⚠️ 我方最后一条已读、客户未回（已读不回）' : ''}` +
      `${sum.pingedAfterCustomerSilence ? '　⚠️ 客户沉默后我方已复聊过（换打法）' : ''}`,
    `客户最后一句：${sum.lastCustomerMsg || '(没读到)'}`,
    '',
    '--- 对话全文（我方 = 右/已读标记挂在下方） ---',
    '',
    conv.bubbles.filter(b => b.text).map(b =>
      `[${b.side === 'ME' ? '我方' : '客户'}]${b.side === 'ME' ? (b.read ? '（已读）' : '（未读）') : ''} ${b.text}`
    ).join('\n\n'),
    '',
  ].join('\n');
  const p1 = path.join(dir, `conv_${safe}.txt`);
  const p2 = path.join(dir, `conv_${safe}.json`);
  fs.writeFileSync(p1, txt, 'utf-8');
  fs.writeFileSync(p2, JSON.stringify({ name, ...sum, midX: conv.midX, bubbles: conv.bubbles }, null, 2), 'utf-8');
  return { txtPath: p1, jsonPath: p2, summary: sum };
}

/** 一步到位：打开 → 加载历史 → 读 → 落盘（供 read_conv.js 与 reengage_scan.js --dump 复用） */
async function fetchConversation(page, name, { loadRounds = 40, clickDelay = 5000 } = {}) {
  const opened = await openConversation(page, name, { clickDelay });
  if (!opened.ok) return { ok: false, reason: opened.reason, opened };
  if (opened.title && opened.title !== name) {
    return { ok: false, reason: 'title_mismatch', openedTitle: opened.title, opened };
  }
  const hist = await loadHistory(page, { maxRounds: loadRounds });
  const conv = await readBubbles(page);
  if (conv.error) return { ok: false, reason: conv.error, opened };
  await page.evaluate(JS_SCROLL_BOTTOM).catch(() => {});
  await sleep(1200);
  return { ok: true, conv, opened, hist, summary: summarize(conv) };
}

module.exports = {
  SKIP,
  clearSearchBox,
  resetSearchBox,
  openConversation,
  loadHistory,
  readBubbles,
  summarize,
  writeConvFiles,
  fetchConversation,
};
