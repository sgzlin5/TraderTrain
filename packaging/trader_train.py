# -*- coding: utf-8 -*-
"""TraderTrain v0.3.22 —— 单文件 exe 入口。

做什么：
  1) 把打包进来的 app/ 铺到 %LOCALAPPDATA%\\TraderTrain\\app（可写，带 BUILD 戳做版本升级）；
  2) 用内置的 tools/serve.py 在固定端口 8733 起本地服务（静态站 + /api/* 下载导入）；
  3) 用 pywebview(WebView2) 开一个无地址栏窗口，用户数据目录固定在
     %LOCALAPPDATA%\\TraderTrain\\webview —— origin 恒定 http://127.0.0.1:8733，
     IndexedDB 里的行情不会因为换版本而丢。

保留 Chrome 数据老路：`TraderTrain.exe --chrome` 会改用当前目录的 .chrome-profile
（跟 start.bat 一样），这样 v0.1 之前导入的行情能继续用。
"""
import ctypes
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request

# pywebview 的 winforms / edgechromium 后端会**强制** PYTHONNET_RUNTIME=coreclr（需要 .NET 6+）；
# 普通 Windows 只自带 .NET Framework 4.8，冻结后 import clr 就报
# "Failed to create a .NET runtime (coreclr)"。这里先用 netfx 把 clr 绑好 ——
# pythonnet.load() 已加载后会直接返回，pywebview 再改环境变量也不生效。
os.environ["PYTHONNET_RUNTIME"] = "netfx"
try:
    import clr  # noqa: F401  （必须先于 import webview）
except Exception:      # 没装 pythonnet / cffi 时让 pywebview 自己报错
    pass

VERSION = "0.3.22"         # 与 packaging/build.sh 的 VER 一致（exe 文件名同源）
APP_NAME = "TraderTrain"
PORT = int(os.environ.get("TT_PORT", "8733"))   # 仅供冒烟测试改端口；正式用 8733
PROJECT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # 源码运行时用


# ---------------------------------------------------------------- 路径 / 日志

def resource_root():
    """PyInstaller onefile 解包目录，或源码运行时的项目根。"""
    if getattr(sys, "_MEIPASS", None):
        return sys._MEIPASS
    return PROJECT_DIR


def data_home():
    root = os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), APP_NAME)
    os.makedirs(root, exist_ok=True)
    return root


def setup_log(home):
    try:
        f = open(os.path.join(home, "server.log"), "a", encoding="utf-8", buffering=1)
        sys.stdout = f
        sys.stderr = f
    except Exception:
        pass


def log(*a):
    try:
        print(f"[{time.strftime('%H:%M:%S')}]", *a)
    except Exception:
        pass


# ---------------------------------------------------------------- 铺 app/

def ensure_app(bundle, home):
    src = os.path.join(bundle, "app")
    dst = os.path.join(home, "app")
    want = VERSION
    try:
        with open(os.path.join(src, "BUILD"), encoding="utf-8") as f:
            want = f.read().strip() or VERSION
    except Exception:
        pass
    have = None
    try:
        with open(os.path.join(dst, "BUILD"), encoding="utf-8") as f:
            have = f.read().strip()
    except Exception:
        pass
    if have != want:
        log("铺 app/ →", dst, "(build", want, ")")
        shutil.rmtree(dst, ignore_errors=True)
        shutil.copytree(src, dst)
        # 自检夹具通过 /tools/fixtures/* 获取，须放在静态根下。
        fixtures = os.path.join(bundle, "tools", "fixtures")
        if os.path.isdir(fixtures):
            shutil.copytree(fixtures, os.path.join(home, "tools", "fixtures"), dirs_exist_ok=True)
    # 行情清单（服务侧 /api 与前端都读它）；每次覆盖，很小
    mf = os.path.join(bundle, "data", "manifest.json")
    if os.path.exists(mf):
        os.makedirs(os.path.join(home, "data"), exist_ok=True)
        shutil.copyfile(mf, os.path.join(home, "data", "manifest.json"))
    # onefile 解包目录会清理；把随包许可证留在用户可读目录中。
    for filename in ("LICENSE", "NOTICE.md", "Vela-NOTICE.txt"):
        legal_src = os.path.join(bundle, filename)
        if os.path.isfile(legal_src):
            legal_dst = os.path.join(home, "licenses")
            os.makedirs(legal_dst, exist_ok=True)
            shutil.copyfile(legal_src, os.path.join(legal_dst, filename))
    return dst


