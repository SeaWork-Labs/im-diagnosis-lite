#!/usr/bin/env node
// im_login_watch.js — 确保登录态就绪（复用常驻浏览器，不再自己起浏览器、不再转发二维码截图）
//
// 2026-09-20 大简化：
//   旧版要自己 launchPersistentContext(headed/headless)、每 5 秒把二维码截图存到 qr_live.png、
//   再靠用户去看静态图扫码 —— 而二维码只有约 30 秒有效，用户"看图→掏手机→打开 App→扫上"
//   普遍超时，所以旧版一直在跟这个 30 秒赛跑。
//   现在浏览器是**常驻的真实窗口**，二维码就实时显示在窗口里，用户直接对着窗口扫即可，
//   脚本只负责：挂上去 → 发现落在登录页就把窗口置顶 → 轮询等登录成功。
//
// 用法: node scripts/im_login_watch.js
// 退出码: 0=已登录  3=等待超时（窗口留着，可随时登录后重跑）
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');

const { DIR, IM_URL } = cfg;
fs.mkdirSync(DIR, { recursive: true });

(async () => {
  const { browser, page } = await cdp.attach({ url: IM_URL });

  const onWait = () => {
    cfg.log('--------------------------------------------------------');
    cfg.log('需要登录 —— 浏览器窗口已弹到最前，请直接在窗口里操作：');
    cfg.log('  ① 扫码：用贝壳/链家 App 扫窗口里**实时显示**的二维码');
    cfg.log('     （约 30 秒有效，失效时页面会自动换新码，窗口里随时可扫）');
    cfg.log('  ② 或点「账号登录」：手机号 / 系统号 + 密码，不受 30 秒限制');
    cfg.log('登录成功后本命令会自动检测到并退出；窗口不会关，后面读/发都复用它。');
    cfg.log('--------------------------------------------------------');
  };

  const ok = await cdp.ensureLoggedIn(page, { onWait });

  if (!ok) {
    cfg.log('✗ 等待登录超时。窗口还开着，登录完再跑一次 bash vendor/linkim/linkim.sh login 即可。');
    await cdp.detach(browser);
    process.exit(3);
  }

  // 存一份首页快照，便于确认登录后的账号/门店对不对
  try {
    fs.writeFileSync(path.join(DIR, 'inbox.html'), await page.content());
    fs.writeFileSync(path.join(DIR, 'inbox.txt'), await page.innerText('body').catch(() => ''));
    await page.screenshot({ path: path.join(DIR, 'after_login.png') });
    cfg.log('✓ 已保存首页快照: inbox.html / inbox.txt / after_login.png');
  } catch (e) {
    cfg.log('登录成功，但保存快照失败（不影响登录态）: ' + (e.message || e));
  }

  cfg.log('✓ 登录态就绪，浏览器保持开启（后面 read / send / reengage 都复用它）。');
  await cdp.detach(browser);
})().catch(e => { cfg.log(' fatal: ' + (e.stack || e.message)); process.exit(2); });
