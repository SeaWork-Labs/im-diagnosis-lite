// shot_report.js — 把诊断报告 HTML 导成 PNG（整页，2x 清晰度）
//
// 为什么不用 Chrome headless --screenshot：
//   ① 那个只能按 window-size 截，长报告会被切；
//   ② 本机实测 sandbox 写文件偶发被拒。
// playwright-core + 系统 Chrome 是这台机器上唯一稳的路子（不需要下载浏览器）。
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

function findChromium() {
  const cands = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

function loadPlaywright() {
  try { return require('playwright-core'); } catch (e) {}
  // 回退到托管工作区
  const guess = process.env.WB_NODE_MODULES
    || path.join(process.env.USERPROFILE || '', '.workbuddy', 'binaries', 'node', 'workspace', 'node_modules');
  try { return require(path.join(guess, 'playwright-core')); } catch (e) {}
  return null;
}

(async () => {
  const src = process.argv[2];
  const out = process.argv[3];
  // 第 4 个参数：视口宽度。报告默认 794（A4）；资料卡传 390（手机竖版）
  const width = parseInt(process.argv[4] || '794', 10) || 794;
  if (!src || !out) { console.error('用法: node shot_report.js <报告.html> <输出.png> [视口宽=794]'); process.exit(1); }

  const pw = loadPlaywright();
  if (!pw) { console.error('SKIP 找不到 playwright-core，跳过出图（报告 HTML 已生成）'); process.exit(3); }
  const exe = findChromium();
  if (!exe) { console.error('SKIP 找不到 Chrome/Edge，跳过出图（报告 HTML 已生成）'); process.exit(3); }

  const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
  const page = await browser.newPage({
    viewport: { width: width, height: Math.round(width * 1.414) },
    deviceScaleFactor: 2,
  });
  const errs = [];
  page.on('pageerror', e => errs.push(String(e)));
  await page.goto('file:///' + path.resolve(src).replace(/\\/g, '/'), { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  // ⚠️ 用 fullPage，不要用 clip —— clip 配 viewport 会报 "Clipped area is outside"
  await page.screenshot({ path: out, fullPage: true });
  const box = await page.evaluate(() => {
    const el = document.querySelector('.page') || document.body;
    return { w: el.scrollWidth, h: el.scrollHeight };
  });
  await browser.close();
  console.log('PNG: ' + out + '  （内容 ' + box.w + 'x' + box.h + ' @2x）');
  console.log('pageErrors: ' + JSON.stringify(errs));
  if (errs.length) process.exit(2);
})();
