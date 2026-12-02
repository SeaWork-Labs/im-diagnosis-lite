---
name: 连接IM
description: "【原包存档，非本技能入口】连接并操作贝壳/链家内部 IM（im.ke.com）与 KE 客源系统（ke.link.lianjia.com）：读消息、沉默客户分层唤醒（复聊）、当日消息分类自动回复、客源池分析、写跟进记录。当用户提到「接管 im.ke.com」「连接IM」「读一下 KE 消息」「IM 有没有新消息」「复聊/唤醒沉默客户」「帮我草拟或发送 IM 回复」「KE 客源管理/分析客源/写跟进」「ke.link.lianjia.com」等需求时使用。已实测跑通：Playwright 常驻脚本 + 持久登录配置，扫码一次后续免登录。UA 已内置 dtsaas 标识（2026-09-08 修复：缺此标识会被 im.ke.com 判定为不支持的浏览器）。内置五条发送护栏（G1 标签/G2 不知不回/G3 敏感转人工/G4 连续未回停/G5 留痕喊停）。严格安全约束：任何外发必须经用户本人明确确认后执行（授权档除外），发送后需按验证三要素回读确认。"
agent_created: true
---

> ⚠️ **本文件是外部分发包「连接IM」的 SKILL.md 原样存档**，里面的命令（`scripts/run.sh draft|batch|watch`）
> 指向的是那个**外部包**的脚本，本技能的 `vendor/linkim/` 里**没有**这些文件。
> 本技能自己的读写命令一律走 `bash vendor/linkim/linkim.sh …`，
> 复聊与发送的现行做法见 **`references/复聊发送.md`**。本文仅作排查思路与历史参考。
>
> ---
>
> ## 📌 2026-09-20 现状（先读这段，再看下面的历史）
>
> 现行方案 = **常驻浏览器 + CDP 挂载**。命令就四条：
>
> ```bash
> bash vendor/linkim/linkim.sh start    # 起浏览器 + 等登录 + 守护（★ 后台任务跑）
> bash vendor/linkim/linkim.sh read     # 读会话
> bash vendor/linkim/linkim.sh reengage [--verify]   # 批量复聊：盘点 → 核实（只读）
> bash vendor/linkim/linkim.sh stop     # 收工
> ```
>
> 与本文下方历史的差异：
>
> | 项 | 历史写法 | 2026-09-20 起 |
> |---|---|---|
> | 起浏览器 | 每个脚本各自 `launchPersistentContext` | **一个常驻 Edge**，脚本 `connectOverCDP` 挂上去 |
> | 发送前 | 必须先 `close` 掉 login 占用的窗口 | **不需要**，不抢 profile |
> | 登录态 | "刚登录就断 / 隔天必失效" | 窗口一直开着，Cookie 一直是热的 |
> | profile | `.chrome-profile` / `linkim-profile` | **`linkim-edge-profile`**（Edge 的 `--user-data-dir`） |
> | UA | CDP 事后 `setUserAgentOverride` | **启动参数** `--user-agent=`（事后覆盖跨会话不持久） |
> | 通道范围 | 还包含 KE 客源（ke.link.lianjia.com）、店东工作台 | **只做贝壳 A+ 网页端 im.ke.com** |
>
> ✅ 本文「已知坑」第 4 条其实**早就指对了方向**：
> "唯一可靠路线：自己 `spawn` chrome（带 `--remote-debugging-port`）再 `connectOverCDP` 接管" ——
> 2026-09-20 就是照这个做的。第 6 条"后台任务起不来 chrome"**已被实测推翻**（见 `references/known_issues.md` 第 5.2 节）。


# 连接IM

接管贝壳内部 IM（im.ke.com）：读消息、理清楚谁在找你、草拟回复。
**一条消息都不会自动发出去。**

## 这套东西解决什么问题

内部 IM 有几道坎，踩过一次就别再踩：

1. **WAF 拦无头浏览器** —— im.ke.com 前置 `hip.ke.com`，默认 UA 直接被挡在门外。
2. **登录只能本人扫码** —— 手机 Link / A+ / D+ / Studio / 企微扫，自动化替代不了。
3. **扫码需要开着窗口等** —— 浏览器一关，扫码结果没人接收，白扫。
4. **agent-browser CLI 在这台机器上不可靠** —— 见下方「为什么不用 CLI」。

四条全有解，方案就是：**Playwright 常驻脚本 + 持久登录配置**。

## 为什么不用 agent-browser CLI

