#!/usr/bin/env bash
# ============================================================================
#  linkim.sh — 贝壳 A+ 网页端 IM（im.ke.com）：登录 + 读会话 + 诊断取数 + 复聊发送
#
#  ▍登录怎么变简单了（2026-09-20 改造）
#    以前：每个脚本各自 launchPersistentContext 起一次浏览器 → login 保持的窗口会占住
#          profile → 发送脚本起不来（Edge exit 21）→ 必须 login → close → send 三步舞，
#          而且每次跑完就关窗，登录态"刚登录就断"，隔天必失效。
#    现在：起**一个常驻浏览器**（带 --remote-debugging-port=9333 + 独立 profile），
#          读/发/盘点脚本都用 CDP 挂上去干活，谁也不关谁。于是——
#            · 没有 profile 抢占，**发送前不再需要先 close**；
#            · 窗口一直开着，登录态一直是热的；
#            · 脚本秒起，不用再等 7 秒浏览器冷启动；
#            · 就是你自己的 Edge 窗口，随时能手动翻页面，出问题一眼看得见。
#    ⚠️ 关键：本机沙箱会在命令结束时回收整棵进程树，所以必须有个守护进程把浏览器托住
#       —— `start` 要**当后台任务跑**，进程活着浏览器才活着。收工用 `stop`。
#
#  用法:
#    # ---- 换台电脑先跑这个（浏览器/node/依赖 路径跟别人不一样时）----
#    bash vendor/linkim/linkim.sh doctor       # 环境自检：找 node / playwright / 浏览器 / python
#    bash vendor/linkim/linkim.sh doctor --fix # 缺 playwright-core 就自动装；没浏览器就下 chromium
#
#    bash vendor/linkim/linkim.sh start        # 起常驻浏览器 + 等登录 + 守着（★后台任务跑）
#    bash vendor/linkim/linkim.sh start --hold 120   # 只守 120 分钟
#    bash vendor/linkim/linkim.sh stop         # 收工：关浏览器、守护进程退出
#    bash vendor/linkim/linkim.sh status       # 看 CDP 端口 / 浏览器 / 登录态（不起浏览器）
#    bash vendor/linkim/linkim.sh cdp up|down|status # 底层 CDP 通道，排障用
#
#    bash vendor/linkim/linkim.sh read         # 读会话列表 + 首个会话全文
#    bash vendor/linkim/linkim.sh subtabs      # 补扫「客户」下的 未录客/已录客/业主
#
#    # ---- ★ 最省事的入口：一条命令跑完"读+判局面+出待发骨架"（全程只读）----
#    bash vendor/linkim/linkim.sh plan "李四"                       # 单个客户
#    bash vendor/linkim/linkim.sh plan "李四,王五"                 # 逗号分隔
#    bash vendor/linkim/linkim.sh plan --file names.txt              # 一行一个名字
#    bash vendor/linkim/linkim.sh plan --within 30                   # 没有名单：按月盘点列表
#    #   → plan_digest.md（一页总览）+ conv_<名>.txt + plan_<名>.json + reengage_replies.json 骨架
#
#    # ---- 客户盘点（客源系统直采，四维分类 + 优先级 P0–P4）----
#    bash vendor/linkim/linkim.sh inventory            # 私客 + 公客，含活跃度
#    bash vendor/linkim/linkim.sh inventory --private-only
#    bash vendor/linkim/linkim.sh inventory --enumerate # 先看本账号真实的枚举与总量
#    bash vendor/linkim/linkim.sh inventory --probe     # 只探通道通不通
#    #   → customers.json + customer_digest.md
#
#    bash vendor/linkim/linkim.sh conv "李四"   # 只读单个客户的完整会话 → conv_李四.txt
#    bash vendor/linkim/linkim.sh conv "李四,王五"          # 逗号分隔，逐个读
#    bash vendor/linkim/linkim.sh conv --file names.txt        # 一行一个名字（# 可注释）
#    bash vendor/linkim/linkim.sh conv "李四" --shot           # 额外存一张尾部截图
#
#    # ---- 月度批量：一次跑完 盘点 + 核实 + 落盘完整对话（全程只读）----
#    bash vendor/linkim/linkim.sh batch --within 30        # 最近 30 天有互动的客户，逐个读并落盘
#    bash vendor/linkim/linkim.sh batch --within 30 --limit 30
#    # 跑完读 batch_digest.md（一页总览）+ conv_<名>.txt（逐个诊断）
#    # ⚠️ batch 依赖左侧「全部消息」列表；列表里没客户时（如课研号）改用 conv --file 按名单读
#
#    # ---- 批量复聊沉默客户 ----
#    bash vendor/linkim/linkim.sh reengage                     # ① 盘点候选（只读）
#    bash vendor/linkim/linkim.sh reengage --days 14 --top 30  #    自定义沉默阈值/条数
#    bash vendor/linkim/linkim.sh reengage --verify             # ② 逐个开会话核实（只读）
#    bash vendor/linkim/linkim.sh reengage --verify --limit 8
#    #   （清单默认挡下两类：最近刚聊过的、以及"发过还没回"的 —— 都不重复打扰）
#    #   确实要给"发过还没回"的也发 → 生成清单时加 --include-pinged；
#    #   发送时还要越过第二道闸才真发 → send-file 加 --force（会明确打印警告）
#    # ③ 专家按核实结果给每位客户拟短钩子稿 → 填进 reengage_replies.json
#    #    ⭐ 短钩子两条连发：text 写成 "第一条钩子|||第二条增量" 或 ["第一条","第二条"]
#    #       （两条连着发，不等客户回音；第 1 条 ≤30 字钩子，第 2 条 ≤50 字增量）
#    bash vendor/linkim/linkim.sh guard reengage_replies.json              # ④ 护栏自检（逐条过）
#    bash vendor/linkim/linkim.sh send-file reengage_replies.json          # ⑤ 排查用 dry-run（正常流程不走这步）
#    bash vendor/linkim/linkim.sh send-file reengage_replies.json --confirm # ⑥ 你确认后才真发
#    #   ⑤ 送审＝在对话里列清单，**不碰浏览器**；dry-run 只作发送失败排查用
#    #   （发送侧还有三道防重复闸：批内同名拒绝 / 他没回就不连发 / 会话里已有同样的话就跳过）
#
#    # ---- 单条发送 ----
#    bash vendor/linkim/linkim.sh send "会话名" "文案"                          # dry-run
#    bash vendor/linkim/linkim.sh send "会话名" "文案" --expect-last "客户原话" --confirm
#    bash vendor/linkim/linkim.sh send "会话名" "钩子|||增量" --confirm          # 两条连发
#
#  ⚠️ 发送默认不发：不带 --confirm 一律只做 dry-run（填进输入框 + 截图），绝不按发送。
#     只有用户本人明确说过「发 / 确认 / 发出去」才允许加 --confirm。
#     发送前先跑护栏自检（敏感/占位符/索要联系方式/问预算/承诺类 → 直接拦下）。
#     完整说明见 references/复聊发送.md。
#
#  可覆盖的环境变量:
#    IMDIAG_HOME     登录态与输出的存放根目录（默认 ~/.workbuddy/im-diagnosis）
#    IMKE_NODE       node 可执行文件路径
#    IMKE_NODE_PATH  含 playwright-core 的 node_modules 目录
#    IMKE_CHROME     浏览器二进制（默认自动探测 Edge → Chrome → Chromium → 注册表）
#    IMKE_CDP_PORT   调试端口（默认 9333）
#    IMKE_KEEPALIVE_MIN 守护时长（默认 480 分钟）
#    IMKE_LOGIN_WAIT_MS 等登录的超时（默认 5 分钟）
#    IMKE_SILENT_DAYS   沉默阈值（默认 7 天）  IMKE_BATCH_LIMIT 每批上限（默认 20）
#    IMKE_CUSTOMER_URL  客源页地址（品牌不同域名不同，德佑是 ke.deyoulife.com）
#    IMKE_UCID          你自己的系统号（拉浏览轨迹需要）
#
#  路径跟别人不一样怎么办（分发给同事后最常见的第一个问题）:
#    ① 先跑 `bash vendor/linkim/linkim.sh doctor`，它会告诉你缺什么、怎么补
#    ② 还是不对 → 删掉 ~/.workbuddy/im-diagnosis/env.json 重新自动探测，
#       或直接编那个文件手工写路径（chrome / nodeModules / python / cdpPort 都能覆盖）
#    ③ playwright-core 实在装不上 → 备用通道：node scripts/cdpraw.js（零依赖，
#       用 node 内置 WebSocket 直连 CDP，可读可发）；详见 references/分发与适配.md
# ============================================================================
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"        # <skill>/vendor/linkim
SCRIPTS="$HERE/scripts"

