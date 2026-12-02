# 连接IM · 已知问题与坑位

整理自 2026-09-04 实测。踩过的坑都在这儿，别重复踩。

---

## 1. 别用 agent-browser CLI 干这件事（最重要）

**现象**：CLI 的守护进程在这台机器上跨调用丢状态。

- `get url` 恒返回 `about:blank`
- `eval "document.body.innerHTML.length"` 恒为 `0`
- 截图固定 3.3KB 全白
- 每次都警告 `⚠ --profile ignored: daemon already running. Use 'agent-browser close' first to restart with new options.`
- 但你 `close --all` 它又回 `No active sessions`，杀不掉也起不来
- 最诡异的是：同一个后台脚本内，`open` 明明打印了正确的标题和 URL，下一行 `get url` 就变成 `about:blank`

**这不是页面问题**。页面渲染得好好的（截图 500KB+、二维码清晰、无障碍树完整）。
2026-09-03 曾据此误判"登录页无法渲染、方案不可用"，2026-09-04 已推翻。

**根因推测**：本机有 `sandbox-cli-gc` 定期回收子进程，长驻守护进程活不久。

**对策**：凡是需要"开着页面等一会儿"的活（等扫码、等懒加载），一律写独立 Playwright 脚本，
**一个进程从头干到尾**。
（2026-09-20 起进一步改成了「常驻浏览器 + CDP 挂载」：浏览器由 `linkim.sh start` 的后台守护进程托着，
读/发脚本挂上去干活 —— 见下面第 5 节。核心还是这条对策：**别指望一个"没人管"的进程能活着**。）

---

## 2. WAF 与 UA

- im.ke.com 前置 `hip.ke.com` 安全网关，无头浏览器默认 UA 会被拦，返回"请求未通过安全检查"。
- **绕过**：用桌面 Chrome UA。⚠️ 2026-09-20 起要放在**浏览器启动参数** `--user-agent=` 里
  （由 `cdp.js` 的 `launchBrowser()` 拼），**不要用 CDP 事后覆盖** ——
  实测 `Emulation.setUserAgentOverride` 只对当前会话生效、跨会话不持久，而 im.ke.com 的判定
  发生在首屏渲染前，覆盖晚了就是白屏。
- 已实测：常驻浏览器起来后 `navigator.userAgent.includes('dtsaas') === true`，IM 正常初始化。
- CLI 的 `--headers` 只对该 origin 生效，im.ke.com → login.ke.com 跳转后 UA 不继承，
  需要给每个域单独再带一次 UA 打开 —— 这也是当初误判的帮凶之一。

---

## 3. 登录页渲染：正常，别再怀疑它

- headed 真实窗口能正常弹出，二维码可扫。
- headless 也能正常截图（500KB+，二维码清晰），可以拿截图给用户扫。
- 扫码全程约 5 分钟内完成（要等用户掏手机）。

---

## 4. 环境与依赖

| 项 | 说明 |
|---|---|
| playwright-core | 装在托管 node 的 `node_modules`。**不要写死路径** —— 统一用 `node scripts/env.js doctor` 自检，它会打印本机实际命中的目录（多候选自动探测） |
| 运行方式 | `linkim.sh` 已内置路径解析；需要手工指定时设 `IMKE_NODE_PATH` 环境变量，或写进 `~/.workbuddy/im-diagnosis/env.json` |
| Chrome 二进制 | **首选系统 Edge**，其次用户 Chrome，最后 playwright 自带 Chromium。候选顺序与解析逻辑在 `scripts/env.js`（多候选 + 注册表兜底 + 环境变量覆盖）。实测 Edge 最稳 |
| **npm 与 node 的配对** | 装依赖统一走 `node scripts/env.js --fix`，它会用与 node 同目录的 npm，避免版本错配 |
| **Bash 工具的 PATH 可能为空** | 若 `dirname` / `cd` / `which` 报 `command not found`，说明当前 shell 的 PATH 未初始化。**在命令开头把 PATH 补上即可**（各人机器上的 git bash / node 路径不同，用自己机器上实际的那条）。注意：这只是 shim 的提示，很多命令实际仍会执行，别被吓到 |

