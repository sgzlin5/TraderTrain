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
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(ROOT, "server"))
import license_gate as lg
import update_gate
import cloud_client
import auth_server as auth
import pe_arch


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
                                                        "TT_UPDATE_ALLOW_SOURCE", "TT_UPDATE_TARGET",
                                                        "TT_UPDATE_KIND", "TT_UPDATE_ARCH", "TT_SETUP_IN_APP_UPDATE")}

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

    def test_manifest_kind_arch_validation_and_legacy_default(self):
        # 旧清单没有 kind/arch 时按 portable/x64 兼容
        update_gate.verify_manifest(self.manifest, expect_kind="portable", expect_arch="x64")
        base = {k: v for k, v in self.manifest.items() if k not in ("kid", "signature")}
        setup = sign(base | {"kind": "setup", "arch": "x64"}, self.key)
        update_gate.verify_manifest(setup, expect_kind="setup", expect_arch="x64")
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.verify_manifest(setup, expect_kind="portable", expect_arch="x64")
        self.assertEqual(ctx.exception.code, "update_manifest_mismatch")
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.verify_manifest(setup, expect_kind="setup", expect_arch="arm64")
        self.assertEqual(ctx.exception.code, "update_arch_mismatch")
        bad_kind = sign(base | {"kind": "driver", "arch": "x64"}, self.key)
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.verify_manifest(bad_kind)
        self.assertEqual(ctx.exception.code, "bad_update_manifest")

    def test_client_identity_kind_and_binary_arch(self):
        install_dir = os.path.join(self.tmp.name, "Programs", "TraderTrain")
        os.makedirs(install_dir)
        exe = os.path.join(install_dir, "TraderTrain.exe")
        with open(exe, "wb") as f:
            f.write(pe_arch._make_test_pe(0x8664))
        with open(os.path.join(install_dir, "install-layout.json"), "w", encoding="utf-8") as f:
            json.dump({"kind": "setup", "arch": "x64"}, f)
        self.assertEqual(update_gate.detect_client_kind(exe), "setup")
        self.assertEqual(update_gate.detect_client_arch(exe), "x64")
        # ARM64 二进制匹配 arm64；Windows ARM64 上模拟运行的 x64 客户端仍返回 x64
        arm_exe = os.path.join(self.tmp.name, "TraderTrain-arm64.exe")
        with open(arm_exe, "wb") as f:
            f.write(pe_arch._make_test_pe(0xAA64))
        self.assertEqual(update_gate.detect_client_arch(arm_exe), "arm64")
        portable = os.path.join(self.tmp.name, "TraderTrain-0.2.0.exe")
        with open(portable, "wb") as f:
            f.write(pe_arch._make_test_pe(0x8664))
        self.assertEqual(update_gate.detect_client_kind(portable), "portable")

    def test_setup_check_download_stage_manual_mode(self):
        payload = b"MZ" + os.urandom(2048)
        setup_name = "TraderTrain-0.3.21-x64-setup.exe"
        setup_manifest = sign({
            "version": "0.3.21", "build": "0.3.21+20261225-120000",
            "kind": "setup", "arch": "x64",
            "file": setup_name, "url": "/api/update/download/" + setup_name,
            "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest(),
            "notes": ["安装版更新"], "publishedAt": "2026-12-25 12:00:00 UTC",
        }, self.key)
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                requests.append(self.path)
                parsed = urllib.parse.urlsplit(self.path)
                if parsed.path == "/api/update/manifest":
                    qs = urllib.parse.parse_qs(parsed.query)
                    if qs.get("kind") == ["setup"] and qs.get("arch") == ["x64"]:
                        manifest = setup_manifest
                    else:
                        manifest = self.server.portable_manifest
                    body = json.dumps({"ok": True, "manifest": manifest}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if parsed.path == "/api/update/download/" + setup_name:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        srv.portable_manifest = self.manifest
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(lambda: (srv.shutdown(), srv.server_close()))
        os.environ["TT_UPDATE_ALLOW_SOURCE"] = "1"
        os.environ["TT_CLOUD_URL"] = f"http://127.0.0.1:{srv.server_address[1]}"
        os.environ["TT_CLOUD_TIMEOUT"] = "5"
        os.environ["TT_UPDATE_KIND"] = "setup"
        os.environ["TT_UPDATE_ARCH"] = "x64"

        # 安装版默认只提示下载 Setup 手动覆盖升级（应用内更新验收通过前默认关闭）
        os.environ.pop("TT_SETUP_IN_APP_UPDATE", None)
        info = update_gate.check_update(self.root)
        self.assertEqual(info["currentKind"], "setup")
        self.assertEqual(info["currentArch"], "x64")
        self.assertEqual(info["updateMode"], "setup-manual")
        self.assertTrue(info["latest"]["manual"])
        self.assertEqual(info["latest"]["kind"], "setup")
        self.assertEqual(info["latest"]["arch"], "x64")
        self.assertTrue(any("kind=setup" in p and "arch=x64" in p for p in requests))

        # 显式开关才启用安装版应用内 Setup 更新
        os.environ["TT_SETUP_IN_APP_UPDATE"] = "1"
        in_app = update_gate.check_update(self.root)
        self.assertEqual(in_app["updateMode"], "setup")
        self.assertFalse(in_app["latest"].get("manual", False))
        os.environ["TT_SETUP_IN_APP_UPDATE"] = "0"
        manual = update_gate.check_update(self.root)
        self.assertEqual(manual["updateMode"], "setup-manual")
        self.assertTrue(manual["latest"]["manual"])
        os.environ.pop("TT_SETUP_IN_APP_UPDATE", None)

        # 检查、下载、安装必须使用同一目标构建号
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.download_update(self.root, self.root, expected_build="0.3.21+wrong")
        self.assertEqual(ctx.exception.code, "update_target_changed")
        out = update_gate.download_update(self.root, self.root, expected_build="0.3.21+20261225-120000")
        self.assertEqual(out["kind"], "setup")
        self.assertEqual(out["arch"], "x64")
        self.assertEqual(out["sha256"], setup_manifest["sha256"])
        with open(os.path.join(self.root, "updates", "pending.json"), encoding="utf-8") as fp:
            pending = json.load(fp)
        self.assertEqual(pending["expectedBuild"], setup_manifest["build"])
        self.assertEqual(pending["manifest"]["kind"], "setup")

        # 安装版目录：固定入口 TraderTrain.exe + install-layout.json
        install_dir = os.path.join(self.tmp.name, "Programs", "TraderTrain")
        os.makedirs(install_dir)
        target = os.path.join(install_dir, "TraderTrain.exe")
        with open(target, "wb") as f:
            f.write(pe_arch._make_test_pe(0x8664))
        with open(os.path.join(install_dir, "install-layout.json"), "w", encoding="utf-8") as f:
            json.dump({"kind": "setup", "arch": "x64", "dataSchema": {"dbVersion": 3}}, f)
        os.environ["TT_UPDATE_TARGET"] = target
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.stage_install(self.root, self.root, expected_build="0.3.21+wrong")
        self.assertEqual(ctx.exception.code, "update_target_changed")
        script_path, target_out, manifest = update_gate.stage_install(
            self.root, self.root, expected_build="0.3.21+20261225-120000")
        self.assertEqual(target_out, os.path.abspath(target))
        self.assertTrue(script_path.endswith("apply-setup-update.ps1"))
        with open(script_path, encoding="utf-8-sig") as fp:
            script = fp.read()
        self.assertIn("/VERYSILENT", script)
        self.assertIn("/DIR=", script)
        self.assertIn("/LOG=", script)
        self.assertIn("Start-Process -FilePath $Setup", script)
        self.assertIn("Copy-Item -LiteralPath $Backup -Destination $Exe", script)
        self.assertIn("Test-DataSchemaCompatible", script)
        with open(os.path.join(self.root, "updates", "state.json"), encoding="utf-8") as fp:
            state = json.load(fp)
        self.assertEqual(state["kind"], "setup")
        self.assertEqual(state["target"]["installDir"], os.path.abspath(install_dir))
        self.assertTrue(state["target"]["logPath"].endswith(".log"))
        staged = state["target"]["stagedPath"]
        with open(staged, "rb") as fp:
            self.assertEqual(fp.read(), payload)
        self.assertTrue(os.path.isfile(state["previous"]["backupPath"]))
        self.assertEqual(state["previous"]["dataSchema"]["dbVersion"], 3)
        status = update_gate.update_status(self.root, self.root)
        self.assertTrue(status["pending"])
        self.assertEqual(status["status"]["phase"], "staged")
        self.assertEqual(status["lastUpdate"]["phase"], "staged")

    def test_startup_reconcile_and_rollback_compatibility(self):
        state = {
            "phase": "staged", "kind": "setup", "arch": "x64",
            "current": {"version": "0.2.0-beta", "build": "0.2.0-beta+20261216-100000"},
            "target": {"version": "0.2.0-beta", "build": "0.2.0-beta+20261216-110000",
                       "file": self.file_name, "resultPath": os.path.join(self.root, "updates", "result.json")},
            "previous": {"version": "0.2.0-beta", "build": "0.2.0-beta+20261216-100000",
                         "executable": os.path.join(self.root, "TraderTrain.exe"),
                         "backupPath": os.path.join(self.root, "updates", "backup.exe"),
                         "dataSchema": {"dbVersion": 3}},
        }
        os.makedirs(os.path.join(self.root, "updates"), exist_ok=True)
        update_gate._save_state(self.root, state)
        with open(update_gate.pending_path(self.root), "w", encoding="utf-8") as f:
            json.dump({}, f)
        os.makedirs(os.path.join(self.root, "app", "src"), exist_ok=True)
        with open(os.path.join(self.root, "app", "src", "db.js"), "w", encoding="utf-8") as f:
            f.write("const DB_VERSION = 4;\n")
        with open(state["previous"]["backupPath"], "wb") as f:
            f.write(b"OLD")
        with open(state["target"]["resultPath"], "w", encoding="utf-8") as f:
            json.dump({"phase": "succeeded", "setupExitCode": 0,
                       "logPath": os.path.join(self.root, "updates", "install.log")}, f)
        marker = update_gate.record_startup(self.root, "0.2.0-beta+20261216-110000")
        self.assertEqual(marker["build"], "0.2.0-beta+20261216-110000")
        with open(update_gate.state_path(self.root), encoding="utf-8") as fp:
            saved = json.load(fp)
        self.assertEqual(saved["phase"], "succeeded")
        self.assertFalse(os.path.exists(update_gate.pending_path(self.root)))
        with open(os.path.join(self.root, "updates", "last-start.json"), encoding="utf-8") as fp:
            last_start = json.load(fp)
        self.assertEqual(last_start["build"], "0.2.0-beta+20261216-110000")
        with open(os.path.join(self.root, "data-schema.json"), encoding="utf-8") as fp:
            schema = json.load(fp)
        self.assertEqual(schema["dbVersion"], 4)
        status = update_gate.update_status(self.root, self.root)
        self.assertEqual(status["lastUpdate"]["setupExitCode"], 0)
        self.assertFalse(status["lastUpdate"]["canRollback"])
        self.assertIn("数据", status["lastUpdate"]["rollbackBlockedReason"])
        with self.assertRaises(update_gate.UpdateError) as ctx:
            update_gate.recover_update(self.root, self.root, "rollback", exit_delay=None)
        self.assertEqual(ctx.exception.code, "rollback_incompatible")
        # 数据结构未升级时允许回退
        with open(os.path.join(self.root, "data-schema.json"), "w", encoding="utf-8") as f:
            json.dump({"dbVersion": 3}, f)
        status = update_gate.update_status(self.root, self.root)
        self.assertTrue(status["lastUpdate"]["canRollback"])
        self.assertEqual(update_gate.recover_update(self.root, self.root, "retry", exit_delay=None)["action"], "retry")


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
                    manifest = {"version": "0.2.0-beta", "build": "b", "kind": "portable", "arch": "x64",
                                "file": "App.exe", "size": 3, "sha256": "a" * 64, "signature": "x"}
                    setup_manifest = {"version": "0.2.0-beta", "build": "b", "kind": "setup", "arch": "x64",
                                      "file": "App-x64-setup.exe", "size": 3, "sha256": "b" * 64, "signature": "y"}
                    with open(os.path.join(upd, "manifest.json"), "w", encoding="utf-8") as f:
                        json.dump(manifest, f)
                    with open(os.path.join(upd, "manifest-portable-x64.json"), "w", encoding="utf-8") as f:
                        json.dump(manifest, f)
                    with open(os.path.join(upd, "manifest-setup-x64.json"), "w", encoding="utf-8") as f:
                        json.dump(setup_manifest, f)
                    with open(os.path.join(upd, "App.exe"), "wb") as f:
                        f.write(b"PE!")
                    with open(os.path.join(upd, "App-x64-setup.exe"), "wb") as f:
                        f.write(b"SET")
                    # 旧客户端访问原接口继续收到兼容的便携清单
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/manifest") as r:
                        obj = json.loads(r.read())
                    self.assertEqual(obj["manifest"], manifest)
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/manifest?kind=setup&arch=x64") as r:
                        obj = json.loads(r.read())
                    self.assertEqual(obj["manifest"], setup_manifest)
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/manifest?kind=portable&arch=x64") as r:
                        obj = json.loads(r.read())
                    self.assertEqual(obj["manifest"], manifest)
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/manifest?kind=driver&arch=x64")
                    self.assertEqual(ctx.exception.code, 400)
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/download/App.exe") as r:
                        self.assertEqual(r.read(), b"PE!")
                        self.assertEqual(r.headers.get("Content-Length"), "3")
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/download/App-x64-setup.exe") as r:
                        self.assertEqual(r.read(), b"SET")
                    with self.assertRaises(urllib.error.HTTPError) as ctx:
                        urllib.request.urlopen(f"http://127.0.0.1:{port}/api/update/download/..%2Fauth.db")
                    self.assertEqual(ctx.exception.code, 404)
                finally:
                    srv.shutdown(); srv.server_close()
            finally:
                lg.PUBLIC_KEYS = old


if __name__ == "__main__":
    unittest.main(verbosity=2)
