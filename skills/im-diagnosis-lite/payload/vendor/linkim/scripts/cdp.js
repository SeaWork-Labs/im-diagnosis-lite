#!/usr/bin/env node
// cdp.js — 常驻浏览器 + CDP 挂载（读 / 发 / 复聊盘点的唯一通道）
//
// 为什么改成这样（2026-09-20）：
//   旧方案每个脚本都自己 chromium.launchPersistentContext() 起一次浏览器，
//   于是出现三个连锁毛病：① login 保持开的窗口会占住同一个 profile，发送脚本起不来（Edge exit 21），
//   必须 login → close → send 三步舞；② 每次跑完就关浏览器，Cookie 一直是"刚登录就断"的状态，
//   隔天必失效；③ 每个动作都要等 7 秒浏览器冷启动。
//   现在改成：**进程外起一个真实 Edge 常驻**（带 --remote-debugging-port），
//   所有脚本用 connectOverCDP 挂上去干活，谁也不关谁。于是——
//     · 没有 profile 抢占，不再需要 close 再发；
//     · 窗口一直开着，登录态就一直是热的；
//     · 脚本秒起，不用等冷启动；
//     · 窗口是你自己的浏览器，随时能手动翻页面，出问题一眼看得见。
//
// 注意：本文件只做「贝壳 A+ 网页端（im.ke.com）」这条路。
//       不接管管理端工作台 / A+ 桌面客户端 SSO —— 就用网页端自己登录。

'use strict';
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');
const cfg = require('./config');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------- 端口 / 版本探测 ----------------
function portOpen(port, timeoutMs = 800) {
  return new Promise(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = ok => { if (!done) { done = true; try { s.destroy(); } catch (e) {} resolve(ok); } };
    s.setTimeout(timeoutMs);
    s.on('connect', () => fin(true));
    s.on('timeout', () => fin(false));
    s.on('error', () => fin(false));
  });
}

function httpGetJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

async function isRunning(port = cfg.CDP_PORT) { return portOpen(port); }

async function cdpVersion(port = cfg.CDP_PORT) {
  try { return await httpGetJson(`http://127.0.0.1:${port}/json/version`); }
  catch (e) { return null; }
}

async function listTargets(port = cfg.CDP_PORT) {
  try { return await httpGetJson(`http://127.0.0.1:${port}/json/list`); }
  catch (e) { return null; }
}