---

## 5. 登录态与常驻浏览器（2026-09-20 重写）

### 5.1 现在只有一个浏览器，由守护进程托着

```bash
bash vendor/linkim/linkim.sh start    # 起浏览器 + 等登录 + 守护（★ 后台任务跑）
bash vendor/linkim/linkim.sh stop     # 收工
bash vendor/linkim/linkim.sh cdp status
```

- cookie 落在 **`~/.workbuddy/im-diagnosis/linkim-edge-profile/`**（约 100MB，在技能目录之外），别删。
- 旧的 `linkim-profile/`（`launchPersistentContext` 时代用的）**已经没用了**，可以删。
- **所有脚本挂同一个浏览器**（`connectOverCDP`），所以：
  - **不再有 profile 抢占**，`close → 再发` 这条规则取消；
  - 窗口一直开着 → 登录态一直是热的，不再"隔天必失效"；
  - 脚本秒起，不用等冷启动。

### 5.2 ⚠️ 浏览器必须靠守护进程托着（2026-09-20 实测，最贵的坑）

实测：Edge 即使用 `spawn(..., { detached: true })` + `child.unref()` 起，
**在工具调用结束时仍会被回收** —— 本机沙箱会清理整棵进程树。

验证方式与结果：

| 做法 | 跨工具调用后浏览器还在吗 |
|---|---|
| 前台跑 `cdp.js up`，命令结束后查 `status` | ❌ 没了 |
| **后台任务跑 `linkim.sh start`**，另一调用查 `status` | ✅ 在跑（Edg/153.0.4234.48） |

**所以 `start` 必须当后台任务跑**，且**不要 kill 那个进程**。收工统一走 `stop`
（写 `CLOSE_BROWSER.flag`，守护进程看到就关浏览器并退出）。

> `read`/`send`/`reengage` 发现浏览器没在跑时会**临时拉一个**顶上（能跑通），
> 但那个浏览器活不过本次命令 —— 日常还是先把 `start` 挂上。

### 5.3 `detach()` 不会关浏览器（已实测）

`connectOverCDP` 拿到的 browser，Playwright 的 `close()` 语义是"断开连接"。
实测：`attach → detach` 之后 1.5 秒查端口仍在、`/json/version` 正常返回 `Edg/153.0.4234.48`。
所以脚本收尾统一用 `cdp.detach(browser)`，**绝不调 `browser.close()` 之外的花样**，
也绝不 `ctx.close()`（那是旧 `launchPersistentContext` 的写法，会把浏览器弄没）。

### 5.4 `attach` 之后立刻取数可能撞上跳转

`im.ke.com → login.ke.com` 是一次跳转，跳转途中 `evaluate` 会报
`Execution context was destroyed, most likely because of a navigation`。
`pickPage()` 里已加 `waitForLoadState('domcontentloaded')` 兜底；
但**要取页面内容前，仍应先 `ensureLoggedIn()`**（它内部会等 4 秒）。

### 5.5 怎么清登录凭证（录教程 / 换号用）

凭证就是浏览器 profile 目录，没有别的地方：

```bash
H=~/.workbuddy/im-diagnosis
bash vendor/linkim/linkim.sh stop                                              # 先关浏览器！
mv "$H/linkim-edge-profile" "$H/linkim-edge-profile.bak-$(date +%Y%m%d-%H%M%S)" # 可逆；要彻底清就 rm -rf
rm -f "$H/linkim-out/login_ok.flag"
```

