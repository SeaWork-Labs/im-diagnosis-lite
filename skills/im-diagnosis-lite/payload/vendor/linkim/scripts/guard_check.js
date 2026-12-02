#!/usr/bin/env node
// guard_check.js — 发送前护栏自检（外发给客户不可逆，这里做执行层硬兜底）
//
// 判定分两档：
//   BLOCK（判 human，直接拦下不发）：未知占位符 / 敏感话题 / 索要联系方式 / 问预算 / 承诺类表述 / 空文本
//   WARN （放行但要人工过一眼）：邀约类表述（课件红线）/ 成稿过长 / 结尾没落反问
//
// 用法：
//   node scripts/guard_check.js --text "回复正文" [--customer-msg "客户最后一条原话"]
//   node scripts/guard_check.js --file replies.json          # 逐条判，写 guard_verdict.json
// 退出码：
//   0 = 全部可发（可能带 WARN）
//   5 = 至少一条 BLOCK，不许发
//   2 = 参数/文件错误
//
// 说明：send_msg.js 会 require 本文件做同一套判断 —— 两边规则只有这一份，别各写一套。

const fs = require('fs');
const path = require('path');

const cfg = (() => { try { return require('./config'); } catch (e) { return null; } })();

const RULES = {
  // G2 不知不回：文案里出现这些，等于经纪人自己也没答案 → 转人工
  PLACEHOLDER: [
    'xxx', 'XXX', '？？？', '???', '待填', '待补', '待确认', '待核', '待查', '【待', '[待',
    'tbd', 'TBD', '占位', '以最新口径为准', '我帮您核实', '回头帮您问', '我确认一下再回'
  ],
  // G3 敏感转人工：投诉 / 情绪激烈 / 法律 / 媒体
  //   ⚠️ 纯数字词（12345 / 12315）**已移除** —— 会被手机号撞上
  //   （"138 1234 5678" 里含 12345），导致正常留资被误判转人工。
  //   这类词改由「投诉热线」等文字组合识别，避免数字误伤。
  SENSITIVE: [
    '投诉', '举报', '律师', '法院', '起诉', '仲裁', '传票', '维权', '曝光', '媒体',
    '记者', '微博', '黑猫', '消协', '热线投诉', '监管', '纪检', '上访', '威胁',
    '忍无可忍', '非常生气', '强烈不满', '气愤', '退款纠纷', '退单', '官司', '要说法'
  ],
  // 红线：严禁【向客户索要】联系方式（课件铁律）
  //   ⚠️ 方向必须分清：
  //   - 要客户的（"您的电话是多少"/"方便留个手机号吗"）→ BLOCK
  //   - 留自己的（"我电话是 138xxxx"/"我的微信同号"）→ 允许（2026-10-08 明确）
  //   措辞很像，靠 SELF_CONTACT 先剥离"自己的联系方式"再判。
  ASK_CONTACT: [
    '留个电话', '留个手机号', '留个号码', '微信多少', '电话多少', '手机号多少',
    '您的手机号', '您的电话', '您的联系方式', '您的微信', '把电话给我', '发我个电话',
    '方便留个', '您方便给个', '能留个联系方式', '加一下您', '加下您'
  ],
  // 留自己的联系方式 —— 允许（降低客户联系成本）
  SELF_CONTACT: [
    '我电话是', '我手机是', '我的电话', '我的手机', '我的微信', '我微信是', '微信同号',
    '这是我的电话', '这是我的微信', '电话我留', '联系方式我留', '我留个电话', '我留个微信',
    '加我微信', '加我', '打我电话', '随时喊我', '随时找我'
  ],
  // 红线：禁止机械询问需求，尤其禁止问预算
  ASK_BUDGET: [
    '预算多少', '预算是多少', '您的预算', '预算大概', '大概多少预算', '首付能出多少',
    '能出多少首付', '总价预算', '你能出多少钱'
  ],
  // 红线：不承诺价格底线 / 批贷结果 / 成交保证，不虚构成交数据
  PROMISE: [
    '底价', '最低价', '保证', '百分百', '绝对能', '一定能', '肯定能', '包过户', '包批',
    '保证批', '稳赚', '升值空间保证', '我保证'
  ],
  // 软提示：主动邀约看房属课件红线，非主动邀请可放行，但必须人工过一眼
  //   ⚠️ 2026-10-10 补：原词表比 verify_report.py 弱 ——「这周末带您来看看这套」
  //   一个词都命中不了，直接被放过去。这里与报告端 REDLINES['邀约看房'] 对齐。
  INVITE: ['看房', '带看', '约看', '来现场', '过来看', '实地看', '来一趟', '方便过来',
           '带您看', '带你看', '来看看', '去看看', '一起来看',
           '约个时间', '约时间', '约您看', '安排看', '方便来看', '要不要来'],
};

