#!/usr/bin/env node
// reengage_scan.js — 批量复聊沉默客户：① 盘点候选 ② 逐个核实（两步都只读，零风险）
//
// 定位：这是「批量复聊」的**前半段**，只负责把"谁该复聊、为什么、上次聊到哪"搞清楚。
//       拟稿由专家（人/AI）做，发送走 send_batch.js —— 全流程只有一条发送通道，
//       护栏只有一份，不会出现"盘点脚本自己偷偷发"这种事。
//
// 用法：
//   node scripts/reengage_scan.js                    # ① 盘点：扫会话列表 → 候选清单（只读）
//   node scripts/reengage_scan.js --days 14          # 沉默阈值改成 14 天（默认 7 天）
//   node scripts/reengage_scan.js --all              # 不限沉默天数，全部列出来（看整体盘面用）
//   node scripts/reengage_scan.js --within 30        # ★ 只要「最近 30 天内还有互动」的客户（月度体检用）
//   node scripts/reengage_scan.js --verify           # ② 对候选逐个打开会话核实（只读，较慢）
//   node scripts/reengage_scan.js --verify --dump     # ★ 核实 + 把每个客户的完整对话落盘（批量诊断用）
//   node scripts/reengage_scan.js --within 30 --dump --limit 30   # 一条命令跑完「一个月批量」
//   node scripts/reengage_scan.js --json             # 只输出 JSON（给上层脚本用）
//
// 产出（都在 $IMKE_OUT 下）：
//   silent_candidates.json   ① 的候选清单（会话名 / 最后预览 / 时间文本 / 沉默天数）
//   silent_verified.json     ② 的核实结果（真实最后发言方向 / 客户最后一条原话 / 给我方拟稿用）
//   reengage_replies.json    待填模板（{to, expectLast, text:""}），专家把 text 填上即可直接发
//   conv_<名>.txt / .json    （--dump 时）每位客户的完整对话，供逐个做四力诊断
//   batch_digest.md          （--dump 时）一页总览表：谁沉默多久 / 最后谁发的 / 客户最后原话 / 断点提示
//
// 退出码：0=成功  2=异常  3=登录态失效（等登录超时）  4=没扫到任何可用会话

'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const lib = require('./reengage_lib');
const cr = require('./conv_read');

const { DIR } = cfg;
const R = cfg.REENGAGE;
const sleep = cdp.sleep;
fs.mkdirSync(DIR, { recursive: true });

// ---------------- 参数 ----------------
function parseArgs(argv) {
  const a = {
    days: R.SILENT_DAYS, all: false, verify: false, limit: null, json: false,
    top: R.BATCH_LIMIT, within: null, dump: false, includePinged: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--days') a.days = parseInt(argv[++i], 10);
    else if (k === '--all') a.all = true;
    else if (k === '--verify') a.verify = true;
    else if (k === '--limit') a.limit = parseInt(argv[++i], 10);
    else if (k === '--top') a.top = parseInt(argv[++i], 10);
    else if (k === '--json') a.json = true;
    else if (k === '--within') a.within = parseInt(argv[++i], 10);
    else if (k === '--dump') a.dump = true;
    else if (k === '--include-pinged') a.includePinged = true;
  }
  // --dump 要先把对话读出来，所以必然要核实；--within 天然只看近期，也不需要 --all
  if (a.dump) a.verify = true;
  return a;
}
const args = parseArgs(process.argv);
const say = m => { if (!args.json) console.log(m); };

