#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
IM聊天诊断 · 环境自检与依赖安装（一次性）

作用：
  1. 安装/修复配套技能 wechat-wcdb-local-extract（个人微信 4.x 提取工具链）
  2. 安装 Python 依赖（zstandard / pycryptodome）
  3. 定位微信、企业微信的本地数据目录
  4. 检测两个客户端是否在运行（密钥提取必须进程在跑）
  5. 生成 vendor/wechat-wcdb/_local_config.json（数据目录 + 本机 wxid）
  6. 生成 vendor/wxwork/config.json（企微数据目录）
  7. 判断本地库是"有数据"还是"首次登录的空库"

**分发包里不含任何账号/路径**，每台机器跑一次本脚本即完成配置。

用法：
  python scripts/setup_env.py            # 自检 + 自动安装
  python scripts/setup_env.py --check    # 只自检，不安装
  python scripts/setup_env.py --json     # 输出 JSON（供程序调用）
"""
import argparse
import json
import os
import re
import shutil
import string
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.normpath(os.path.join(HERE, '..'))
VENDOR = os.path.join(SKILL_DIR, 'vendor')
SKILLS_HOME = os.path.expanduser(os.path.join('~', '.workbuddy', 'skills'))
DEP_SKILL = os.path.join(SKILLS_HOME, 'wechat-wcdb-local-extract')
WXWORK_RUNTIME = os.path.join(SKILL_DIR, 'vendor', 'wxwork')

PY_CANDIDATES = [
    r'C:\Users\%s\.workbuddy\binaries\python\envs\default\Scripts\python.exe'
    % os.environ.get('USERNAME', ''),
    sys.executable,
]

PIP_DEPS = ['zstandard', 'pycryptodome']


# ---------------------------------------------------------------- 工具函数
def log(kind, msg):
    icon = {'ok': '  [OK]  ', 'warn': '  [WARN]', 'fail': '  [FAIL]', 'info': '  [--]  '}[kind]
    print(icon + ' ' + msg)


def run(cmd, timeout=60):
    try:
        p = subprocess.run(cmd, shell=True, capture_output=True, text=True,
                           timeout=timeout, encoding='utf-8', errors='ignore')
        return p.returncode, (p.stdout or '') + (p.stderr or '')
    except Exception as e:
        return 1, str(e)


def find_python():
    """挑一个能用的 python（优先 managed venv）"""
    for c in PY_CANDIDATES:
        if c and os.path.exists(c):
            return c
    return sys.executable


def proc_running(exe_name):
    rc, out = run('tasklist /FI "IMAGENAME eq %s" /NH' % exe_name)
    return exe_name.lower() in (out or '').lower()


def human(n):
    for u in ['B', 'KB', 'MB', 'GB']:
        if n < 1024:
            return '%.1f %s' % (n, u)
        n /= 1024.0
    return '%.1f TB' % n


# ---------------------------------------------------------------- 1. 依赖技能
def install_dep_skill(check_only):
    # 工具链本体就在技能内置的 vendor/wechat-wcdb/ 里（2026-09-21 起），
    # ~/.workbuddy/skills/wechat-wcdb-local-extract 只是旧版安装位 —— 内置在就不算缺。
    builtin = os.path.join(VENDOR, 'wechat-wcdb', 'fast_extract.py')
    print('\n[1] 个人微信提取工具链')
    if os.path.exists(builtin):
        log('ok', '内置工具链就绪：vendor/wechat-wcdb/（无需另装）')
        return True
    if os.path.isdir(DEP_SKILL) and os.path.exists(os.path.join(DEP_SKILL, 'scripts', 'fast_extract.py')):
        log('ok', '旧版安装位可用：%s' % DEP_SKILL)
        return True
    log('fail', 'vendor/wechat-wcdb 缺失 —— 包不完整，请重新解压/安装')
    return False


# ---------------------------------------------------------------- 2. Python 依赖
def install_pip_deps(check_only):
    print('\n[2] Python 依赖')
    py = find_python()
    print('  [--]   解释器：%s' % py)
    all_ok = True
    for mod, pkg in [('zstandard', 'zstandard'), ('Crypto', 'pycryptodome')]:
        rc, out = run('"%s" -c "import %s"' % (py, mod))
        if rc == 0:
            log('ok', '%s 已就绪' % mod)
            continue
        all_ok = False
        if check_only:
            log('warn', '%s 缺失（--check 模式，跳过安装）' % mod)
            continue
        rc, out = run('"%s" -m pip install -q %s' % (py, pkg), timeout=300)
        if rc == 0:
            log('ok', '%s 安装成功' % pkg)
            all_ok = True
        else:
            log('fail', '%s 安装失败：%s' % (pkg, out.strip()[:120]))
    return all_ok


# ---------------------------------------------------------------- 3. 数据目录
def find_wechat_dir():
    """返回 (数据根目录, 账号wxid) 或 (None, None)"""
    # 优先读 ini 定位
    appdata = os.environ.get('APPDATA', '')
    cfg = os.path.join(appdata, 'Tencent', 'xwechat', 'config')
    if os.path.isdir(cfg):
        for f in os.listdir(cfg):
            if f.lower().endswith('.ini'):
                try:
                    with open(os.path.join(cfg, f), 'r', encoding='utf-8', errors='ignore') as fh:
                        first = fh.readline().strip()
                    if first and os.path.isdir(os.path.join(first, 'db_storage')):
                        return os.path.join(first, 'db_storage'), f
                except Exception:
                    pass
    # 退化：扫常见盘符
    for root in ['D:\\', 'C:\\', 'E:\\']:
        base = os.path.join(root, 'xwechat_files')
        if not os.path.isdir(base):
            continue
        for d in os.listdir(base):
            p = os.path.join(base, d, 'db_storage')
            if os.path.isdir(p):
                return p, d
    return None, None


def find_wxwork_dir():
    """返回 (Data目录, corpid, wal_mtime, wal_size) 或 (None, None, 0, 0)

    ⚠️ 扫**全部盘符**，不要写死 C/D/E —— 同事把企微装在别的盘就探测不到，
    表现成"读不到聊天记录"，很容易被误判成工具坏了。
    装在 `<盘>:\\WXWork` 之外的自定义路径时，在 config.json 里手填
    `wxwork_db_dir` 即可（`_load_config` 会优先用它）。
    """
    best = (None, None, 0, 0)
    for letter in string.ascii_uppercase:
        base = os.path.join(f'{letter}:\\', 'WXWork')
        if not os.path.isdir(base):
            continue
        for d in os.listdir(base):
            data = os.path.join(base, d, 'Data')
            if not os.path.isdir(data):
                continue
            wal = os.path.join(data, 'message.db-wal')
            mt = os.path.getmtime(wal) if os.path.exists(wal) else 0
            if mt > best[2]:
                best = (data, d, mt, os.path.getsize(wal) if os.path.exists(wal) else 0)
    return best


def inspect_local_dbs(wechat_root, wxwork_root):
    """判断本地库是'有数据'还是'首次登录空库'"""
    info = {'wechat_files': [], 'wxwork_files': [], 'wechat_has_data': None, 'wxwork_has_data': None}
    if wechat_root:
        for sub in ['message', 'session', 'contact']:
            p = os.path.join(wechat_root, sub)
            if not os.path.isdir(p):
                continue
            for f in sorted(os.listdir(p)):
                if f.endswith('.db') and not f.endswith('-wal'):
                    fp = os.path.join(p, f)
                    sz = os.path.getsize(fp)
                    if sz > 0:
                        info['wechat_files'].append((f, sz))
        info['wechat_has_data'] = bool(info['wechat_files']) and sum(s for _, s in info['wechat_files']) > 200 * 1024
    if wxwork_root:
        for f in sorted(os.listdir(wxwork_root)):
            if f.endswith('.db') and not f.endswith('-wal'):
                fp = os.path.join(wxwork_root, f)
                sz = os.path.getsize(fp)
                if sz > 0:
                    info['wxwork_files'].append((f, sz))
        info['wxwork_has_data'] = bool(info['wxwork_files']) and sum(s for _, s in info['wxwork_files']) > 200 * 1024
    return info


# ---------------------------------------------------------------- 4. 个人微信本地配置
def derive_self_wxid(db_dir):
    """从 `.../xwechat_files/<wxid>_<后缀>/db_storage` 推出本机 wxid"""
    if not db_dir:
        return ''
    acct = os.path.basename(os.path.dirname(os.path.normpath(db_dir)))
    m = re.match(r'(wxid_[A-Za-z0-9_]+?)(?:_[0-9a-fA-F]+)?$', acct)
    return m.group(1) if m else acct


def init_local_config(wx_root, db_dir, check_only):
    print('\n[5] 个人微信本地配置 _local_config.json')
    if not db_dir:
        log('warn', '未找到个人微信数据目录，跳过（可手动设置 IMDIAG_WX_DB_DIR）')
        return
    cfg = os.path.join(VENDOR, 'wechat-wcdb', '_local_config.json')
    self_wxid = derive_self_wxid(db_dir)
    data = {
        'wx_db_dir': db_dir.replace('/', '\\'),
        'work_dir': os.environ.get('IMDIAG_WORK_DIR')
        or os.path.join(tempfile.gettempdir(), 'im-diagnosis-coach', 'wx'),
        'self_wxid': self_wxid,
    }
    if check_only and os.path.exists(cfg):
        log('ok', '_local_config.json 已存在')
        return
    try:
        with open(cfg, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        log('ok', '已写入 wx_db_dir / self_wxid=%s' % (self_wxid or '未识别'))
    except Exception as e:
        log('fail', '写入失败：%s' % e)


# ---------------------------------------------------------------- 6. Node 环境（Link/A+）
PLAYWRIGHT_VER = 'playwright-core@1.62.1'


def find_node():
    """优先托管 node 的最高版本，其次 PATH"""
    base = os.path.join(os.path.expanduser('~'), '.workbuddy', 'binaries', 'node', 'versions')
    cands = []
    if os.path.isdir(base):
        for d in os.listdir(base):
            exe = os.path.join(base, d, 'node.exe')
            if os.path.exists(exe):
                cands.append((d, exe))
    if cands:
        def key(t):
            return [int(x) if x.isdigit() else 0 for x in re.split(r'[.\-]', t[0])]
        cands.sort(key=key, reverse=True)
        return cands[0][1]
    return shutil.which('node') or ''


def node_modules_candidates():
    home = os.path.expanduser('~')
    base = os.path.join(home, '.workbuddy', 'binaries', 'node')
    out = [os.path.join(base, 'workspace', 'node_modules')]
    vdir = os.path.join(base, 'versions')
    if os.path.isdir(vdir):
        for d in sorted(os.listdir(vdir), reverse=True):
            out.append(os.path.join(vdir, d, 'node_modules'))
    return out


def check_node_env(check_only):
    """检查 Node + playwright-core（ReadPath：贝壳 Link/A+ 网页端读会话）"""
    print('\n[8] Node 环境（贝壳 Link/A+ 网页端读会话）')
    node = find_node()
    if not node:
        log('warn', '未找到 node，Link/A+ 网页端路径不可用（需 Node 18+）')
        return False
    log('ok', 'node：%s' % node)

    mods = None
    for c in node_modules_candidates():
        if os.path.isdir(os.path.join(c, 'playwright-core')):
            mods = c
            break

    if mods:
        log('ok', 'playwright-core 已就绪：%s' % mods)
    elif check_only:
        log('warn', 'playwright-core 缺失（--check 模式，跳过安装）')
        return False
    else:
        target = node_modules_candidates()[0]
        os.makedirs(target, exist_ok=True)
        npm = os.path.join(os.path.dirname(node), 'npm.cmd')
        if not os.path.exists(npm):
            npm = shutil.which('npm') or ''
        if not npm:
            log('fail', '找不到 npm，无法自动安装 playwright-core')
            return False
        log('info', '正在安装 %s → %s' % (PLAYWRIGHT_VER, target))
        rc, out = run('"%s" --prefix "%s" install %s --no-audit --no-fund'
                      % (npm, os.path.dirname(target), PLAYWRIGHT_VER), timeout=300)
        if rc == 0 and os.path.isdir(os.path.join(target, 'playwright-core')):
            log('ok', 'playwright-core 安装成功')
            mods = target
        else:
            log('fail', 'playwright-core 安装失败：%s' % (out or '').strip()[:160])
            return False

    edge = r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    chrome = os.path.join(os.path.expanduser('~'), 'AppData', 'Local', 'Google',
                          'Chrome', 'Application', 'chrome.exe')
    if os.path.exists(edge):
        log('ok', '浏览器：Edge')
    elif os.path.exists(chrome):
        log('ok', '浏览器：Chrome')
    else:
        log('warn', '未找到 Edge/Chrome，Link/A+ 网页端无法启动浏览器')

    lk = os.path.join(SKILL_DIR, 'vendor', 'linkim', 'linkim.sh')
    if os.path.exists(lk):
        log('ok', '入口：bash vendor/linkim/linkim.sh {login|read|subtabs|status}')
    else:
        log('warn', '缺 vendor/linkim/linkim.sh')
    return True


# ---------------------------------------------------------------- 7. 企微 config
def init_wxwork_config(wxwork_root, check_only):
    print('\n[6] 企微工具 config.json')
    if not wxwork_root:
        log('warn', '未找到企微数据目录，跳过')
        return
    cfg = os.path.join(WXWORK_RUNTIME, 'config.json')
    ex = os.path.join(WXWORK_RUNTIME, 'config.example.json')
    out_dir = os.path.join(os.path.expanduser('~'), 'AppData', 'Local', 'Temp', 'wxwork_decrypted')
    data = {}
    if os.path.exists(ex):
        try:
            with open(ex, encoding='utf-8') as f:
                data = json.load(f)
        except Exception:
            data = {}
    data['wxwork_db_dir'] = wxwork_root
    data.setdefault('wxwork_decrypted_dir', out_dir)
    data.setdefault('output_dir', out_dir)
    if check_only and os.path.exists(cfg):
        log('ok', 'config.json 已存在')
        return
    try:
        with open(cfg, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        log('ok', 'config.json 已写入（wxwork_db_dir = %s）' % wxwork_root)
    except Exception as e:
        log('fail', '写入失败：%s' % e)


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='只自检，不安装')
    ap.add_argument('--json', action='store_true', help='输出 JSON')
    args = ap.parse_args()

    if not args.json:
        print('=' * 62)
        print('IM聊天诊断 · 环境自检')
        print('技能目录：%s' % SKILL_DIR)
        print('=' * 62)

    dep_ok = install_dep_skill(args.check)
    pip_ok = install_pip_deps(args.check)

    print('\n[3] 客户端运行状态（密钥提取要求进程在跑）')
    wx_run = proc_running('Weixin.exe')
    wk_run = proc_running('WXWork.exe')
    log('ok' if wx_run else 'warn', '个人微信 Weixin.exe：%s' % ('运行中' if wx_run else '未运行'))
    log('ok' if wk_run else 'warn', '企业微信 WXWork.exe：%s' % ('运行中' if wk_run else '未运行'))

    print('\n[4] 本地数据目录')
    wx_root, wx_id = find_wechat_dir()
    wk_root, wk_corp, wk_mtime, wk_walsz = find_wxwork_dir()
    if wx_root:
        log('ok', '微信：%s' % wx_root)
    else:
        log('warn', '微信：未找到（可能未在电脑登录过）')
    if wk_root:
        log('ok', '企微：%s（活跃账号 %s，最后活动 %s）'
            % (wk_root, wk_corp,
               time.strftime('%Y-%m-%d %H:%M', time.localtime(wk_mtime)) if wk_mtime else '未知'))
    else:
        log('warn', '企微：未找到（可能未在电脑登录过）')

    init_local_config(wx_root, wx_root, args.check)
    init_wxwork_config(wk_root, args.check)

    info = inspect_local_dbs(wx_root, wk_root)
    print('\n[7] 本地库数据量判断（决定"能不能读到历史"）')
    if wx_root:
        tot = sum(s for _, s in info['wechat_files'])
        log('ok' if info['wechat_has_data'] else 'warn',
            '微信：%d 个库，共 %s → %s'
            % (len(info['wechat_files']), human(tot),
               '本地有消息数据' if info['wechat_has_data'] else '⚠️ 库为空或极小 = 首次登录 / 未同步历史'))
    else:
        log('warn', '微信：无数据目录')
    if wk_root:
        tot = sum(s for _, s in info['wxwork_files'])
        log('ok' if info['wxwork_has_data'] else 'warn',
            '企微：%d 个库，共 %s → %s'
            % (len(info['wxwork_files']), human(tot),
               '本地有消息数据' if info['wxwork_has_data'] else '⚠️ 库为空或极小 = 首次登录 / 未同步历史'))
    else:
        log('warn', '企微：无数据目录')

    node_ok = check_node_env(args.check)

    py = find_python()
    print('\n' + '=' * 62)
    ready = dep_ok and pip_ok and (wx_root or wk_root)
    print('结论：%s' % ('环境就绪，可以读取本地聊天记录' if ready else '环境不完整，见上方 WARN'))
    print('-' * 62)
    print('提示：')
    print('  · 本地提取只是可选路径。默认请直接用【截图】做诊断，最省事且无隐私风险。')
    print('  · 贝壳 Link/A+ 走网页端：bash vendor/linkim/linkim.sh login 扫码后 read。')
    print('    登录态与输出放在 ~/.workbuddy/im-diagnosis/，不进技能目录、不随包分发。')
    print('  · 若本地库为空（首次登录），本地提取读不到历史 —— 见 references/聊天记录获取.md 第 2 节')
    print('=' * 62)

    if args.json:
        print(json.dumps({
            'dep_skill_ok': dep_ok, 'pip_ok': pip_ok, 'node_ok': node_ok,
            'python': py, 'node': find_node(),
            'weixin_running': wx_run, 'wxwork_running': wk_run,
            'wechat_db_root': wx_root, 'wxwork_db_dir': wk_root, 'wxwork_corp': wk_corp,
            'self_wxid': derive_self_wxid(wx_root),
            'wechat_has_data': info['wechat_has_data'], 'wxwork_has_data': info['wxwork_has_data'],
            'ready': bool(ready),
        }, ensure_ascii=False, indent=2))

    return 0 if ready else 1


if __name__ == '__main__':
    sys.exit(main())
