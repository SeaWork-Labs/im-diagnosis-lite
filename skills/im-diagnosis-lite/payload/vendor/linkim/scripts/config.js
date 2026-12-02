// config.js — 连接IM 公共配置（均可用环境变量覆盖）
const path = require('path');
const os = require('os');

const HOME = os.homedir();
const SKILL_DIR = path.resolve(__dirname, '..');
const SKILL_ROOT = path.resolve(SKILL_DIR, '..', '..');   // 技能根目录
// 登录态与产出的默认落点：放用户目录下，绝不放技能目录。
// 原因：登录 profile 约 100MB + 读出的聊天全文，一旦落技能目录，
// 打包分发时会被一起带走（聊天记录泄露 + 包体暴涨）。
// IMDIAG_HOME 可覆盖 —— 有人想把登录态放到别的盘（C 盘紧张），给个开关。
const HOME_DIR = process.env.IMDIAG_HOME
  ? path.resolve(process.env.IMDIAG_HOME)
  : path.join(HOME, '.workbuddy', 'im-diagnosis');

// 跨机环境解析（node / playwright-core / 浏览器 / python 的多候选探测 + env.json 覆盖）
// 2026-09-20 新增：以前浏览器路径写死 3 个候选，换台机器找不到就报"找不到浏览器"。
// env.js 兜住这件事；它自己出问题也不能拖垮主流程，所以 require 用 try 包住。
let ENV = null;
try { ENV = require('./env'); } catch (e) { ENV = null; }

// 硬保护：显式指定了环境变量，但路径落在技能目录内 → 强制重定向到用户目录。
// 防止 `node scripts/read_inbox.js` 绕过 linkim.sh 时把产出写进技能目录。
function safeDir(v, fallback) {
  if (v) {
    const abs = path.resolve(v);
    if (abs !== SKILL_ROOT && !abs.startsWith(SKILL_ROOT + path.sep)) return abs;
    console.warn('[config] 拒绝把产出写入技能目录（会随分发包泄露），已重定向到 ' + fallback);
  }
  return fallback;
}

// 输出目录：GUARD 里的路径也依赖它，故先定义成模块级常量
const OUT_DIR = safeDir(process.env.IMKE_OUT, path.join(HOME_DIR, 'linkim-out'));