towin() { cygpath -w "$1" 2>/dev/null | sed 's|\\|/|g' || echo "$1"; }

# ---------- node ----------
find_node() {
  if [ -n "${IMKE_NODE:-}" ] && [ -x "${IMKE_NODE}" ]; then echo "$IMKE_NODE"; return; fi
  local base="$HOME/.workbuddy/binaries/node/versions" p
  if [ -d "$base" ]; then
    for p in $(ls -1d "$base"/*/node.exe 2>/dev/null | sort -V -r); do
      [ -x "$p" ] && { echo "$p"; return; }
    done
  fi
  command -v node 2>/dev/null || true
}

# ---------- node_modules（要含 playwright-core） ----------
# 路径优先级：IMKE_NODE_PATH 环境变量 → <IMDIAG_HOME>/env.json 的 nodeModules →
#            托管 workspace → 托管 versions/*（版本号不写死）→ 全局 npm root
find_node_path() {
  if [ -n "${IMKE_NODE_PATH:-}" ] && [ -d "${IMKE_NODE_PATH}/playwright-core" ]; then
    echo "$IMKE_NODE_PATH"; return
  fi
  local home="${IMDIAG_HOME:-$HOME/.workbuddy/im-diagnosis}"
  if [ -f "$home/env.json" ]; then
    local fromjson
    fromjson="$(sed -n 's/.*"nodeModules"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$home/env.json" 2>/dev/null | head -1)"
    if [ -n "$fromjson" ] && [ -d "$fromjson/playwright-core" ]; then echo "$fromjson"; return; fi
  fi
  local c
  for c in "$HOME/.workbuddy/binaries/node/workspace/node_modules" \
           $(ls -1d "$HOME/.workbuddy/binaries/node/versions"/*/node_modules 2>/dev/null | sort -V -r); do
    [ -d "$c/playwright-core" ] && { echo "$c"; return; }
  done
  return 1
}