// ---------------- 注入的页面 JS ----------------
const JS_LIST_ROWS = `(() => {
  const NAV = ['全部消息','客户','同事','通知','重要','设置','搜索','未录客','已录客','业主','消息','通讯录','全部','我的','群聊'];
  const c = document.querySelector('.im-conv-list');
  let bx = null;
  if (c) { const r = c.getBoundingClientRect(); if (r.width > 120 && r.height > 120) bx = { x: r.x, y: r.y, w: r.width, h: r.height }; }
  if (!bx) { bx = { x: 0, y: 0, w: Math.max(300, Math.round(innerWidth * 0.42)), h: innerHeight }; }
  const all = [];
  for (const e of document.querySelectorAll('div,li')) {
    const r = e.getBoundingClientRect();
    if (r.width < 110 || r.width > 480) continue;
    if (r.height < 38 || r.height > 132) continue;
    const cx = r.x + r.width / 2;
    if (cx < bx.x || cx > bx.x + bx.w) continue;
    if (r.y + r.height < bx.y - 6 || r.y > bx.y + bx.h + 6) continue;
    if (e.querySelector('[contenteditable]')) continue;
    const t = (e.innerText || '').trim();
    if (!t || t.length > 240) continue;
    const first = t.split('\\n')[0].trim();
    if (!first || first.length > 30) continue;
    if (NAV.indexOf(first) >= 0) continue;
    if (all.some(function (o) { return o.el.contains(e); })) continue;
    all.push({ el: e, t: t });
  }
  const out = [], seen = {};
  for (const o of all) {
    const lines = o.t.split('\\n').map(function (s) { return s.trim(); }).filter(Boolean);
    const name = lines[0];
    if (!name || seen[name]) continue;
    seen[name] = 1;
    out.push({ name: name, lines: lines.slice(0, 8) });
  }
  return JSON.stringify(out);
})()`;

function jsLocateRow(name) {
  return `(() => {
  const NAME = ${JSON.stringify(name)};
  const c = document.querySelector('.im-conv-list');
  let bx = null;
  if (c) { const r = c.getBoundingClientRect(); if (r.width > 120) bx = { x: r.x, w: r.width }; }
  if (!bx) bx = { x: 0, w: Math.max(300, Math.round(innerWidth * 0.42)) };
  let best = null;
  for (const e of document.querySelectorAll('div,li')) {
    const r = e.getBoundingClientRect();
    if (r.width < 110 || r.width > 480 || r.height < 38 || r.height > 132) continue;
    const cx = r.x + r.width / 2;
    if (cx < bx.x || cx > bx.x + bx.w) continue;
    if (e.querySelector('[contenteditable]')) continue;
    const t = (e.innerText || '').trim();
    if (t.split('\\n')[0].trim() !== NAME) continue;
    if (best && best.contains(e)) continue;
    best = e;
  }
  if (!best) return null;
  best.scrollIntoView({ block: 'center' });
  const r2 = best.getBoundingClientRect();
  return JSON.stringify({ x: Math.round(r2.x + r2.width / 2), y: Math.round(r2.y + r2.height / 2), h: Math.round(r2.height) });
})()`;
}

const JS_TITLE = `(() => {
  const el = document.querySelector('.chat-head-left .nameTxt');
  return el ? (el.innerText || '').trim() : '';
})()`;

const JS_SCROLL_MSG_BOTTOM = `(() => {
  const c = document.querySelector('.msg-list-container');
  if (!c) return 'no-msg-list';
  c.scrollTop = c.scrollHeight;
  return 'ok';
})()`;

// 读会话：气泡按"容器中线"判方向（本技能 SKILL.md 里记的实测口径）
const JS_READ_CONV = `(() => {
  const box = document.querySelector('.msg-list-container');
  if (!box) return JSON.stringify({ error: 'no-msg-list' });
  const br = box.getBoundingClientRect();
  const mid = br.x + br.width / 2;
  const head = document.querySelector('.chat-head-left .nameTxt');
  const title = head ? (head.innerText || '').trim() : '';
  const cands = [];
  for (const e of box.querySelectorAll('div')) {
    const r = e.getBoundingClientRect();
    if (r.width < 24 || r.width > br.width * 0.94) continue;
    if (r.height < 14 || r.height > 260) continue;
    const t = (e.innerText || '').trim();
    if (!t || t.length > 400) continue;
    const kids = [].slice.call(e.querySelectorAll('div')).filter(function (k) { return (k.innerText || '').trim() === t; });
    if (kids.length) continue;               // 只取最内层，避免整块重复计数
    cands.push({ t: t, cx: r.x + r.width / 2, y: r.y });
  }
  cands.sort(function (a, b) { return a.y - b.y; });
  const bubbles = cands.map(function (c) { return { side: c.cx >= mid ? 'me' : 'cust', text: c.t }; });
  return JSON.stringify({ title: title, bubbles: bubbles, tail: (box.innerText || '').trim().slice(-800) });
})()`;

