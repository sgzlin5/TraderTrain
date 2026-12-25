#!/usr/bin/env python3
"""Regression tests for cloud connection failures and background renewal."""
import http.client
import hashlib
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT / "tools"), str(ROOT / "server"), str(ROOT / "packaging")]

import auth_server as auth
import cloud_client as cloud
import license_gate as lg
import serve
import trader_train
import update_gate


class TransportTests(unittest.TestCase):
    def setUp(self):
        cloud._preferred_routes.clear()
        self.addCleanup(cloud._preferred_routes.clear)
        self.delay = self.enterContext(patch.object(cloud.time, "sleep"))
        self.enterContext(patch.object(urllib.request, "getproxies", return_value={}))

    def server(self, handler):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        return {"baseUrl": f"http://127.0.0.1:{srv.server_port}", "timeout": 1}

    def test_proxy_fallback_before_login_is_sent(self):
        calls = []

        class Proxy(BaseHTTPRequestHandler):
            def do_POST(self):
                calls.append(self.path)
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        proxy = self.server(Proxy)
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))  # 保留端口但不监听，直连必定被拒绝
            cfg = {"baseUrl": f"http://127.0.0.1:{unused.getsockname()[1]}", "timeout": 1}
            with patch.object(urllib.request, "getproxies", return_value={"http": proxy["baseUrl"]}), \
                    patch.object(urllib.request, "proxy_bypass", return_value=False):
                self.assertTrue(cloud.login("test", "test-password", "fp", cfg)["ok"])
                self.assertTrue(cloud.login("test", "test-password", "fp", cfg)["ok"])
            self.assertEqual(calls, [cfg["baseUrl"] + "/api/auth/login"] * 2)

    def test_failing_preferred_proxy_falls_back_to_direct(self):
        class Direct(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            def log_message(self, *args):
                pass

        cfg = self.server(Direct)
        origin, _ = cloud._routes(cfg["baseUrl"])
        cloud._remember_route(origin, "system-proxy")
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))
            proxy = f"http://127.0.0.1:{unused.getsockname()[1]}"
            details = {}
            with patch.object(urllib.request, "getproxies", return_value={"http": proxy}), \
                    patch.object(urllib.request, "proxy_bypass", return_value=False):
                self.assertTrue(cloud.request("GET", "/api/health", cfg=cfg, details=details)["ok"])
            self.assertEqual(details["route"], "direct")

    def test_safe_retry_and_no_duplicate_unsafe_post(self):
        calls = []

        class Transient(BaseHTTPRequestHandler):
            def _handle(self):
                if self.command == "POST":
                    self.rfile.read(int(self.headers["Content-Length"]))
                calls.append(self.path)
                if calls.count(self.path) == 1:
                    # 请求已经收到，响应丢失时无法确定是否完成业务写入。
                    self.close_connection = True
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

            do_GET = do_POST = _handle

            def log_message(self, *args):
                pass

        cfg = self.server(Transient)
        with self.assertRaises(cloud.CloudError):
            cloud.send_email_code("test@example.com", cfg)
        self.assertEqual(calls.count("/api/auth/email/send-code"), 1)
        self.assertTrue(cloud.request("GET", "/api/health", cfg=cfg)["ok"])
        self.assertEqual(calls.count("/api/health"), 2)
        self.assertTrue(cloud.claim_daily_attempt("lease", {"attemptId": "attempt", "issueDay": "2026-12-18",
                                                             "questionVersion": 1}, cfg)["ok"])
        self.assertEqual(calls.count("/api/cloud/daily-start"), 2)

    def test_retryable_http_status_and_rate_limit(self):
        calls = []

        class Status(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                code = 429 if self.path == "/rate" else (503 if calls.count(self.path) < 3 else 200)
                self.send_response(code)
                self.end_headers()
                self.wfile.write(b'{"ok":true}' if code == 200 else b'{"ok":false}')

            def log_message(self, *args):
                pass

        cfg = self.server(Status)
        self.assertTrue(cloud.request("GET", "/retry", cfg=cfg)["ok"])
        self.assertEqual(calls.count("/retry"), 3)
        delays = [call.args[0] for call in self.delay.call_args_list]
        self.assertEqual(len(delays), 2)
        self.assertGreater(delays[1], delays[0])
        with self.assertRaises(cloud.CloudError) as ctx:
            cloud.request("GET", "/rate", cfg=cfg)
        self.assertEqual(ctx.exception.status, 429)
        self.assertEqual(calls.count("/rate"), 1)
        self.assertEqual(self.delay.call_count, 2)

    def test_update_download_retries_interrupted_stream(self):
        payload = b"MZ" + b"x" * 128
        calls = []

        class Partial(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload[:20] if len(calls) == 1 else payload)

            def log_message(self, *args):
                pass

        cfg = self.server(Partial)
        with tempfile.TemporaryDirectory() as home:
            dest = os.path.join(home, "App.exe")
            manifest = {"file": "App.exe", "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest()}
            self.assertEqual(update_gate._download_bytes(manifest, dest, cfg)["sha256"], manifest["sha256"])
            self.assertEqual(Path(dest).read_bytes(), payload)
            self.assertEqual(len(calls), 2)
            self.assertFalse(os.path.exists(dest + ".part"))


class ServerHealthTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        seed, pub = lg.generate_keypair()
        self.svc = auth.AuthService(os.path.join(self.tmp.name, "auth.db"),
                                    {"kid": "s1", "seed": seed, "public": pub}, require_email_code=False)

    def start_server(self, cert=None, key=None):
        srv = auth.make_server("127.0.0.1", 0, self.svc, cert, key)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        return srv

    def test_idle_tls_peer_cannot_block_another_connection(self):
        openssl = shutil.which("openssl")
        if not openssl and os.name == "nt":
            candidate = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git/usr/bin/openssl.exe"
            openssl = str(candidate) if candidate.is_file() else None
        if not openssl:
            self.skipTest("OpenSSL is required for the temporary TLS certificate")
        cert = os.path.join(self.tmp.name, "cert.pem")
        key = os.path.join(self.tmp.name, "key.pem")
        subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key,
                        "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1",
                        "-addext", "subjectAltName=IP:127.0.0.1"], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        srv = self.start_server(cert, key)
        srv.handshake_timeout = 0.6
        ctx = ssl.create_default_context(cafile=cert)
        with socket.create_connection(("127.0.0.1", srv.server_port), timeout=1) as idle:
            conn = http.client.HTTPSConnection("127.0.0.1", srv.server_port, timeout=1, context=ctx)
            try:
                conn.request("GET", "/api/health")
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                self.assertEqual(json.loads(response.read())["database"], "ready")
            finally:
                conn.close()
            # 不完成握手的连接也必须在配置的超时后被释放。
            idle.settimeout(2)
            self.assertEqual(idle.recv(1), b"")
            # TLS 校验仍然开启，未信任的证书不能被回退策略放行。
            cfg = {"baseUrl": f"https://127.0.0.1:{srv.server_port}", "caFile": cert, "timeout": 1}
            with patch.object(cloud, "_ssl_context", return_value=ssl.create_default_context()), \
                    patch.object(cloud.time, "sleep") as delay:
                with self.assertRaises(cloud.CloudError):
                    cloud.request("GET", "/api/health", cfg=cfg)
                delay.assert_not_called()

    def test_health_fails_when_database_is_missing(self):
        srv = self.start_server()
        missing = os.path.join(self.tmp.name, "missing.db")
        self.svc.db_path = missing
        conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=2)
        try:
            conn.request("GET", "/api/health")
            response = conn.getresponse()
            self.assertEqual(response.status, 503)
            self.assertEqual(json.loads(response.read())["error"], "database_unavailable")
            self.assertFalse(os.path.exists(missing))
        finally:
            conn.close()


