#!/usr/bin/env node
// env.js — 跨机环境解析与自愈（所有脚本共用）
//
// 为什么需要它（2026-09-20）：
//   这个技能要发给别人用，而别人的电脑上：
//     · Edge 可能装在 Program Files 而不是 Program Files (x86)
//     · 可能只有 Chrome，甚至只有 Chromium
//     · node 可能是 WorkBuddy 托管的、也可能是系统装的
//     · playwright-core 可能压根没装
//     · 用户目录名各不相同（不假设任何固定用户名）
//   以前这些路径是硬编码的，换台机器就报 "找不到浏览器"，很难自查。
//   现在统一收敛到这里：**多候选自动探测 → 缓存到 env.json → 允许手工覆盖 → 缺依赖自动装**。
//
// 解析优先级（高 → 低）：
//   ① 环境变量（IMKE_CHROME / IMKE_NODE_PATH / IMKE_CDP_PORT / IMDIAG_HOME）
//   ② <IMDIAG_HOME>/env.json 里的手工值     ← 这是"路径实在不一样"时的兜底开关
//   ③ 本模块自动探测
//
// 用法：
//   node scripts/env.js              打印环境报告（doctor）
//   node scripts/env.js --json       输出机器可读 JSON
//   node scripts/env.js --fix        缺什么就装什么（playwright-core / chromium）
//   node scripts/env.js --write      把当前探测结果固化进 env.json（锁死路径用）

'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

// ---------- 目录：登录态与产出，一律放技能目录之外 ----------
const IMDIAG_HOME = (() => {
  const v = process.env.IMDIAG_HOME;
  if (v) return path.resolve(v);
  return path.join(HOME, '.workbuddy', 'im-diagnosis');
})();
const ENV_FILE = path.join(IMDIAG_HOME, 'env.json');

function readOverride() {
  try { return JSON.parse(fs.readFileSync(ENV_FILE, 'utf-8')); } catch (e) { return {}; }
}
const OV = readOverride();

function exists(p) { try { return !!p && fs.existsSync(p); } catch (e) { return false; } }
function firstExisting(list) { for (const p of list) if (exists(p)) return p; return null; }
function firstDirWith(base, sub) {
  for (const b of base) if (exists(path.join(b, sub))) return b;
  return null;
}

// ---------- ① 浏览器二进制 ----------
// 顺序：环境变量 → env.json → 平台常规安装位置 → 注册表 → PATH
function winProgramDirs() {
  return [
    process.env['ProgramFiles(x86)'],
    process.env.ProgramFiles,
    process.env.ProgramW6432,
    process.env.LOCALAPPDATA,
    'C:\\Program Files (x86)',
    'C:\\Program Files',
  ].filter(Boolean);
}

