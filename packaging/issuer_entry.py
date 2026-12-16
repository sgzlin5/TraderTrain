# -*- coding: utf-8 -*-
"""TraderTrain 发码机（带 UI 的 Windows 桌面入口）。

本地只启动 127.0.0.1 的签发页面（tools/issue_ui.py），再用 pywebview 打开窗口。
私钥不随 exe 分发，仍读取 %LOCALAPPDATA%/TraderTrain-issuer/private.key。
"""
import datetime
import os
import sys
import threading
import time
import traceback

APP_NAME = "TraderTrain 发码机"
VERSION = "1.0.0"

# 与主程序一致：冻结前先把 pythonnet 绑到系统自带 .NET Framework，避免 coreclr 报错
os.environ.setdefault("PYTHONNET_RUNTIME", "netfx")
try:
    import clr  # noqa: F401
except Exception:
    pass


def resource_root():
    return getattr(sys, "_MEIPASS", None) or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def issuer_home():
    return os.path.join(os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"), "TraderTrain-issuer")


def log(message):
    try:
        os.makedirs(issuer_home(), exist_ok=True)
        with open(os.path.join(issuer_home(), "issuer-ui.log"), "a", encoding="utf-8") as f:
            f.write(f"[{datetime.datetime.now().isoformat(timespec='seconds')}] {message}\n")
    except Exception:
        pass


def main():
    log(f"{APP_NAME} v{VERSION} start")
    tools = os.path.join(resource_root(), "tools")
    if tools not in sys.path:
        sys.path.insert(0, tools)
    try:
        import issue_ui
        srv = issue_ui.make_server(0)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{port}/"
        log(f"local server ready on port {port}; key={srv.key_path}; exists={os.path.isfile(srv.key_path)}")
    except Exception:
        log("server start failed:\n" + traceback.format_exc())
        raise
    try:
        import webview
        webview.create_window(
            f"{APP_NAME} v{VERSION}", url,
            width=1180, height=880, min_size=(900, 640),
            background_color="#03070d",
        )
        webview.start(gui="edgechromium", private_mode=True)
    except Exception:
        log("window start failed:\n" + traceback.format_exc())
        raise
    finally:
        try:
            srv.shutdown()
            srv.server_close()
        except Exception:
            pass
        log("exit")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        log("FATAL:\n" + traceback.format_exc())
        raise