- 清完再跑 `start`，就回到"未登录、弹二维码"的初始状态 —— 录教程演示扫码流程需要这个状态。
- **`linkim-out/` 里的会话全文和截图是聊天数据，不是凭证**，要不要清按场景定；诊断完本来就该清。
- 判断是否真清干净：跑 `linkim.sh status`，登录态目录换成新的、上次登录成功显示"无记录"。
- ⚠️ 清 profile 前**必须先 `stop`**，否则浏览器占着目录，`mv` 会失败。

每次登录，KE 都会往「通知」推一条"您的账号于 xx:xx 在 x.x.x.x 登录 im-pc 系统"，正常现象，不用管。

### 5.6 ⚠️ `windowsHide` 会让窗口对用户不可见（2026-09-20 实测，用户登录不了的真因）

**症状**：用户说「**没有弹窗**」，但脚本一切正常 —— 进程活着、CDP 端口通、`page.screenshot()` 能拿到
完整登录页、`Browser.getWindowBounds` 报 `windowState:"normal"`。**就是屏幕上什么都没有。**

**真因**：`cdp.js` 的 `launchBrowser()` 里 `spawn(exe, args, { detached:true, windowsHide:true })`。
`windowsHide` 会被 libuv 翻成 `CREATE_NO_WINDOW`，Edge 主进程因此拿不到**可见的顶层窗口**。

**怎么确诊**（两个都不需要 Add-Type，安全策略会拦 `Add-Type`）：

```bash
# ① 只有一个「个人」Edge 可见窗口时，说明我们的进程没有可见窗口
powershell -c "Get-Process msedge | Where-Object { \$_.MainWindowHandle -ne 0 } | Select Id,MainWindowHandle,MainWindowTitle"
# ② 确认浏览器**没有** --headless（排除无头模式误判）
powershell -c "Get-CimInstance Win32_Process -Filter \"name='msedge.exe'\" | Select ProcessId,CommandLine"
```

**判据**：`.NET` 的 `MainWindowHandle` 只认**可见**顶层窗口。我们的 Edge（命令行带
`--remote-debugging-port=9333`、**不带** `--headless`）在这个查询里**不出现** → 窗口被隐藏。

**修法**：`windowsHide: false`。改完重启，可见窗口数从 1 变 2（新增那个标题先是「无标题」，
加载完变「登录」或会话页）。

> 这个坑的连带证据：`login_ok.flag` 一直停在改造前的日期（本机是 2026-09-17），
> 说明**改造后的常驻浏览器方案从来没有成功登录过一次** —— 因为用户根本看不到窗口。
> 排查时先看这个时间戳，比逐行读代码快得多。
>
> 另：`page.bringToFront()` 只能激活标签页，**救不了被 `CREATE_NO_WINDOW` 隐藏的窗口**；
> `Browser.setWindowBounds({windowState:'normal'})` 同样无效（它本来就报 normal）。

---

## 6. 本机工具环境的坑

- **PowerShell 工具 stdout 回显会丢**（`Write-Output` / `Format-List` 都可能返回空）。
  需要查询结果时，让命令 `Set-Content` 写进文件，再用 Read 工具读。
- **`wmic.exe` 被安全策略黑名单拦截**，不能用来查进程；改用 `tasklist`。
- **Git Bash 传给 node 的路径要用 `C:/Users/...`**，POSIX 路径（`/c/Users/...`）会被 node 解析成
  `C:\c\Users\...` 而报 MODULE_NOT_FOUND。
- **`agent-browser open ... | head` 会触发 SIGTERM**，命令中断且无输出。需要截断就重定向到文件再读。

---

## 7. 页面结构（2026-09-04 实测）

| 位置 | 选择器 | 备注 |
|---|---|---|
| 会话列表 | `.im-conv-list` | 每项含名称、部门、日期、最后一条消息 |
| 消息区 | `.msg-list-container` | 懒加载，要多次置 `scrollTop = scrollHeight` |
| 输入框 | `.w-e-text` | wangEditor 富文本框 |
| 顶部标签 | 文本定位 | 全部消息 / 客户 / 重要 / 同事 / 通知 / 学区专家 / 设置 |