// ---------------- 页面辅助 ----------------
async function readRows(page) {
  const raw = await page.evaluate(JS_LIST_ROWS).catch(() => null);
  if (!raw) return [];
  try { return JSON.parse(raw) || []; } catch (e) { return []; }
}

async function locateAndClick(page, name) {
  const loc = await page.evaluate(jsLocateRow(name)).catch(() => null);
  if (!loc) return null;
  let p;
  try { p = JSON.parse(loc); } catch (e) { return null; }
  if (!p || !(p.y >= 0 && p.y <= 1100) || p.h < 30) return null;
  // 实测：el.click() 对这套虚拟列表无效，必须真实坐标点击
  await page.mouse.click(p.x, p.y, { clickCount: 1 });
  return p;
}

// ---------------- ① 盘点 ----------------
async function doScan(page) {
  say('— 正在把会话列表滚到底（虚拟列表，要滚才渲染）…');
  await cdp.growConvList(page, {
    rounds: R.SCROLL_ROUNDS,
    onRound: (i, len) => { if (!args.json && (i % 3 === 0)) say(`   第 ${i + 1} 轮，列表文本 ${len} 字`); }
  });
  // 滚回顶部，避免后面 verify 时找不到前面的会话
  await page.evaluate(() => {
    const c = document.querySelector('.im-conv-list');
    if (c) c.scrollTop = 0; else window.scrollTo(0, 0);
  }).catch(() => {});
  await sleep(1200);

  const rows = await readRows(page);
  const now = new Date();
  const items = [];
  for (const r of rows) {
    const parsed = lib.parseConvRow(r.lines);
    if (!parsed) continue;
    items.push(lib.classify(parsed, {
      days: args.days, now, exclude: R.EXCLUDE, includeRecent: !!args.all, within: args.within,
    }));
  }
  // 沉默越久排越前（没时间的排最后）
  items.sort((a, b) => (b.days == null ? -1 : b.days) - (a.days == null ? -1 : a.days));

  const picked = items.filter(x => x.picked).slice(0, args.top);
  const result = {
    scannedAt: now.toISOString(),
    silentDays: args.days,
    withinDays: args.within,
    includeRecent: !!args.all,
    scannedTotal: items.length,
    candidateCount: picked.length,
    excludedCount: items.filter(x => x.excluded).length,
    candidates: picked,
    allRows: items,
  };
  fs.writeFileSync(R.CANDIDATES, JSON.stringify(result, null, 2), 'utf-8');

  if (!args.json) {
    say('');
    if (args.within != null) {
      say(`✓ 扫到 ${items.length} 个会话，其中「最后互动在 ${args.within} 天内」的客户 ${picked.length} 位（已排除系统号/平台推送 ${result.excludedCount} 个）`);
    } else {
      say(`✓ 扫到 ${items.length} 个会话，其中沉默 ≥${args.days} 天的候选 ${picked.length} 位（已排除系统号/平台推送 ${result.excludedCount} 个）`);
    }
    if (!picked.length) {
      say('  （没有符合条件的；想放宽看全盘就加 --all，或把阈值调小 --days 3）');
    } else {
      say('');
      say('  ' + '客户'.padEnd(14) + '沉默'.padEnd(8) + '最后一条（预览）');
      say('  ' + '-'.repeat(64));
      picked.forEach(c => {
        const d = c.days == null ? '?' : (c.days + '天' + (c.daysApprox ? '≈' : ''));
        const pv = (c.preview || '').slice(0, 34) + ((c.preview || '').length > 34 ? '…' : '');
        say('  ' + String(c.name).slice(0, 13).padEnd(14) + d.padEnd(8) + pv);
      });
    }
    say('');
    say(`  清单已写入：${R.CANDIDATES}`);
    say('  下一步：bash vendor/linkim/linkim.sh reengage --verify   （逐个打开会话，核实真实沉默方向）');
  }
  return result;
}