function browserCandidates() {
  const out = [];
  if (IS_WIN) {
    for (const d of winProgramDirs()) {
      out.push(path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      out.push(path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      out.push(path.join(d, 'Chromium', 'Application', 'chrome.exe'));
    }
    if (process.env.LOCALAPPDATA) {
      out.push(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      out.push(path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    // Chromium 内核的国产壳，极端情况下也能用
    for (const d of winProgramDirs()) {
      out.push(path.join(d, 'Microsoft', 'EdgeWebView', 'Application', 'msedgewebview2.exe'));
    }
  } else if (IS_MAC) {
    out.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    out.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    out.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    out.push(path.join(HOME, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'));
  } else {
    for (const n of ['microsoft-edge', 'microsoft-edge-stable', 'google-chrome',
                     'google-chrome-stable', 'chromium', 'chromium-browser']) {
      const p = which(n);
      if (p) out.push(p);
    }
  }
  return out;
}

function which(cmd) {
  try {
    const finder = IS_WIN ? 'where' : 'which';
    const r = execFileSync(finder, [cmd], { encoding: 'utf-8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = String(r).split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0];
    return first || null;
  } catch (e) { return null; }
}

/** 注册表兜底：显式安装但不在常规目录时用 */
function browserFromRegistry() {
  if (!IS_WIN) return null;
  const keys = [
    ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe', ''],
    ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe', ''],
    ['HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe', ''],
    ['HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\chrome.exe', ''],
  ];
  for (const [k] of keys) {
    try {
      const r = execFileSync('reg', ['query', k, '/ve'], { encoding: 'utf-8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
      const m = String(r).match(/REG_SZ\s+(.+?)\s*$/m);
      if (m && exists(m[1].trim())) return m[1].trim().replace(/^"|"$/g, '');
    } catch (e) { /* 没这个键 */ }
  }
  return null;
}

function resolveBrowser({ quiet = false } = {}) {
  if (process.env.IMKE_CHROME && exists(process.env.IMKE_CHROME)) {
    return { path: process.env.IMKE_CHROME, from: 'env:IMKE_CHROME' };
  }
  if (OV.chrome && exists(OV.chrome)) return { path: OV.chrome, from: 'env.json' };
  const hit = firstExisting(browserCandidates());
  if (hit) return { path: hit, from: 'auto' };
  const reg = browserFromRegistry();
  if (reg) return { path: reg, from: 'registry' };
  // 最后兜底：playwright 自带的 chromium（只有装了 playwright 才有）
  const pw = playwrightBrowserPath();
  if (pw) return { path: pw, from: 'playwright-bundled' };
  if (!quiet) {
    console.log('  [!] 没找到 Edge / Chrome。');
    console.log('      装一个 Edge（最省事），或在 env.json 里写 "chrome": "<你的浏览器 exe 全路径>"');
  }
  return { path: null, from: null };
}

function playwrightBrowserPath() {
  const cands = [];
  if (IS_WIN) cands.push(path.join(HOME, 'AppData', 'Local', 'ms-playwright'));
  else if (IS_MAC) cands.push(path.join(HOME, 'Library', 'Caches', 'ms-playwright'));
  else cands.push(path.join(HOME, '.cache', 'ms-playwright'));
  for (const base of cands) {
    if (!exists(base)) continue;
    let dirs = [];
    try { dirs = fs.readdirSync(base); } catch (e) { continue; }
    for (const d of dirs.filter(x => /^chromium/.test(x))) {
      const rel = IS_MAC
        ? 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'
        : (IS_WIN ? 'chrome-win/chrome.exe' : 'chrome-linux/chrome');
      const p = path.join(base, d, rel);
      if (exists(p)) return p;
    }
  }
  return null;
}

// ---------- ② node_modules（要含 playwright-core） ----------
function nodeModulesCandidates() {
  const out = [];
  const base = path.join(HOME, '.workbuddy', 'binaries', 'node');
  out.push(path.join(base, 'workspace', 'node_modules'));
  const vdir = path.join(base, 'versions');
  if (exists(vdir)) {
    let ds = [];
    try { ds = fs.readdirSync(vdir).sort().reverse(); } catch (e) { ds = []; }
    for (const d of ds) out.push(path.join(vdir, d, 'node_modules'));
  }
  // 全局 npm 根
  const g = npmGlobalRoot();
  if (g) out.push(path.join(g, 'node_modules'), g);
  // 技能目录向上若干层（有人在项目里装了依赖）
  let cur = path.resolve(__dirname, '..', '..', '..', '..');
  for (let i = 0; i < 4 && cur && cur !== path.dirname(cur); i++) {
    out.push(path.join(cur, 'node_modules'));
    cur = path.dirname(cur);
  }
  return out;
}

function npmGlobalRoot() {
  try {
    const npm = npmCmd();
    if (!npm) return null;
    const r = execFileSync(npm, ['root', '-g'], { encoding: 'utf-8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'], shell: false });
    const p = String(r).trim();
    return exists(p) ? p : null;
  } catch (e) { return null; }
}

function resolveNodeModules({ quiet = false } = {}) {
  if (process.env.IMKE_NODE_PATH && exists(path.join(process.env.IMKE_NODE_PATH, 'playwright-core'))) {
    return { dir: process.env.IMKE_NODE_PATH, from: 'env:IMKE_NODE_PATH' };
  }
  if (OV.nodeModules && exists(path.join(OV.nodeModules, 'playwright-core'))) {
    return { dir: OV.nodeModules, from: 'env.json' };
  }
  const hit = firstDirWith(nodeModulesCandidates(), 'playwright-core');
  if (hit) return { dir: hit, from: 'auto' };
  if (!quiet) {
    console.log('  [!] 没找到 playwright-core（发送/读取脚本依赖它）。');
    console.log('      在 env.json 里写 "nodeModules": "<含 playwright-core 的 node_modules 目录>" 可手工指定。');
  }
  return { dir: null, from: null };
}

// ---------- ③ node 自身 ----------
function resolveNode() {
  if (process.env.IMKE_NODE && exists(process.env.IMKE_NODE)) return { path: process.env.IMKE_NODE, from: 'env:IMKE_NODE' };
  if (OV.node && exists(OV.node)) return { path: OV.node, from: 'env.json' };
  const base = path.join(HOME, '.workbuddy', 'binaries', 'node', 'versions');
  if (exists(base)) {
    let ds = [];
    try { ds = fs.readdirSync(base); } catch (e) { ds = []; }
    const verKey = s => s.split(/[.\-]/).map(x => parseInt(x, 10) || 0);
    ds.sort((a, b) => { const A = verKey(a), B = verKey(b); for (let i = 0; i < Math.max(A.length, B.length); i++) { const d = (B[i] || 0) - (A[i] || 0); if (d) return d; } return 0; });
    for (const d of ds) {
      const p = path.join(base, d, IS_WIN ? 'node.exe' : 'bin/node');
      if (exists(p)) return { path: p, from: 'managed' };
    }
  }
  const w = which('node');
  if (w) return { path: w, from: 'PATH' };
  return { path: process.execPath, from: 'self' };
}

function npmCmd() {
  const dir = path.dirname(resolveNode().path);
  const cands = IS_WIN
    ? [path.join(dir, 'npm.cmd'), path.join(dir, 'npm')]
    : [path.join(dir, 'npm')];
  const hit = firstExisting(cands);
  if (hit) return hit;
  return which(IS_WIN ? 'npm.cmd' : 'npm');
}

// ---------- ④ python（报告自检脚本用） ----------
function resolvePython() {
  if (process.env.IMKE_PYTHON && exists(process.env.IMKE_PYTHON)) return { path: process.env.IMKE_PYTHON, from: 'env:IMKE_PYTHON' };
  if (OV.python && exists(OV.python)) return { path: OV.python, from: 'env.json' };
  const base = path.join(HOME, '.workbuddy', 'binaries', 'python', 'versions');
  if (exists(base)) {
    let ds = [];
    try { ds = fs.readdirSync(base); } catch (e) { ds = []; }
    ds.sort().reverse();
    const cands = [];
    for (const d of ds) {
      cands.push(path.join(base, d, IS_WIN ? 'python.exe' : 'bin/python3'));
      cands.push(path.join(base, d, IS_WIN ? 'python.exe' : 'bin/python'));
    }
    const hit = firstExisting(cands);
    if (hit) return { path: hit, from: 'managed' };
  }
  const w = which(IS_WIN ? 'python' : 'python3');
  if (w) return { path: w, from: 'PATH' };
  return { path: null, from: null };
}

// ---------- ⑤ 自动安装 ----------
function run(cmd, args, timeout = 300000) {
  try {
    const r = execFileSync(cmd, args, { encoding: 'utf-8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, out: String(r) };
  } catch (e) {
    return { ok: false, out: String((e.stdout || '') + (e.stderr || '') || e.message) };
  }
}

function installPlaywrightCore() {
  const npm = npmCmd();
  const nodeDir = resolveNode().path;
  const target = path.join(HOME, '.workbuddy', 'binaries', 'node', 'workspace');
  if (!npm) return { ok: false, msg: '找不到 npm（node 旁边应该有 npm.cmd）' };
  fs.mkdirSync(target, { recursive: true });
  console.log('  [*] 正在安装 playwright-core → ' + path.join(target, 'node_modules'));
  const r = run(npm, ['--prefix', target, 'install', 'playwright-core', '--no-audit', '--no-fund']);
  const dir = path.join(target, 'node_modules');
  if (exists(path.join(dir, 'playwright-core'))) return { ok: true, dir, msg: 'playwright-core 安装成功' };
  return { ok: false, msg: '安装失败：' + r.out.trim().slice(0, 300) + '\n      node=' + nodeDir + '\n      npm =' + npm };
}

function installBundledChromium() {
  // 连 Edge/Chrome 都没有时的最后手段：装完整 playwright 并下载 chromium。
  const npm = npmCmd();
  const target = path.join(HOME, '.workbuddy', 'binaries', 'node', 'workspace');
  if (!npm) return { ok: false, msg: '找不到 npm' };
  fs.mkdirSync(target, { recursive: true });
  console.log('  [*] 本机没有 Edge/Chrome → 尝试用 playwright 下载 chromium（约 130MB，会慢）');
  let r = run(npm, ['--prefix', target, 'install', 'playwright', '--no-audit', '--no-fund']);
  const cli = path.join(target, 'node_modules', 'playwright', 'cli.js');
  if (!exists(cli)) return { ok: false, msg: 'playwright 安装失败：' + r.out.trim().slice(0, 300) };
  r = run(process.execPath, [cli, 'install', 'chromium']);
  const p = playwrightBrowserPath();
  if (p) return { ok: true, path: p, msg: 'chromium 已下载：' + p };
  return { ok: false, msg: 'chromium 下载失败：' + r.out.trim().slice(0, 300) };
}

// ---------- 汇总 ----------
function probe({ quiet = true } = {}) {
  const browser = resolveBrowser({ quiet });
  const mods = resolveNodeModules({ quiet });
  const node = resolveNode();
  const python = resolvePython();
  return {
    platform: process.platform,
    imdiagHome: IMDIAG_HOME,
    envFile: ENV_FILE,
    node,
    npm: npmCmd(),
    nodeModules: mods,
    browser,
    python,
    cdpPort: parseInt(process.env.IMKE_CDP_PORT, 10) || OV.cdpPort || 9333,
    ok: !!(browser.path && mods.dir),
    fallback: !mods.dir ? 'raw-cdp' : null,   // 没有 playwright-core → 走 cdpraw.js 零依赖通道
  };
}

function writeEnvJson(rep) {
  const data = {
    _comment: 'IM聊天诊断 · 本机环境锁定文件。路径跟别人不一样时，改这里即可（技能不需要改）。删掉本文件会自动重新探测。',
    chrome: rep.browser.path || '',
    node: rep.node.path || '',
    nodeModules: rep.nodeModules.dir || '',
    python: rep.python.path || '',
    cdpPort: rep.cdpPort,
    writtenAt: new Date().toISOString(),
  };
  fs.mkdirSync(IMDIAG_HOME, { recursive: true });
  fs.writeFileSync(ENV_FILE, JSON.stringify(data, null, 2), 'utf-8');
  return ENV_FILE;
}

// ---------- CLI ----------
if (require.main === module) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  const fix = argv.includes('--fix');
  const write = argv.includes('--write');

  (async () => {
    let rep = probe({ quiet: true });

    if (fix) {
      if (!rep.nodeModules.dir) {
        const r = installPlaywrightCore();
        console.log((r.ok ? '  [OK] ' : '  [X]  ') + r.msg);
        rep = probe({ quiet: true });
      }
      if (!rep.browser.path) {
        const r = installBundledChromium();
        console.log((r.ok ? '  [OK] ' : '  [X]  ') + r.msg);
        rep = probe({ quiet: true });
      }
    }

    if (write) {
      const f = writeEnvJson(rep);
      console.log('已固化环境到：' + f);
    }

    if (asJson) { console.log(JSON.stringify(rep, null, 2)); process.exit(rep.ok ? 0 : 1); }

    const P = (k, v) => console.log(('  ' + k).padEnd(18, ' ') + ' ' + v);
    console.log('='.repeat(64));
    console.log('IM聊天诊断 · 环境自检（doctor）');
    console.log('='.repeat(64));
    P('平台', rep.platform + (rep.platform === 'win32' ? '（Windows）' : ''));
    P('登录态/产出', rep.imdiagHome);
    P('环境锁定文件', fs.existsSync(ENV_FILE) ? ENV_FILE + '（存在，优先级高于自动探测）' : '无（全部自动探测）');
    console.log('');
    P('node', (rep.node.path || '(未找到)') + '   ← ' + rep.node.from);
    P('npm', rep.npm || '(未找到)');
    P('playwright-core', rep.nodeModules.dir ? rep.nodeModules.dir + '   ← ' + rep.nodeModules.from : '(未找到)');
    P('浏览器', (rep.browser.path || '(未找到)') + '   ← ' + (rep.browser.from || '-'));
    P('python', (rep.python.path || '(未找到，仅报告自检需要)') + '   ← ' + (rep.python.from || '-'));
    P('CDP 端口', String(rep.cdpPort));
    console.log('');
    if (rep.ok) {
      console.log('结论：环境就绪 ✅');
      console.log('  下一步： bash vendor/linkim/linkim.sh start   （后台任务跑，窗口里扫码登录）');
    } else {
      console.log('结论：环境不完整 ⚠️');
      if (!rep.nodeModules.dir) {
        console.log('  · 修复： node scripts/env.js --fix       （自动装 playwright-core）');
        console.log('  · 备用通道：本包自带零依赖 CDP 客户端 cdpraw.js，');
        console.log('    playwright 装不上时仍可读会话 / 发消息 —— 见 references/分发与适配.md');
      }
      if (!rep.browser.path) {
        console.log('  · 装一个 Microsoft Edge 最省事；或用 --fix 下载 chromium');
      }
    }
    console.log('='.repeat(64));
    process.exit(rep.ok ? 0 : 1);
  })().catch(e => { console.error('fatal: ' + (e && e.message || e)); process.exit(2); });
}

module.exports = {
  IMDIAG_HOME, ENV_FILE, IS_WIN, IS_MAC,
  probe, resolveBrowser, resolveNodeModules, resolveNode, resolvePython, npmCmd,
  installPlaywrightCore, installBundledChromium, writeEnvJson,
  // env.json 的手工覆盖值（键不存在时返回 undefined）—— 给"路径/网址跟别人不一样"用
  override: key => (OV ? OV[key] : undefined),
};