// ---------------- 起浏览器（独立进程，不随本脚本退出） ----------------
function launchBrowser({ url = cfg.IM_URL, headless = false } = {}) {
  const exe = cfg.CHROME;
  if (!fs.existsSync(exe)) throw new Error('找不到浏览器：' + exe + '（可用 IMKE_CHROME 指定）');
  fs.mkdirSync(cfg.PROFILE, { recursive: true });

  // 上次异常退出可能留下 profile 锁，留着会让 Edge 直接静默退出。
  // 注意：只有在确认没有进程占着该 profile 时才清 —— ensureBrowser 已经先探过端口。
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { fs.rmSync(path.join(cfg.PROFILE, f), { force: true }); } catch (e) { /* 清不掉就算了 */ }
  }

  const args = [
    `--remote-debugging-port=${cfg.CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-allow-origins=*',            // Chrome/Edge 111+ 对 CDP websocket 的 Origin 校验
    `--user-data-dir=${cfg.PROFILE}`,
    `--user-agent=${cfg.UA}`,              // UA 必须在启动参数里给：im.ke.com 靠它判 dtsaas
    '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--disable-gpu-sandbox', '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1440,1000',
    `--new-window`, url,
  ];
  if (headless) args.unshift('--headless=new');

  // detached + unref：让 Edge 活在本脚本的进程树之外，脚本跑完它也不关。
  // ⚠️ windowsHide 必须是 false（2026-09-20 实测的坑）：
  //    libuv 会把它翻成 CREATE_NO_WINDOW，Edge 主进程拿不到可见顶层窗口 ——
  //    表现为「进程活着、CDP 通、截图能拿到页面，但用户屏幕上什么都没有」，
  //    于是用户根本无法扫码登录（login_ok.flag 会一直停在改造前的日期）。
  //    排查方法：Get-Process msedge | Where MainWindowHandle -ne 0 数不到我们的进程。
  const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();

  // 记 PID 到文件：shutdown() 的 taskkill 兜底要用。
  // 为什么需要兜底：长守护后 CDP 连接可能已被回收，connectOverCDP 报 404，
  // 只靠 CDP 关不干净（2026-10-08 实测）。
  try {
    fs.mkdirSync(cfg.DIR, { recursive: true });
    fs.writeFileSync(path.join(cfg.DIR, 'browser.pid'), String(child.pid));
  } catch (e) { /* ignore */ }

  return child.pid;
}

async function ensureBrowser({ timeoutMs = 30000, url = cfg.IM_URL, headless = false } = {}) {
  if (await isRunning()) return { started: false, pid: null };
  cfg.log('常驻浏览器未在运行 → 临时拉起一个（' + path.basename(cfg.CHROME) + '，调试端口 ' + cfg.CDP_PORT + '）');
  // ⚠️ 2026-10-08 用户反馈「反复让我扫码」的根因之一就在这里：
  //    没有守护进程托着时，浏览器会在本次命令结束时被沙箱回收，
  //    下一个命令又得重新拉 → 又回到登录页 → 用户就得再扫一次。
  //    所以这句提示必须说清「重开会丢登录态，请用 start 让窗口常驻」。
  cfg.log('  ⚠️ 没有守护进程托着，这个浏览器会在本次命令结束时被回收。');
  cfg.log('     登录态通常还在（profile 在磁盘上），但窗口会关掉 ——');
  cfg.log('     想让它一直热着、不再反复登录，请用后台任务跑：');
  cfg.log('       bash vendor/linkim/linkim.sh start');
  const pid = launchBrowser({ url, headless });
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await portOpen(cfg.CDP_PORT, 900)) {
      const v = await cdpVersion();
      if (v) return { started: true, pid };
    }
    await sleep(400);
  }
  throw new Error('浏览器启动超时：CDP 端口 ' + cfg.CDP_PORT + ' 未就绪。可手动跑 bash linkim.sh start 看窗口是否弹出。');
}

// ---------------- 挂载 ----------------
// ⚠️ 判据演进史（别再退回去）：
//   最早只判 `/login\.ke\.com/`。但实测（2026-10-08 用户反馈"反复让我扫码"）：
//   im.ke.com 是 SPA，**未登录时它不一定跳 login.ke.com** —— 有时停在 im.ke.com
//   原地渲染一个登录框。这时纯 URL 判据会返回 false（"已登录"），
//   于是下面 ensureLoggedIn 直接 return true → 后续脚本挂上去全是空数据；
//   而换一个判据又可能反过来把"已登录"误判成"未登录" → 又提示扫码。
//   所以现在改成 **URL 判据 + 页面内容判据** 双保险（isLoggedIn 里做）。
function isLoginUrl(u) {
  const s = String(u || '');
  return /login\.ke\.com/.test(s) || /^https?:\/\/[^/]*ke\.com\/login(\?|$|\/)/.test(s);
}

/** 页面侧自检：看 DOM 里有没有登录框 / 有没有 IM 主界面。 */
const JS_LOGIN_PROBE = `(() => {
  try {
    const url = location.href || '';
    // ① URL 已经是登录域名 → 确定没登录
    if (/login\\.ke\\.com/.test(url)) return 'login';
    // ② 出现密码输入框 / 「账号登录」/ 二维码容器 → 没登录
    const hasPwd = !!document.querySelector('input[type=password]');
    const txt = (document.body && document.body.innerText) || '';
    const hasQr = !!document.querySelector('canvas, .qrcode, [class*=qrcode], [class*=qr-code]');
    if (hasPwd) return 'login';
    if (/账号登录|手机号登录|扫码登录|请登录/.test(txt) && txt.length < 3000) return 'login';
    // ③ 出现 IM 主界面骨架 → 已登录
    if (document.querySelector('.im-conv-list, .msg-list-container, .chat-head-left')) return 'in';
    // ④ 落款兜底：页面有"当前浏览器不支持访问"= UA 没带 dtsaas（不是登录问题）
    if (/当前浏览器不支持访问/.test(txt)) return 'unsupported';
    return hasQr ? 'maybe_login' : 'unknown';
  } catch (e) { return 'unknown'; }
})()`;

/**
 * 综合判定"这个页面到底登录了没"。
 * 返回 true=已登录。
 * ⚠️ 只在 isLoginUrl 判失败（疑似已登录）时才探 DOM —— 省掉每次一次 evaluate。
 */
async function probeLoggedIn(page) {
  let r = 'unknown';
  try { r = await page.evaluate(JS_LOGIN_PROBE); } catch (e) { r = 'unknown'; }
  if (r === 'in') return true;
  if (r === 'login') return false;
  // maybe_login（看见二维码容器）：大概率是登录页
  if (r === 'maybe_login') return false;
  // unsupported / unknown：**不算登录失效**（可能是页面还没渲染完，或 UA 问题）
  //   → 返回 null 让调用方"再等等看"，别急着判定失败
  return null;
}

async function pickPage(ctx, url) {
  const pages = ctx.pages().filter(p => { try { return !p.isClosed(); } catch (e) { return false; } });
  const biz = pages.find(p => /im\.ke\.com/.test(p.url()));
  const login = pages.find(p => isLoginUrl(p.url()));
  let p = biz || login || pages.find(x => x.url() === 'about:blank') || pages[0];
  if (!p) p = await ctx.newPage();
  if (!/im\.ke\.com|login\.ke\.com/.test(p.url())) {
    await p.goto(url, { waitUntil: 'load', timeout: 45000 }).catch(e => cfg.log('导航告警：' + e.message));
  }
  // ⚠️ 2026-10-08：**不要**在页面已停在 im.ke.com 时再 goto 一次。
  //    旧代码只在 URL 不含 im.ke.com/login.ke.com 时才导航，这是对的，保留。
  //    但注意：若已登录却被跳到了 login.ke.com，这里也不会切回 im.ke.com ——
  //    由外层 ensureLoggedIn 判断；登录成功后页面会自己跳回去。
  // 等页面落定：im.ke.com → login.ke.com 是一次跳转，跳转途中 evaluate 会报
  // "Execution context was destroyed"，调用方拿到 page 后立刻取数就会踩到。
  await p.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
  return p;
}

/**
 * 挂到常驻浏览器上，返回 { browser, ctx, page }。
 * ⚠️ 拿到的 browser 是"连上去"的，不是我们起的 —— 收尾只 detach()，别 close 掉。
 */
async function attach({ url = cfg.IM_URL, needPage = true, timeout = 20000 } = {}) {
  await ensureBrowser({ url });
  let browser;
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cfg.CDP_PORT}`, { timeout });
  } catch (e) {
    throw new Error('挂不上常驻浏览器（CDP 连接失败）：' + (e.message || e) +
      '\n  处理：bash vendor/linkim/linkim.sh stop 之后 bash vendor/linkim/linkim.sh start');
  }
  const ctx = browser.contexts()[0] || await browser.newContext();
  const page = needPage ? await pickPage(ctx, url) : null;
  if (page) { try { await page.bringToFront(); } catch (e) { /* 后台窗口也照样能干活 */ } }
  return { browser, ctx, page };
}

