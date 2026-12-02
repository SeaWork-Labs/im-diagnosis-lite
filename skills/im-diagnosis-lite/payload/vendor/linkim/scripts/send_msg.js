#!/usr/bin/env node
// send_msg.js — 把一条复聊/回复消息发到贝壳 A+ 网页端 IM（im.ke.com）
//
// ⚠️ 安全设计（不可绕过，别改）：
//   1. **默认 dry-run**：不带 --confirm 时只做「定位会话 → 校对身份 → 填入输入框 → 截图」，绝不按发送。
//   2. **--confirm 才发**：只有用户本人明确说过「发 / 确认 / 发出去」才允许加。
//      "你看着办""处理一下"一律视为不发 —— 模糊指令不算授权。
//   3. **护栏前置**：发送前先跑 guard_check.js。命中 BLOCK（敏感/占位符/索要联系方式/问预算/承诺类）
//      一律中止，没有 --force 之类的后门。WARN（邀约类表述等）会打印出来，由人过一眼。
//   4. **定位不到就中止**：找不到会话、或 --expect-last 校对不上 → 退出，绝不猜、绝不群发。
//   5. **发送存疑不重发**：回读校验失败只报错留证，不重试（避免重复打扰客户）。
//   6. **留痕**：每条写 send_log.json + 截图；存在 STOP_SEND.flag 时全局停发。
//   7. **重复发送闸门**：打开会话后先看**会话里有没有一模一样的话**，有就 exit 8 拒发。
//      不依赖本地状态文件，换电脑/丢缓存也照样拦得住 —— 针对"同一句话连发两遍"这个真实事故。
//   8. **写入前清空 + 写后全等比对**：输入框残留会让 insertText 变成追加（实测 97 字变 194 字），
//      所以先清空、再全选覆盖写、最后严格比对，不等就中止（fill_mismatch）。
//
// 2026-09-20 改造：不再自己起浏览器，改为挂到常驻浏览器上（cdp.attach）。
//   因此**不再有 exit 8「profile 被占用」**，也不需要发送前先 close。
//
// 用法：
//   node scripts/send_msg.js --to "客户名" --text "文案"                       # dry-run
//   node scripts/send_msg.js --to "客户名" --text "文案" --confirm             # 真发
//   node scripts/send_msg.js --to "客户名" --text "文案" --expect-last "太老了"  # 附带身份校对（推荐）
//
// 退出码：0=成功（dry-run 或已发出）  2=脚本异常  3=登录态失效（等扫码超时）
//        4=定位/校对失败   5=护栏拦下  6=发送存疑（未确认发出）  7=全局停发标记存在
//        8=该文案在会话里已存在（重复发送，已拦住）

const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const { checkText } = require('./guard_check');

const { DIR, IM_URL } = cfg;
const sleep = cdp.sleep;
fs.mkdirSync(DIR, { recursive: true });

function parseArgs(argv) {
  const a = { to: null, text: null, expectLast: null, note: null, confirm: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--to') a.to = argv[++i];
    else if (k === '--text') a.text = argv[++i];
    else if (k === '--expect-last') a.expectLast = argv[++i];
    else if (k === '--note') a.note = argv[++i];
    else if (k === '--confirm') a.confirm = true;
  }
  return a;
}

/**
 * ⭐ 2026-10-08 新增：一条 entries 可发多条消息（短钩子两条连发）。
 * 约定：`text` 里用 `|||` 分隔多条；没有分隔符就是单条（完全向后兼容）。
 * 例： "第一条钩子|||第二条增量"  → 先发第一条，隔 2–3 秒再发第二条。
 * ⚠️ 分割后每条都会单独过护栏、单独回读校验，任一条失败即中止后续。
 */
const MSG_SEP = '|||';
function splitMessages(text) {
  return String(text || '')
    .split(MSG_SEP)
    .map(s => s.trim())
    .filter(s => s);
}

