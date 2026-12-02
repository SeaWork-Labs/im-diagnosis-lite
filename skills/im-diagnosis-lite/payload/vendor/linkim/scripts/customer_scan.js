#!/usr/bin/env node
// customer_scan.js — 客户盘点（客源系统直采）
//
// 思路（参考 beike-aplus-takeover 的客源部分）：
//   **不点 UI，只调接口。** 客源页的筛选/翻页控件对合成事件不友好（还有 dpr 坐标偏移），
//   而接口又快又准 —— 前提是"从同域页面里发起 fetch"，Cookie 才带得上。
//
// 与参考包的区别（用户明确要求）：
//   · **不接管门店管理端后台**（那套一律不用，本技能只走网页端自己的登录态）
//   · **不依赖 A+ 桌面客户端 SSO**
//   · 只取「客源盘点 + IM 触达」这两件跟经纪人日常真正相关的事
//
// 用法：
//   node scripts/customer_scan.js                     # 盘点（私客+公客，含活跃度）
//   node scripts/customer_scan.js --private-only      # 只私客
//   node scripts/customer_scan.js --ucid 1000001xxxx  # 顺带采浏览轨迹（--trace）
//   node scripts/customer_scan.js --trace --limit 20  # 只对前 20 位采轨迹
//   node scripts/customer_scan.js --url "<客源页地址>"  # 域名不一样时直接指定
//   node scripts/customer_scan.js --probe             # 只探通道通不通，不拉数据
//
// 产出（$IMKE_OUT 下）：
//   customers.json        结构化盘点结果（含四维 + 行动标签 + 优先级）
//   customer_digest.md    一页总览（总量 → 四维分布 → 优先级清单）
//
// 退出码：0=成功  2=异常  3=登录态失效  5=客源通道不可用（降级：改用 plan/batch 走 IM 会话列表）

'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const cdp = require('./cdp');
const CL = require('./customer_lib');

