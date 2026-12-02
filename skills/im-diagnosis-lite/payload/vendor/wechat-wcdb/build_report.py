"""生成近一个月督导群聊天记录 HTML 报告。"""
import json
import html
from datetime import datetime
from collections import OrderedDict

import _local_config  # noqa: E402

DATA = _local_config.sub("messages.json")
OUT = _local_config.sub("聊天记录_近一个月.html")

FEEDBACK_HISTORY = [
    ("2026-06-15 10:41", "同事A（示例）", "链接/文件", "第15周《教学督导周报》.pdf"),
    ("2026-06-08 16:20", "同事A（示例）", "链接/文件", "第14周《教学督导周报》.pdf"),
    ("2026-06-03 10:48", "同事B（示例）", "文本", "5月份多媒体教室设备故障及恢复情况通报如下：小教102副屏黑屏，已更换分配器…"),
    ("2026-06-03 08:38", "同事C（示例）", "文本", "艺术楼教师到岗正常，学生迟到现象依旧存在，不少教室卫生较差。"),
    ("2026-06-03 08:31", "同事C（示例）", "文本", "5-106教室无人，电扇全开，卫生没有打扫。"),
]

TYPE_STYLE = {
    "文本": ("#e8f2ff", "#1d4ed8"),
    "图片": ("#eafaf1", "#0f7b52"),
    "表情": ("#fdf3e3", "#96650a"),
    "应用消息": ("#f3ecfd", "#6d28d9"),
    "系统消息": ("#eceff3", "#52606d"),
}

data = json.load(open(DATA, encoding="utf-8"))

# 按时间排序合并
all_msgs = []
for g, ms in data.items():
    for m in ms:
        all_msgs.append(dict(m, group=g))
all_msgs.sort(key=lambda x: (x["ts"], x["group"]))

total = len(all_msgs)
senders = OrderedDict()
for m in all_msgs:
    senders[m["sender"]] = senders.get(m["sender"], 0) + 1

# 按日期分组
by_date = OrderedDict()
for m in all_msgs:
    d = m["time"][:10]
    by_date.setdefault(d, []).append(m)


def esc(s):
    return html.escape(s or "")


def type_badge(t):
    bg, fg = TYPE_STYLE.get(t, ("#eceff3", "#52606d"))
    return f'<span class="badge" style="background:{bg};color:{fg}">{esc(t)}</span>'


rows = []
for d, ms in by_date.items():
    weekday = "一二三四五六日"[datetime.strptime(d, "%Y-%m-%d").weekday()]
    rows.append(
        f'<tr class="datehead"><td colspan="5">{d}　星期{weekday}　<span class="cnt">{len(ms)} 条</span></td></tr>')
    for i, m in enumerate(ms, 1):
        hhmmss = m["time"][11:]
        cls = "self" if "本人" in m["sender"] else ""
        rows.append(f"""<tr class="{cls}">
  <td class="t">{hhmmss}</td>
  <td class="g">{esc(m['group'])}</td>
  <td class="s">{esc(m['sender'])}</td>
  <td class="ty">{type_badge(m['type'])}</td>
  <td class="c">{esc(m['text'])}</td>
</tr>""")

hist_rows = "".join(
    f'<tr><td class="t">{esc(t)}</td><td class="s">{esc(s)}</td>'
    f'<td class="ty">{type_badge(ty)}</td><td class="c">{esc(c)}</td></tr>'
    for t, s, ty, c in FEEDBACK_HISTORY)

sender_chips = "".join(
    f'<span class="chip">{esc(k)} <b>{v}</b></span>' for k, v in
    sorted(senders.items(), key=lambda kv: -kv[1]))

