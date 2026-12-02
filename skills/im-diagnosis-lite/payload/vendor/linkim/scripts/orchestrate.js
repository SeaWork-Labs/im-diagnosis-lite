#!/usr/bin/env node
// orchestrate.js — 一键编排：**一条命令**跑完「读会话 → 局面判定 → 证据打包 → 生成待发清单骨架」
//
// 为什么要有它（2026-09-20，用户反馈"每次读取、分析、再复聊的时间太长"）：
//   以前一个客户要走 5~6 步、十几次工具往返：
//      conv 读 → 读 txt → 判局面（手动核已读归属/是否已复聊）→ 写诊断 → 填 replies.json
//      → guard → dry-run → 确认 → 真发
//   现在前面那半段合成一条：
//      bash vendor/linkim/linkim.sh plan "李四"
//    它直接把「诊断要用的全部证据」+「待发清单骨架」落成文件，专家只做两件事：
//      ① 出四力诊断卡（对话里给）  ② 填 replies.json 的 text
//   再把 guard / dry-run / --confirm 走完，一次客户从十几个往返压到 3~4 个。
//
// 用法：
//   node scripts/orchestrate.js "李四"                    # 单个客户
//   node scripts/orchestrate.js "李四,张三"                # 逗号分隔多个
//   node scripts/orchestrate.js --file names.txt           # 一行一个名字（# 可注释）
//   node scripts/orchestrate.js "李四" --no-skeleton        # 不覆盖 reengage_replies.json
//   node scripts/orchestrate.js "李四" --rounds 60          # 上翻历史的轮数（越大读得越全）
//   node scripts/orchestrate.js "李四" --json               # 只输出 JSON（给上层脚本用）
//
// 产出（都在 $IMKE_OUT 下）：
//   conv_<名>.txt / .json     完整对话（给人看 / 给脚本读）
//   plan_<名>.json            证据包（局面判定 + 关键信号 + 空着的诊断字段位）
//   plan_digest.md            一页总览（所有目标客户的局面对照）
//   reengage_replies.json     待发清单骨架（to/expectLast/note 已填，text 留空）
//
// ⚠️ 全程**只读**：只读会话、只写文件，一个消息都不发、不碰输入框。
// 退出码：0=成功  2=异常  3=登录态失效  4=没有任何一个客户读出结果

'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const CR = require('./conv_read');

const argv = process.argv.slice(2);
function optVal(name) { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : undefined; }
const has = name => argv.includes('--' + name);
const say = m => console.log(m);