function logSend(entry) {
  const f = path.join(DIR, 'send_log.json');
  let arr = [];
  try { arr = JSON.parse(fs.readFileSync(f, 'utf-8')); if (!Array.isArray(arr)) arr = []; } catch (e) { arr = []; }
  arr.push(entry);
  try { fs.writeFileSync(f, JSON.stringify(arr, null, 2), 'utf-8'); } catch (e) { /* 写不了就算了 */ }
}

const args = parseArgs(process.argv);
if (!args.to || !args.text) {
  console.error('用法: node scripts/send_msg.js --to "会话名" --text "文案" [--expect-last "客户最后一条原话"] [--confirm]');
  console.error('      多条（短钩子连发）：--text "第一条钩子|||第二条增量"  ← 用 ||| 分隔，逐条发出');
  process.exit(2);
}

/**
 * 清空当前聚焦的搜索框。
 * ⚠️ 2026-09-20 实测的坑：Link 的搜索框**会保留上一次的查询词**，
 *   直接 keyboard.type() 会拼成「李四李四」→ 搜不到人 → 回退到列表匹配 → 打开一个空会话。
 *   所以每次输入前必须先清空，并回读确认真的空了。
 */
async function clearSearchBox(page) {
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Delete').catch(() => {});
  await sleep(300);
  let left = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return el.value || '';
    if (el.isContentEditable) return el.innerText || '';
    return '';
  }).catch(() => '');
  if (String(left).trim()) {
    // 兜底：React 受控组件要用原生 setter 改 value 才会触发更新
    await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return;
      if (el.tagName === 'INPUT' && el.value !== undefined) {
        const d = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
        if (d && d.set) { d.set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); }
      } else if (el.isContentEditable) {
        el.innerText = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }).catch(() => {});
    await sleep(300);
    left = await page.evaluate(() => {
      const el = document.activeElement;
      return el ? (el.value !== undefined ? el.value : (el.innerText || '')) : '';
    }).catch(() => '');
  }
  return String(left || '').trim();
}

/**
 * 清空消息输入框（.w-e-text）。
 * ⚠️ 2026-09-20 实测的坑（比搜索框那个更贵）：
 *   dry-run 会把文案**留在输入框里**（这是 dry-run 的设计），紧接着真发时
 *   `execCommand('insertText')` 是「插入到光标处」**不是覆盖** → 同一段话被写两遍。
 *   实测症状：日志「✓ 已填入 194 字」（= 97×2）、发出去的气泡里整段话重复一次。
 *   所以**每次写入前必须先清空**，并且**写完后严格比对**（见第 5 步的 fill_mismatch）。
 */
async function clearEditor(page) {
  const read = () => page.evaluate(() => {
    const el = document.querySelector('.w-e-text');
    return el ? (el.innerText || '').trim() : '';
  }).catch(() => '');
  const before = await read();          // ⚠️ 必须返回"清空前"的内容，否则残留告警是死代码
  await page.evaluate(() => {
    const el = document.querySelector('.w-e-text');
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false, null);
    if ((el.innerText || '').trim()) {           // 兜底：本体清空 + 触发受控组件更新
      el.innerHTML = '';
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
  }).catch(() => {});
  await sleep(400);
  const after = await read();
  return { before, after };
}