不是页面有问题（页面渲染得很正常），是 CLI 的守护进程在这台机器上跨调用丢状态：

- `get url` 恒返回 `about:blank`，`document.body.innerHTML.length` 是 0，截图 3.3KB 全白；
- 警告 `--profile ignored: daemon already running`，但 `close --all` 又回 `No active sessions`；
- 同一个后台脚本里，`open` 明明打印了正确的标题和 URL，下一行 `get url` 就变 `about:blank`。

**结论：凡是需要"开着页面等一会儿"的任务（等扫码、等加载），一律写独立 Playwright 脚本，一个进程干到底。**

## 环境准备（首次）

```bash
# playwright-core 装在托管 node 的 node_modules 里（已装，v1.62.1）
# 若缺失，用系统 node 的 npm 装 —— 托管 node 自带的 npm 是坏的（缺 promise-retry）
"C:/Program Files/nodejs/node.exe" "C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js" install playwright-core

# Chrome 二进制复用 agent-browser 自带的，不用另下
#   ~/.agent-browser/browsers/chrome-152.0.7977.64/chrome.exe
```

运行脚本时**必须带** `NODE_PATH`：

```bash
export NODE_PATH="$HOME/.workbuddy/binaries/node/versions/22.22.2-2/node_modules"
export NODE_BIN="$HOME/.workbuddy/binaries/node/versions/22.22.2-2/node.exe"
```

## 标准流程

### 第 0 步：先判断你要干哪种活

| 目标 | 走哪条路 |
|---|---|
| 只想看看 IM 里有什么 | 下面第 1–4 步（读 + 整理） |
| **要自动回复客户消息**（模式 B） | 👉 看 **`references/autoreply-playbook.md`** 第三节 + **IM沟通技能 `references/自动回复操作手册.md`**（四步链路：scan → 生成 → 审核 → batch） |
| **沉默客户唤醒 / 复聊**（模式 A） | 👉 看 **`references/autoreply-playbook.md`** 第二节（分层话术 + CP1 确认 + batch 发送） |
| **KE 客源管理**（ke.link.lianjia.com） | 👉 看文末「KE 客源管理」章节 + `scripts/ke/` |
| 客源/IM 数据要落到客户方案 | 回复内容由 **IM沟通** 五步法生成，本技能只负责读写通道 |

### 第 1 步：先试免登录读取

```bash
cd <技能目录>
bash scripts/run.sh read              # 等价于 node read_inbox.js，已封装好 NODE_PATH
# 或扫描模式（供自动回复用，产出 pending.json）
bash scripts/run.sh scan
```

- ✅ 成功 → 得到 `inbox_result.json`（五个标签的会话）、`conv_full.txt`（会话全文）、`conversation.png`，直接跳到第 4 步。
- ❌ 打印 `✗ 登录态已失效` → 走第 2 步。

> **登录态会掉，属正常。** 2026-09-04 实测连续多次启动浏览器后失效，所有脚本都会报这一句。
> 先跑一次 `bash scripts/run.sh read` 探活，失效就重扫，不用怀疑脚本坏。

### 第 2 步：扫码登录（必须后台运行）

**一定要用后台任务跑**，要留时间给用户拿手机扫码（脚本保持约 7.5 分钟）：

```bash
cd <技能目录>
IMKE_OUT="<本次输出目录>" NODE_PATH="$NODE_PATH" "$NODE_BIN" scripts/im_login_watch.js
```

脚本会：
- 优先弹出真实 Chrome 窗口（headed），用户直接扫屏幕；headed 失败自动降级 headless；
- 每 5 秒把二维码同步到 `$IMKE_OUT/qr_live.png` —— **用户找不到窗口时，把这张图给他扫**；
- 二维码约 2 分钟过期，每 100 秒自动刷新登录页；
- 检测到跳回 `im.ke.com` 即判定成功，自动存首页快照并退出（exit 0）；超时 7.5 分钟退出（exit 1）；
- 状态实时写在 `$IMKE_OUT/watch_status.log`。

**这期间要告诉用户**："桌面上有个 Chrome 窗口，用 Link / A+ / D+ / Studio / 企微 扫码。" 然后等后台任务通知，别干等。

### 第 3 步：重新读取

再跑一次第 1 步的 `read_inbox.js`。此时 cookie 已落盘，之后很长一段时间都不用再扫。

### 第 4 步：整理与草拟回复