class BackgroundTests(unittest.TestCase):
    def test_startup_does_not_wait_for_renewal(self):
        entered, release = threading.Event(), threading.Event()

        def renew(home):
            entered.set()
            release.wait(2)
            return True

        with patch.object(cloud, "maybe_refresh_lease", side_effect=renew), \
                patch.object(lg, "enforcement_enabled", return_value=True), \
                patch.object(lg, "is_licensed", return_value=True):
            try:
                thread = serve.start_lease_renewal("unused")
                self.assertTrue(entered.wait(1))
                self.assertEqual(trader_train.entry_page("unused"), "dashboard.html")
                self.assertTrue(thread.is_alive())
                self.assertFalse(release.is_set())
            finally:
                release.set()

    def test_background_renewal_does_not_overwrite_logout(self):
        with tempfile.TemporaryDirectory() as home:
            seed, pub = lg.generate_keypair()
            fp = lg.fingerprint_code(seed="renewal-test")
            now = 1_800_000_000
            with patch.object(lg, "PUBLIC_KEYS", {"s1": pub}):
                old = lg.encode_license(lg.build_payload("user-1", "Test", fp, exp=now - 1,
                                                         now=now - 100, kid="s1"), seed)
                renewed = lg.encode_license(lg.build_payload("user-1", "Test", fp, exp=now + 86400,
                                                             now=now, kid="s1"), seed)
                lg.save_license_code(home, old)
                self.assertTrue(cloud.can_refresh_expired_lease(old, fp, now))
                self.assertFalse(cloud.can_refresh_expired_lease(old, fp, now + cloud.REFRESH_GRACE_SECONDS))

                def refresh(*args, **kwargs):
                    lg.clear_license(home)
                    return {"lease": renewed}

                with patch.object(cloud, "refresh", side_effect=refresh):
                    self.assertFalse(cloud.maybe_refresh_lease(home, now=now, fp=fp))
                self.assertEqual(lg.load_license_code(home), "")

    def test_health_monitor_reports_failure_and_recovery(self):
        with tempfile.TemporaryDirectory() as home:
            with open(os.path.join(home, "cloud.json"), "w", encoding="utf-8") as f:
                json.dump({"baseUrl": "https://203.0.113.10:9443", "caFile": "cloud_ca.pem", "timeout": 1}, f)
            monitor = cloud.CloudHealthMonitor(home)
            with patch.dict(os.environ, {"TT_CLOUD_URL": "", "TT_CLOUD_CA": "", "TT_CLOUD_TIMEOUT": ""}):
                os.environ.pop("TT_CLOUD_URL", None)
                os.environ.pop("TT_CLOUD_CA", None)
                os.environ.pop("TT_CLOUD_TIMEOUT", None)
                with patch.object(cloud, "request", side_effect=cloud.CloudError(502, "cloud_unreachable", "error")):
                    self.assertEqual(monitor.check_once()["status"], "unreachable")
                    self.assertEqual(monitor.check_once()["consecutiveFailures"], 2)
                with patch.object(cloud, "request", return_value={"ok": True, "app": "TraderTrainCloud"}):
                    self.assertEqual(monitor.check_once()["status"], "healthy")
                    self.assertEqual(monitor.snapshot()["consecutiveFailures"], 0)
                with patch.object(lg, "current_status", return_value={"licensed": True, "payload": {"kid": lg.OFFLINE_KID}}), \
                        patch.object(cloud, "request") as request:
                    self.assertEqual(monitor.check_once()["status"], "offline")
                    request.assert_not_called()

    def test_manual_server_config_saves_locally_and_validates(self):
        with tempfile.TemporaryDirectory() as home:
            env = {k: os.environ.pop(k) for k in ("TT_CLOUD_URL", "TT_CLOUD_CA", "TT_CLOUD_TIMEOUT", "TT_CLOUD_CONFIG", "TT_LICENSE_HOME") if k in os.environ}
            try:
                out = cloud.save_server_config(home, "203.0.113.10", "9443")
                self.assertEqual(out, {"configured": True, "host": "203.0.113.10", "port": 9443})
                cfg = cloud.load_config(home)
                self.assertEqual(cfg["baseUrl"], "https://203.0.113.10:9443")
                self.assertEqual(cfg["timeout"], 5.0)
                self.assertEqual(cloud.server_config_summary(home)["port"], 9443)
                cloud.save_server_config(home, "cloud.example.com", 443)
                self.assertEqual(cloud.load_config(home)["baseUrl"], "https://cloud.example.com:443")
                for host in ("", "https://203.0.113.10", "bad host", "host/path"):
                    with self.assertRaises(cloud.ServerConfigError) as ctx:
                        cloud.save_server_config(home, host, 443)
                    self.assertEqual(ctx.exception.code, "invalid_host")
                for port in ("0", "65536", "abc", ""):
                    with self.assertRaises(cloud.ServerConfigError) as ctx:
                        cloud.save_server_config(home, "203.0.113.10", port)
                    self.assertEqual(ctx.exception.code, "invalid_port")
            finally:
                for k, v in env.items():
                    os.environ[k] = v

    def test_local_server_config_endpoint(self):
        with tempfile.TemporaryDirectory() as home:
            srv = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
            srv.license_home = home
            srv.license_enforced = True
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            port = srv.server_port
            origin = f"http://127.0.0.1:{port}"
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
            env = {k: os.environ.pop(k) for k in ("TT_CLOUD_URL", "TT_CLOUD_CA", "TT_CLOUD_TIMEOUT", "TT_CLOUD_CONFIG", "TT_LICENSE_HOME") if k in os.environ}
            try:
                conn.request("GET", "/api/cloud/config")
                res = conn.getresponse()
                body = json.loads(res.read())
                self.assertEqual(res.status, 200)
                self.assertFalse(body["configured"])
                payload = json.dumps({"host": "198.51.100.20", "port": 9443}).encode()
                conn.request("POST", "/api/cloud/config", body=payload,
                             headers={"Content-Type": "application/json", "Origin": origin})
                res = conn.getresponse()
                body = json.loads(res.read())
                self.assertEqual(res.status, 200, body)
                self.assertEqual((body["host"], body["port"], body["configured"]), ("198.51.100.20", 9443, True))
                with open(os.path.join(home, "cloud.json"), encoding="utf-8") as f:
                    saved = json.load(f)
                self.assertEqual(saved["baseUrl"], "https://198.51.100.20:9443")
                conn.request("GET", "/api/cloud/config")
                res = conn.getresponse()
                body = json.loads(res.read())
                self.assertEqual((body["host"], body["port"]), ("198.51.100.20", 9443))
                bad = json.dumps({"host": "198.51.100.20", "port": 70000}).encode()
                conn.request("POST", "/api/cloud/config", body=bad,
                             headers={"Content-Type": "application/json", "Origin": origin})
                res = conn.getresponse()
                body = json.loads(res.read())
                self.assertEqual(res.status, 400)
                self.assertEqual(body["error"], "invalid_port")
                conn.request("GET", "/api/license/status")
                res = conn.getresponse()
                self.assertTrue(json.loads(res.read())["cloudConfigured"])
            finally:
                conn.close()
                srv.shutdown()
                srv.server_close()
                for k, v in env.items():
                    os.environ[k] = v

    def test_local_health_endpoint_uses_cached_status_without_login(self):
        with tempfile.TemporaryDirectory() as home:
            srv = serve.ThreadingHTTPServer(("127.0.0.1", 0), serve.Handler)
            srv.license_home = home
            srv.license_enforced = True
            srv.cloud_health = cloud.CloudHealthMonitor(home)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=2)
            try:
                with patch.object(cloud, "request") as request:
                    conn.request("GET", "/api/cloud/health")
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(json.loads(response.read())["status"], "unknown")
                    request.assert_not_called()
            finally:
                conn.close()
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