const argv = process.argv.slice(2);
function optVal(name) {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const has = name => argv.includes('--' + name);
const say = m => console.log(m);

function overrideUrl() {
  // 优先级：命令行 --url > 环境变量 > env.json > 内置候选
  const fromArg = optVal('url');
  if (fromArg) return fromArg;
  if (cfg.CUSTOMER.URL) return cfg.CUSTOMER.URL;
  try {
    const v = cfg.ENV && cfg.ENV.override && cfg.ENV.override('customerUrl');
    if (v) return v;
  } catch (e) { /* ignore */ }
  return cfg.CUSTOMER.URL_CANDIDATES[0];
}

// ---------------- 页面内 fetch ----------------
function jsFetch(url) {
  return `(async () => {
    try {
      const r = await fetch(${JSON.stringify(url)}, { credentials: 'include', headers: { 'Accept': 'application/json' } });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch (e) {}
      return JSON.stringify({ status: r.status, ok: r.ok, isJson: !!j, body: j ? '' : String(text || '').slice(0, 300), json: j });
    } catch (e) { return JSON.stringify({ status: 0, ok: false, err: String(e).slice(0, 120) }); }
  })()`;
}

async function fetchJson(page, url) {
  const raw = await page.evaluate(jsFetch(url)).catch(e => JSON.stringify({ status: 0, err: String(e.message || e).slice(0, 120) }));
  try { return JSON.parse(raw); } catch (e) { return { status: 0, err: 'bad_result' }; }
}

// ---------------- 通道探测 ----------------
// ⚠️ 这里**只能用相对路径**：接口是同域的，绝对路径拼上页面 URL 会变成
//    .../page/allCustomer/customer-infrastructure/... → 404（踩过一次）。
async function probeChannel(page) {
  return fetchJson(page, cfg.CUSTOMER.API.LIST +
    '?closedType=0&currentPage=1&customerType=0&pageSize=1');
}

// ---------------- 拉主数据 ----------------
async function pullList(page, { customerType, pageSize, maxPages }) {
  const out = [];
  for (let p = 1; p <= maxPages; p++) {
    const q = `?closedType=0&currentPage=${p}&customerType=${customerType}&pageSize=${pageSize}`;
    // LIST 是站内绝对路径（/customer-infrastructure/...），同域 fetch 必须用相对路径
    const res = await fetchJson(page, cfg.CUSTOMER.API.LIST + q);
    const d = res && res.json && res.json.data;
    if (!d) return { list: out, total: out.length, err: res && (res.err || ('status=' + res.status)) };
    const list = Array.isArray(d.list) ? d.list : [];
    out.push(...list);
    const total = Number(d.totalCount != null ? d.totalCount : d.total) || out.length;
    if (list.length < pageSize || out.length >= total) return { list: out, total };
    await cdp.sleep(cfg.CUSTOMER.DELAY_MS);
  }
  return { list: out, total: out.length, truncated: true };
}

async function pullActivity(page, id) {
  const r = await fetchJson(page, cfg.CUSTOMER.API.ACTIVITY + `?customerId=${id}&rangeType=1`);
  const list = r && r.json && r.json.data && r.json.data.activityList;
  return Array.isArray(list) ? list.map(a => ({ name: a.name, value: a.value, unit: a.unit })) : null;
}

async function pullTrace(page, id, ucid) {
  const r = await fetchJson(page, cfg.CUSTOMER.API.TRACE +
    `?customerId=${id}&brokerUcid=${ucid}&currentPage=1&customerType=1&isInvalid=0&pageSize=10`);
  const d = r && r.json && r.json.data;
  if (!d) return null;
  return {
    total: d.totalCount,
    list: (d.list || []).map(t => ({
      time: t.time || t.operateTime || t.createTime || null,
      houseName: t.houseName || t.title || t.content || null,
      type: t.type || t.traceType || null,
    })),
  };
}

// ---------------- 主流程 ----------------
(async () => {
  const url = overrideUrl();
  say('[客源] 目标页面：' + url);
  say('[客源] 通道：网页端同域 fetch（不接管管理端后台、不依赖桌面客户端）');
  say('');

  // ⚠️ 必须**另开一个标签页**做客源盘点：
  //    常驻浏览器上那个 im.ke.com 标签是 IM 通道（读/发都靠它），
  //    如果复用它去导航到客源域，IM 页面就被顶掉了，后面的读取全得重来。
  const { browser, ctx } = await cdp.attach({ needPage: false });
  let page = ctx.pages().find(p => {
    try { return !p.isClosed() && /customer-infrastructure|allCustomer/.test(p.url()); } catch (e) { return false; }
  });
  if (!page) {
    page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch(e => say('[客源] 导航告警：' + e.message));
  }
  await page.waitForTimeout(2500);

  // 登录态
  const logged = await cdp.ensureLoggedIn(page, {
    onWait: () => say('[客源] ⚠️ 需要登录：浏览器窗口已置顶，请直接在那个窗口里登录（不要截图转发二维码，30 秒就失效）。'),
  });
  if (!logged) { say('[客源] ✗ 等登录超时，退出。'); await cdp.detach(browser); process.exit(3); }

  // 页面可能停在登录后跳转，确认一下落在客源页
  if (!/customer|allCustomer/.test(page.url())) {
    await page.goto(url, { waitUntil: 'load', timeout: 60000 }).catch(e => say('[客源] 导航告警：' + e.message));
    await page.waitForTimeout(3000);
  }
  say('[客源] 当前页：' + page.url());

  const probe = await probeChannel(page);
  const ok = probe && probe.ok && probe.json && probe.json.data &&
             (probe.json.data.totalCount != null || probe.json.data.total != null);

  if (!ok) {
    say('');
    say('✗ 客源接口不可用 —— 通道没通，不是"没有客户"。');
    say('  返回：status=' + (probe && probe.status) + '  err=' + ((probe && probe.err) || '-') );
    say('');
    say('  按这个顺序排查：');
    say('   1) 浏览器窗口里是不是真的登录了贝壳 A+（不是登录页）；');
    say('   2) 客源域名对不对 —— 德佑是 ke.deyoulife.com，链家系是 ke.lianjia.com。');
    say('      你的品牌不一样时：在 env.json 里写 "customerUrl": "<你的客源页地址>"，');
    say('      或直接 node scripts/customer_scan.js --url "<地址>"；');
    say('   3) 账号有没有客源模块权限（部分岗位没有）；');
    say('   4) 都不行 → 走降级路线（不依赖客源系统）：');
    say('        bash vendor/linkim/linkim.sh plan --within 30     # 从 IM 会话列表盘点客户');
    say('');
    await cdp.detach(browser);
    process.exit(5);
  }

  say('✓ 客源通道可用，开始拉取…');
  if (has('probe')) { await cdp.detach(browser); process.exit(0); }

  // --enumerate：换门店/换人后先跑这个，确认本账号真实的枚举与总量，
  // 别照抄文档里的示例数字（参考包在这一点上踩过坑）。
  if (has('enumerate')) {
    say('');
    say('  枚举探测：customerType 0..4 × closedType 0..3 的总量');
    const ctName = { 0: '私客', 1: '合作客', 2: '公客', 3: '无效客', 4: '?' };
    const cdName = { 0: '全部', 1: '未成交', 2: '已成交', 3: '?' };
    say('  ' + 'ct\\cd'.padEnd(8) + [0, 1, 2, 3].map(c => (cdName[c] + '(' + c + ')').padEnd(14)).join(''));
    for (const ct of [0, 1, 2, 3, 4]) {
      const row = [];
      for (const cd of [0, 1, 2, 3]) {
        const r = await fetchJson(page, cfg.CUSTOMER.API.LIST +
          `?closedType=${cd}&currentPage=1&customerType=${ct}&pageSize=1`);
        const d = r && r.json && r.json.data;
        row.push(String(d && d.totalCount != null ? d.totalCount : (r && r.status === 200 ? 'err' : 'x')).padEnd(14));
        await cdp.sleep(cfg.CUSTOMER.DELAY_MS);
      }
      say('  ' + ((ctName[ct] || ct) + '(' + ct + ')').padEnd(8) + row.join(''));
    }
    say('');
    say('  提示：拿这里的真实枚举去核对脚本默认值（customerType 0私/1合作/2公 是德佑实测口径）。');
    await cdp.detach(browser);
    process.exit(0);
  }

  const notes = [];
  let privateCount = 0, publicCount = 0, raw = [];

  if (!has('public-only')) {
    say('  · 私客…');
    const pr = await pullList(page, { customerType: 0, pageSize: cfg.CUSTOMER.PAGE.PRIVATE, maxPages: 1 });
    if (pr.err) notes.push('私客列表读取异常：' + pr.err);
    privateCount = pr.list.length;
    raw = raw.concat(pr.list);
    say('    ' + pr.list.length + ' 位（接口总数 ' + pr.total + '）');
  }
  if (!has('private-only')) {
    say('  · 公客…');
    const pu = await pullList(page, {
      customerType: 2, pageSize: cfg.CUSTOMER.PAGE.PUBLIC,
      maxPages: cfg.CUSTOMER.PAGE.PUBLIC_MAX_PAGES,
    });
    if (pu.err) notes.push('公客列表读取异常：' + pu.err);
    publicCount = pu.list.length;
    raw = raw.concat(pu.list);
    say('    ' + pu.list.length + ' 位' + (pu.truncated ? '（已达翻页上限，可能还有更多）' : ''));
  }

  // 去重（公/私客可能重叠）
  const seen = new Set();
  raw = raw.filter(c => { const k = String(c && c.id); if (!k || seen.has(k)) return false; seen.add(k); return true; });

  const limit = parseInt(optVal('limit'), 10) || 0;
  if (limit && raw.length > limit) raw = raw.slice(0, limit);

  // 活跃度四维
  say('  · 活跃度（逐个，' + raw.length + ' 位，约 ' + Math.ceil(raw.length * 0.6) + ' 秒）…');
  const activityById = {};
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i].id;
    activityById[id] = await pullActivity(page, id);
    await cdp.sleep(cfg.CUSTOMER.DELAY_MS);
    if ((i + 1) % 10 === 0) say('    ' + (i + 1) + '/' + raw.length);
  }

  // 浏览轨迹（可选，慢）
  const ucid = optVal('ucid') || cfg.CUSTOMER.UCID ||
    (cfg.ENV && cfg.ENV.override && cfg.ENV.override('ucid')) || '';
  let traceById = {};
  if (has('trace')) {
    if (!ucid) {
      notes.push('未提供系统号 → 跳过浏览轨迹。补法：node scripts/customer_scan.js --ucid <你的系统号>，或在 env.json 里写 "ucid"。');
      say('  · 浏览轨迹：跳过（缺系统号）');
    } else {
      const n = Math.min(raw.length, cfg.CUSTOMER.TRACE_LIMIT);
      say('  · 浏览轨迹（前 ' + n + ' 位）…');
      for (let i = 0; i < n; i++) {
        traceById[raw[i].id] = await pullTrace(page, raw[i].id, ucid);
        await cdp.sleep(cfg.CUSTOMER.DELAY_MS);
      }
    }
  }

  await cdp.detach(browser);

  // 结构化 + 落盘
  const rows = raw.map(c => {
    const r = CL.classify(c, new Date());
    r.activityFour = activityById[c.id] || null;
    if (traceById[c.id]) r.trace = traceById[c.id];
    return r;
  });
  const sorted = CL.sortRows(rows);

  const payload = {
    scannedAt: new Date().toISOString(),
    source: { url, channel: 'web-fetch' },
    counts: { total: rows.length, private: privateCount, public: publicCount },
    dimensions: {
      demand: CL.tally(rows, 'demand'),
      activity: CL.tally(rows, 'activity'),
      showing: CL.tally(rows, 'showing'),
      willing: CL.tally(rows, 'willing'),
      priority: CL.tally(rows, 'priority'),
    },
    notes,
    customers: sorted,
  };
  fs.mkdirSync(cfg.DIR, { recursive: true });
  fs.writeFileSync(cfg.CUSTOMER.OUT, JSON.stringify(payload, null, 2), 'utf-8');

  const md = CL.digest(sorted, {
    date: new Date().toISOString().slice(0, 10),
    privateCount, publicCount,
    notes: notes.concat([
      '隐私：本文件含客户姓名，只在本机与门店内部使用，不要外发、不要上传外部服务。',
      '数据来源：客源系统接口原值；缺失字段写"无记录"，未做任何估算。',
    ]),
  });
  fs.writeFileSync(cfg.CUSTOMER.DIGEST, md, 'utf-8');

  say('');
  say('✓ 盘点完成：' + rows.length + ' 位（私客 ' + privateCount + ' / 公客 ' + publicCount + '）');
  const pr = CL.tally(rows, 'priority');
  if (rows.length) say('  优先级：' + Object.keys(pr).sort().map(k => k + '=' + pr[k]).join('  '));
  say('  结构化：' + cfg.CUSTOMER.OUT);
  say('  一页总览：' + cfg.CUSTOMER.DIGEST);
  say('');
  if (!rows.length) {
    say('  ⚠️ 通道是通的（接口返回 200），但名下客源为 0 位。');
    say('     这**不是工具坏了**，而是这个账号没有挂在名下的客户 —— 课研号 / 非一线号 / 刚入职常见。');
    say('     换一线经纪人的账号跑，就会出真实名单。');
    say('     你这个号要看客户，走 IM 会话列表更实际：');
    say('       bash vendor/linkim/linkim.sh plan --within 30');
  } else {
    say('  报告只给经纪人本人/本店。**分层与优先级是辅助判断，不是成交承诺。**');
  }
  process.exit(0);
})().catch(async e => {
  console.error('[客源] 异常：' + (e && e.message || e));
  process.exit(2);
});
