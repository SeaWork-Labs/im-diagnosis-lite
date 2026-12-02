#!/usr/bin/env node
// send_batch.js — 批量复聊：把 replies.json 里的多条消息逐条发出（一位客户一条，不群发同一模板）
//
// 与 send_msg.js 的关系：
//   本脚本只做「排队 + 间隔 + 汇总」，真正的定位/校身份/填入/发送/回读全在 send_msg.js 里，
//   且**每条都新起一个进程**（复用同一浏览器上下文实测会让 Enter 失效，所以必须一条一进程）。
//   2026-09-20 起两者都挂同一个常驻浏览器，所以不再互相抢 profile。
//
// 用法：
//   node scripts/send_batch.js --file replies.json                 # 全部 dry-run（只填不发）
//   node scripts/send_batch.js --file replies.json --confirm       # 用户明确确认后真发
//   node scripts/send_batch.js --file replies.json --confirm --only 0
//   node scripts/send_batch.js --file replies.json --confirm --interval 40
//
// replies.json 每项：
//   { "to": "会话名", "text": "文案", "expectLast": "客户最后一条原话关键词", "note": "可选备注" }
//   ⭐ 短钩子两条连发：text 里用 "|||" 分隔 —— "第一条钩子|||第二条增量"（一起发，不等回音）
//      text 也可以直接写数组 ["第一条","第二条"]，本脚本会拼成 "|||" 形式传给 send_msg.js
//
// ⚠️ 三道「不重复打扰」闸门（2026-09-20 新增）：
//   G1 **批内同名**：同一个客户在 replies.json 里出现两次 → 直接拒绝整批（配置错误，不是运行时问题）
//   G2 **未回复就不连发**：registry 里记着"上次发给他的时候，他最后一句是 X"；
//      这次 draft 的 expectLast 还是 X → 说明他根本没回 → 跳过（再发就是我们连发两条）
//      —— 他回了新内容（expectLast 变了）才允许再发。`--force` 可越过这条。
//   G3 **会话里已有同样的话**：由 send_msg.js 判（exit 8），本脚本记为"已发过"跳过。
//
// 退出码：0=全部处理完（含 dry-run / 跳过）  2=参数错误  3=登录失效（后续不再尝试）
//        9=批内同名（配置错误，未发任何一条）

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const cfg = require('./config');
const { checkText } = require('./guard_check');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function parseArgs(argv) {
  const a = { file: null, confirm: false, only: null, interval: 30, force: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--file') a.file = argv[++i];
    else if (k === '--confirm') a.confirm = true;
    else if (k === '--only') a.only = parseInt(argv[++i], 10);
    else if (k === '--interval') a.interval = parseInt(argv[++i], 10);
    else if (k === '--force') a.force = true;
  }
  return a;
}

// ---------- 已发登记表：跨 run 记住"上次发给他的时候，他最后一句是什么" ----------
const REGISTRY = path.join(cfg.DIR, 'sent_registry.json');
function loadRegistry() {
  try { return JSON.parse(fs.readFileSync(REGISTRY, 'utf-8')) || {}; } catch (e) { return {}; }
}
function saveRegistry(r) {
  try { fs.writeFileSync(REGISTRY, JSON.stringify(r, null, 2), 'utf-8'); } catch (e) { /* 落不了盘不影响本次 */ }
}
const norm = s => String(s == null ? '' : s).replace(/\s+/g, '').slice(0, 60);

const args = parseArgs(process.argv);
if (!args.file) {
  console.error('用法: node scripts/send_batch.js --file replies.json [--confirm] [--only N] [--interval 秒]');
  process.exit(2);
}

let items;
try {
  items = JSON.parse(fs.readFileSync(args.file, 'utf-8'));
  if (!Array.isArray(items)) items = [items];
} catch (e) {
  console.error('✗ 读不了 ' + args.file + '：' + e.message);
  process.exit(2);
}

