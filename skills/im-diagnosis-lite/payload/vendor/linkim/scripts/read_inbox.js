#!/usr/bin/env node
// read_inbox.js — 读取 im.ke.com：会话列表 + 首个会话的消息全文
//
// 2026-09-20 改造：不再自己 launchPersistentContext（会与常驻窗口抢 profile），
//   改为挂到常驻浏览器上干活；跑完只断开连接，**不关浏览器**。
//
// 用法: NODE_PATH=<托管node>/node_modules IMKE_OUT=<输出目录> node scripts/read_inbox.js
// 退出码: 0=成功  2=脚本异常  3=登录态失效（等扫码超时）
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');

const { DIR, TABS } = cfg;
const sleep = cdp.sleep;
fs.mkdirSync(DIR, { recursive: true });

(async () => {
  const { browser, page } = await cdp.attach();

  const ok = await cdp.ensureLoggedIn(page);
  if (!ok) {
    cfg.log('✗ 登录态失效：窗口已开着，请在窗口里登录后重跑本命令。');
    await cdp.detach(browser);
    process.exit(3);
  }
  cfg.log('✓ 登录态有效，开始读取会话');
  await sleep(2500);

  const result = { readAt: new Date().toISOString(), tabs: {}, conversation: null };

  result.tabs['全部消息'] = await page.evaluate(() => {
    const c = document.querySelector('.im-conv-list');
    return c ? c.innerText.replace(/\n{2,}/g, '\n').trim() : '(无会话)';
  });

  // 2) 点开第一个会话并滚到底触发懒加载
  try {
    await sleep(2000);
    const items = page.locator('.im-conv-list').locator('css=*');
    if (await items.count() > 1) {
      await items.nth(1).click({ timeout: 5000 }).catch(async () => { await page.mouse.click(300, 200); });
    } else {
      await page.mouse.click(300, 200);
    }
    await sleep(4000);
    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => {
        const c = document.querySelector('.msg-list-container');
        if (c) c.scrollTop = c.scrollHeight;
      });
      await sleep(1500);
    }
    result.conversation = await page.evaluate(() => {
      const c = document.querySelector('.msg-list-container');
      return c ? c.innerText : '(未打开会话)';
    });
    await page.screenshot({ path: path.join(DIR, 'conversation.png') });
  } catch (e) {
    result.conversation = '打开会话失败: ' + e.message;
  }

  fs.writeFileSync(path.join(DIR, 'inbox_result.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(DIR, 'conv_full.txt'), result.conversation || '');
  cfg.log('✓ 已写入 inbox_result.json / conv_full.txt / conversation.png');

  const lines = Object.entries(result.tabs).map(([k, v]) => `  ${k}: ${v.split('\n')[0] || v}`);
  console.log('--- 各标签首个会话 ---\n' + lines.join('\n'));
  console.log('\n--- 会话消息（末 20 行）---\n' +
    (result.conversation || '').split('\n').filter(s => s.trim()).slice(-20).join('\n'));

  await cdp.detach(browser);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