# 关键：node 在 Windows 上不认 POSIX 路径（/c/Users/... 会被解析成 C:\c\Users\...）
CMD="${1:-status}"

# ---------- doctor：必须在"依赖检查"之前处理 ----------
# 它的职责恰恰是「报告缺什么」，如果先被下面两道检查拦掉就永远跑不到。
if [ "$CMD" = "doctor" ]; then
  shift || true
  N="$(find_node)"
  if [ -z "$N" ]; then
    echo "[X] 连 node 都没找到 —— 装一个 Node 18+，或设 IMKE_NODE 指向 node.exe"
    exit 1
  fi
  N="$(towin "$N")"
  NM="$(find_node_path || true)"
  [ -n "$NM" ] && export NODE_PATH="$(towin "$NM")"
  exec "$N" "$(towin "$SCRIPTS/env.js")" "$@"
fi

NODE_BIN="$(towin "$(find_node)")"
if [ -z "$NODE_BIN" ]; then
  echo "[X] 找不到 node。先跑: python scripts/setup_env.py" >&2
  exit 1
fi

NODE_MODS="$(find_node_path || true)"
if [ -z "$NODE_MODS" ]; then
  echo "[X] 找不到 playwright-core。" >&2
  echo "    先跑: python scripts/setup_env.py   （会自动装到托管 node 的 node_modules）" >&2
  exit 2
fi
NODE_MODS="$(towin "$NODE_MODS")"