- 消息项右键菜单带「另存为 / 下载」的是文件或图片消息，正文拿不到，只能下载后看。
- 标签点击后要 `sleep` 2.5 秒等列表刷新，否则读到的是上一个标签的内容。

---

## 7.1 `read_inbox.js` 其实只读了「全部消息」一个标签（2026-09-15 实测）

`read_inbox.js` 的注释里写着"五个标签的会话列表"，但 2026-09-04 的修复把标签点击**改成只读首页默认列表**了
（源码 32 行原话：「顶部标签文本探测在当前 IM 版本下不可靠，直接读取首页默认（全部消息）会话列表」）。
结果就是 `inbox_result.json` 的 `tabs` 里**只有 `全部消息` 一个 key**，`客户`/`重要`/`同事`/`通知`全是空的 ——
**这不是"客户标签没消息"，是根本没去点它。别据此下"没有客户"的结论。**

要逐标签看，用自写脚本 `~/.workbuddy/im-diagnosis/probe_tabs.js`（按文字定位左侧标签 → 鼠标点击 → sleep 2.6s → 读 `.im-conv-list` → 截图 `tab_<标签>.png`）。
已知它可用的原因：`page.mouse.click` 走真实鼠标事件，比 DOM `click()` 可靠。
实测六标签均可点开：全部消息 / 客户 / 重要 / 同事 / 通知 / 学区专家。

---

## 7.2 ⚠️ 「客户」标签为空 ≠ 没有客户会话（2026-09-15 自我推翻，必读）

**先看结论，再看下面的过程 —— 下面那段过程记录里我下错了判断，留着是为了引以为戒。**

> **2026-09-15 上午**：以「新月」账号登录，逐标签探测六标签，`客户`（含未录客/已录客/业主）全空，
> 于是写下"这个号没有被分配过任何商机客户"。
> **同一天下午**：在同一账号上，**用顶部搜索框搜「李四」**，立刻搜出一个当天 10:19–10:25 的**真实客户会话**
> （推了两套房、客户说"太老了"、"有时间再说吧"）。
>
> **结论：「客户」标签的归类是服务端标记的（多半要求已录客 / 已转委托），未录客的进线不一定会出现在里面。**
> **只凭标签为空就宣布"没有客户"是错的**，会把用户手里的活直接推掉。

**正确顺序**：

1. 看「全部消息」和「客户」标签（快，但会漏）；
2. **无论如何都要再按客户名 / 关键词搜一遍**——Link 端没有 `--find`，走顶部搜索框。
   脚本：`~/.workbuddy/im-diagnosis/read_conv.js "<客户名>"`（搜索 → 点精确匹配行 → 上翻加载全文）。
   搜索会同时命中**部门/公司名**（例：搜「李四」会一起返回「昆明某门店李四庭云…」的同事），
   **要点名字文本完全相等的那一行**，别点到同行的其他人。

**判断气泡方向**（拿到记录后必做）：

- 以 `.msg-list-container` 的左右中线为界：元素中心在**右 = 我方**，在**左 = 客户**。
- `已读` 标记**只挂在我方消息旁**；**客户没读的消息没有这个标记**。
- 所以"客户不理我"必须分清是**未读**还是**已读不回** —— 两者归因完全不同，别混为一谈。

脚本：`read_conv2.js`（同流程 + 按位置判方向，输出 `conv_<名>_by_side.txt`）。

---

### 下面是当时那份（已证伪的）过程记录，保留作反例

#### 课研/内部账号在 im.ke.com 上「客户」标签为空（2026-09-15 实测）

以「新月」账号扫码登录后，逐标签探测结果：