(async () => {
  // ---------- 0) 全局停发标记 ----------
  const stopFlag = path.join(DIR, 'STOP_SEND.flag');
  if (fs.existsSync(stopFlag)) {
    cfg.log(`✗ 存在全局停发标记 ${stopFlag} —— 已中止。确认要恢复请删掉它。`);
    process.exit(7);
  }

  // ---------- 1) 护栏前置（⭐ 多条消息逐条过护栏） ----------
  const msgs = splitMessages(args.text);
  if (!msgs.length) {
    cfg.log('✗ 文案为空 —— 未发送。');
    process.exit(2);
  }
  let allWarns = [];
  for (let mi = 0; mi < msgs.length; mi++) {
    const v = checkText(msgs[mi], args.expectLast || '');
    if (msgs.length > 1) cfg.log(`护栏自检（第 ${mi + 1}/${msgs.length} 条）：${v.level === 'auto' ? '✅ 可发' : '⛔ 转人工'}`);
    else cfg.log(`护栏自检：${v.level === 'auto' ? '✅ 可发' : '⛔ 转人工'}`);
    v.warns.forEach(w => cfg.log('   ⚠️  ' + w));
    allWarns = allWarns.concat(v.warns.map(w => msgs.length > 1 ? `[第${mi + 1}条] ${w}` : w));
    if (v.level !== 'auto') {
      v.blocks.forEach(b => cfg.log('   ⛔ ' + b));
      cfg.log('✗ 护栏拦下，未发送。改文案后再来（没有绕过开关）。');
      logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'blocked_by_guard', blocks: v.blocks, warns: v.warns });
      process.exit(5);
    }
  }
  const verdict = { warns: allWarns, level: 'auto' };

  if (msgs.length > 1) cfg.log(`— 共 ${msgs.length} 条（短钩子连发，第 1 条 ${msgs[0].length} 字 / 第 2 条 ${msgs[1].length} 字）`);
  cfg.log(`— 目标会话：「${args.to}」 ${args.confirm ? '【真发】' : '【dry-run 只填不发】'}`);

  // ---------- 2) 挂到常驻浏览器（自动拉起；共用同一个登录态） ----------
  const { browser, page } = await cdp.attach({ url: IM_URL });

  const logged = await cdp.ensureLoggedIn(page);
  if (!logged) {
    cfg.log('✗ 登录态失效：浏览器窗口已开着，请在窗口里登录后重跑本命令。');
    await cdp.detach(browser);
    process.exit(3);
  }
  await sleep(3000);

  // ---------- 3) 定位会话：搜索框优先（Link 端只有搜索这条路可靠） ----------
  let opened = false;
  try {
    // 3.1 点顶部搜索框：先按 placeholder 找，找不到退回本机实测坐标
    let clicked = false;
    try {
      const box = page.locator('input[placeholder*="搜索"], input[placeholder*="客户"]').first();
      if (await box.count()) { await box.click({ timeout: 2500 }); clicked = true; }
    } catch (e) { /* 落到坐标兜底 */ }
    if (!clicked) await page.mouse.click(228, 36).catch(() => {});
    await sleep(600);
    const focused = await page.evaluate(() => {
      const el = document.activeElement;
      return !!(el && (el.tagName === 'INPUT' || el.isContentEditable));
    }).catch(() => false);
    if (!focused) {
      const box = page.locator('input[type="text"]').first();
      if (await box.count()) { await box.click({ timeout: 2500 }).catch(() => {}); }
    }
    const leftover = await clearSearchBox(page);
    if (leftover) cfg.log(`   ⚠️ 搜索框清不掉（残留「${leftover}」），继续但请留意截图`);
    await page.keyboard.type(args.to, { delay: 110 });
    await sleep(4000);
    // 回读搜索框，确认没被拼成「李四李四」
    const typed = await page.evaluate(() => {
      const el = document.activeElement;
      return el && el.value !== undefined ? el.value : '';
    }).catch(() => '');
    if (String(typed).trim() && String(typed).trim() !== args.to) {
      cfg.log(`   ⚠️ 搜索框内容是「${String(typed).trim()}」而不是「${args.to}」，可能重复输入；以名字精确相等的行为准。`);
    }

    const pos = await page.evaluate((nm) => {
      const all = Array.from(document.querySelectorAll('div,span,p,a'));
      // 精确相等才算命中；搜索会同时返回部门/公司名，必须点"名字文本完全相等"的那一行
      const hit = all.filter(e => (e.innerText || '').trim() === nm);
      if (!hit.length) return null;
      const leaf = hit.filter(e => e.children.length === 0);
      const pick = (leaf.length ? leaf : hit)[(leaf.length ? leaf : hit).length - 1];
      const r = pick.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, sameNameCount: hit.length };
    }, args.to);

    if (pos) {
      if (pos.sameNameCount > 1) cfg.log(`⚠️ 命中 ${pos.sameNameCount} 处同名文本，取最后一行 —— 发完请看截图核对是不是本人`);
      await page.mouse.click(pos.x, pos.y);
      await sleep(5000);
      opened = true;
    }
  } catch (e) {
    cfg.log('  搜索定位异常（继续尝试会话列表）：' + (e.message || e));
  }

  // 3.2 搜索没命中 → 退回「全部消息」列表按文本找
  if (!opened) {
    try {
      await page.locator('text=全部消息').first().click({ timeout: 3000 }).catch(() => {});
      await sleep(2500);
      const item = page.locator('.im-conv-list').locator(`text=${args.to}`).first();
      if (await item.count()) { await item.click({ timeout: 5000 }); await sleep(5000); opened = true; }
    } catch (e) { /* 下面统一报错 */ }
  }

  if (!opened) {
    await page.screenshot({ path: path.join(DIR, `send_notfound_${args.to}.png`) }).catch(() => {});
    cfg.log(`✗ 没找到会话「${args.to}」—— 为避免发错人，已中止。截图: send_notfound_${args.to}.png`);
    logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'conversation_not_found', warns: verdict.warns });
    await cdp.detach(browser);
    process.exit(4);
  }
  cfg.log(`✓ 已打开会话「${args.to}」`);

  // ---------- 3.3 会话标题核对（打开后必须先确认右边真是这位客户） ----------
  const headName = await page.evaluate(() => {
    const el = document.querySelector('.chat-head-left .nameTxt') || document.querySelector('.chat-head-left');
    return el ? (el.innerText || '').trim().split('\n')[0] : '';
  }).catch(() => '');
  if (headName && !headName.includes(args.to)) {
    await page.screenshot({ path: path.join(DIR, `send_mismatch_${args.to}.png`) }).catch(() => {});
    cfg.log(`✗ 会话标题是「${headName}」，不是「${args.to}」—— 已中止，绝不发错人。`);
    logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'title_mismatch', gotTitle: headName });
    await cdp.detach(browser);
    process.exit(4);
  }
  cfg.log(`  会话标题：${headName || '(读不到，只能靠 --expect-last 校对)'}`);

  // ---------- 4) 身份校对 + 方向读取 ----------
  const snap = await page.evaluate(() => {
    const c = document.querySelector('.msg-list-container');
    return c ? c.innerText.replace(/\n{2,}/g, '\n').trim() : '';
  });
  const tail = snap.slice(-600);

  if (args.expectLast) {
    const key = String(args.expectLast).trim();
    if (!snap.includes(key)) {
      await page.screenshot({ path: path.join(DIR, `send_mismatch_${args.to}.png`) }).catch(() => {});
      cfg.log(`✗ 身份校对失败：会话里找不到「${key}」—— 可能同名发错人。已中止。截图: send_mismatch_${args.to}.png`);
      logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'identity_mismatch', expectLast: key });
      await cdp.detach(browser);
      process.exit(4);
    }
    cfg.log(`✓ 身份校对通过（命中「${key}」）`);
  } else {
    cfg.log('⚠️ 未传 --expect-last，跳过身份校对。同名客户多的账号建议每次都带上。');
  }

  const lastLine = tail.split('\n').filter(s => s.trim()).slice(-1)[0] || '(空)';
  cfg.log(`  会话末尾：${lastLine.slice(0, 60)}`);
  await page.screenshot({ path: path.join(DIR, `send_target_${args.to}.png`) }).catch(() => {});

  // ---------- 4.5) ⚠️ 重复发送闸门（2026-09-20 新增，用户明确要求"不能连续输入 2 遍"）----------
  // 会话里已经出现过一模一样的文案 → 说明这条已经发过了，**绝不再发第二遍**。
  // 这一闸不依赖任何本地状态文件，所以换电脑、换账号、丢 registry 都一样有效。
  const normChat = s => String(s || '').replace(/\s+/g, '');
  const chatNow = normChat(snap);
  const dupHit = splitMessages(args.text).find(m => normChat(m).length >= 12 && chatNow.includes(normChat(m)));
  if (dupHit) {
    await page.screenshot({ path: path.join(DIR, `send_duplicate_${args.to}.png`) }).catch(() => {});
    cfg.log('✗ 这段文案**在这个会话里已经出现过了** —— 已中止，绝不重复发第二遍。');
    cfg.log(`  命中的是：「${String(dupHit).slice(0, 30)}…」`);
    cfg.log(`  截图：${path.join(DIR, `send_duplicate_${args.to}.png`)}`);
    cfg.log('  说明：确实要再发一条**内容不同**的消息，就改文案；同一条不要连发。');
    logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'already_sent_in_chat' });
    await cdp.detach(browser);
    process.exit(8);
  }

  // ---------- 5) 填入输入框（真实鼠标点击建立焦点，JS focus() 无效） ----------
  const editor = page.locator('.w-e-text').first();
  if (await editor.count() === 0) {
    await page.screenshot({ path: path.join(DIR, 'send_failed.png') }).catch(() => {});
    cfg.log('✗ 找不到输入框 .w-e-text（页面可能改版）—— 已中止，未发送。截图: send_failed.png');
    logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'no_editor' });
    await cdp.detach(browser);
    process.exit(4);
  }
  await editor.click();
  await sleep(500);

  // 5.1 ⚠️ 先清空！输入框可能残留上一次 dry-run 的文案，不清就会写两遍（见 clearEditor 注释）
  const cleared = await clearEditor(page);
  if (cleared.before) cfg.log(`   ⚠️ 输入框原有 ${cleared.before.length} 字残留，已清空（不清就会变成重复发送）`);
  if (cleared.after) cfg.log(`   ⚠️ 输入框仍有 ${cleared.after.length} 字没清掉 —— 靠下一步「全选覆盖写」兜底`);

  // ---------- 5.2~7) 逐条填入 + 校验 + 发送（多条消息循环） ----------
  const sentMsgs = [];
  for (let mi = 0; mi < msgs.length; mi++) {
    const msg = msgs[mi];
    const tag = msgs.length > 1 ? `第 ${mi + 1}/${msgs.length} 条` : '文案';

    // 覆盖式写入：先全选再 insertText —— 双保险，即使 clearEditor 没清干净也不会追加
    await page.evaluate((txt) => {
      const el = document.querySelector('.w-e-text');
      if (!el) return false;
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, txt);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: txt }));
      return true;
    }, msg);
    await sleep(1200);

    const filled = await page.evaluate(() => (document.querySelector('.w-e-text') || {}).innerText || '');
    if (!String(filled).trim()) {
      await page.screenshot({ path: path.join(DIR, 'send_failed.png') }).catch(() => {});
      cfg.log(`✗ ${tag}没填进输入框（execCommand 失败）—— 已中止，未发送。`);
      logSend({ at: new Date().toISOString(), to: args.to, text: args.text, confirmed: args.confirm, result: 'fill_failed', part: mi + 1 });
      await cdp.detach(browser);
      process.exit(4);
    }
    // ⚠️ 严格比对：填进去的必须**一字不差等于**原文。
    //   多一个字就说明被追加了（历史 bug：dry-run 残留 → 整段重复），宁可不发也不能发重复内容。
    const filledTxt = String(filled).trim();
    const expectTxt = String(msg).trim();
    if (filledTxt !== expectTxt) {
      await page.screenshot({ path: path.join(DIR, `send_fillmismatch_${args.to}.png`) }).catch(() => {});
      cfg.log(`✗ ${tag}输入框内容与原文不一致（填了 ${filledTxt.length} 字，应为 ${expectTxt.length} 字）—— 疑似重复/追加，已中止，未发送。`);
      logSend({ at: new Date().toISOString(), to: args.to, text: msg, confirmed: args.confirm, result: 'fill_mismatch', gotLen: filledTxt.length, wantedLen: expectTxt.length, part: mi + 1 });
      await cdp.detach(browser);
      process.exit(4);
    }
    cfg.log(`✓ ${tag}已填入 ${filledTxt.length} 字（与原文完全一致）`);
    await page.screenshot({ path: path.join(DIR, args.confirm ? `send_before_${args.to}.png` : `draft_preview_${args.to}.png`) }).catch(() => {});

    // ---------- 6) 发送闸门 ----------
    if (!args.confirm) {
      cfg.log(`✓ dry-run 完成：${msgs.length > 1 ? `第 ${mi + 1} 条` : '内容'}已填入输入框，**未发送**。`);
      logSend({ at: new Date().toISOString(), to: args.to, text: msg, confirmed: false, result: 'dry_run', warns: verdict.warns, part: mi + 1 });
      break; // dry-run 只填第一条就够看，后续不填（避免多条互相覆盖）
    }

    // ---------- 7) 真发：Link IM 没有发送按钮，纯 Enter ----------
    await editor.press('Enter');
    await sleep(3500);
    await page.screenshot({ path: path.join(DIR, `send_after_${args.to}.png`) }).catch(() => {});

    const afterBox = await page.evaluate(() => (document.querySelector('.w-e-text') || {}).innerText || '');
    const afterChat = await page.evaluate(() => {
      const c = document.querySelector('.msg-list-container');
      return c ? c.innerText.replace(/\n{2,}/g, '\n').trim() : '';
    });
    const boxEmpty = !String(afterBox).trim();
    const inChat = afterChat.includes(String(msg).trim());

    if (boxEmpty && inChat) {
      cfg.log(`✓ ${tag}发送成功（输入框已清空 + 会话里已出现该文案）`);
      sentMsgs.push(mi + 1);
      logSend({ at: new Date().toISOString(), to: args.to, text: msg, confirmed: true, result: 'sent', verified: 'input_cleared+text_in_chat', warns: verdict.warns, screenshot: `send_after_${args.to}.png`, part: mi + 1 });
    } else {
      cfg.log(`✗ ${tag}发送存疑：输入框${boxEmpty ? '已清空' : '仍有内容'}、会话里${inChat ? '已出现' : '没看到'}该文案。`);
      cfg.log('  常见原因：客户已加企微（Link 会阻止发送）。**不会重发**，请人工核对截图后手动补发。');
      logSend({ at: new Date().toISOString(), to: args.to, text: msg, confirmed: true, result: 'uncertain', verified: { boxEmpty, inChat }, warns: verdict.warns, screenshot: `send_after_${args.to}.png`, part: mi + 1 });
      await cdp.detach(browser);
      process.exit(6);
    }

    // 多条之间隔 2–3 秒，像真人打字
    if (mi < msgs.length - 1) {
      await editor.click();
      await sleep(1500);
      await clearEditor(page);
      await sleep(1500);
    }
  }

  if (!args.confirm) {
    cfg.log(`  截图核对：${path.join(DIR, `draft_preview_${args.to}.png`)}`);
    cfg.log('  用户明确确认后，加 --confirm 才会真正发出。');
    await cdp.detach(browser);
    process.exit(0);
  }

  cfg.log(`✓ 全部完成（${sentMsgs.length}/${msgs.length} 条已发出）`);
  await cdp.detach(browser);
  process.exit(0);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