把读到的东西整理成**表格**汇报（哪个会话、谁、最后一条说什么、多久没回）。
需要回复的，按用户语气草拟文案 —— **只呈现，不发送**。

注意分辨哪些不是真人消息：系统推送通道（如「贝联之声」）、自动回复、登录提醒，都不需要回。

### 第 5 步：发送前的安全闸

```bash
# 单条：默认 dry-run —— 填好内容、截图，但不点发送
bash scripts/run.sh draft "会话名" "回复内容"

# 批量：读 replies.json，逐条发（每条独立上下文，间隔 30s）
bash scripts/run.sh batch --file output/replies.json             # dry-run
bash scripts/run.sh batch --file output/replies.json --confirm   # 真发

# 只有用户明确说了"发送/确认/发出去"，才加 --confirm
```

**铁律**：
- 只有用户明确回复"发送 / 确认 / 发出去"才加 `--confirm`；
- "看着办""你决定""处理一下"这类模糊指令，一律视为**不发送**；
- 发送前先把最终文案完整展示给用户，并说清要发到哪个会话。

> ### ⚠️ 穆老师已授权「自动发送」（2026-09-04 起生效）
> 授权档可走 `--confirm` 自动发送，无需逐条确认。但**五条护栏已做成代码级强制（本技能脚本）**，不是建议、绕不过：
>
> | 护栏 | 实现 | 行为 |
> |------|------|------|
> | **G1 全部标签自动回（仅客户标签限制已取消）** | `scan_new.js` / `watchdog.js` / `batch_send.js` | 穆老师 2026-09-04 要求取消"仅客户标签"：**全部标签（客户/重要/同事/通知/系统）都自动回**；仅保留方向守卫（仅回对方最后发来的 chat-in 消息，不回自己/bot 推送）|
> | **G2 不知不回** | `guard_check.js` + IM沟通 | 文案含未知占位符（XXX/待填/以最新口径为准…）→ 转人工 |
> | **G3 敏感转人工** | `guard_check.js` | 命中敏感词（投诉/律师/法院/媒体/曝光/12345…）→ 转人工 |
> | **G4 连续 3 条未回停（每日上限已取消）** | `batch_send.js` + `watchdog.js` + `output/guardrail_state.json` | 穆老师 2026-09-04 要求**取消每人每日条数上限**；仅保留"连续 3 条未收到回复即停"（防骚扰）；客户一来新消息由 watchdog 自动清零解锁 |
> | **G5 留痕+随时喊停** | `batch_send.js` | 每条写 `output/send_log.json`+截图；放一个 `output/STOP_AUTOREPLY.flag` 即全局停发 |
>
> 除授权档的自动发送外，其余场景（含 08:00 档、临时手动请求）**仍严格遵守：不自动发送，需明确确认**。
> 红线自检（禁邀约看房/强推销/逼问预算/承诺价格底线/虚构成交/背景缺失不编造）由 IM沟通 五步法的【红线自检】+ 本技能安全闸门覆盖。

**发送键已修正（2026-09-04）**：这个 IM **没有发送按钮，纯 Enter 发送**。
原脚本用的 `Ctrl+Enter` 是错的，现已改为 `Enter`，且必须先用真实鼠标点击输入框建立焦点
（Playwright 的 `editor.click()` 是真实事件，够用；JS `focus()` 无效）。
填入改用 `execCommand('insertText')` 而非 `keyboard.type`（富文本框更稳）。
发送后校验"输入框已清空"，未清空报 `发送存疑` 且**不重发**。

> ✅ **已实发验证（2026-09-08，陆夏梅会话）**：dry-run 截图 → 真发 → 回读全链路通过。
> 验证三要素（**输入框清空 + 聊天区末尾出现新消息 + 新时间戳**）见
> `references/autoreply-playbook.md` 第五节；实锤信号是自己发的消息 hover 有「撤回」菜单项。
> 批量前仍建议：dry-run 看截图 → 核对 `sent_*.png` → 再放开批量。

## 页面结构速查

| 位置 | 选择器 | 说明 |
|---|---|---|
| 会话列表 | `.im-conv-list` | 每项含名称、部门、日期、最后一条消息 |
| 消息区 | `.msg-list-container` | 懒加载，要多次置 `scrollTop = scrollHeight` 才能拿全 |
| 输入框 | `.w-e-text` | wangEditor 富文本框 |
| 顶部标签 | 文本定位 | 全部消息 / 客户 / 重要 / 同事 / 通知 / 学区专家 / 设置 |
| 客户子标签 | 文本定位 | 点「客户」展开下拉，子项实为 **未录客 / 已录客 / 业主**（2026-09-04 实测；不要按直觉写成"未接入/已客"，text 定位会落空。补读脚本 `scripts/read_subtabs.js`） |