(async () => {
  // 全局停发标记：一票否决
  const stopFlag = path.join(cfg.DIR, 'STOP_SEND.flag');
  if (fs.existsSync(stopFlag)) {
    cfg.log(`✗ 存在全局停发标记 ${stopFlag} —— 整批中止。要恢复请删掉它。`);
    process.exit(7);
  }

  // ---------- G1：批内同名（配置错误，直接拒绝整批，一条都不发） ----------
  // 同一个客户在 replies.json 里出现两次 = 要给他连发两条，几乎肯定是拟稿时贴重了。
  // 这种错误不该靠"运行时小心"，该在入口就拦死。
  const nameCount = {};
  items.forEach(it => { const k = String(it.to || '').trim(); if (k) nameCount[k] = (nameCount[k] || 0) + 1; });
  const dups = Object.keys(nameCount).filter(k => nameCount[k] > 1);
  if (dups.length) {
    cfg.log('✗ 批内出现重复客户，已拒绝整批（一条都没发）：');
    dups.forEach(k => cfg.log(`   · 「${k}」出现 ${nameCount[k]} 次 —— 同一位客户一批只能有一条`));
    cfg.log('  处理：把 replies.json 里重复的条目删成一条，再重跑。');
    cfg.log('  确实要给同一位客户发两条**内容不同**的消息时，请分两次跑（两次之间先看他回没回）。');
    process.exit(9);
  }

  // ---------- G2：他还没回，就别再连着发 ----------
  // registry 记录"上次发出去时，他最后一句原话"。
  // 这次 expectLast 跟上次一模一样 → 客户一个字没说 → 我们再发一条就是连发两条。
  const registry = loadRegistry();
  const pinged = [];

  // ⭐ 2026-10-08：支持「短钩子两条连发」—— text 可为数组，或含 "|||" 的字符串
  const MSG_SEP = '|||';
  const toArr = t => Array.isArray(t) ? t.map(s => String(s).trim()).filter(Boolean)
    : String(t || '').split(MSG_SEP).map(s => s.trim()).filter(Boolean);
  const toText = t => toArr(t).join(MSG_SEP);

  // 过滤 + 逐条预检护栏（护栏拦下的条目直接剔除，不进发送队列）
  let queue = [];
  const blocked = [];
  items.forEach((it, idx) => {
    if (args.only !== null && idx !== args.only) return;
    const msgs = toArr(it.text);
    if (!msgs.length) { blocked.push({ idx, to: it.to, blocks: ['空文案'] }); return; }
    // ⭐ 多条消息逐条过护栏
    const allBlocks = [];
    const allWarns = [];
    msgs.forEach((m, mi) => {
      const v = checkText(m, it.expectLast || it.customerMsg || '');
      const pre = msgs.length > 1 ? `[第${mi + 1}条] ` : '';
      if (v.level !== 'auto') allBlocks.push(...v.blocks.map(b => pre + b));
      allWarns.push(...v.warns.map(w => pre + w));
    });
    if (allBlocks.length) { blocked.push({ idx, to: it.to, blocks: allBlocks }); return; }
    const prev = registry[String(it.to || '').trim()];
    const sameSilence = prev && prev.expectLast && norm(prev.expectLast) === norm(it.expectLast);
    if (sameSilence && !args.force) {
      pinged.push({ idx, to: it.to, since: prev.at, lastCustomerMsg: prev.expectLast });
      return;
    }
    queue.push({ idx, ...it, text: toText(it.text), msgs, warns: allWarns });
  });

  cfg.log('=== 批量复聊 ===');
  cfg.log(`待发 ${queue.length} 条 / 护栏拦下 ${blocked.length} 条 / 未回复跳过 ${pinged.length} 位 / 模式：${args.confirm ? '真发' : 'dry-run（只填不发）'} / 间隔 ${args.interval}s`);
  blocked.forEach(b => cfg.log(`   ⛔ [${b.idx}] ${b.to || '(未命名)'}：${b.blocks.join('；')}`));
  pinged.forEach(p => {
    cfg.log(`   ⏭  [${p.idx}] ${p.to}：上次（${String(p.since || '').slice(0, 10)}）发过他还没回，`);
    cfg.log(`       他最后一句仍是「${String(p.lastCustomerMsg || '').slice(0, 20)}」—— 不连发第二条。`);
  });
  if (pinged.length && !args.force) {
    cfg.log('   （他回了新内容自然就放行；确实必须现在再发一次，才加 --force）');
  }

  if (!queue.length) {
    cfg.log('没有可发条目，结束。');
    process.exit(0);
  }

  // 先整体展示一遍要发什么（CP1 让用户过目时用这段）
  cfg.log('\n--- 待发清单 ---');
  queue.forEach(q => {
    if (q.msgs.length > 1) {
      cfg.log(`  [${q.idx}] ${q.to}（${q.msgs.length} 条连发）：`);
      q.msgs.forEach((m, mi) => cfg.log(`        ${mi + 1}) ${m.slice(0, 60)}${m.length > 60 ? '…' : ''}  （${m.length} 字）`));
    } else {
      cfg.log(`  [${q.idx}] ${q.to}：${String(q.text).slice(0, 60)}${String(q.text).length > 60 ? '…' : ''}`);
    }
  });

  const report = [];
  for (let i = 0; i < queue.length; i++) {
    const q = queue[i];
    q.warns.forEach(w => cfg.log(`   ⚠️  [${q.idx}] ${w}`));

    const argv = [path.join(__dirname, 'send_msg.js'), '--to', String(q.to), '--text', String(q.text)];
    if (q.expectLast) argv.push('--expect-last', String(q.expectLast));
    if (q.note) argv.push('--note', String(q.note));
    if (args.confirm) argv.push('--confirm');

    cfg.log(`\n----- [${q.idx}] ${q.to} -----`);
    const r = spawnSync(process.execPath, argv, { stdio: 'inherit', env: process.env });
    const code = r.status === null ? -1 : r.status;
    report.push({ idx: q.idx, to: q.to, exitCode: code });

    if (code === 3) {
      cfg.log(`\n✗ 致命问题（exit ${code}）：登录态失效 —— 已中止后续发送。`);
      cfg.log('  处理：浏览器窗口还开着，去窗口里登录（扫码 / 账号登录），登录完再重跑本批。');
      break;
    }
    if (code === 8) {
      cfg.log(`   ⏭  [${q.idx}] ${q.to}：会话里已经有这段话了 —— 跳过（这就是"不连发两遍"的第三道闸）。`);
    }
    // 真发成功 → 记进 registry："这一条是发给他了，当时他最后一句是 X"
    // 下次再跑，只要他还是这句 X，G2 就会把这个客户挡下（他没回 = 不连发）。
    if (args.confirm && code === 0) {
      registry[String(q.to || '').trim()] = {
        at: new Date().toISOString(),
        expectLast: q.expectLast || null,
        textLen: String(q.text || '').length,
        textHead: String(q.text || '').slice(0, 24),
      };
      saveRegistry(registry);
    }
    if (i < queue.length - 1) await sleep(Math.max(0, args.interval) * 1000);
  }

  // 汇总
  const out = path.join(cfg.DIR, 'send_batch_report.json');
  try {
    fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), confirmed: args.confirm, report, blocked, pinged }, null, 2), 'utf-8');
  } catch (e) { /* 落不了盘不影响 */ }

  const ok = report.filter(x => x.exitCode === 0).length;
  const uncertain = report.filter(x => x.exitCode === 6).length;
  const dupes = report.filter(x => x.exitCode === 8).length;
  const skipped = report.filter(x => ![0, 6, 8].includes(x.exitCode)).length;
  cfg.log(`\n=== 汇总 ===`);
  cfg.log(`  ✅ 成功 ${ok} 条 / ⚠️ 存疑 ${uncertain} 条 / ⏭ 已发过 ${dupes} 条 / ⛔ 失败 ${skipped} 条`);
  cfg.log(`  未发出去的原因：护栏拦下 ${blocked.length} 条 · 未回复不连发 ${pinged.length} 位 · 会话里已有同样的话 ${dupes} 条`);
  cfg.log(`  明细：${out}    逐条截图与 send_log.json 在 ${cfg.DIR}`);
  if (!args.confirm) cfg.log('  提示：本次是 dry-run，什么都没发出去。用户明确确认后加 --confirm 再跑一次。');
  process.exit(0);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