# ---------- 登录态与输出：一律放技能目录之外 ----------
# 登录态约 100MB，输出含聊天全文 —— 落在技能目录里会被一起打包分发。
IMDIAG_HOME="${IMDIAG_HOME:-$HOME/.workbuddy/im-diagnosis}"
export IMKE_PROFILE="${IMKE_PROFILE:-$(towin "$IMDIAG_HOME/linkim-edge-profile")}"
export IMKE_OUT="${IMKE_OUT:-$(towin "$IMDIAG_HOME/linkim-out")}"
mkdir -p "$IMKE_PROFILE" "$IMKE_OUT" 2>/dev/null

export NODE_PATH="$NODE_MODS"

CDP_PORT="${IMKE_CDP_PORT:-9333}"
J() { "$NODE_BIN" "$(towin "$SCRIPTS/$1")" "${@:2}"; }

port_up() { "$NODE_BIN" -e "
const n=require('net');const s=n.connect({host:'127.0.0.1',port:${CDP_PORT}});
s.setTimeout(700);s.on('connect',()=>{console.log('up');process.exit(0)});
s.on('timeout',()=>process.exit(1));s.on('error',()=>process.exit(1));" >/dev/null 2>&1; }

case "$CMD" in
  start|login)
    shift || true
    echo "[Link/A+] 起常驻浏览器 + 等登录 + 守护（调试端口 $CDP_PORT）"
    echo "[Link/A+] ⚠️ 本命令是长驻进程，**必须用后台任务调用**；收尾用: bash linkim.sh stop"
    echo ""
    # ⚠️ 2026-10-08：**不在这里预先打一屏登录说明**。
    #    用户反馈「为什么老是反复让我扫码」—— 一半是这句造成的：
    #    登录态明明热着，命令一开始就先糊一屏"怎么登录"，看着像又要扫码了。
    #    现在改成：登录态热着 → 一个字都不打（browser_start.js 直接返回）；
    #              真的没登录 → 静默等 20 秒后才由 cdp.printLoginGuide() 出引导。
    J browser_start.js "$@"
    ;;
  login-url)
    echo "https://im.ke.com/"
    ;;
  stop)
    mkdir -p "$IMKE_OUT" 2>/dev/null
    : > "$IMKE_OUT/CLOSE_BROWSER.flag"
    echo "[Link/A+] 已写关闭标记：$IMKE_OUT/CLOSE_BROWSER.flag"
    # 有守护进程在跑 → 它收到标记会自己关；没有 → 直接走 CDP 关
    i=0
    while [ $i -lt 8 ]; do
      port_up || { echo "[Link/A+] ✓ 浏览器已关闭"; exit 0; }
      sleep 1; i=$((i+1))
    done
    if port_up; then
      echo "[Link/A+] 守护进程不在，直接关："
      J cdp.js down
    fi
    ;;
  cdp)
    shift || true
    J cdp.js "${1:-status}"
    ;;
  doctor)
    echo "[Link/A+] 环境自检（跨机路径自适应）：node / playwright-core / 浏览器 / python"
    echo "[Link/A+] 缺依赖时加 --fix 自动装；认不出路径时改 $IMKE_HOME/env.json 手工覆盖"
    J env.js doctor "$@"
    ;;
  status)
    echo "node          : $NODE_BIN"
    echo "node_modules  : $NODE_MODS"
    echo "CDP 端口      : $CDP_PORT"
    echo "登录态目录    : $IMKE_PROFILE"
    echo "输出目录      : $IMKE_OUT"
    if port_up; then
      echo "常驻浏览器    : 在跑"
      "$NODE_BIN" -e "