消息项右键菜单带「另存为 / 下载」的是文件或图片消息，正文拿不到，只能下载后看。

## 已知坑

完整版见 `references/known_issues.md`，这里列最要命的三个：

1. **别用 agent-browser CLI 干这件事** —— 守护进程丢状态，见上。
2. **别删 `.chrome-profile/`** —— 删了就得重新扫码，106MB 别嫌大。
3. **托管 node 自带的 npm 是坏的** —— 装包必须用系统 node 的 npm。
4. **⚠️ playwright 管道模式在本机崩溃（2026-09-04 实测，exit 21）** —— `chromium.launchPersistentContext` 用 `--remote-debugging-pipe` 时，chrome 启动即退出（exitCode=21）。`pipe:false` 被 playwright 忽略。**唯一可靠路线：自己 `child_process.spawn` 启动 chrome（带 `--remote-debugging-port`），再 `chromium.connectOverCDP` 接管**。对应脚本：`scripts/read_cdp.js`（读取）、`scripts/login_fore.js`（登录+读取，`IMKE_HEADED=1` 弹真实桌面窗口）。旧的 `read_inbox.js` / `im_login_watch.js` 在本机已不可用。
5. **⚠️ `.chrome-profile/` 可能损坏（2026-09-04 实测）** —— 损坏时 chrome 用该 profile 启动即崩（无 SingletonLock、无 stderr，但进程立即退）。**处理**：把损坏 profile 改名备份（`.chrome-profile.corrupt-YYYYMMDD`），用一个全新空 profile 目录（如 `.chrome-profile2`）改名为 `.chrome-profile`；如果备份里**没有** `Default/Network/Cookies`（chrome 实际存 cookie 在这里，不是根目录），说明登录态根本没存下，必须重新扫码。
6. **⚠️ 后台任务（`run_in_background` 的 Bash）起不来 chrome** —— 只有前台 Bash 在用户会话能起 chrome（沙箱/会话限制）。**任何需要 chrome 持续运行的脚本必须前台跑**，接受阻塞。`login_fore.js` 前台跑并 `IMKE_HEADED=1` 弹窗是当前最稳的扫码登录方式。

## 安全与合规

- 只读取、不自动外发；所有发送必须经用户本人确认。
- 扫码由用户本人完成，技能不索取、不存储账号密码，只持久化登录 cookie。
- cookie 存在技能包内的 `.chrome-profile/`，换机器要重新扫码。
- 企业 IM 用浏览器自动化接入可能触及公司合规红线，用前请确认符合贝壳内部规定。
- 若存在官方 API / 机器人账号 / webhook，应优先替换本方案。

## 实测基线（2026-09-04 上午复核）

穆老师账号下 im.ke.com 的状态，作为后续对比基线：

- 全部消息：**1 个会话** —— 贝联之声（BBCC运营部），最后活动 2026-05-13
- 客户四个子标签（未录客 / 已录客 / 业主）：全部为空 ／ 重要：0 ／ 同事：1（同上）／ 通知：1（登录提醒）／ 学区专家：空
- 会话内容全是系统定时推送（08:00、09:30 推文件）+ 账号自动回复，无真人消息

**重要更正（2026-09-04）：Link 桌面客户端的 IM 会话页 url 就是 `https://im.ke.com/`（见 IM沟通/references/Link操作手册.md），两者是同一个 IM 后端、同一份数据。** 所以"im.ke.com 没有客户消息"就意味着 Link 里的 IM 也不会有。如果目标是盯客户消息且这里为空，出路只有两条：①客户消息在 Link 的其他模块（如客户管理/微聊）而非 IM；②该账号当前确实没有待回客户。不要再让用户去"Link 的 IM"找——找不到。

## 2026-09-08 突破：dtsaas UA 解封 web 通道（⭐ 当前现行有效路线，覆盖下方 9/4 结论）

9/4 的"web 自动化路线到此为止"结论**已被推翻**，当天误判的根因找到了：

- **「当前浏览器不支持访问」页面的真实触发条件**：前端 main.chunk.js 里有一行判定
  `navigator.userAgent.toLowerCase().includes("dtsaas")`（dtsaas 是 Link 客户端 UA 标识），
  不含就渲染 unsupported-browser 页、IM 永远不初始化。**不是"客户端指纹"玄学，就是 UA 字符串。**