const safe = s => String(s).replace(/[\\/:*?"<>|]/g, '_').slice(0, 40);

/** 收集客户名：--file 优先，其次 --names，最后位置参数（可逗号分隔） */
function collectNames() {
  const file = optVal('file');
  if (file) {
    if (!fs.existsSync(file)) { say('✗ 名单文件不存在：' + file); process.exit(2); }
    return fs.readFileSync(file, 'utf-8').split(/\r?\n/)
      .map(s => s.replace(/#.*$/, '').trim()).filter(Boolean);
  }
  const nn = optVal('names');
  if (nn) return String(nn).split(',').map(s => s.trim()).filter(Boolean);
  const consumed = new Set();
  argv.forEach((a, i) => { if (a.startsWith('--')) { consumed.add(i); consumed.add(i + 1); } });
  return argv.filter((a, i) => !consumed.has(i) && !a.startsWith('--'))
    .flatMap(s => String(s).split(',').map(x => x.trim())).filter(Boolean);
}

// 客户话里的「约束/偏好信号」——这些词一出现，基本就是他在给筛选标准
const SIGNAL_RE = /(不要|不想|别|不考虑|太|最低|至少|最多|最好|必须|希望|倾向|接受|预算|总价|首付|面积|平米|平|几室|两室|三室|卧室|学区|学位|地铁|楼层|高层|低层|洋房|别墅|朝向|楼龄|新房|二手|毛坯|精装|装修|老人|孩子|上学|通勤|落户|限购|贷款|全款|公积金)/;

function detectSignals(bubbles) {
  const out = [];
  for (const b of bubbles) {
    if (b.side !== 'CLIENT' || !b.text) continue;
    const t = b.text.replace(/\n/g, ' ').trim();
    if (t.length > 200) continue;
    if (SIGNAL_RE.test(t)) out.push(t);
  }
  return out.slice(-12);   // 只留最近 12 条，别把证据堆成山
}

/** 局面判定：决定这次到底该"复聊"还是"回话"，以及要不要拦下（不连发） */
function situationOf(sum) {
  if (sum.readError) return { code: 'unreadable', label: '读不出来', advice: '先解决读取问题（截图通道兜底）' };
  if (sum.lastFromMe === false) {
    return { code: 'we_owe_reply', label: '客户在等我方', advice: '优先回话：客户最后一句是问题/期待，不回等于断联' };
  }
  if (sum.pingedAfterCustomerSilence) {
    return { code: 'pinged_no_reply', label: '已复聊过·仍未回', advice: '换打法或先放一放；同一套话术再发一次就是骚扰' };
  }
  return { code: 'we_await_customer', label: '我方在等客户', advice: '标准复聊对象：给增量、落半开放反问' };
}

(async () => {
  const names = collectNames();
  if (!names.length) {
    say('用法: node scripts/orchestrate.js "客户名" | --file names.txt');
    say('      也可用 bash vendor/linkim/linkim.sh plan "客户名"');
    process.exit(2);
  }
  const rounds = parseInt(optVal('rounds'), 10) || 40;

  say(`[plan] 目标 ${names.length} 位：${names.join('、')}`);
  say('[plan] 全程只读：只读会话、只写文件，不发任何消息。');
  say('');

  const { browser, page } = await cdp.attach({ url: cfg.IM_URL });
  const logged = await cdp.ensureLoggedIn(page);
  if (!logged) { say('[plan] ✗ 登录态失效：去浏览器窗口里登录后重跑。'); await cdp.detach(browser); process.exit(3); }
  await cdp.sleep(3000);

  fs.mkdirSync(cfg.DIR, { recursive: true });
  const results = [];

  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    say(`----- [${i + 1}/${names.length}] ${name} -----`);
    let rec = { name, ok: false };
    try {
      const got = await CR.fetchConversation(page, name, { loadRounds: rounds });
      if (!got.ok) {
        rec.reason = got.reason;
        if (got.reason === 'title_mismatch') rec.openedTitle = got.openedTitle;
        say('   ✗ 读取失败：' + got.reason + (got.openedTitle ? `（打开的是「${got.openedTitle}」）` : ''));
      } else {
        const files = CR.writeConvFiles(name, got.conv, cfg.DIR);
        const sum = files.summary;
        const sit = situationOf(sum);
        rec = {
          name,
          ok: true,
          situation: sit.code,
          situationLabel: sit.label,
          advice: sit.advice,
          lastFromMe: sum.lastFromMe,
          readButNotReplied: sum.readButNotReplied,
          pingedAfterCustomerSilence: sum.pingedAfterCustomerSilence,
          lastCustomerMsg: sum.lastCustomerMsg,
          myLastMsg: sum.myLastMsg,
          bubbleCount: sum.bubbleCount,
          meCount: sum.meCount,
          customerCount: sum.customerCount,
          signals: detectSignals(got.conv.bubbles || []),
          tail: sum.tail,
          convTxt: files.txtPath,
          convJson: files.jsonPath,
          // 下面这几格留给专家填 —— 脚本不猜专业判断
          diagnosis: { scores: null, cause_step: null, cause_type: null, cause: null, chain: null, reply: null },
        };
        say(`   ✓ ${sit.label}｜气泡 ${sum.bubbleCount}（我 ${sum.meCount} / 客 ${sum.customerCount}）`);
        say(`     客户最后一句：${(sum.lastCustomerMsg || '(没读到)').slice(0, 40)}`);
        if (sum.readButNotReplied) say('     ⚠️ 已读不回（我方最后一条已读、客户未回）');
        if (sum.pingedAfterCustomerSilence) say('     ⚠️ 客户沉默后我方已发过 → 这次别再用同一套话术');
        if (rec.signals.length) say('     筛选信号 ' + rec.signals.length + ' 条：' + rec.signals.slice(-2).join(' ／ ').slice(0, 80));
      }
    } catch (e) {
      rec.reason = 'exception: ' + (e.message || e);
      say('   ✗ 异常：' + (e.message || e));
    }
    // 每位客户一份证据包（专家出诊断卡时只读这一个文件就够）
    fs.writeFileSync(path.join(cfg.DIR, `plan_${safe(name)}.json`), JSON.stringify(rec, null, 2), 'utf-8');
    results.push(rec);
  }

  // 读完之后把搜索框收回干净状态 —— 否则残留的词会把后续「批量盘点」的候选池过滤歪
  await CR.resetSearchBox(page).catch(() => {});
  await cdp.detach(browser);

  // ---------------- 一页总览 ----------------
  const okRows = results.filter(r => r.ok);
  const L = [];
  L.push('# 复聊作战盘 · ' + new Date().toLocaleString('zh-CN'));
  L.push('');
  L.push('> 本文件由 `linkim.sh plan` 生成，全程**只读**。四力打分与归因留给诊断环节，脚本不猜。');
  L.push('');
  L.push(`目标 ${results.length} 位，读出 ${okRows.length} 位。`);
  L.push('');
  L.push('| 客户 | 局面 | 最后发言 | 客户最后一句 | 筛选信号 | 气泡 |');
  L.push('|---|---|---|---|---|---|');
  for (const r of results) {
    if (!r.ok) {
      L.push(`| ${r.name} | ✗ 读取失败：${r.reason} | — | — | — | — |`);
      continue;
    }
    const who = r.lastFromMe === true ? '我方' : (r.lastFromMe === false ? '客户' : '?');
    const sig = (r.signals || []).slice(-2).map(s => String(s).replace(/\|/g, '/').slice(0, 22)).join(' ／ ') || '—';
    L.push(`| ${r.name} | ${r.situationLabel}${r.readButNotReplied ? '·已读不回' : ''} | ${who} | ${String(r.lastCustomerMsg || '(没读到)').replace(/\|/g, '/').slice(0, 26)} | ${sig} | ${r.bubbleCount} |`);
  }
  L.push('');
  L.push('## 下一步怎么走');
  L.push('');
  for (const r of okRows) {
    L.push(`- **${r.name}**（${r.situationLabel}）：${r.advice}`);
    L.push(`  证据：\`conv_${safe(r.name)}.txt\`　结构化：\`plan_${safe(r.name)}.json\``);
  }
  L.push('');
  L.push('> 待发清单骨架已写到 `reengage_replies.json`（text 留空，由诊断环节填写）。');
  L.push('> 「已复聊过·仍未回」的客户**不进骨架** —— 他没回，再发就是连发第二条。');
  L.push('');
  const digestPath = path.join(cfg.DIR, 'plan_digest.md');
  fs.writeFileSync(digestPath, L.join('\n'), 'utf-8');

  // ---------------- 待发清单骨架 ----------------
  // 只收「该我方动」的：客户在等我方（欠回复） 或 我方在等客户且还没复聊过。
  // 「已复聊过·仍未回」默认不收 —— 这就是"不连发两遍"的第一道闸（发送时还有另外两道）。
  if (!has('no-skeleton')) {
    const draftable = r => r.ok && (r.lastFromMe === false || !r.pingedAfterCustomerSilence);
    const tpl = okRows.filter(draftable).map(r => ({
      to: r.name,
      expectLast: String(r.lastCustomerMsg || '').slice(0, 18),
      text: '',
      note: [r.situationLabel, r.readButNotReplied ? '已读不回' : '', (r.signals || []).length ? `筛信号${r.signals.length}条` : ''].filter(Boolean).join(' · '),
      _stage: 'text 待填',
    }));
    const held = okRows.filter(r => !draftable(r)).map(r => ({ name: r.name, why: '已复聊过·仍未回（不连发第二条）' }));
    fs.writeFileSync(cfg.REENGAGE.REPLIES, JSON.stringify(tpl, null, 2), 'utf-8');
    say('');
    say(`✓ 待发清单骨架：${cfg.REENGAGE.REPLIES}（${tpl.length} 位，text 留空待填）`);
    if (held.length) {
      say(`  挡下 ${held.length} 位「已复聊过·仍未回」：${held.map(h => h.name).join('、')}`);
      say('  （他一个字没回，再发就是我们连发两条。等他回了自然放行。）');
    }
  }

  say('');
  say('✓ 一页总览：' + digestPath);
  say('  每位客户的证据包：' + path.join(cfg.DIR, 'plan_<客户名>.json'));
  say('');
  say('  接着走（三步）：');
  say('    ① 出诊断（四力 + 归因 + 复聊稿）→ 要我出诊断卡就说一声');
  say('    ② 把稿子填进 reengage_replies.json 的 text');
  say('    ③ bash vendor/linkim/linkim.sh guard reengage_replies.json');
  say('       bash vendor/linkim/linkim.sh send-file reengage_replies.json             # dry-run');
  say('       bash vendor/linkim/linkim.sh send-file reengage_replies.json --confirm   # 你说了"发"才发');

  if (has('json')) {
    console.log(JSON.stringify({ count: results.length, ok: okRows.length, results }, null, 2));
  }
  process.exit(okRows.length ? 0 : 4);
})().catch(e => { console.error('[plan] fatal: ' + (e && e.stack || e)); process.exit(2); });