# ---------------------------------------------------------------- 扫描盘上行情

DATA_ENV = "TT_DATA"        # 自定义数据目录（其下应有 bin/<profile>/…）。也可放 exe 同级 data/
DATA_CLI_DIRS = []          # --data-dir <路径>，可重复；启动时持久化到用户目录配置


def _exe_dir():
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return PROJECT_DIR


def _tools_dir():
    return os.path.join(resource_root(), "tools")


def _import_data_sources():
    d = _tools_dir()
    if d not in sys.path:
        sys.path.insert(0, d)
    import data_sources
    return data_sources


def _data_candidates(home):
    """按优先级列出可能带 bin/ 的 data 目录：内置 → TT_DATA → 参数/持久化目录 → exe 同级 → 上溯 → 用户目录。"""
    ds = _import_data_sources()
    env_dirs = [os.environ.get(DATA_ENV)] if os.environ.get(DATA_ENV) else []
    bundle = resource_root() if getattr(sys, "_MEIPASS", None) else None
    return ds.data_candidates(home, exe_dir=_exe_dir(), bundle_dir=bundle,
                              env_dirs=env_dirs, cli_dirs=DATA_CLI_DIRS)


def _bin_dir_of(data_dir):
    return _import_data_sources().find_bin_dir(data_dir)


def prepare_data(home):
    """扫盘上已有的 data/bin → 生成用户目录里的清单，返回真实 bin 目录（没有就 None）。

    exe 不内置 108 MB 历史：哪台机器上有数据就能用哪台的数据，不需要复制。
    便携版切换安装版后，原便携目录可通过 TT_DATA / --data-dir 固定下来并持久化。
    """
    ds = _import_data_sources()
    remember = []
    if os.environ.get(DATA_ENV):
        remember.append(os.environ[DATA_ENV])
    remember.extend(DATA_CLI_DIRS)
    for d in remember:
        try:
            if d and os.path.isdir(os.path.abspath(os.path.expanduser(d))):
                ds.add_data_dir(home, d)
        except Exception as e:
            log("保存数据目录失败:", d, repr(e))
    env_dirs = [os.environ.get(DATA_ENV)] if os.environ.get(DATA_ENV) else []
    bundle = resource_root() if getattr(sys, "_MEIPASS", None) else None
    bin_dir, bins, m = ds.scan(home, exe_dir=_exe_dir(), bundle_dir=bundle,
                               env_dirs=env_dirs, cli_dirs=DATA_CLI_DIRS)
    if not bins:
        log("没扫到 data/bin → 清单置空（用「04 数据 → 在线下载」或导入 CSV）")
        ds.write_manifest(home, None)
        return None
    log("行情目录:", bin_dir, f"(候选 {len(bins)} 个)")
    if m is None:
        log("清单生成失败：make_manifest 未返回结果")
        ds.write_manifest(home, None)
        return bin_dir
    ds.write_manifest(home, m)
    for p in m.get("profiles", []):
        log(f"  可导入 {p['id']}: {p['bars']} 根 / {p['bytes'] / 1048576:.1f} MB")
    return bin_dir


# ---------------------------------------------------------------- 本地服务

def port_busy(port):
    with socket.socket() as s:
        s.settimeout(0.35)
        return s.connect_ex(("127.0.0.1", port)) == 0


def http_ok(port, host="127.0.0.1", token=None):
    """确认本地服务是 TraderTrain 且（给了 token 时）token 匹配。

    只探 /api/health，不取页面：未注册时页面会 302 到注册页，但服务本身是健康的。
    """
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://{host}:{port}/api/health", timeout=0.8) as r:
            if r.status != 200:
                return False
            obj = json.loads(r.read().decode("utf-8"))
        if not isinstance(obj, dict) or obj.get("app") != "TraderTrain":
            return False
        if token is not None and obj.get("token") != token:
            return False
        return True
    except Exception:
        return False


