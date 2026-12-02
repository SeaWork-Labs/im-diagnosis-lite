# 连接IM Skill 使用指南

## Skill 概述

- **系统名**：连接IM
- **中文显示名**：连接IM
- **版本**：V2.0（2026-09-08）
- **适用对象**：贝壳/链家经纪人、店东（有 im.ke.com / ke.link.lianjia.com 内部账号的人）
- **前置依赖**：Node.js 18+、`playwright-core`、Chrome/Edge 二进制（本机均已就绪）

## 这个 Skill 干什么

接管贝壳内部：**IM（im.ke.com）** + **KE 客源系统（ke.link.lianjia.com）**。

| 能力 | 一句话 |
|---|---|
| 读 IM 消息 | 五个标签（全部消息/客户/重要/同事/通知）会话 + 消息全文 |
| **沉默客户唤醒（复聊）** | 按沉默时长分四层，个性化话术 + 批量发送（需确认） |
| **当日消息自动回复** | 六类消息分类模板 + 五条代码级护栏 |
| **KE 客源管理** | 三客源池遍历分析、写跟进记录（先 probe 后 submit） |

**边界**：所有外发动作默认 dry-run，必须用户明确确认才能真发。

---

## 为什么需要它（内部系统的四道坎）

1. **WAF 拦无头浏览器** —— 前置 `hip.ke.com`，默认 UA 被挡。
2. **浏览器支持判定（2026-09-08 新增）** —— im.ke.com 前端要求 UA 含 `dtsaas`，否则显示"浏览器不支持"。
   **本技能已在 `scripts/config.js` 内置该标识，开箱即用。**
3. **登录只能本人扫码** —— 手机 Link / A+ / D+ / Studio / 企微扫，且 KE 与 IM 的会话不互通（各扫各的）。
4. **常规浏览器 CLI 在这台机器上不靠谱** —— 守护进程跨调用丢状态（详见文档）。

四道都有解：**Playwright 常驻脚本 + 持久登录配置 + dtsaas UA**。

---

## 三分钟上手

### 日常：读消息（最常用）

```bash
bash scripts/run.sh read
```

输出落在 `output/`：`inbox_result.json`（五个标签的会话）、`conv_full.txt`（会话全文）、`conversation.png`。

### 首次或登录态过期：扫码

```bash
bash scripts/run.sh login
```

**必须用后台任务跑**（要留时间掏手机）。二维码每 5 秒同步到 `output/qr_live.png`，
窗口找不到就把这张图打开扫。有效期约 7.5 分钟，二维码过期自动刷新。

> ⚠️ **KE 与 IM 的登录态不通用**：同一天要用 ke.link.lianjia.com 和 im.ke.com，得扫两次码，属正常。

---

## 回复 / 复聊流程（安全闸）

```bash
# 单条：干跑（填好内容 + 截图，不发送）
bash scripts/run.sh draft "会话名" "回复文案"

# 批量：先 dry-run 看截图，确认后加 --confirm 真发
bash scripts/run.sh batch --file output/replies.json
bash scripts/run.sh batch --file output/replies.json --confirm
```

**铁律**：
- 只有用户明确说"发送 / 确认 / 发出去"才加 `--confirm`；"看着办""你决定"一律视为**不发送**
- 发送前必须把最终文案完整展示给用户，并说清发到哪个会话
- 发送后按**验证三要素**回读：输入框清空 + 聊天区末尾新消息 + 新时间戳

**五条代码级护栏（绕不过）**：G1 标签控制 / G2 不知不回（含占位符即拦）/ G3 敏感词转人工 /
G4 连续 3 条未回自动停 / G5 全量留痕 + `STOP_AUTOREPLY.flag` 随时喊停。

---

## KE 客源管理（V2.0 新增）

```bash
# 1) 登录 KE（二维码每 5s 自动刷新）
node scripts/ke/ke_login.js

# 2) 遍历私客/合作客/无效客三池，导出列表与计数
node scripts/ke/ke_explore.js

# 3) 写跟进：先看弹窗结构 → 再提交（提交后自动回读验证）
node scripts/ke/ke_followup.js probe
node scripts/ke/ke_followup.js submit

# 诊断 IM 落地页异常（如"浏览器不支持"）
node scripts/ke/ke_diag_im.js
```

所有 ke 脚本需带环境变量：

```bash
export NODE_PATH="$HOME/.workbuddy/binaries/node/versions/22.22.2-2/node_modules"
NODE_BIN="$HOME/.workbuddy/binaries/node/versions/22.22.2-2/node.exe"
```

---

## 触发词

- "接管 im.ke.com" / "连接IM" / "读一下 KE 消息" / "IM 有没有新消息"
- "复聊" / "唤醒沉默客户" / "处理客户消息"
- "帮我草拟 / 发送 IM 回复"
- "KE 客源管理" / "分析我的客源" / "写跟进" / "ke.link.lianjia.com"

---

## 输出文件说明

| 文件 | 内容 |
|---|---|
| `output/inbox_result.json` | 五个标签各自的会话列表 + 首个会话全文 |
| `output/conv_full.txt` | 会话消息全文（纯文本） |
| `output/qr_live.png` | IM 登录二维码（每 5 秒刷新） |
| `output/ke_qr.png` | KE 登录二维码 |
| `output/pool_*.txt` | 客源池导出（全部 / 私客 / 合作客 / 无效客） |
| `output/send_report.json` | 批量发送结果汇总 |
| `output/send_log.json` | 每条发送决策留痕（G5） |
| `output/guardrail_state.json` | 护栏状态（连续未回计数等） |

---

## 安装说明

1. 拿到 `【连接IM】安装包-v2-0908.zip`
2. SeaWork → 技能管理 → 安装技能 → 选择 ZIP
3. 首次使用跑一次 `bash scripts/run.sh login` 扫码
4. 之后直接 `bash scripts/run.sh read`

**注意**：登录态不在 zip 里（浏览器配置上百 MB，不打包）。新装后首次需要扫一次码。

---

## 版本历史

- **V2.0（2026-09-08）**：
  - 🔧 **修复 dtsaas UA 判定**（im.ke.com 不再显示"浏览器不支持"），推翻 9/4 "web 路线到此为止"的误判
  - ✨ **新增 KE 客源管理**：三池遍历分析 + 写跟进（probe/submit 两步走）+ 登录/诊断脚本
  - 🔀 **合并 link-im-fuliao 方法论**：复聊分层话术库、当日消息分类回复、CP1/2/3 检查点、
    发送验证三要素、安全红线、CP3 报告模板
  - ✅ 全链路实发验证通过（陆夏梅会话）：填入 → Enter → 输入框清空 + 聊天区新消息
- **V1.0（2026-09-04）**：初始版本。WAF 绕过、扫码登录常驻、五标签读取、dry-run 草拟。

---

## 编制信息

- **编制**：小久（基于 2026-09-04 / 2026-09-08 两次实测接管整理）
- **实测账号**：穆鑫久
- **免责**：企业系统自动化接入可能触及公司合规红线，用前请确认符合贝壳内部规定
