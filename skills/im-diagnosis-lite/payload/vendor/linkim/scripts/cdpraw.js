#!/usr/bin/env node
// cdpraw.js — 零依赖 CDP 客户端（备用通道）
//
// 为什么要有它（2026-09-20）：
//   主通道用 playwright-core。但发给别人之后，可能出现：
//     · 别人的机器装不上 playwright-core（npm 源不通 / 没权限 / 磁盘满）
//     · node_modules 被清过，一时半会儿装不回来
//     · 只是偶尔想手动确认一下页面状态，不值得起 playwright
//   这时如果没有任何后备，整个专家就"读不了、发不了"了。
//   所以这里用 **Node 22 内置的 fetch + 全局 WebSocket**（`node:22` 起 WebSocket 是内置全局，
//   不需要 ws 包）直连 CDP 端口 —— **仓库里不新增任何依赖**。
//
//   ⚠️ 定位：**排障 / 应急用的备用通道**，不是主通道。
//      主通道（conv / send 等）功能完整（清搜索框、写后全等比对、断点续跑），
//      这里只提供"能读、能发、能截图"的最小必要动作，够应急就行。
//
// 用法（先确保常驻浏览器在跑：bash vendor/linkim/linkim.sh start）：
//   node scripts/cdpraw.js targets                 列出标签页
//   node scripts/cdpraw.js url                     当前 URL + 标题
//   node scripts/cdpraw.js shot out.png            截图
//   node scripts/cdpraw.js eval "document.title"   执行 JS 并回值
//   node scripts/cdpraw.js evalfile path/to.js     执行 JS 文件（推荐，免得转义炸掉）
//   node scripts/cdpraw.js nav https://im.ke.com
//   node scripts/cdpraw.js click 300 500           真实鼠标点击（合成事件会被 React 忽略）
//   node scripts/cdpraw.js insert "文案"           往已聚焦的输入框注入文本
//   node scripts/cdpraw.js key Enter
//   node scripts/cdpraw.js clear                   全选并删除当前聚焦元素内容（清输入框）
//
// 退出码：0=成功  2=CDP 不通  3=没有可用页面  4=操作失败

'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

const PORT = parseInt(process.env.IMKE_CDP_PORT, 10) || 9333;
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- HTTP（Node 内置 http，绕开系统代理对 127.0.0.1 的劫持） ----------
function httpGetJson(url, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: timeoutMs }, res => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', c => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function listTargets() {
  return httpGetJson(`${BASE}/json/list`);
}

async function pickTarget() {
  const ts = (await listTargets()).filter(t => t.type === 'page');
  if (!ts.length) return null;
  return ts.find(t => /im\.ke\.com/.test(t.url || ''))
      || ts.find(t => /^https?:/.test(t.url || ''))
      || ts.find(t => t.url === 'about:blank')
      || ts[0];
}

// ---------- WebSocket（Node 22 内置全局 WebSocket） ----------
function needWs() {
  if (typeof WebSocket === 'undefined') {
    throw new Error('本机 node 没有内置 WebSocket（需 Node ≥ 22）。请改用主通道（playwright）。');
  }
}

class RawCDP {
  constructor(ws) { this.ws = ws; this.mid = 0; this.pending = new Map(); }
  static async connect(url) {
    needWs();
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('CDP websocket 连接超时')), 8000);
      ws.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true });
      ws.addEventListener('error', e => { clearTimeout(t); rej(new Error('CDP websocket 连接失败：' + (e && e.message || 'error'))); }, { once: true });
    });
    const c = new RawCDP(ws);
    ws.addEventListener('message', ev => {
      let m;
      try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch (e) { return; }
      if (m.id && c.pending.has(m.id)) {
        const { res, rej } = c.pending.get(m.id);
        c.pending.delete(m.id);
        if (m.error) rej(new Error(JSON.stringify(m.error))); else res(m.result || {});
      }
    });
    return c;
  }
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.mid;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('CDP 命令超时：' + method)); }, timeoutMs);
      this.pending.set(id, {
        res: v => { clearTimeout(t); res(v); },
        rej: e => { clearTimeout(t); rej(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(t); this.pending.delete(id); rej(e); }
    });
  }
  async evaluate(expr, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise, userGesture: true,
    });
    if (r.exceptionDetails) throw new Error('页面 JS 抛错：' + (r.exceptionDetails.text || ''));
    const v = r.result || {};
    return v.value !== undefined ? v.value : v.description;
  }
  async clickXY(x, y) {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    await sleep(250);
  }
  async insertText(text) { await this.send('Input.insertText', { text }); await sleep(200); }
  async key(k) {
    const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46 };
    for (const type of ['rawKeyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', { type, key: k, windowsVirtualKeyCode: codes[k] || 0 });
    }
    await sleep(200);
  }
  async nav(url) {
    await this.send('Page.navigate', { url });
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      try { if (await this.evaluate('document.readyState') === 'complete') break; } catch (e) { /* 跳转中 */ }
    }
    await sleep(1500);   // SPA 渲染余量
  }
  async shot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }
  close() { try { this.ws.close(); } catch (e) { /* ignore */ } }
}

// ---------- 高层封装（给别的脚本 require 用） ----------
async function connect() {
  const t = await pickTarget();
  if (!t) throw new Error('没有可用页面（CDP 通了但没标签页）');
  const c = await RawCDP.connect(t.webSocketDebuggerUrl);
  return c;
}