// ---------------- ② 核实 ----------------
async function doVerify(page, scanned) {
  const list = (scanned && scanned.candidates && scanned.candidates.length)
    ? scanned.candidates
    : (() => {
        try { const j = JSON.parse(fs.readFileSync(R.CANDIDATES, 'utf-8')); return j.candidates || []; }
        catch (e) { return []; }
      })();
  if (!list.length) {
    cfg.log('✗ 没有候选可核实 —— 先跑一次盘点（不加 --verify）。');
    return null;
  }
  const limit = args.limit || R.VERIFY_LIMIT;
  const targets = list.slice(0, limit);

  say(`— 逐个打开 ${targets.length} 个会话核实（只读；每个约 6 秒）…`);
  const out = [];
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    say(`  [${i + 1}/${targets.length}] ${c.name} …`);
    const rec = { ...c, readAt: new Date().toISOString() };
    try {
      const p = await locateAndClick(page, c.name);
      if (!p) { rec.readError = 'locate_failed'; out.push(rec); say('      ✗ 在列表里没定位到，跳过'); continue; }
      await sleep(4500);

      const title = (await page.evaluate(JS_TITLE).catch(() => '')) || '';
      if (title && title !== c.name) {
        rec.readError = 'title_mismatch';
        rec.openedTitle = title;
        out.push(rec);
        say(`      ✗ 打开的是「${title}」，与目标不符 —— 跳过（宁可漏，不错）`);
        continue;
      }

      // 上翻把历史加载进来（虚拟列表是按需渲染的，不翻就读不到早期对话）
      await cr.loadHistory(page, { maxRounds: args.dump ? 40 : 12, pause: 1100, stableRounds: 3 });
      const conv = await cr.readBubbles(page);
      if (conv.error) {
        rec.readError = conv.error;
        out.push(rec);
        say('      ✗ 读不到消息区');
        continue;
      }
      const sum = cr.summarize(conv);

      rec.openedTitle = conv.title || title;
      rec.bubbleCount = sum.bubbleCount;
      rec.lastFromMe = sum.lastFromMe;
      rec.myLastMsg = sum.myLastMsg;
      rec.lastCustomerMsg = sum.lastCustomerMsg;
      rec.pingedAfterCustomerSilence = sum.pingedAfterCustomerSilence;
      rec.readButNotReplied = sum.readButNotReplied;
      rec.stamps = sum.stamps;
      rec.recentTail = sum.tail.join(' | ');

      // --dump：把完整对话落盘，供逐个做四力诊断（conv_<名>.txt 直接读）
      if (args.dump) {
        const w = cr.writeConvFiles(c.name, conv, DIR);
        rec.convTxt = w.txtPath;
        rec.convJson = w.jsonPath;
        rec.bubbles = conv.bubbles;
      }

      out.push(rec);
      say(`      ✓ 最后发言=${rec.lastFromMe === null ? '未知' : (rec.lastFromMe ? '我方' : '客户')}` +
          `，客户最后一句：${(rec.lastCustomerMsg || '(没读到)').slice(0, 24)}` +
          (rec.readButNotReplied ? '  ⚠️ 已读不回' : '') +
          (rec.pingedAfterCustomerSilence ? '  ⚠️ 客户沉默后我方已发过' : ''));
    } catch (e) {
      rec.readError = 'exception: ' + (e.message || e);
      out.push(rec);
      say('      ✗ ' + (e.message || e));
    }
    await sleep(1200);
  }

  // 局面标记：我方在等客户 = 复聊对象；客户在等我方 = 这是「欠回复」，更该马上回
  for (const r of out) {
    if (r.readError) r.situation = 'unreadable';
    else if (r.lastFromMe === true) r.situation = 'we_await_customer';
    else if (r.lastFromMe === false) r.situation = 'we_owe_reply';
    else r.situation = 'unknown';
  }

  const verified = {
    verifiedAt: new Date().toISOString(),
    silentDays: (scanned && scanned.silentDays) || args.days,
    withinDays: (scanned && scanned.withinDays) || args.within || null,
    dumped: !!args.dump,
    count: out.length,
    items: out,
  };
  fs.writeFileSync(R.VERIFIED, JSON.stringify(verified, null, 2), 'utf-8');

  // 给专家用的待填模板：to + expectLast 已填好，text 留空
  //
  // ⚠️ 只收「真正沉默 ≥ days 天」的人。--within 30 的窗口里混着"今天刚聊过"的客户，
  //    直接塞进待复聊清单 = 马上就要重复打扰（2026-09-20 实测：刚给李四发完，
  //    列表里他显示"距今 0 天"，若不过滤就会被再发一次）。
  const quietEnough = x => !x.readError && x.lastCustomerMsg && x.days != null && x.days >= args.days;
  const heldBackCount = out.filter(x => !x.readError && x.lastCustomerMsg && !quietEnough(x)).length;
  // 第二道：**客户沉默之后我方已经发过一次**的，默认不进待发清单 ——
  //   他一个字没回，我们再发一条就是"连发两条"，是骚扰（用户明确要求不能连发两遍）。
  //   他回了新话 → pingedAfterCustomerSilence 自然变 false，就自动放行了。
  const pingedHoldCount = out.filter(x => quietEnough(x) && x.pingedAfterCustomerSilence).length;
  const includeTpl = x => quietEnough(x) && (args.includePinged || !x.pingedAfterCustomerSilence);
  const tpl = out
    .filter(includeTpl)
    .map(x => ({
      to: x.name,
      expectLast: String(x.lastCustomerMsg).slice(0, 18),
      text: '',
      note: [
        x.days == null ? '沉默天数未知' : `距今${x.days}天`,
        x.readButNotReplied ? '已读不回' : '',
        x.pingedAfterCustomerSilence ? '已复聊过·换打法' : '',
        x.situation === 'we_owe_reply' ? '客户在等回复' : '',
      ].filter(Boolean).join(' · '),
    }));
  fs.writeFileSync(R.REPLIES, JSON.stringify(tpl, null, 2), 'utf-8');

  // --dump：写一页总览表，供批量诊断时先看盘面再逐个深入
  if (args.dump) {
    const dp = path.join(DIR, 'batch_digest.md');
    const rows = out.map(x => {
      const d = x.days == null ? '?' : `${x.days}天${x.daysApprox ? '≈' : ''}`;
      const who = x.lastFromMe === true ? '我方' : (x.lastFromMe === false ? '客户' : '?');
      const sig = [
        x.readButNotReplied ? '已读不回' : '',
        x.pingedAfterCustomerSilence ? '已复聊过' : '',
        x.situation === 'we_owe_reply' ? '欠回复' : '',
        x.readError ? '读取失败:' + x.readError : '',
      ].filter(Boolean).join(' / ') || '—';
      const last = (x.lastCustomerMsg || '(没读到)').replace(/\n/g, ' ').slice(0, 30);
      return `| ${x.name} | ${d} | ${who} | ${last} | ${sig} | ${x.bubbleCount || 0} |`;
    });
    const md = [
      `# 批量盘点总览${verified.withinDays ? `（最近 ${verified.withinDays} 天有互动的客户）` : `（沉默 ≥${verified.silentDays} 天）`}`,
      '',
      `扫描时间：${new Date().toLocaleString('zh-CN')}　共 ${out.length} 位`,
      '',
      `待复聊清单收「沉默 ≥${args.days} 天」的 ${out.filter(quietEnough).length} 位` +
        (heldBackCount ? `；${heldBackCount} 位最近刚聊过，已挡下（不重复打扰）` : '') +
        (pingedHoldCount ? `；${pingedHoldCount} 位"发过还没回"，也已挡下（不连发第二条，要发得加 --include-pinged）` : ''),
      '',
      '| 客户 | 距今 | 最后发言 | 客户最后一句 | 信号 | 气泡数 |',
      '|---|---|---|---|---|---|',
      ...rows,
      '',
      '> 逐个诊断请读对应 `conv_<客户名>.txt`（本目录下）。',
      '> 「欠回复」= 客户在等我方，优先回；「已读不回」= 我方在等客户，属复聊对象。',
      '',
    ].join('\n');
    fs.writeFileSync(dp, md, 'utf-8');
  }

  if (!args.json) {
    say('');
    say(`✓ 核实 ${out.length} 位：读到客户最后原话 ${out.filter(x => x.lastCustomerMsg).length} 位`);
    say(`   我方在等客户（复聊对象）${out.filter(x => x.situation === 'we_await_customer').length} 位 ｜ ` +
        `客户在等我方（欠回复，优先）${out.filter(x => x.situation === 'we_owe_reply').length} 位`);
    say(`   客户沉默后我方已发过 ${out.filter(x => x.pingedAfterCustomerSilence).length} 位（这批要换打法）｜ ` +
        `已读不回 ${out.filter(x => x.readButNotReplied).length} 位`);
    say(`  核实结果：${R.VERIFIED}`);
    if (args.dump) say(`  总览表　：${path.join(DIR, 'batch_digest.md')}`);
    say(`  待填模板：${R.REPLIES}   ← 只收了「沉默 ≥${args.days} 天」的 ${tpl.length} 位` +
        (heldBackCount ? `；另有 ${heldBackCount} 位最近刚聊过，已挡下（不重复打扰）` : '') +
        (pingedHoldCount ? `；另有 ${pingedHoldCount} 位"发过还没回"也挡下了（不连发第二条）` : ''));
    if (pingedHoldCount && !args.includePinged) {
      say('     确实要对"发过还没回"的客户再发一条（内容要换、不能是同一套）→ 加 --include-pinged 重新生成清单。');
    }
    say('');
    say('  填完后：');
    say('    bash vendor/linkim/linkim.sh guard reengage_replies.json                 # 护栏自检');
    say('    bash vendor/linkim/linkim.sh send-file reengage_replies.json             # dry-run 只填不发');
    say('    bash vendor/linkim/linkim.sh send-file reengage_replies.json --confirm   # 你确认后才真发');
  }
  return verified;
}