const MAX_LEN = 150; // 建议成稿 ≤150 字（课件纪律：一条讲一件事）

function findHits(text, list) {
  // 统一小写比较：中文不受影响，英文（xxx / tbd）大小写都能命中
  const lower = String(text || '').toLowerCase();
  return list.filter(w => lower.includes(String(w).toLowerCase()));
}

/**
 * 检查一条拟发文案。
 * @param {string} text 拟发送的文案
 * @param {string} customerMsg 客户最后一条原话（用于 G3 敏感识别）
 * @returns {{level:'auto'|'human', blocks:string[], warns:string[]}}
 */
function checkText(text, customerMsg) {
  const blocks = [];
  const warns = [];
  const body = String(text || '').trim();

  if (!body) blocks.push('文案为空');

  // 客户原话先过敏感（客户在投诉/走法律，就不该自动回）
  const custHit = findHits(customerMsg, RULES.SENSITIVE);
  if (custHit.length) blocks.push(`客户原话涉敏感（${custHit.join('/')}）→ 转人工`);

  const g2 = findHits(body, RULES.PLACEHOLDER);
  if (g2.length) blocks.push(`含未知占位符（${g2.join('/')}）→ 说明你自己也没答案，转人工`);

  const g3 = findHits(body, RULES.SENSITIVE);
  if (g3.length) blocks.push(`文案涉敏感（${g3.join('/')}）→ 转人工`);

  // 联系方式：先剥离"留自己的"，再判"要客户的"
  //   同一句话里可能两者都有 → 剥掉自己的那部分再找索要词
  let contactBody = body;
  const selfHit = findHits(contactBody, RULES.SELF_CONTACT);
  for (const w of selfHit) {
    contactBody = contactBody.split(w).join('');
  }
  const contact = findHits(contactBody, RULES.ASK_CONTACT);
  if (contact.length) {
    blocks.push(`疑似向客户索要联系方式（${contact.join('/')}）→ 课件红线，改"价值前置"`);
  }
  if (selfHit.length) {
    warns.push(`含"留自己联系方式"表述（${selfHit.join('/')}）→ 允许（降低客户联系成本），请确认方向没错`);
  }

  const budget = findHits(body, RULES.ASK_BUDGET);
  if (budget.length) blocks.push(`疑似问预算（${budget.join('/')}）→ 课件红线，改问家庭结构`);

  const promise = findHits(body, RULES.PROMISE);
  if (promise.length) blocks.push(`疑似承诺类表述（${promise.join('/')}）→ 不承诺价格底线/批贷/成交`);

  // ⚠️ 2026-10-10：VR / 线上带看是**线上服务**，不是"约客户到现场" → 先剥离再扫。
  //   否则复聊里很自然的一句「我给您 VR 带看讲解一下，把同片区的小区介绍介绍」
  //   会被误报成"主动邀约看房"，天天误报最后没人看警告。
  //   同理「带看量」是数据描述（复聊常写"最近带看量上来了"）。
  const inviteBody = String(body)
    .replace(/VR\s*带看/gi, '').replace(/vr\s*带看/gi, '')
    .replace(/线上\s*带看/g, '').replace(/在线\s*带看/g, '').replace(/云\s*带看/g, '')
    .replace(/VR\s*看房/gi, '').replace(/线上\s*看房/g, '').replace(/在线\s*看房/g, '')
    .replace(/带看量/g, '').replace(/带看热度/g, '');
  const invite = findHits(inviteBody, RULES.INVITE);
  if (invite.length) warns.push(`疑似主动邀约看房（${invite.join('/')}）→ 属课件红线，请人工过一眼再发`);

  if (body.length > MAX_LEN) warns.push(`成稿 ${body.length} 字，超过建议的 ${MAX_LEN} 字 → 一条只讲一件事`);

  if (body && !/[？?]/.test(body)) warns.push('结尾没有反问 → 建议落一个半开放反问做引导');

  // 文案自带重复 —— 典型的"粘贴/拼接时贴重了"（2026-10-08 在历史会话里抓到真实案例：
  //   一条 194 字的消息，前后两遍几乎完全相同，客户看到的也是这段坏文案）。
  //   这种消息发出去既丢人又浪费触达，必须拦下来。
  const dup = findSelfRepeat(body);
  if (dup) blocks.push(`文案自带重复（${dup}）→ 像是粘贴贴重了，改好再发`);

  return { level: blocks.length ? 'human' : 'auto', blocks, warns };
}

