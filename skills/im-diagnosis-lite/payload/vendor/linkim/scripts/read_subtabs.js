#!/usr/bin/env node
// read_subtabs.js — 一次性补读「客户」下拉下的子标签：未接入/已客/业主
//
// 2026-09-20：改为挂到常驻浏览器上（cdp.attach），跑完不关浏览器。
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');

const { DIR } = cfg;
const sleep = cdp.sleep;
fs.mkdirSync(DIR, { recursive: true });

(async () => {
  const { browser, page } = await cdp.attach();

  const ok = await cdp.ensureLoggedIn(page);
  if (!ok) {
    cfg.log('✗ 登录态失效：请在已开着的浏览器窗口里登录后重跑。');
    await cdp.detach(browser); process.exit(3);
  }
  cfg.log('✓ 登录态有效，尝试展开「客户」下拉');

  const result = {};

  // 1) 找到侧栏「客户」项并点击展开
  const kehu = page.locator('text=客户').first();
  try {
    await kehu.click({ timeout: 3000 });
    await sleep(1500);
  } catch (e) { cfg.log('点击客户失败: ' + e.message); }

  // 2) 逐个点子标签（实测名称：未录客/已录客/业主，2026-09-04）
  for (const t of ['未录客', '已录客', '业主']) {
    try {
      const loc = page.locator(`text=${t}`).first();
      if (await loc.count() === 0) { result[t] = '(未找到该标签)'; continue; }
      await loc.click({ timeout: 3000 });
      await sleep(2500);
      result[t] = await page.evaluate(() => {
        const c = document.querySelector('.im-conv-list');
        return c ? c.innerText.replace(/\n{2,}/g, '\n').trim() : '(无会话列表)';
      });
      cfg.log(`${t}: ${result[t].split('\n')[0]}`);
    } catch (e) {
      result[t] = '读取失败: ' + e.message;
    }
  }

  await page.screenshot({ path: path.join(DIR, 'subtabs.png') });
  fs.writeFileSync(path.join(DIR, 'subtabs_result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await cdp.detach(browser);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