| 标签 | 结果 |
|---|---|
| 全部消息 | 3 条，全是平台服务号（B端质检组 / 云CA组 / BBCC运营部），最后活动 2026-06-17 |
| **客户**（含 未录客 / 已录客 / 业主） | **全部为空**——「没有符合条件的会话」 |
| 重要 | 空 |
| 同事 | 与「全部消息」同 3 条 |
| 通知 | 只有一条登录提醒 |
| 学区专家 | 「AI个人助手 · 东西城学区专家」机器人 |

**当时的判断（❌ 已被同日下午的搜索实测推翻）**：链路是通的，但"这个系统号没有被分配过任何商机客户"。

**修正后的判断**：链路是通的；**标签为空只说明这些会话没被服务端标进对应分类，不说明没有客户**。
**必须再走一次搜索框**才能下结论。上表这 3 条平台服务号是真的，但它不是这个账号的全部会话。

---

## 7.3 ⚠️ Link 的搜索框会保留上一次的查询词（2026-09-20 实测，第一次跑发送链路就踩到）

**症状**：`send-file` 报 `✗ 身份校对失败：会话里找不到「有时间再说吧」`，
看 `send_mismatch_<名>.png` 发现**搜索框里是「李四李四」**，右侧消息区是空的。

**真因**：`send_msg.js` 只做了「点搜索框 → `keyboard.type(名字)`」，**没清空框里的旧内容**。
而 Link 的搜索框是持久的：上一次 `read_conv*.js` 或上一次 `send` 留下的查询词还在里面，
于是拼成 `李四` + `李四` = 搜不到任何人 → 回退到「全部消息」列表匹配 → 打开了一个**空会话**。

**修法（已落到 `send_msg.js`）**：
1. 输入前先 `clearSearchBox()`：`Control+A` + `Delete` → 回读确认空了；
   仍是脏的就用**原生 `value` setter + `input` 事件**兜底（React 受控组件必须这样才生效）。
2. 输入后**回读搜索框**，不等于目标名就告警。
3. 打开会话后**核对 `chat-head-left .nameTxt`**（会话标题），标题对不上直接 `title_mismatch` 中止 ——
   这一步原来是缺的，只靠 `--expect-last` 兜底。

> **教训**：`--expect-last` 这道身份校对**救了这一次**（它发现了空会话），
> 但它是"最后一道闸"，不能当成唯一一道。定位链每一环都该回读一次：
> 搜索框内容 → 会话标题 → 客户原话。

### 7.3.1 ⚠️ 补充（同日再踩）：残留词还会**过滤掉整张会话列表**

上面那条只讲了"发送被坑"，其实同一颗雷还有第二个引信 —— **它会让批量盘点扫错人**。

**症状**：`reengage --within 30` 只扫到 **3** 个会话，其中两个的预览还都含「李四庭云」这种莫名其妙的字。

**真因**：搜索框是持久化的，**列表本身会被搜索词过滤**。
前一步 `read_conv.js "李四"` 收尾时没清框 → 盘点读到的是"搜过李四之后"的列表。
（那两条之所以还在，是因为**正文里恰好含「李四」两个字**才被动匹配上的 —— 典型的假阳性。）

**实测对照**：清框前扫到 **3** 个会话，清框后 **5** 个。

**修法（已落实，两头都加，不靠单点）**：
1. `read_conv.js` / `conv_read.js` 收尾调 `resetSearchBox()`（点框 → `Control+A`+`Delete` → 回读 → `Escape` 收起联想）；
2. `reengage_scan.js` 在**扫列表之前**再清一次（防的是别人留下的脏状态）。

> **教训**：**任何"读页面状态"的脚本，用完都要把自己的输入痕迹擦掉。**
> 搜索框是共享状态；留着它，下一道工序（发送 / 盘点）就会静默地读到错的数据 —— 而且不报错。

---

## 7.4 ⚠️⚠️ 消息输入框也会残留：dry-run 之后接着真发 = 整段话发两遍（2026-09-20 实盘踩到，最贵）

