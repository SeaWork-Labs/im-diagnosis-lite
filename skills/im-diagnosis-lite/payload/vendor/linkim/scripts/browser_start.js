#!/usr/bin/env node
// browser_start.js — 起常驻浏览器 + 确保登录 + 守着不放（`linkim.sh start` 的实现）
//
// 为什么要有"守着"这一段（2026-09-20 实测）：
//   Edge 虽然是 detached + unref 起的，但**本机沙箱会在工具调用结束时回收整棵进程树**，
//   实测跨调用时浏览器必死。所以必须有一个"守护进程"活着把浏览器托住，
//   也就是本脚本要**当后台任务跑**（跟老版 login 必须后台跑是同一个道理）。
//   守护进程活着 → Edge 活着 → 登录态一直是热的 → 读/发/盘点脚本挂上去秒干活。
//
// 用法:
//   node scripts/browser_start.js                    # 默认守 8 小时
//   node scripts/browser_start.js --hold 60          # 只守 60 分钟
//   node scripts/browser_start.js --no-hold          # 不守（跑完即退；仅调试用，浏览器会被回收）
//   node scripts/browser_start.js --headless         # 无窗口（扫码场景别用）
//
// 收工: bash vendor/linkim/linkim.sh stop   （写 CLOSE_BROWSER.flag，本脚本关浏览器后退出）
// 退出码: 0=正常收尾  3=等登录超时

'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');

const argv = process.argv.slice(2);
let url = cfg.IM_URL;
let headless = process.env.IMKE_HEADLESS === '1';
let holdMin = Number(process.env.IMKE_KEEPALIVE_MIN || 8 * 60);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--url') url = argv[++i];
  else if (argv[i] === '--hold') holdMin = Number(argv[++i]);
  else if (argv[i] === '--no-hold') holdMin = 0;
  else if (argv[i] === '--headless') headless = true;
}

const CLOSE_FLAG = path.join(cfg.DIR, 'CLOSE_BROWSER.flag');

(async () => {
  fs.mkdirSync(cfg.DIR, { recursive: true });
  const r = await cdp.ensureBrowser({ url, headless });
  console.log(r.started
    ? `✓ 已拉起常驻浏览器（pid=${r.pid}）`
    : '✓ 常驻浏览器已在运行，直接复用（不重开窗口）');
  console.log('  CDP   : ' + cdp.CDP_URL);
  console.log('  浏览器: ' + cfg.CHROME);
  console.log('  登录态: ' + cfg.PROFILE);

  const { browser, page } = await cdp.attach({ url });
  const logged = await cdp.ensureLoggedIn(page, {
    // ⭐ 这段只在「静默等了 20 秒还没登录」之后才被调用（见 cdp.ensureLoggedIn 的 graceMs）。
    //    用户已经在自己扫了的话，这里根本不会打印 —— 别再一上来就糊一屏提示。
    //    文案统一由 cdp.printLoginGuide() 提供，别在本地再抄一份（会走偏）。
    onWait: () => cdp.printLoginGuide(),
  });

  if (logged) {
    console.log('✓ 登录态就绪：' + page.url());
    try { await page.screenshot({ path: path.join(cfg.DIR, 'after_login.png') }); } catch (e) { /* ignore */ }
  }
  await cdp.detach(browser);

  if (!logged && holdMin <= 0) {
    console.log('✗ 等待登录超时。窗口还开着，你随时能在里面登录；登录完重跑一次本命令。');
    process.exit(3);
  }
  if (!logged) {
    console.log('✗ 等待登录超时。窗口还开着，你可以继续在里面登录；登录完重跑一次本命令即可。');
  }

  if (holdMin <= 0) {
    console.log('--no-hold / hold=0 → 退出（注意：浏览器没了守护进程会被回收）');
    process.exit(logged ? 0 : 3);
  }

  const HOLD_MS = holdMin * 60 * 1000;
  try { fs.unlinkSync(CLOSE_FLAG); } catch (e) { /* 清掉上一轮残留 */ }
  console.log('--------------------------------------------------------');
  console.log(`守护中：浏览器保持开启 ${holdMin} 分钟（读/发/盘点脚本都能挂上来复用这个登录态）`);
  console.log('  ⚠️ 别 kill 本进程 —— 进程一停，浏览器会被一起回收。');
  console.log('  想立刻收工：bash vendor/linkim/linkim.sh stop');
  console.log('--------------------------------------------------------');

  const t0 = Date.now();
  let lastBeat = 0;
  for (;;) {
    if (fs.existsSync(CLOSE_FLAG)) {
      console.log('收到 CLOSE_BROWSER.flag → 关闭浏览器');
      try { fs.unlinkSync(CLOSE_FLAG); } catch (e) { /* ignore */ }
      const s = await cdp.shutdown();
      console.log(s.closed ? '✓ 已关闭' : '浏览器未关干净（' + s.reason + '），可手动关窗口');
      process.exit(0);
    }
    if (!(await cdp.isRunning())) {
      console.log('浏览器已不在（用户手关了窗口？）→ 守护进程收工');
      process.exit(0);
    }
    if (Date.now() - t0 > HOLD_MS) {
      // ⭐ 2026-10-08 关键修复（用户反馈「你为什么老是反复让我扫码，我都没有关后台」）：
      //    旧行为是"守护到期 → 主动把浏览器关掉"。用户明明没关后台，
      //    到点却被他自己的工具关掉了，下次再跑就得重新扫码 —— 这就是"反复扫码"的主因。
      //    现在改成：**到期只让守护进程退出，浏览器原样留着**。
      //    浏览器没了守护进程托着，可能被沙箱回收 —— 但那也比"被自己关掉"强，
      //    且用户手动开的窗口/正在用的页面不会被误杀。
      //    真要关浏览器 → 用 `linkim.sh stop`（那个是用户明确要求收工）。
      console.log(`守护时长到期（${holdMin} 分钟）→ 守护进程退出，浏览器**保持开启**`);
      console.log('  （不再自动关浏览器 —— 免得把你正在用的登录态关掉；');
      console.log('   要真关掉：bash vendor/linkim/linkim.sh stop）');
      process.exit(0);
    }
    if (Date.now() - lastBeat > 5 * 60 * 1000) {
      lastBeat = Date.now();
      const left = Math.max(0, Math.round((HOLD_MS - (Date.now() - t0)) / 60000));
      console.log(`守护中…（还剩约 ${left} 分钟）`);
    }
    await cdp.sleep(5000);
  }
})().catch(e => { console.error('fatal: ' + (e.stack || e.message)); process.exit(2); });