// ---------------- main ----------------
(async () => {
  const { browser, page } = await cdp.attach();
  const ok = await cdp.ensureLoggedIn(page);
  if (!ok) {
    cfg.log('✗ 登录态失效：请在已开着的浏览器窗口里登录后重跑。');
    await cdp.detach(browser);
    process.exit(3);
  }
  await page.bringToFront().catch(() => {});
  await sleep(2500);

  // ⚠️ 先清搜索框再扫列表：搜索框里的残留词会**过滤会话列表**，
  //    不清就会「扫到的候选池是被过滤过的」——盘点结果直接失真。
  const leftover = await cr.resetSearchBox(page);
  if (leftover && !args.json) cfg.log(`（已清掉搜索框里残留的「${leftover}」，否则列表会被它过滤）`);

  // 尽量切到「全部消息」，保证列表是全量而某个子标签
  await page.locator('text=全部消息').first().click({ timeout: 2500 }).catch(() => {});
  await sleep(1800);

  const scanned = await doScan(page);

  if (args.verify) {
    if (!scanned || !scanned.scannedTotal) {
      cfg.log('✗ 一个会话都没扫到 —— 可能页面结构变了或登录态不对。请看一眼浏览器窗口。');
      await cdp.detach(browser);
      process.exit(4);
    }
    await doVerify(page, scanned);
  }

  if (args.json) console.log(JSON.stringify(args.verify ? JSON.parse(fs.readFileSync(R.VERIFIED, 'utf-8')) : scanned));
  await cdp.detach(browser);
  process.exit(0);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