module.exports = {
  // 跨机环境解析器（可能为 null —— env.js 自身异常时不拖垮主流程）
  ENV,
  HOME_DIR, SKILL_DIR, SKILL_ROOT,
  // 浏览器二进制：交给 env.js 多候选探测（Edge → Chrome → Chromium → 注册表 → playwright 自带）。
  // 2026-09-04 实测：agent-browser 自带的 chrome-152 在本机启动即崩（exit 21，
  // GPU/network 子进程 access violation 0xC0000005）；用户 Chrome 能打开 about:blank
  // 但导航到 login.ke.com 即报 STATUS_BREAKPOINT 崩溃；只有系统 Edge 能稳定跑完登录。
  // 优先级：IMKE_CHROME 环境变量 > <IMDIAG_HOME>/env.json 的 chrome > 自动探测。
  // 路径实在不一样（装在非标准目录）时：改 env.json，不要改这个文件。
  CHROME: process.env.IMKE_CHROME || (ENV ? ENV.resolveBrowser({ quiet: true }).path : null) || (() => {
    const fs = require('fs');
    const candidates = [
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      path.join(HOME, 'AppData/Local/Google/Chrome/Application/chrome.exe'),
      path.join(HOME, 'AppData/Local/Microsoft/Edge/Application/msedge.exe'),
    ];
    for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
    return candidates[0];
  })(),

  // 持久登录配置：cookie 落盘在这里，扫一次码后续免登录。切勿删除。
  // 2026-09-20：改用「常驻浏览器 + CDP 挂载」方案后，这里交给 Edge 的 --user-data-dir。
  //   好处是浏览器一直开着，Cookie 一直是热的 —— 不再是"每次脚本跑完就关、隔天必失效"。
  //   旧的 linkim-profile（playwright launchPersistentContext 用的）没用了，可手动删。
  PROFILE: safeDir(process.env.IMKE_PROFILE, path.join(HOME_DIR, 'linkim-edge-profile')),

  // CDP 调试端口：所有脚本挂到同一个常驻浏览器上（读/发/盘点共用）
  CDP_PORT: parseInt(process.env.IMKE_CDP_PORT, 10) || 9333,

  // 需要登录时的等待时长（在真实窗口里扫码/账号登录）
  LOGIN_WAIT_MS: parseInt(process.env.IMKE_LOGIN_WAIT_MS, 10) || 5 * 60 * 1000,

  // 输出目录
  DIR: OUT_DIR,

  // ===== 批量复聊沉默客户 =====
  REENGAGE: (() => {
    const R = {
      // 沉默阈值：最后一条消息距今 ≥ N 天，才算"沉默"进入候选（默认 7 天）
      SILENT_DAYS: parseInt(process.env.IMKE_SILENT_DAYS, 10) || 7,
      // 左侧会话列表最多往下滚几轮（虚拟列表，滚动才渲染更多行）
      SCROLL_ROUNDS: parseInt(process.env.IMKE_SCROLL_ROUNDS, 10) || 14,
      // 单次一批最多处理多少位客户（默认 20；宁可少而准，别一次轰一堆）
      BATCH_LIMIT: parseInt(process.env.IMKE_BATCH_LIMIT, 10) || 20,
      // --verify 逐个打开会话核实时，最多开几个（每次开会话约 5 秒）
      VERIFY_LIMIT: parseInt(process.env.IMKE_VERIFY_LIMIT, 10) || 15,
      // 明确排除的会话名关键词（系统号 / 同事 / 平台推送），不纳入候选
      EXCLUDE: ['系统消息', '系统通知', '贝壳小助手', '房源播报', '通知', '小助手', '客服', '官方'],
    };
    R.CANDIDATES = path.join(OUT_DIR, 'silent_candidates.json');
    R.VERIFIED = path.join(OUT_DIR, 'silent_verified.json');
    R.REPLIES = path.join(OUT_DIR, 'reengage_replies.json');
    return R;
  })(),

  // 桌面 Chrome UA + dtsaas 标识 —— 用于绕过 hip.ke.com 的 WAF。
  // 2026-09-08 修复：im.ke.com 前端新增判定 navigator.userAgent 包含 "dtsaas"
  // （Link 客户端标识），不含则直接渲染"当前浏览器不支持访问"页，IM 永远不初始化。
  // 修复方式：UA 末尾追加 dtsaas 即可通过判定（源码位置 main.chunk.js 的
  // `navigator.userAgent.toLowerCase().includes("dtsaas")` 分支）。
  UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 dtsaas',

  LOGIN_URL: 'https://login.ke.com/login?service=https%3A%2F%2Fim.ke.com%2Flogin%3FgotoURL%3D%252F',
  IM_URL: 'https://im.ke.com/',

  TABS: ['全部消息', '客户', '重要', '同事', '通知'],

  // ===== 自动回复护栏（G1–G5，外发给客户不可逆，执行层硬强制）=====
  // 2026-09-04 13:4x 更新：应穆老师要求「取消每人每日回复上限」，仅保留「连续未回停」。
  GUARD: (() => {
    const G = {
      // G1：是否仅「客户」标签可自动回。
      //     false（默认，穆老师 2026-09-04 要求）：取消"仅客户标签"限制，
      //          全部标签（客户/重要/同事/通知/系统）一律自动回。
      //     true：仅「客户」标签 + 未录客/已录客/业主 子标签才自动回（旧护栏）。
      //     说明：无论 true/false，watchdog/batch_send 都仍保留"方向守卫"——
      //           仅当最后一条是对方发来的（chat-in）才回，不回自己的消息、不回 bot 推送（chat-out）。
      ONLY_CUSTOMER_TAG: false,
      // G4：已取消「每人每日条数上限」（穆老师 2026-09-04 要求）。
      //     仅保留下方「连续 N 条未收到客户回复则停止自动回复」（红线7：连续3条=骚扰）。
      DAILY_LIMIT: 0, // 0 = 不限制每日条数（向后兼容：batch_send 见 0 即跳过每日上限）
      // G4：连续 N 条未收到客户回复则停止自动回复（红线7：连续3条=骚扰）
      UNREPLIED_STOP: 3,
      // G3 敏感词（命中→转人工）。覆盖：投诉 / 情绪激烈 / 法律 / 媒体
      SENSITIVE: [
        '投诉', '举报', '律师', '法院', '起诉', '仲裁', '传票', '维权', '曝光', '媒体',
        '记者', '微博', '黑猫', '消协', '12345', '12315', '监管', '纪检', '上访', '威胁',
        '忍无可忍', '非常生气', '强烈不满', '气愤', '退款纠纷', '退单', '官司', '要说法'
      ],
      // G2 未知占位符（命中→视为经纪人不知道答案，转人工）
      UNKNOWN_MARKERS: [
        'xxx', '？？？', '???', '待填', '待补', '待确认', '待核', '待查', '【待', '[待',
        'tbd', '占位', '以最新口径为准', '我帮您核实'
      ],
    };
    // G4/G5 持久文件：基于 OUT_DIR
    G.STATE_FILE = path.join(OUT_DIR, 'guardrail_state.json');
    G.SEND_LOG = path.join(OUT_DIR, 'send_log.json');
    G.STOP_FLAG = path.join(OUT_DIR, 'STOP_AUTOREPLY.flag');
    return G;
  })(),

  // ===== 常驻监管守护进程（watchdog）配置 =====
  // 启用 IM沟通 自动回复模式 = 启动 连接IM 的 watch 守护进程：
  // 无时无刻轮询 im.ke.com 客户标签，客户一来消息立即发安全确认语 + 入队，等小久补正式回复。
  WATCH: (() => {
    const W = {
      // 轮询间隔（秒）。可用 IMKE_POLL_SEC 覆盖。默认 60s。
      POLL_SEC: parseInt(process.env.IMKE_POLL_SEC, 10) || 60,
      // 单轮最长运行秒数（防单次卡死），到时强制关闭浏览器进入下一轮
      CYCLE_TIMEOUT: parseInt(process.env.IMKE_CYCLE_TIMEOUT, 10) || 50,
      // 立即回复的安全确认语（不踩红线：不邀约看房/不索要联系方式/不强推销）。
      // 支持 {{name}} 占位，发送时替换为客户昵称。可用 IMKE_ACK_TEXT 覆盖。
      ACK_TEXT: process.env.IMKE_ACK_TEXT ||
        '{{name}}您好，消息已收到，我正在为您整理，稍后给您详细回复。',
      // 客户消息入队文件（供小久生成正式回复）
      QUEUE_FILE: path.join(OUT_DIR, 'inbox_queue.json'),
      // 守护进程运行日志
      LOG_FILE: path.join(OUT_DIR, 'watch.log'),
    };
    return W;
  })(),

  // ===== 客户盘点（客源系统）=====
  // 2026-09-20 新增。口径与接口参考 beike-aplus-takeover（只取客源 / IM 部分）：
  // **不接管门店管理端后台、不依赖 A+ 桌面客户端 SSO** —— 就用网页端自己的登录态。
  // ⚠️ 客源系统的域名按品牌不同：德佑是 ke.deyoulife.com，链家系走 ke.lianjia.com。
  //    域名不对时不要改代码 —— 在 <IMDIAG_HOME>/env.json 里写
  //    "customerUrl": "<你所在品牌的客源页地址>" 即可。
  CUSTOMER: (() => {
    const C = {
      URL_CANDIDATES: [
        'https://ke.deyoulife.com/customer-infrastructure/customer/page/allCustomer',
        'https://ke.lianjia.com/customer-infrastructure/customer/page/allCustomer',
      ],
      API: {
        LIST: '/customer-infrastructure/pc/customer/listValid',
        ACTIVITY: '/customer-analysis/customer/api/analysis/pro/pc/activity/detail',
        TRACE: '/customer-maintain/maintain/customer/trace/browseHistoryTrace',
      },
      // 私客一次取满 100；公客按 50 翻页
      PAGE: { PRIVATE: 100, PUBLIC: 50, PUBLIC_MAX_PAGES: 10 },
      DELAY_MS: 250,        // 每个客户之间的间隔，防限流
      TRACE_LIMIT: 30,      // --trace 时最多采多少位（轨迹接口慢）
      // 自己的系统号（拉浏览轨迹必须）；留空则跳过轨迹。也可用 --ucid 传。
      UCID: process.env.IMKE_UCID || '',
    };
    C.URL = process.env.IMKE_CUSTOMER_URL || '';
    C.OUT = path.join(OUT_DIR, 'customers.json');
    C.DIGEST = path.join(OUT_DIR, 'customer_digest.md');
    return C;
  })(),

  log(m) {
    const s = `[${new Date().toTimeString().slice(0, 8)}] ${m}`;
    console.log(s);
    try {
      require('fs').appendFileSync(path.join(this.DIR, 'run.log'), s + '\n');
    } catch (e) { /* 输出目录不可写就算了 */ }
  }
};