/** 打开（或复用）im.ke.com 页面并返回连接 */
async function connectIM({ url = 'https://im.ke.com/' } = {}) {
  const ts = (await listTargets()).filter(t => t.type === 'page' && /im\.ke\.com/.test(t.url || ''));
  if (ts.length) {
    const c = await RawCDP.connect(ts[0].webSocketDebuggerUrl);
    return { cdp: c, target: ts[0] };
  }
  const t = await pickTarget();
  if (!t) throw new Error('没有可用页面');
  const c = await RawCDP.connect(t.webSocketDebuggerUrl);
  await c.nav(url);
  return { cdp: c, target: t };
}

/** 清空当前聚焦的 contenteditable / input —— 防"重复输入"的最底层保险 */
async function clearFocused(c) {
  await c.evaluate(`(() => {
    const el = document.activeElement;
    if (!el) return 'no-focus';
    if (el.isContentEditable) {
      const sel = window.getSelection(); const r = document.createRange();
      r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
      document.execCommand('delete', false, null);
      if ((el.innerText || '').trim()) { el.innerHTML = ''; el.dispatchEvent(new InputEvent('input', { bubbles: true })); }
    } else if ('value' in el) {
      const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set;
      setter.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true }));
    } else return 'not-editable';
    return 'cleared';
  })()`);
}

/** 往 `.w-e-text` 里写入文本：先清空 → 全选覆盖写 → 回读全等校验（不等就抛错，绝不发） */
async function fillEditor(c, text) {
  const pushed = await c.evaluate(`(() => {
    const el = document.querySelector('.w-e-text');
    if (!el) return 'no-editor';
    el.focus();
    const r = el.getBoundingClientRect();
    return JSON.stringify({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
  })()`);
  if (pushed === 'no-editor') throw new Error('找不到输入框 .w-e-text（页面可能改版）');
  const pt = JSON.parse(pushed);
  await c.clickXY(pt.x, pt.y);
  await sleep(400);
  const leftover = await c.evaluate(`(document.querySelector('.w-e-text') || {}).innerText || ''`);
  if (String(leftover).trim()) {
    await clearFocused(c);
    await sleep(300);
  }
  await c.evaluate(`(() => {
    const el = document.querySelector('.w-e-text'); el.focus();
    const sel = window.getSelection(); const r = document.createRange();
    r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
    document.execCommand('insertText', false, ${JSON.stringify(text)});
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(text)} }));
    return true;
  })()`);
  await sleep(600);
  const got = await c.evaluate(`(document.querySelector('.w-e-text') || {}).innerText || ''`);
  const norm = s => String(s).replace(/\s+/g, ' ').trim();
  if (norm(got) !== norm(text)) {
    throw new Error('填入内容与原文不一致（可能重复/截断）→ 已中止，未发送\n  期望：' + norm(text).slice(0, 60) + '\n  实际：' + norm(got).slice(0, 60));
  }
  return { leftover: String(leftover).trim().length, filled: norm(got).length };
}

module.exports = {
  PORT, listTargets, pickTarget, RawCDP, connect, connectIM,
  clearFocused, fillEditor, sleep,
};

// ---------- CLI ----------
if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    const op = argv[0] || 'targets';

    if (op === 'targets') {
      const ts = await listTargets().catch(e => { throw new Error('CDP 不通（端口 ' + PORT + '）：' + e.message + '\n  → bash vendor/linkim/linkim.sh start'); });
      ts.forEach(t => console.log(t.type + ' | ' + String(t.title || '').slice(0, 40) + ' | ' + String(t.url || '').slice(0, 100)));
      return;
    }

    const c = await connect();
    try {
      if (op === 'url') {
        console.log(await c.evaluate(`location.href + ' || ' + document.title`));
      } else if (op === 'nav') {
        await c.nav(argv[1]);
        console.log('LOADED ' + await c.evaluate(`location.href + ' || ' + document.title`));
      } else if (op === 'shot') {
        console.log('saved ' + await c.shot(argv[1] || 'shot.png'));
      } else if (op === 'eval') {
        const v = await c.evaluate(argv.slice(1).join(' '));
        console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
      } else if (op === 'evalfile') {
        const js = fs.readFileSync(argv[1], 'utf-8');
        const v = await c.evaluate(js);
        console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
      } else if (op === 'click') {
        await c.clickXY(Number(argv[1]), Number(argv[2]));
        console.log('clicked ' + argv[1] + ',' + argv[2]);
      } else if (op === 'insert') {
        await c.insertText(argv.slice(1).join(' '));
        console.log('inserted ' + argv.slice(1).join(' ').length + ' chars');
      } else if (op === 'key') {
        await c.key(argv[1] || 'Enter');
        console.log('key ' + (argv[1] || 'Enter'));
      } else if (op === 'clear') {
        console.log(await c.evaluate(`(() => {
          const el = document.activeElement;
          if (!el) return 'no-focus';
          if (el.isContentEditable) {
            const sel = window.getSelection(); const r = document.createRange();
            r.selectNodeContents(el); sel.removeAllRanges(); sel.addRange(r);
            document.execCommand('delete', false, null);
            return 'cleared';
          }
          return 'not-editable';
        })()`));
      } else if (op === 'fill') {
        const r = await fillEditor(c, argv.slice(1).join(' '));
        console.log('✓ 已填入 ' + r.filled + ' 字（清除残留 ' + r.leftover + ' 字）—— 未发送');
      } else {
        console.log('未知操作：' + op + '\n用 node scripts/cdpraw.js 看用法注释');
        process.exit(4);
      }
    } finally { c.close(); }
  })().catch(e => {
    const msg = String((e && e.message) || e);
    console.error('[cdpraw] ' + msg);
    // 端口不通 = 通道没起来（exit 2，跟"操作失败"区分开）；其余算操作失败（exit 4）
    process.exit(/ECONNREFUSED|CDP 不通|CDP websocket 连接失败|没有可用页面/.test(msg) ? 2 : 4);
  });
}