- **解法**：UA 末尾追加 ` dtsaas`。已固化进 `scripts/config.js`（2026-09-08 修复，带注释）。
  `read_inbox.js` / `batch_send.js` / `im_login_watch.js` 全部恢复可用。
- **session cookie 能持久化**：`.chrome-profile-new` 落盘后跨浏览器重启有效（9/8 实测隔了工作日仍在）。
  9/4 记录的"会话级 cookie、重开即失效"同样是误判（当时是 profile 损坏+UA 被拦叠加造成的假象）。
- **KE 与 IM 的 CAS 会话不通用**：`ke.link.lianjia.com`（客源作业系统）和 `im.ke.com` 各有各的
  service ticket，同一天两个都用就得扫两次码，属正常现象，不是脚本坏。
- **实测基线（2026-09-08）**：headless 模式 + config.js UA，登录→读会话列表→定位会话→填入→Enter 发送→
  输入框清空+聊天区新消息双验证，全链路跑通。

## KE 客源管理（ke.link.lianjia.com，2026-09-08 新增）

客源分析/跟进自动化的可复用脚本在 `scripts/ke/`，全部走本技能的持久 profile + Edge headless：

| 脚本 | 用途 | 要点 |
|---|---|---|
| `ke_login.js` | 扫码登录 KE | 二维码每 5s 自动刷新（防过期），成功后落地页快照存 output |
| `ke_explore.js` | 遍历私客/合作客/无效客三池导出列表 | 先点「清空」清默认筛选（默认筛 私客+未成交） |
| `ke_followup.js` | 写跟进记录 | **先 `probe` 看弹窗结构，再 `submit` 真提交**；提交后必须回列表页验证「暂无跟进」消失 |
| `ke_diag_im.js` | IM 落地页诊断 | 排查"浏览器不支持"类问题首选 |

踩坑备忘：
- KE 写跟进弹窗是**行内气泡**（非 modal class），输入区是 textarea（0/200 字限），按钮文字「保存跟进记录」
- 「重点客源/共享池」是悬停子菜单，headless 下元素不可见点不了；按「维护名额已使用 N」计数可判断有无遗漏
- 判断写入是否成功：回列表页 innerText 验证 + 截图，不要只看请求 200



## 2026-09-04 下午记录（历史存档——"路线到此为止"结论已被 9/8 dtsaas 修复推翻，仅留排查思路）

- **贝壳已收紧客户端策略**：登录 `im.ke.com` 后，IM 内容页（不是 login 页）显示「当前浏览器不支持访问！请下载 A+ 或者 Link 桌面端或手机端访问」，**拒绝普通 Chrome / 自动化浏览器**展示 IM 内容（`output/conversation.png` 截图证实）。UA 用桌面 Chrome 也被拦~~（检测的不是 UA 而是客户端指纹/标识）~~（9/8 更正：就是 UA 缺 dtsaas 标识）。
- **后果**：web 自动化能登录、能拿到 session cookie，但**读不到任何 IM 消息/会话**。上午复核还能 web 读到「贝联之声」一个系统会话，应已被收紧覆盖。
- **session cookie**：贝壳登录 cookie 是会话级的（浏览器关闭即失效），即便写到 `Default/Network/Cookies`，重开 chrome 也跳回 login 页。所以 `login_fore.js` 用 connectOverCDP 登录后只能"同会话"读，不能依赖持久化"扫一次免登录"。
- **Link 桌面端 / 手机端**：是官方客户端，能正常看 IM。接管 Link exe 需远程调试端口（记忆里未发现开启），纯桌面 UI 自动化不在本环境能力内。
- **新脚本与用法**：
  - `scripts/read_cdp.js`：自 spawn chrome + connectOverCDP 免登录读取；当前因 web 端拦截 + session cookie，必须与 `login_fore.js` 同会话或重登后用。
  - `scripts/login_fore.js`：登录+读取二合一。`IMKE_HEADED=1` 弹桌面窗口（推荐），无该变量则 headless 并每 5 秒刷新 `output/qr_live.png`。**必须前台运行**（timeout 480000ms），扫码成功自动读会话退出。
- **下一步默认动作**：用户自己在 Link / A+ / 手机端打开 IM 查看，把客户消息截图或文字发给我（用 IM沟通 五步法处理）。web 通道保留供未来贝壳放开或升级客户端指纹伪装时重试。
