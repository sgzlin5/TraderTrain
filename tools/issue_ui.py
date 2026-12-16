# -*- coding: utf-8 -*-
"""TraderTrain 注册码签发 UI（本机发码机）。

用法：python tools/issue_ui.py [--port 8765] [--no-browser]
私钥默认 %LOCALAPPDATA%/TraderTrain-issuer/private.key，不进入仓库/exe。
"""
import argparse
import datetime
import json
import os
import secrets
import sys
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import license_gate as lg  # noqa: E402
import issue_license as il  # noqa: E402

def _load_page():
    candidates = [os.path.join(HERE, "issue_ui.html")]
    if getattr(sys, "_MEIPASS", None):
        candidates.insert(0, os.path.join(sys._MEIPASS, "tools", "issue_ui.html"))
    for path in candidates:
        try:
            with open(path, encoding="utf-8") as f:
                return f.read()
        except OSError:
            continue
    return "<!doctype html><meta charset='utf-8'><h1>缺少 issue_ui.html</h1>"

PAGE = _load_page()


def _exp_text(epoch):
    if not epoch:
        return "永久"
    return datetime.datetime.fromtimestamp(int(epoch), datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _ledger_rows(ledger_path):
    latest = {}
    for row in il.read_ledger(ledger_path):
        sid = row.get("sid")
        if sid:
            latest[sid] = row
    rows = sorted(latest.values(), key=lambda r: r.get("at") or 0, reverse=True)
    return [{k: r.get(k) for k in ("sid", "name", "fp", "exp", "at", "action", "rebind", "code")} for r in rows]


class Handler(BaseHTTPRequestHandler):
    server_version = "TraderTrainIssuer/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("TT_ISSUE_UI_LOG"):
            sys.stderr.write("[issue-ui] " + (fmt % args) + "\n")

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self):
        got = (self.headers.get("X-TT-Token") or "").strip()
        want = getattr(self.server, "access_token", "")
        return bool(got and want and secrets.compare_digest(got, want))

    def _origin_ok(self):
        origin = (self.headers.get("Origin") or "").strip()
        if not origin:
            return True
        port = self.server.server_address[1]
        return origin in (f"http://127.0.0.1:{port}", f"http://localhost:{port}")

    def _read_json(self, limit=64 * 1024):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            raise ValueError("Content-Length 不合法")
        if length < 0 or length > limit:
            raise ValueError("请求体过大")
        raw = self.rfile.read(length) if length else b""
        try:
            obj = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            raise ValueError("请求体不是 JSON")
        if not isinstance(obj, dict):
            raise ValueError("请求体需为 JSON 对象")
        return obj

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        if path == "/":
            token = json.dumps(getattr(self.server, "access_token", ""))
            body = PAGE.replace("__TOKEN__", token).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(body)
            return
        if path.startswith("/api/"):
            if not self._authorized():
                return self._json({"ok": False, "error": "forbidden", "message": "token 不合法"}, 403)
            if path == "/api/status":
                key_path = getattr(self.server, "key_path", il.default_key_path())
                ledger_path = getattr(self.server, "ledger_path", il.default_ledger_path(key_path))
                exists = os.path.isfile(key_path)
                kid, public = lg.OFFLINE_KID, ""
                if exists:
                    try:
                        key = il.load_private_key(key_path)
                        kid, public = key.get("kid") or kid, key.get("public") or ""
                    except Exception as e:
                        return self._json({"ok": False, "error": "key_error", "message": str(e)}, 500)
                return self._json({"ok": True, "kid": kid, "publicKey": public,
                                   "keyExists": exists, "keyPath": key_path, "ledgerPath": ledger_path})
            if path == "/api/ledger":
                ledger_path = getattr(self.server, "ledger_path", il.default_ledger_path())
                return self._json({"ok": True, "rows": _ledger_rows(ledger_path)})
            return self._json({"ok": False, "error": "not_found", "message": "未找到"}, 404)
        return self._json({"ok": False, "error": "not_found", "message": "未找到"}, 404)

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        if not self._authorized():
            return self._json({"ok": False, "error": "forbidden", "message": "token 不合法"}, 403)
        if not self._origin_ok():
            return self._json({"ok": False, "error": "forbidden_origin", "message": "来源不合法"}, 403)
        if path != "/api/issue":
            return self._json({"ok": False, "error": "not_found", "message": "未找到"}, 404)
        try:
            body = self._read_json()
        except ValueError as e:
            return self._json({"ok": False, "error": "bad_request", "message": str(e)}, 400)
        fp = str(body.get("fp") or "").strip()
        sid = str(body.get("sid") or "").strip()
        name = str(body.get("name") or "").strip()
        rebind = bool(body.get("rebind"))
        if not fp or not sid or not name:
            return self._json({"ok": False, "error": "bad_request", "message": "申请码、sid、名称均不能为空"}, 400)
        try:
            exp_date = str(body.get("expDate") or "").strip() or None
            days = body.get("days")
            if days is not None and not exp_date:
                days = int(days)
                if days <= 0:
                    return self._json({"ok": False, "error": "bad_request", "message": "有效期天数必须大于 0"}, 400)
            exp = il.parse_exp(exp_date, days if not exp_date else None)
            key_path = getattr(self.server, "key_path", il.default_key_path())
            ledger_path = getattr(self.server, "ledger_path", il.default_ledger_path(key_path))
            code, payload = il.issue_code(fp, sid, name, exp=exp, key_path=key_path,
                                          ledger_path=ledger_path, rebind=rebind)
        except Exception as e:
            return self._json({"ok": False, "error": "issue_failed", "message": str(e)}, 400)
        return self._json({"ok": True, "code": code, "payload": payload, "expText": _exp_text(payload.get("exp"))})


class Server(ThreadingHTTPServer):
    daemon_threads = True


def make_server(port=0, key_path=None, ledger_path=None):
    server = Server(("127.0.0.1", int(port)), Handler)
    server.key_path = os.path.abspath(key_path or il.default_key_path())
    server.ledger_path = os.path.abspath(ledger_path or il.default_ledger_path(server.key_path))
    server.access_token = secrets.token_urlsafe(18)
    return server


def main():
    ap = argparse.ArgumentParser(description="TraderTrain 注册码签发 UI（本机）")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--key", default=None, help="私钥路径（默认 LOCALAPPDATA/TraderTrain-issuer/private.key）")
    ap.add_argument("--ledger", default=None, help="台账路径（默认与私钥同目录 license-ledger.jsonl）")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()
    srv = make_server(args.port, args.key, args.ledger)
    port = srv.server_address[1]
    url = f"http://127.0.0.1:{port}/"
    print("TraderTrain 签发工具:", url)
    print("私钥:", srv.key_path, "存在" if os.path.isfile(srv.key_path) else "不存在，请先 python tools/issue_license.py keygen")
    print("台账:", srv.ledger_path)
    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        srv.server_close()


if __name__ == "__main__":
    main()
