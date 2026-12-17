#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""在线升级单元测试：清单验签、版本比较、下载校验、暂存替换脚本、服务端接口。"""
import base64
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "server"))
import license_gate as lg
import update_gate
import cloud_client
import auth_server as auth


def b64u(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def make_key():
    seed, pub = lg.generate_keypair()
    return {"alg": "ed25519", "kid": "u1", "seed": seed, "public": pub}


def sign(manifest, key):
    body = {k: v for k, v in manifest.items() if k != "signature"}
    body["kid"] = key["kid"]
    body["signature"] = b64u(lg.ed25519_sign(bytes.fromhex(key["seed"]), update_gate.canonical_manifest(body)))
    return body


class UpdateGateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = os.path.join(self.tmp.name, "home")
        os.makedirs(os.path.join(self.root, "app"))
        with open(os.path.join(self.root, "app", "BUILD"), "w", encoding="utf-8") as f:
            f.write("0.2.0-beta+20261216-100000")
        self.key = make_key()
        self.old_keys = update_gate.UPDATE_PUBLIC_KEYS
        update_gate.UPDATE_PUBLIC_KEYS = {"u1": self.key["public"]}
        self.payload = b"MZ" + os.urandom(2048)
        self.file_name = "TraderTrain-0.2.0-beta.exe"
        self.manifest = sign({
            "version": "0.2.0-beta", "build": "0.2.0-beta+20261216-110000",
            "file": self.file_name, "url": "/api/update/download/" + self.file_name,
            "size": len(self.payload), "sha256": hashlib.sha256(self.payload).hexdigest(),
            "notes": ["修复问题"], "publishedAt": "2026-12-16 10:00:00 UTC",
        }, self.key)
        self.old_env = {k: os.environ.get(k) for k in ("TT_CLOUD_URL", "TT_CLOUD_TIMEOUT", "TT_CLOUD_CA",
                                                        "TT_UPDATE_ALLOW_SOURCE", "TT_UPDATE_TARGET")}

    def tearDown(self):
        update_gate.UPDATE_PUBLIC_KEYS = self.old_keys
        for k, v in self.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.tmp.cleanup()

    def test_manifest_signature_and_fields(self):
        update_gate.verify_manifest(self.manifest)
        bad = dict(self.manifest, build="0.2.0-beta+20261216-120000")
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.verify_manifest(bad)
        self.assertEqual(ctx.exception.code, "bad_update_signature")
        no_sig = {k: v for k, v in self.manifest.items() if k != "signature"}
        with self.assertRaises(update_gate.UpdateError):
            update_gate.verify_manifest(no_sig)
        bad_file = sign({k: v for k, v in self.manifest.items()
                         if k not in ("kid", "signature")} | {"file": "../evil.exe"}, self.key)
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.verify_manifest(bad_file)
        self.assertEqual(ctx.exception.code, "bad_update_manifest")

    def test_version_compare(self):
        cur = {"version": "0.2.0-beta", "build": "0.2.0-beta+20261216-100000"}
        self.assertTrue(update_gate.is_newer(self.manifest, cur))
        self.assertFalse(update_gate.is_newer(cur, cur))
        self.assertTrue(update_gate.is_newer({"version": "0.3.0-beta", "build": "x"}, cur))
        self.assertFalse(update_gate.is_newer({"version": "0.2.0-beta", "build": "0.2.0-beta+20261216-090000"}, cur))

    def _start_fake_ecs(self):
        key = self.key

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                if self.path == "/api/update/manifest":
                    body = json.dumps({"ok": True, "manifest": self.server.manifest}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/api/update/download/" + self.server.file_name:
                    data = self.server.payload
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self.send_response(404)
                self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        srv.manifest = self.manifest
        srv.file_name = self.file_name
        srv.payload = self.payload
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        return srv.server_address[1]

    def test_check_download_stage(self):
        # 开发模式（未 frozen）不支持；环境变量仅用于测试
        self.assertFalse(update_gate.updates_supported())
        self.assertFalse(update_gate.check_update(self.root)["updateAvailable"])
        os.environ["TT_UPDATE_ALLOW_SOURCE"] = "1"
        port = self._start_fake_ecs()
        os.environ["TT_CLOUD_URL"] = f"http://127.0.0.1:{port}"
        os.environ["TT_CLOUD_TIMEOUT"] = "5"
        info = update_gate.check_update(self.root)
        self.assertTrue(info["supported"])
        self.assertTrue(info["updateAvailable"])
        self.assertEqual(info["latest"]["build"], "0.2.0-beta+20261216-110000")

        out = update_gate.download_update(self.root, self.root)
        self.assertEqual(out["sha256"], self.manifest["sha256"])
        updates = os.path.join(self.root, "updates")
        downloaded = os.path.join(updates, self.file_name)
        with open(downloaded, "rb") as fp:
            self.assertEqual(fp.read(), self.payload)
        self.assertTrue(os.path.isfile(os.path.join(updates, "pending.json")))

        # 目标 exe（测试用假 PE）暂存 + 替换脚本
        target_dir = os.path.join(self.tmp.name, "应用 📈 %路径%")
        os.makedirs(target_dir)
        target = os.path.join(target_dir, "TraderTrain.exe")
        with open(target, "wb") as f:
            f.write(b"OLD")
        os.environ["TT_UPDATE_TARGET"] = target
        script_path, target_out, manifest = update_gate.stage_install(self.root, self.root)
        self.assertEqual(target_out, os.path.abspath(target))
        self.assertTrue(os.path.isfile(script_path))
        staged = target + ".new"
        with open(staged, "rb") as fp:
            self.assertEqual(fp.read(), self.payload)
        with open(script_path, encoding="utf-8-sig") as fp:
            script = fp.read()
        self.assertIn("[System.IO.File]::Replace($Staged, $Target", script)
        self.assertIn("Start-Process -FilePath $Target", script)
        self.assertNotIn(target, script)
        backups = [f for f in os.listdir(updates) if f.startswith("backup-")]
        self.assertEqual(len(backups), 1)

    def test_download_sha_mismatch_rejected(self):
        os.environ["TT_UPDATE_ALLOW_SOURCE"] = "1"
        port = self._start_fake_ecs()
        os.environ["TT_CLOUD_URL"] = f"http://127.0.0.1:{port}"
        # 服务器返回的文件内容与清单不符
        self.manifest = sign({k: v for k, v in self.manifest.items()
                              if k not in ("kid", "signature")} | {"sha256": "0" * 64}, self.key)
        # 更新 Fake ECS 使用新 manifest
        # 通过直接调用 _download_bytes 验证
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate._download_bytes(self.manifest, os.path.join(self.root, "bad.exe"))
        self.assertIn(ctx.exception.code, ("update_sha_mismatch", "update_download_failed"))


class UpdateServerTests(unittest.TestCase):
    def test_manifest_and_download_endpoints(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            db = os.path.join(tmp, "auth.db")
            upd = os.path.join(tmp, "update")
            os.makedirs(upd)
            seed, pub = lg.generate_keypair()
            key = {"alg": "ed25519", "kid": "s1", "seed": seed, "public": pub}
            old = lg.PUBLIC_KEYS
            lg.PUBLIC_KEYS = {"s1": pub}
            try:
                svc = auth.AuthService(db, key, require_email_code=False, update_dir=upd)
                srv = auth.make_server("127.0.0.1", 0, svc)
                port = srv.server_address[1]
                threading.Thread(target=srv.serve_forever, daemon=True).start()
                try:
                    with self.assertRaises(auth.AuthError) as ctx:
                        svc.get_update_manifest()
                    self.assertEqual(ctx.exception.code, "update_unavailable")
                    manifest = {"version": "0.2.0-beta", "build": "b", "file": "App.exe",
                                "size": 3, "sha256": "a" * 64, "signature": "x"}
                    with open(os.path.join(upd, "manifest.json"), "w", encoding="utf-8") as f:
                        json.dump(manifest, f)
                    with open(os.path.join(upd, "App.exe"), "wb") as f:
                        f.write(b"PE!")
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/manifest") as r:
                        obj = json.loads(r.read())
                    self.assertEqual(obj["manifest"], manifest)
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/download/App.exe") as r:
                        self.assertEqual(r.read(), b"PE!")
                        self.assertEqual(r.headers.get("Content-Length"), "3")
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/download/..%2Fauth.db")
                    self.assertEqual(ctx.exception.code, 404)
                finally:
                    srv.shutdown(); srv.server_close()
            finally:
                lg.PUBLIC_KEYS = old


if __name__ == "__main__":
    unittest.main(verbosity=2)