def _server_token_path(home):
    return os.path.join(home, "server.token")


def read_server_token(home):
    try:
        with open(_server_token_path(home), encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def write_server_token(home, token):
    try:
        with open(_server_token_path(home), "w", encoding="utf-8") as f:
            f.write(token)
    except Exception as e:
        log("写 server.token 失败:", repr(e))


def existing_server_ok(home, port=PORT):
    """端口已有监听时，确认它确实是本程序起的服务（旧版本/陌生程序一律不认）。"""
    token = read_server_token(home)
    if not token:
        return False
    return http_ok(port, token=token)


def start_server(home, bin_dir=None):
    sys.path.insert(0, os.path.join(resource_root(), "tools"))
    import serve as tt_serve            # tools/serve.py：静态站 + 下载/导入 API
    import license_gate

    os.chdir(home)                      # Handler 用 cwd 提供静态文件；缓存放 <home>/.cache

    class Server(tt_serve.ThreadingHTTPServer):
        daemon_threads = True

    token = secrets.token_hex(16)
    write_server_token(home, token)
    srv = Server(("127.0.0.1", PORT), tt_serve.Handler)
    srv.root = home
    srv.bin_dir = bin_dir
    srv.license_home = home
    srv.exe_dir = _exe_dir()
    srv.bundle_dir = resource_root()
    srv.license_enforced = license_gate.enforcement_enabled()
    srv.server_token = token
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    tt_serve.start_cloud_services(srv)
    for _ in range(80):
        if http_ok(PORT, token=token):
            log("server ready on", PORT)
            return srv
        time.sleep(0.1)
    raise RuntimeError(f"本地服务没起来（端口 {PORT}）")


def entry_page(home):
    """未注册（且门控生效）先开注册页，注册后由页面跳到控制台。"""
    try:
        sys.path.insert(0, os.path.join(resource_root(), "tools"))
        import license_gate
        if not license_gate.enforcement_enabled():
            return "dashboard.html"
        if not license_gate.is_licensed(home):
            return "register.html"
    except Exception as e:
        log("license check failed:", repr(e))
    return "dashboard.html"


# ---------------------------------------------------------------- 窗口：防“起来就最小化”

def fix_window_once(pid):
    """把本进程的主窗口从最小化恢复（不动正常显示的窗口，也不抢焦点）。"""
    user32 = ctypes.windll.user32
    hits = []

    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)

    def _cb(hwnd, _lparam):
        owner = ctypes.c_ulong()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid:
            return True
        if not user32.IsWindowVisible(hwnd):
            return True
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, 9)      # SW_RESTORE
            hits.append(hwnd)
        return True

    try:
        user32.EnumWindows(WNDENUMPROC(_cb), 0)
    except Exception as e:
        log("fix_window:", e)
    return len(hits)


def watch_window(seconds=9.0):
    pid = os.getpid()
    t0 = time.time()
    while time.time() - t0 < seconds:
        time.sleep(0.4)
        n = fix_window_once(pid)
        if n:
            log("窗口被系统最小化过，已恢复", n, "次")


# ---------------------------------------------------------------- --chrome：沿用 Chrome 数据

def launch_chrome_mode(home):
    """用 Chrome --app 打开（跟 start.bat 同一条路），数据在 .chrome-profile 里。"""
    url = f"http://127.0.0.1:{PORT}/app/{entry_page(home)}"
    profile = os.path.join(data_home(), "chrome-profile")
    cands = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        os.path.join(os.environ.get("LOCALAPPDATA", ""), r"Google\Chrome\Application\chrome.exe"),
    ]
    exe = next((c for c in cands if os.path.exists(c)), None)
    if not exe:
        return None
    return subprocess.Popen([exe, f"--app={url}", f"--user-data-dir={profile}",
                             "--no-first-run", "--no-default-browser-check",
                             "--window-size=1520,940"])


# ---------------------------------------------------------------- main

