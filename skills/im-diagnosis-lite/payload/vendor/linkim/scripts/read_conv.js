#!/usr/bin/env node
// read_conv.js — 读客户的完整会话（单客户或多客户），落盘 + 打印关键信号
//
// 入口（都走 vendor/linkim/linkim.sh 的同名子命令）：
//   bash vendor/linkim/linkim.sh conv "李四"                    # 单个客户
//   bash vendor/linkim/linkim.sh conv "李四,王五,赵六"          # 逗号分隔批量
//   bash vendor/linkim/linkim.sh conv --file names.txt           # 一行一个名字（# 可注释）
//   bash vendor/linkim/linkim.sh conv "李四" --shot              # 额外存尾部截图
//   bash vendor/linkim/linkim.sh conv --file names.txt --rounds 60
//
// 批量时每条之间间隔 3 秒，逐个落盘；中间失败不中断，最后汇总。
//
// 产出（$IMKE_OUT 下）：
//   conv_<名>.txt    对话全文（我方/客户 + 已读标记），给人/AI 直接读
//   conv_<名>.json   同内容结构化版（bubbles / 已读 / 关键信号），给脚本读
//   conv_<名>_bottom.png   （--shot 时）尾部截图
//
// 退出码：0=全部成功  2=异常  3=登录态失效  4=有名字没搜到  5=打开的会话与目标不符
//
// 为什么有这个入口：批量盘点（reengage_scan.js）依赖左侧「全部消息」列表，
// 而**列表里不一定有客户**（本机课研号实测：全部消息只有 5 个会话，3 个是平台/同事）。
// 手上有客户名单时，用这条按名字逐个读，不依赖列表。
'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const cr = require('./conv_read');

const argv = process.argv.slice(2);
function optVal(name) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return null;
  const v = argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}
function hasFlag(name) { return argv.indexOf('--' + name) >= 0; }

const ROUNDS = parseInt(optVal('rounds'), 10) || 40;
const SHOT = hasFlag('shot');
const PACE = parseInt(optVal('pace'), 10) || 3000;

// 收集名字：--file 优先，其次 --names，最后位置参数（可逗号分隔）
const BOOLEAN_FLAGS = new Set(['shot']);   // 无值开关；其余 --xxx 都吃一个值
function collectNames() {
  const file = optVal('file');
  if (file && file !== true) {
    if (!fs.existsSync(file)) {
      cfg.log(`✗ 名单文件不存在：${file}`);
      process.exit(1);
    }
    return fs.readFileSync(file, 'utf-8').split(/\r?\n/)
      .map(s => s.replace(/^#.*$/, '').trim()).filter(Boolean);
  }
  const nn = optVal('names');
  if (nn && nn !== true) return String(nn).split(',').map(s => s.trim()).filter(Boolean);

  const consumed = new Set();
  argv.forEach((a, i) => {
    if (!a.startsWith('--')) return;
    consumed.add(i);
    if (!BOOLEAN_FLAGS.has(a.slice(2))) consumed.add(i + 1);   // 只跳掉带值开关的值
  });
  return argv.filter((a, i) => !consumed.has(i) && !a.startsWith('--'))
    .flatMap(s => String(s).split(',').map(x => x.trim())).filter(Boolean);
}

const NAMES = collectNames();
if (!NAMES.length) {
  console.log('用法: bash vendor/linkim/linkim.sh conv "客户名" [--shot] [--rounds 40]');
  console.log('      bash vendor/linkim/linkim.sh conv "名1,名2,名3"');
  console.log('      bash vendor/linkim/linkim.sh conv --file names.txt      # 一行一个名字，# 可注释');
  process.exit(1);
}

(async () => {
  const { browser, page } = await cdp.attach({ url: cfg.IM_URL });
  await page.setViewportSize({ width: 1440, height: 1000 }).catch(() => {});
  const ok = await cdp.ensureLoggedIn(page, { quiet: true, waitMs: 8000 });
  if (!ok) {
    cfg.log('✗ 登录态失效：请在已开着的浏览器窗口里重新登录后重跑。');
    await cdp.detach(browser);
    process.exit(3);
  }

  const done = [], failed = [];
  for (let i = 0; i < NAMES.length; i++) {
    const NAME = NAMES[i];
    console.log('');
    console.log(`[${i + 1}/${NAMES.length}] 读取「${NAME}」…`);
    let r;
    try {
      r = await cr.fetchConversation(page, NAME, { loadRounds: ROUNDS });
    } catch (e) {
      r = { ok: false, reason: 'exception: ' + (e.message || e) };
    }

    if (!r.ok) {
      const why = r.reason === 'title_mismatch'
        ? `打开的会话是「${r.openedTitle}」，与目标不符`
        : `没能打开（${r.reason}）`;
      console.log(`  ✗ ${why} —— 跳过`);
      failed.push({ name: NAME, reason: r.reason, openedTitle: r.openedTitle });
      await sleepSafe(PACE);
      continue;
    }

    if (SHOT) {
      await page.screenshot({ path: path.join(cfg.DIR, `conv_${NAME}_bottom.png`) }).catch(() => {});
    }
    const w = cr.writeConvFiles(NAME, r.conv, cfg.DIR);
    const s = w.summary;
    done.push({ name: NAME, ...s, txtPath: w.txtPath });

    console.log(`  ✓ ${s.bubbleCount} 条气泡（我方 ${s.meCount} / 客户 ${s.customerCount}）` +
      `｜最后发言：${s.lastFromMe === null ? '未知' : (s.lastFromMe ? '我方' : '客户')}` +
      `｜客户最后一句：${(s.lastCustomerMsg || '(没读到)').slice(0, 26)}`);
    if (s.readButNotReplied) console.log('    ⚠️ 已读不回（我方最后一条已读，客户之后没再说话）');
    if (s.pingedAfterCustomerSilence) console.log('    ⚠️ 客户沉默后我方已复聊过 → 换打法');

    await sleepSafe(PACE);
  }

  // 收尾必须清搜索框：残留词会让下一次「批量盘点」的列表被过滤
  const leftover = await cr.resetSearchBox(page);
  if (leftover) console.log(`\n（已清掉搜索框里残留的「${leftover}」—— 不清会污染下一次批量盘点）`);

  console.log('');
  console.log(`✓ 完成：成功 ${done.length} / 失败 ${failed.length}`);
  done.forEach(d => console.log(`   ${d.name}  →  ${d.txtPath}`));
  failed.forEach(f => console.log(`   ✗ ${f.name}  ${f.reason}${f.openedTitle ? '（打开了「' + f.openedTitle + '」）' : ''}`));
  console.log('');

  await cdp.detach(browser);
  process.exit(failed.length ? 4 : 0);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });

function sleepSafe(ms) { return new Promise(r => setTimeout(r, ms)); }