/**
 * 收尾：只断开 CDP 连接，**不关浏览器**。
 * Playwright 对 connectOverCDP 得来的 browser，close() 的语义就是"断开"，
 * 但为防不同版本行为不一致，这里不依赖它 —— 直接断开底层连接。
 */
async function detach(browser) {
  if (!browser) return;
  try { await browser.close(); } catch (e) { /* 断开失败不影响已完成的活 */ }
}

/** 真正关掉常驻浏览器（用户明确要求收尾时才调，走 CDP 的 Browser.close） */
async function shutdown() {
  if (!(await isRunning())) return { closed: false, reason: 'not_running' };
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cfg.CDP_PORT}`, { timeout: 8000 });
    const sess = await browser.newBrowserCDPSession().catch(() => null);
    if (sess) await sess.send('Browser.close').catch(() => {});
    else await browser.close().catch(() => {});
  } catch (e) {
    // 2026-10-08：长守护（如 --hold 3，或跑了几分钟）之后 CDP 连接常已被回收，
    // 这里 connectOverCDP 会报 404。**这不代表关闭失败** —— 后面还有兜底和复查。
    cfg.log('（CDP 直连关闭未成功，走兜底：' + (e.message || e).split('\n')[0].slice(0, 80) + '）');
  }

  // 复查要重试：Edge 进程树退出需要几秒，只等 1.8 秒会误判成 still_running
  // （2026-10-08 实测：端口其实已释放，但报"未关干净"）。
  for (let i = 0; i < 6; i++) {
    await sleep(1000);
    if (!(await isRunning())) return { closed: true };
  }

  // 还活着 → taskkill 兜底（纯 Windows 自带命令，**不用 PowerShell**：
  // 嵌套引号在 execSync 里极易翻车，且安全策略不鼓励从脚本里调 powershell.exe）
  cfg.log('仍占着端口 → 用 taskkill 兜底关闭');
  try {
    const { execSync } = require('child_process');
    const pidFile = path.join(cfg.DIR, 'browser.pid');
    let pid = null;
    try { pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10); } catch (e) { /* ignore */ }
    if (pid && Number.isFinite(pid)) {
      // /T 连子进程一起杀（Edge 是进程树）；/F 强制
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore', timeout: 15000 });
    }
  } catch (e) { /* ignore */ }

  for (let i = 0; i < 5; i++) {
    await sleep(1000);
    if (!(await isRunning())) return { closed: true };
  }
  return { closed: false, reason: 'still_running' };
}

// ---------------- 登录态 ----------------
/**
 * 统一的登录引导文案（2026-10-08 用户定的版式）。
 * 所有需要登录的脚本都走这一份，别各写各的。
 * ⚠️ 只在「静默等待超时」之后调用，不要一弹窗就打。
 */
function printLoginGuide() {
  cfg.log('');
  cfg.log('还没检测到登录，按下面来（30 秒）：');
  cfg.log('');
  cfg.log('① 复制这个链接到浏览器打开：https://im.ke.com/');
  cfg.log('② 用 Link App 或 企业微信 扫页面上的二维码');
  cfg.log('（不想扫码就点「账号登录」，输手机号+密码，没有时间限制）');
  cfg.log('扫完页面保持打开就行，我这边会自动接上。');
  cfg.log('');
  cfg.log('❌ 不要对着截图扫 —— 码 30 秒一换，截图传到你这儿就已经过期了。');
  cfg.log('');
}

/**
 * 确认处于登录后状态。
 *
 * ⭐ 交互顺序（2026-10-08 用户要求改）：
 *   ① 先判登录态 —— **热着就直接返回，不弹窗、不打扰**（这一步原本就有，保持）
 *   ② 落在登录页 → 把窗口顶到最前 → **先静默等你 graceMs 毫秒**（默认 20 秒）
 *      用户可能自己就在扫，或浏览器窗口本来就开着，不用每次都糊一屏提示
 *   ③ graceMs 到点还没登录 → **这时才**打引导文案（onWait），并继续轮询到 waitMs
 *
 *   旧行为是「弹窗 + 立刻打引导」，用户觉得啰嗦 —— 他已经在扫了还要看一屏说明。
 *
 * 返回 true=已登录；false=等待超时。
 */
async function ensureLoggedIn(page, {
  waitMs = cfg.LOGIN_WAIT_MS,
  graceMs = 20000,      // 先静默等这段，超时才给引导
  onWait,
  quiet = false,
} = {}) {
  await page.waitForTimeout(4000);                       // SPA 渲染余量
  try { await page.bringToFront(); } catch (e) { /* ignore */ }

  // ⭐ 判定顺序（2026-10-08 修复"反复让我扫码"）：
  //   ① URL 不在登录域名 → 还要探一次 DOM 确认真的进去了（防 SPA 停在 im.ke.com 但其实没登录）
  //   ② 探到 IM 主界面 → 视为已登录，**一个字都不打**，直接返回
  //   ③ 探不出来（unknown / unsupported）→ 视为"可能已登录"，也直接返回
  //      —— 宁可让后续脚本自己去取数时失败，也不要在这里误报"请扫码"，
  //         因为误报的代价是用户白扫一次码，而漏报的代价只是重跑一次。
  if (!isLoginUrl(page.url())) {
    const probed = await probeLoggedIn(page);
    if (probed === false) {
      if (!quiet) cfg.log('页面停在 im.ke.com 但探到登录框 → 需要登录');
    } else {
      writeLoginFlag();
      return true;
    }
  }

  const t0 = Date.now();
  let announced = false;

  while (Date.now() - t0 < waitMs) {
    await page.waitForTimeout(2000);
    let okUrl = !isLoginUrl(page.url());
    if (okUrl) {
      const probed = await probeLoggedIn(page);
      // 只有明确探到"登录框"才认为没登录；探不出来就算过
      okUrl = probed !== false;
    }
    if (okUrl) {
      writeLoginFlag();
      if (!quiet && announced) cfg.log('✓ 登录成功：' + page.url());
      return true;
    }
    // 过了宽限期还没登录 → 这时候才输出引导（只输出一次）
    if (!announced && Date.now() - t0 >= graceMs) {
      announced = true;
      if (onWait) onWait(page.url());
      else if (!quiet) printLoginGuide();
    }
  }
  return false;
}

function writeLoginFlag() {
  try {
    fs.mkdirSync(cfg.DIR, { recursive: true });
    fs.writeFileSync(path.join(cfg.DIR, 'login_ok.flag'), new Date().toISOString());
  } catch (e) { /* ignore */ }
}

// ---------------- 会话列表：滚动加载更多 ----------------
const JS_COUNT_ROWS = `(() => {
  const c = document.querySelector('.im-conv-list');
  const t = c ? c.innerText : '';
  return t.length;
})()`;

/**
 * 把左侧会话列表尽量撑满（虚拟列表，必须逐步滚才会把后面的行渲染出来）。
 * 返回本次实际 DOM 文本长度，便于判断是否还有更多。
 */
async function growConvList(page, { rounds = cfg.REENGAGE.SCROLL_ROUNDS, pause = 1000, onRound } = {}) {
  let last = -1;
  for (let i = 0; i < rounds; i++) {
    const before = await page.evaluate(JS_COUNT_ROWS).catch(() => 0);
    await page.evaluate(() => {
      const c = document.querySelector('.im-conv-list');
      if (c) { c.scrollTop = c.scrollHeight; return; }
      window.scrollTo(0, document.body.scrollHeight);
    }).catch(() => {});
    await page.waitForTimeout(pause);
    const after = await page.evaluate(JS_COUNT_ROWS).catch(() => 0);
    if (onRound) onRound(i, after);
    if (after <= before && after === last) break;
    last = after;
  }
  return last;
}

module.exports = {
  sleep, portOpen, httpGetJson, isRunning, cdpVersion, listTargets,
  launchBrowser, ensureBrowser, attach, detach, shutdown,
  isLoginUrl, probeLoggedIn, ensureLoggedIn, writeLoginFlag, printLoginGuide,
  growConvList, JS_COUNT_ROWS,
  CDP_PORT: cfg.CDP_PORT,
  get CDP_URL() { return `http://127.0.0.1:${cfg.CDP_PORT}`; },
};