def _install_exit_hooks(home):
    """把“为什么退出”写进 server.log：正常退出、未捕获异常、原生崩溃（faulthandler）。"""
    import atexit
    import faulthandler
    try:
        fh = open(os.path.join(home, "crash.log"), "a", encoding="utf-8", buffering=1)
        faulthandler.enable(fh)
    except Exception:
        pass

    atexit.register(lambda: log(f"exit; pid={os.getpid()}"))

    def _hook(t, v, tb):
        import traceback
        log("FATAL:", "".join(traceback.format_exception(t, v, tb)))
    sys.excepthook = _hook

    def _thread_hook(args):
        import traceback
        log("FATAL(thread):", "".join(traceback.format_exception(args.exc_type, args.exc_value, args.exc_traceback)))
    try:
        threading.excepthook = _thread_hook
    except Exception:
        pass


def _parse_cli_data_dirs(argv):
    out = []
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--data-dir" and i + 1 < len(argv):
            out.append(argv[i + 1])
            i += 2
            continue
        if arg.startswith("--data-dir="):
            out.append(arg.split("=", 1)[1])
        i += 1
    return out


def mark_startup(home):
    """Write the startup build marker and reconcile pending update state."""
    try:
        d = _tools_dir()
        if d not in sys.path:
            sys.path.insert(0, d)
        import update_gate
        return update_gate.record_startup(home)
    except Exception as e:
        log("更新启动标记写入失败:", repr(e))
        return None


def main():
    global DATA_CLI_DIRS
    DATA_CLI_DIRS = _parse_cli_data_dirs(sys.argv)
    home = data_home()
    setup_log(home)
    log("=" * 60)
    log(f"{APP_NAME} v{VERSION} start; home={home}")
    _install_exit_hooks(home)

    if "--chrome" in sys.argv:
        ensure_app(resource_root(), home)
        bin_dir = prepare_data(home)
        srv = None
        if port_busy(PORT):
            if not existing_server_ok(home):
                raise SystemExit(f"端口 {PORT} 已被其他程序占用，请先关掉它再启动。")
            log("端口已在服务中（已校验服务身份）")
        else:
            srv = start_server(home, bin_dir)
        proc = launch_chrome_mode(home)
        mark_startup(home)
        log("chrome mode:", "ok" if proc else "chrome 未找到")
        if srv is not None and proc is not None:
            # Keep the daemon HTTP server alive for as long as the launched Chrome app runs.
            try:
                proc.wait()
            except KeyboardInterrupt:
                pass
        else:
            time.sleep(1.2)
        return

    ensure_app(resource_root(), home)
    bin_dir = prepare_data(home)

    if port_busy(PORT):
        if not existing_server_ok(home):
            raise SystemExit(f"端口 {PORT} 被别的程序占用（服务身份校验未通过），请先关掉它再启动。")
        log("端口已在服务中，直接开窗")
    else:
        srv = start_server(home, bin_dir)

    import webview

    # 可选远程调试端口（验收/排障用，默认关闭）：pywebview 会覆盖 WebView2 的额外参数，
    # 必须通过它的 settings 传入。
    debug_port = str(os.environ.get("TT_WEBVIEW_DEBUG_PORT") or "").strip()
    if debug_port:
        try:
            webview.settings["REMOTE_DEBUGGING_PORT"] = int(debug_port)
            log("webview remote debugging port:", debug_port)
        except Exception as e:
            log("invalid TT_WEBVIEW_DEBUG_PORT:", repr(e))

    url = f"http://127.0.0.1:{PORT}/app/{entry_page(home)}"
    webview.create_window(
        f"{APP_NAME} v{VERSION}", url,
        width=1520, height=940, min_size=(1100, 700),
        background_color="#03070d",
    )

    def _after_start():
        # 页面已加载后再确认本次构建启动成功（供安装版更新流程核对构建号）
        mark_startup(home)
        # 页面已加载，补两次主动恢复 + 8 秒盯盘（pywebview 偶发以最小化状态建窗）
        threading.Thread(target=watch_window, args=(9.0,), daemon=True).start()

    webview.start(gui="edgechromium", private_mode=False,
                  storage_path=os.path.join(home, "webview"),
                  func=_after_start)


if __name__ == "__main__":
    main()