/** 检测文案是否自带了重复段落（滑动窗口找"后半段 = 前半段"）。
 *  返回描述字符串；没有重复返回 null。
 *
 *  阈值取舍（2026-10-08）：
 *    · 太松（minSeg 小）→ 误伤"这套在石湖，那套也在石湖"这种正常修辞；
 *    · 太紧（minSeg 大）→ 漏掉"这套楼层好，这套楼层好"这种短句贴重。
 *    取 8 字：中文里 8 字基本是一句完整意思，重复出现 2 次极不自然。 */
function findSelfRepeat(body, minSeg = 8) {
  const s = body.replace(/\s/g, '');
  if (s.length < minSeg * 2) return null;
  for (let half = Math.floor(s.length / 2); half >= minSeg; half--) {
    const head = s.slice(0, half);
    const tail = s.slice(s.length - half);
    if (head === tail) return `首尾各 ${half} 字完全一样`;
    // 前半段里同一段出现两次（如 A + A' + 尾巴）→ 说明贴重了
    const first = s.indexOf(head);
    const second = s.indexOf(head, first + 1);
    if (first >= 0 && second > 0 && second < s.length - 1) {
      return `同一段重复出现（约 ${half} 字）`;
    }
  }
  // 兜底：任意 8-40 字的窗口出现 2 次以上（覆盖"短句贴重、首尾不重复"的情况）
  const seen = new Map();
  for (let len = 40; len >= minSeg; len--) {
    for (let i = 0; i + len <= s.length; i += 1) {
      const seg = s.slice(i, i + len);
      const prev = seen.get(seg);
      if (prev !== undefined && prev + len <= i) {
        return `同一段重复出现（${len} 字）`;
      }
      if (prev === undefined) seen.set(seg, i);
    }
    seen.clear(); // 每个长度独立扫，避免跨长度误配
  }
  return null;
}

module.exports = { checkText, RULES, findSelfRepeat };

// ---------- CLI ----------
function parseArgs(argv) {
  const a = { text: null, customerMsg: null, file: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--text') a.text = argv[++i];
    else if (argv[i] === '--customer-msg') a.customerMsg = argv[++i];
    else if (argv[i] === '--file') a.file = argv[++i];
  }
  return a;
}

if (require.main === module) {
  const args = parseArgs(process.argv);
  const say = m => console.log(m);

  if (!args.text && !args.file) {
    console.error('用法: node scripts/guard_check.js --text "文案" [--customer-msg "客户原话"]');
    console.error('      node scripts/guard_check.js --file replies.json');
    process.exit(2);
  }

  let items;
  if (args.file) {
    try {
      items = JSON.parse(fs.readFileSync(args.file, 'utf-8'));
      if (!Array.isArray(items)) items = [items];
    } catch (e) {
      console.error('✗ 读不了 replies 文件: ' + e.message);
      process.exit(2);
    }
  } else {
    items = [{ to: '(未指定)', text: args.text, customerMsg: args.customerMsg }];
  }

  const verdicts = [];
  let blocked = 0;
  say('=== 发送前护栏自检 ===');
  items.forEach((it, i) => {
    const v = checkText(it.text, it.customerMsg || it.customerMsgLastOne);
    if (v.level === 'human') blocked++;
    say(`\n[${i}] ${it.to || '(未命名会话)'}  → ${v.level === 'auto' ? '✅ 可发' : '⛔ 转人工不发'}`);
    v.blocks.forEach(b => say('   ⛔ ' + b));
    v.warns.forEach(w => say('   ⚠️  ' + w));
    verdicts.push({ to: it.to || null, ...v });
  });

  const outDir = (cfg && cfg.DIR) || process.cwd();
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'guard_verdict.json'), JSON.stringify(verdicts, null, 2), 'utf-8');
    say(`\n✓ 判定已写入 ${path.join(outDir, 'guard_verdict.json')}`);
  } catch (e) { /* 写不了就算，不影响判定 */ }

  const warns = verdicts.reduce((n, v) => n + v.warns.length, 0);
  say(`\n结论：可发 ${verdicts.length - blocked} 条 / 拦下 ${blocked} 条 / 提示 ${warns} 项`);
  if (blocked) say('⛔ 有拦下的条目 —— 改文案后再发，不要绕过护栏。');
  process.exit(blocked ? 5 : 0);
}