**症状**：`--confirm` 真发，日志一路 ✅（`身份校对通过` / `✓ 已填入 194 字` / `✓ 发送成功`），
但看 `send_after_<名>.png` —— **发出去的气泡里同一段话出现了两遍**。
（`194 字` 就是破案线索：文案本身 97 字，97×2=194。）

**真因**：`execCommand('insertText')` 的行为是「**插入到光标处**」，**不是覆盖**。
而 `dry-run` 的设计恰恰是「把文案填进输入框给你看」→ **文字留在框里**。
下一步真发时脚本又 `insertText` 一次 → 旧文案 + 新文案 = 整段重复。
**和 §7.3 的搜索框是同一个病：Link 的输入组件都会留状态，写入前必须先清。**

**修法（已落到 `send_msg.js` 第 5 步）**：
1. **先清空**：`clearEditor(page)` —— 选中 `.w-e-text` 全部内容 → `execCommand('delete')` →
   仍脏就 `innerHTML=''` + 派发 `input` 事件兜底 → **回读确认真的空了**。
2. **覆盖式写入**：`range.selectNodeContents(el)` 全选后再 `insertText`，即使第 1 步没清干净也不会追加。
3. **严格比对（关键）**：填完读回 `innerText`，必须**一字不差等于**原文；
   不等 → 打 `send_fillmismatch_<名>.png` + `result:'fill_mismatch'` + **exit 4 中止，绝不发送**。
   —— 宁可这一条不发，也不能把重复内容发给客户。

> **教训（血的）**：dry-run 与真发**共用同一个浏览器、同一个输入框**，
> 所以 dry-run 的副作用（框里有字）会带进真发。**凡是"读状态再写"的组件，写之前都必须清 + 回读**。
> 另外：`✓ 发送成功` 只校验了「输入框已清空 + 会话里出现过该文案」，
> **这两条都拦不住"内容重复"** —— 所以第 3 步的**字数/全文比对**必须要有。

---

## 8. 已实现 / 尚未验证（2026-09-20）

**已实现并验证**：

- 常驻浏览器 + CDP 挂载通道（`cdp.js` / `browser_start.js`）—— 起、挂、断、关四条路都实跑过。
- 未登录时的正确降级：`reengage` / `send` 都走到"需要登录"分支并 **exit 3**，不硬闯。
- `reengage_lib.js` 的时间/方向解析 —— 26 个离线用例全过（`linkim.sh test`）。

**已实盘验证（2026-09-20，客户「李四」）**：

- **真实发送已跑通 1 条**：`guard` ✅ 可发 → `send-file --confirm` → `result: 'sent'`、
  `verified: 'input_cleared+text_in_chat'`、`send_log.json` 留痕 + `send_after_李四.png` 截图。
  定位链全程正常：搜索框清空 → 会话标题「李四」→ `--expect-last` 命中「有时间再说吧」→ 发送。
- ⚠️ **但这一次踩到了 §7.4 的重复发送**（dry-run 残留 → 整段发两遍），已修 + 加了严格比对。
  **再次实发务必先看 `✓ 已填入 N 字（与原文完全一致）` 这行**，字数是破案线索。
- **`reengage_scan.js` 的列表解析只在很短的列表上验过**（本机课研号「全部消息」仅 5 个会话）——
  跨越一屏的长列表 / 懒加载行为还没在真实长列表上验证过。

**已实盘验证（2026-09-20 第二轮 · 批量与精简）**：

- **月度批量全流程跑通**：`batch --within 30`（= `reengage --verify --dump`）——
  扫列表（5 个会话）→ 逐位开会话核实 → 落 `conv_<名>.txt` / `.json` → 写 `batch_digest.md` 一页总览。
- **单客户读取收编进技能本体**：`linkim.sh conv "名"`（支持 `"名1,名2"` / `--file names.txt`）。
  实现 = `conv_read.js`（库）+ `read_conv.js`（CLI）。
  以前这两个脚本是临时写在 `~/.workbuddy/im-diagnosis/` 的**技能目录之外**，换电脑就丢。
  现在**方向判定 / 已读归属 / 清搜索框只有一份实现**，单客户与批量共用。