HTML = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>督导群聊天记录（近一个月）</title>
<style>
  *{{box-sizing:border-box}}
  body{{margin:0;padding:32px 20px 60px;background:#f5f7fa;
       font-family:"Microsoft YaHei","PingFang SC","Segoe UI",sans-serif;color:#1f2937}}
  .wrap{{max-width:1180px;margin:0 auto}}
  h1{{font-size:24px;margin:0 0 6px}}
  .sub{{color:#6b7280;font-size:13px;margin-bottom:22px}}
  .cards{{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:22px}}
  .card{{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px;min-width:200px;flex:1}}
  .card .k{{font-size:12px;color:#6b7280;margin-bottom:6px}}
  .card .v{{font-size:22px;font-weight:700;color:#111827}}
  .card .v small{{font-size:13px;font-weight:400;color:#6b7280}}
  .panel{{background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:22px}}
  .panel h2{{font-size:15px;margin:0;padding:14px 18px;border-bottom:1px solid #e5e7eb;background:#fafbfc}}
  table{{width:100%;border-collapse:collapse;font-size:14px}}
  th{{text-align:left;padding:10px 14px;background:#f9fafb;font-size:12px;color:#6b7280;
      font-weight:600;border-bottom:1px solid #e5e7eb}}
  td{{padding:10px 14px;border-bottom:1px solid #f1f3f5;vertical-align:top}}
  tr:last-child td{{border-bottom:none}}
  tr.datehead td{{background:#eef4ff;font-weight:600;color:#1d4ed8;font-size:13px;padding:8px 14px}}
  .cnt{{color:#6b7280;font-weight:400;font-size:12px}}
  tr.self{{background:#fffdf5}}
  tr.self .s{{color:#b45309;font-weight:600}}
  .t{{width:82px;color:#6b7280;font-variant-numeric:tabular-nums;white-space:nowrap}}
  .g{{width:150px;color:#374151}}
  .s{{width:132px;color:#111827}}
  .ty{{width:96px}}
  .c{{color:#1f2937;line-height:1.65;word-break:break-word}}
  .badge{{display:inline-block;padding:2px 9px;border-radius:20px;font-size:12px;white-space:nowrap}}
  .chips{{padding:14px 18px;display:flex;gap:8px;flex-wrap:wrap}}
  .chip{{background:#f3f4f6;border:1px solid #e5e7eb;border-radius:20px;padding:4px 12px;font-size:13px}}
  .chip b{{color:#1d4ed8}}
  .note{{padding:16px 18px;font-size:13px;line-height:1.8;color:#374151}}
  .note b{{color:#b45309}}
  .foot{{color:#9ca3af;font-size:12px;text-align:center;margin-top:24px}}
</style>
</head>
<body>
<div class="wrap">
  <h1>督导群聊天记录 · 近一个月</h1>
  <div class="sub">统计区间：2026-08-01 00:00 ～ 2026-09-01 {datetime.now().strftime('%H:%M')}　·　数据源：本机微信 4.x 本地数据库（本地解密，未上传）</div>

  <div class="cards">
    <div class="card"><div class="k">检索到消息总数</div><div class="v">{total} <small>条</small></div></div>
    <div class="card"><div class="k">群A（示例）</div><div class="v">{len(data.get('群A（示例）', []))} <small>条</small></div></div>
    <div class="card"><div class="k">群B（示例）</div><div class="v">{len(data.get('群B（示例）', []))} <small>条</small></div></div>
    <div class="card"><div class="k">参与发言人数</div><div class="v">{len(senders)} <small>人</small></div></div>
  </div>

  <div class="panel">
    <h2>按时间顺序 · 全部消息</h2>
    <table>
      <thead><tr><th>时间</th><th>群</th><th>发送人</th><th>类型</th><th>内容</th></tr></thead>
      <tbody>
      {''.join(rows)}
      </tbody>
    </table>
  </div>

  <div class="panel">
    <h2>发言分布</h2>
    <div class="chips">{sender_chips}</div>
  </div>

  <div class="panel">
    <h2>关于「群B（示例）」</h2>
    <div class="note">
      近一个月（2026-08-01 起）该群<b>没有新消息</b>。该群最后一条消息时间为
      <b>2026-06-15 10:41</b>（同事A（示例） 发的《第15周教学督导周报》），此后随学期结束停用。<br>
      以下为该群停更前的最后 5 条记录，供参考：
    </div>
    <table>
      <thead><tr><th>时间</th><th>发送人</th><th>类型</th><th>内容</th></tr></thead>
      <tbody>{hist_rows}</tbody>
    </table>
  </div>

  <div class="foot">本机生成 · 数据仅在本机处理</div>
</div>
</body>
</html>"""

open(OUT, "w", encoding="utf-8").write(HTML)
print("saved ->", OUT, len(HTML), "chars")