// ---------------- CLI（bash linkim.sh cdp <op> 会用） ----------------
if (require.main === module) {
  (async () => {
    const op = process.argv[2] || 'status';
    if (op === 'up') {
      const r = await ensureBrowser({});
      console.log(r.started ? '已拉起常驻浏览器 pid=' + r.pid : '常驻浏览器本来就在跑');
      console.log('CDP: ' + module.exports.CDP_URL);
    } else if (op === 'down') {
      const r = await shutdown();
      console.log(r.closed ? '已关闭常驻浏览器' : '未关闭（' + r.reason + '）');
    } else {
      const up = await isRunning();
      console.log('CDP 端口 ' + cfg.CDP_PORT + ' : ' + (up ? '在跑' : '没跑'));
      if (up) {
        const v = await cdpVersion();
        if (v) console.log('浏览器: ' + (v.Browser || '?'));
        const ts = await listTargets();
        (ts || []).filter(t => t.type === 'page').forEach(t => console.log('  page | ' + (t.title || '').slice(0, 30) + ' | ' + (t.url || '').slice(0, 70)));
      }
      console.log('浏览器二进制: ' + cfg.CHROME);
      console.log('登录态目录  : ' + cfg.PROFILE);
    }
  })().catch(e => { console.error('fatal: ' + (e.message || e)); process.exit(2); });
}