- **新踩并修掉两个**：① 搜索框残留会**过滤整张列表**（→ §7.3.1）；
  ② `--within` 会把"刚聊过的人"带进待复聊清单（已加沉默阈值闸，默认挡掉 <7 天的）。
- **离线用例扩到 33 个**（新增 7 个 `--within` 时间窗用例），全过（`linkim.sh test`）。
- **仍未验证**：跨越一屏的长会话列表（本机账号列表太短，跑不出压力）；
  以及一线账号（列表里真躺着几十上百个客户）上的批量效果。
  本机课研号实测：全部消息 5 个会话，其中 3 个是平台/同事推送 —— **这类账号本身就不适合按列表批量**，
  要走 `conv --file names.txt`。

**已实盘验证（2026-09-20 第三轮 · 一键编排 + 客户盘点 + 防重复）**：

- **`plan` 一键编排跑通**：读会话 → 判局面 → 抽筛选信号 → 落 `plan_<名>.json` + `plan_digest.md`
  + `reengage_replies.json` 骨架。实测「李四」：正确判出「已复聊过·仍未回」+「已读不回」，
  抽出「我不想买高层 / 太老了」两条筛选信号，并**拒绝把他放进待发清单**（0 位）。
- **客户盘点跑通**：客源页 `ke.deyoulife.com` **无需桌面客户端 SSO 即可打开**（浏览器已有 SSO 会话），
  接口 `listValid` 返回 200；枚举探测 5×4 组合全为 0 —— 课研号名下确实没有客源。
  → 因此把「通道不通」和「没有客户」做成了**两个不同的退出码/提示**（exit 5 vs exit 0）。
- **防重复四道闸全部实测命中**：
  - G1 批内同名 → `exit 9`，整批拒绝，一条都没发；
  - G3 把**已经发出去的原文**再跑一次 → 在会话里被识别为重复 → `exit 8` 拒发；
  - G2 / G4 为逻辑闸（G4 在 §7.4 已实盘验证过）。
- **零依赖备用通道 `cdpraw.js` 真机验证**：`targets` / `url` / `eval` 三个动作直连 CDP 成功，
  全程未加载 `playwright-core`。
- **离线用例扩到 78 个**（`test_reengage_lib.js` 33 + `test_customer_lib.js` 45），全过。
- **仍未验证**：一线账号（名下有真实客源）上的盘点效果 —— 本机课研号客源量为 0，
  只能验到"通道通 + 优雅报 0"这一步；`--trace` 浏览轨迹需要真实系统号，也未实跑。

---

## 9. ⚠️ 客户盘点的两个坑（2026-09-20 实测）

### 9.1 接口必须用**相对路径**同域 fetch

**症状**：`status=404`，报文是 Spring 的 `{"status":404,"error":"Not Found","path":"/customer/..."}`。

**真因**：探测时把**页面 URL 和接口路径拼在了一起** ——
`https://ke.deyoulife.com/customer-infrastructure/customer/page/allCustomer` **+**
`/customer-infrastructure/pc/customer/listValid` → 拼成一条根本不存在的地址。

**修法**：接口是同域的，**只传站内绝对路径**（`/customer-infrastructure/pc/customer/listValid?...`）。
`customer_scan.js` 里已加注释锁住这件事。

> ⚠️ 排查时别被 404 带偏：它看起来像"没权限"，其实是自己把 URL 拼错了。
> 最省事的验法是在客源页里手敲一条 `fetch('/customer-infrastructure/pc/customer/listValid?...')`。

### 9.2 **通道不通 ≠ 没有客户**（这条是给人看的，比代码重要）

盘点结果有两种"0"，含义**完全相反**：