const http=require('http');
http.get('http://127.0.0.1:${CDP_PORT}/json/version',{timeout:2500},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{try{const j=JSON.parse(b);console.log('浏览器        : '+(j.Browser||'?'))}catch(e){}});}).on('error',()=>{});
" 2>/dev/null
    else
      echo "常驻浏览器    : 没跑  →  bash linkim.sh start（后台任务跑）"
    fi
    if [ -f "$IMKE_OUT/login_ok.flag" ]; then
      echo "上次登录成功  : $(cat "$IMKE_OUT/login_ok.flag" 2>/dev/null)"
    else
      echo "上次登录成功  : 无记录"
    fi
    ;;
  read)
    echo "[Link/A+] 读取会话 → $IMKE_OUT"
    J read_inbox.js
    ;;
  subtabs)
    echo "[Link/A+] 补扫客户子标签（未录客 / 已录客 / 业主）"
    J read_subtabs.js
    ;;
  conv)
    shift
    [ -z "${1:-}" ] && { echo "用法: bash linkim.sh conv \"客户名\" [--shot] [--rounds 40]"; exit 1; }
    echo "[Link/A+] 读单个客户的完整会话（只读）→ conv_<名>.txt / .json"
    J read_conv.js "$@"
    ;;
  plan)
    # 一条命令跑完「读 + 判局面 + 落证据包 + 生成待发骨架」（全程只读）
    #   给了名字 → 按名单跑；只给 --within N → 按月盘列表（等价于 batch）
    shift || true
    case " $* " in
      *" --within "*|*" --all "*)
        echo "[Link/A+] 按月盘点列表（只读）：最近 N 天有互动的客户，逐个读并落盘"
        J reengage_scan.js --verify --dump "$@"
        ;;
      *)
        [ -z "${1:-}" ] && { echo "用法: bash linkim.sh plan \"客户名\" | --file names.txt | --within 30"; exit 1; }
        echo "[Link/A+] 一键编排（只读）：读会话 → 判局面 → 证据包 + 待发骨架"
        J orchestrate.js "$@"
        ;;
    esac
    ;;
  inventory|customers)
    shift || true
    echo "[Link/A+] 客户盘点（客源系统直采，只读）：四维分类 + 优先级 P0–P4"
    echo "[Link/A+] ⚠️ 域名按品牌不同；不对时用 --url 或 env.json 的 customerUrl 覆盖"
    J customer_scan.js "$@"
    ;;
  batch)
    shift || true
    echo "[Link/A+] 月度批量：盘点 → 逐个核实 → 落盘完整对话（全程只读，不会发任何消息）"
    J reengage_scan.js --verify --dump "$@"
    ;;
  reengage)
    shift || true
    echo "[Link/A+] 批量复聊 · 沉默客户盘点（只读，不会发任何消息）"
    J reengage_scan.js "$@"
    ;;
  guard)
    shift
    [ -z "${1:-}" ] && { echo "用法: bash linkim.sh guard <replies.json>"; exit 1; }
    echo "[Link/A+] 发送前护栏自检 → $1"
    J guard_check.js --file "$1"
    ;;
  send)
    # 单条：send "会话名" "文案" [--confirm] [--expect-last "客户最后一条原话"]
    shift
    TO="${1:-}"; TXT="${2:-}"
    if [ -z "$TO" ] || [ -z "$TXT" ]; then
      echo "用法: bash linkim.sh send \"会话名\" \"文案\" [--expect-last \"关键词\"] [--confirm]"
      echo "     不加 --confirm 只填不发（dry-run）。"
      exit 1
    fi
    shift 2
    if [ "$#" -eq 0 ]; then
      echo "[Link/A+] 未带 --confirm → 本次为 dry-run（只填进输入框 + 截图，不发送）"
    fi
    J send_msg.js --to "$TO" --text "$TXT" "$@"
    ;;
  send-file)
    # 批量：send-file replies.json [--confirm] [--only N] [--interval 秒]
    shift
    [ -z "${1:-}" ] && { echo "用法: bash linkim.sh send-file <replies.json> [--confirm] [--only N]"; exit 1; }
    FILE="$1"; shift
    if [ "$#" -eq 0 ]; then
      echo "[Link/A+] 未带 --confirm → 整批 dry-run（只填不发）"
    fi
    J send_batch.js --file "$FILE" "$@"
    ;;
  test)
    echo "[Link/A+] 离线单测（不碰浏览器）"
    J test_reengage_lib.js
    echo ""
    J test_customer_lib.js
    echo ""
    J test_guard_check.js
    ;;
  *)
    awk 'NR>2 && /^set -u$/ {exit} NR>2 {sub(/^# ?/,""); print}' "${BASH_SOURCE[0]}"
    exit 1
    ;;
esac