| 现象 | 含义 | 该怎么说 |
|:---|:---|:---|
| exit 5 / `status=404\|401` / 域名跳登录 | **通道没通**（域名错 / 没登录 / 没客源模块权限） | "通道没通，先查域名和登录" |
| exit 0 / `总量 0` | **通道是通的，这个账号名下确实没有客户** | "这个号没有挂在名下的客源（课研号/非一线号常见）" |

把前者说成后者，会让经纪人以为**自己的客户丢了** —— 这是纯沟通事故，但杀伤力最大。
`customer_scan.js` 已把两种情况的提示文案分开写死。

---

## 10. 防重复打扰：四道闸（2026-09-20 新增，用户明确要求"不能连发两遍"）

**背景**：§7.4 那次真的把同一段话发了两遍。修完输入框之后，把这件事**从"靠小心"改成"靠机制"**。

| 闸 | 拦什么 | 位置 | 退出码 |
|:--:|:---|:---|:--:|
| **G1** | `replies.json` 里同一位客户出现两次（几乎肯定是拟稿贴重了）→ **拒绝整批** | `send_batch.js` 入口 | 9 |
| **G2** | `sent_registry.json` 记着"上次发他时他最后一句是 X"，这次 `expectLast` 还是 X → 他一个字没回 → 跳过 | `send_batch.js` | 跳过 |
| **G3** | 打开会话后，会话里**已经有一模一样的话**（归一化空白后全等）→ 拒发 | `send_msg.js` | 8 |
| **G4** | 输入框有残留 → 写前清空 + 全选覆盖写 + **写完严格全文比对**，不等就中止 | `send_msg.js` | 4 |

**为什么是四道而不是一道**：它们各自的失效条件不同 ——

- G1 只在"同一批"里有效（跨批无效）
- G2 依赖本地 `sent_registry.json`（换电脑、清缓存就失效）
- **G3 不依赖任何本地状态**：直接看会话里有没有这段话。所以它是**最强的那一道**，
  换电脑、换账号、丢缓存都拦得住
- G4 只管"这次写入"这一个动作

**生成清单时还有前置过滤**（不是闸门，是"根本别放进来"）：
`reengage_scan.js` 与 `orchestrate.js` **默认不把「已复聊过·仍未回」的客户放进 `reengage_replies.json`** ——
他没回，再发就是连发第二条。要用得**两处都显式越过**：
`reengage --include-pinged` 生成清单 → `send-file --force` 发送。

> **一条更该记住的原则**：发给客户的话是**不可逆**的。
> 所以这类"防重复/防发错"的判断，宁可做成**多一道冗余**、宁可**少发**，也不要指望运行的当下有人盯着。


**实发标准动作（固定 4 步）**：

1. `bash vendor/linkim/linkim.sh status` —— 确认常驻浏览器在跑、登录态是热的；
2. `bash vendor/linkim/linkim.sh guard <replies.json>` —— 护栏自检（BLOCK 一律不发）；
3. `bash vendor/linkim/linkim.sh send-file <replies.json>` —— **先 dry-run**，看 `draft_preview_*.png`；
4. 用户明确说"发"之后，`send-file <replies.json> --confirm`，发完核对
   `send_after_*.png` + `send_log.json` 的 `result` 与 `✓ 已填入 N 字`。
  首次跑请留意：候选数是否合理、客户名是否被误切、`days` 是否符合直觉。
  解析逻辑本身有 26 个离线用例兜底（`linkim.sh test`）。
- `--verify` 逐个点开会话的坐标点击，在真实列表上还没验证过（沿用参考实现在 `send_im.py` 里的
  几何启发式：宽 110–480、高 38–132、中心落在会话列表容器内）。
- 会话列表超过一屏时的懒加载行为（`growConvList` 已实现滚动加载，但未在真实长列表上验证）。
- 官方 API / 机器人账号 / webhook 是否存在（若有应替换本方案）。
