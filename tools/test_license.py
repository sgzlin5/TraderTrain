#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""租约验签 + 本地门控静态页自检：python tools/test_license.py"""
import http.client
import importlib
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

import license_gate as lg  # noqa: E402
import serve as tt_serve  # noqa: E402

RFC_SK1 = bytes.fromhex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
RFC_PK1 = bytes.fromhex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
RFC_SIG1 = bytes.fromhex(
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155"
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
)
RFC_SK2 = bytes.fromhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
RFC_PK2 = bytes.fromhex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
RFC_SIG2 = bytes.fromhex(
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
    "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
)


class Ed25519Tests(unittest.TestCase):
    def test_rfc8032_vectors(self):
        self.assertEqual(lg.ed25519_public_key(RFC_SK1), RFC_PK1)
        self.assertEqual(lg.ed25519_sign(RFC_SK1, b""), RFC_SIG1)
        self.assertTrue(lg.ed25519_verify(RFC_PK1, b"", RFC_SIG1))
        self.assertEqual(lg.ed25519_public_key(RFC_SK2), RFC_PK2)
        self.assertEqual(lg.ed25519_sign(RFC_SK2, b"\x72"), RFC_SIG2)
        self.assertTrue(lg.ed25519_verify(RFC_PK2, b"\x72", RFC_SIG2))

    def test_tampered_rejected(self):
        self.assertFalse(lg.ed25519_verify(RFC_PK1, b"x", RFC_SIG1))
        bad = bytearray(RFC_SIG1); bad[0] ^= 1
        self.assertFalse(lg.ed25519_verify(RFC_PK1, b"", bytes(bad)))


class LeaseVerifyTests(unittest.TestCase):
    def setUp(self):
        self.seed_hex, self.pub_b64 = lg.generate_keypair()
        self.old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {lg.KID: self.pub_b64}
        self.fp = lg.fingerprint_code(seed="unit-test-machine")
        self.now = 1_800_000_000

    def tearDown(self):
        lg.PUBLIC_KEYS = self.old_keys

    def make_code(self, **kw):
        params = dict(sid="u-abc12345", name="测试用户", fp_code=self.fp, exp=None, now=self.now)
        params.update(kw)
        payload = lg.build_payload(**params)
        return lg.encode_license(payload, self.seed_hex), payload

    def test_valid_and_expiry(self):
        code, _ = self.make_code(exp=self.now + 86400)
        res = lg.verify_code(code, expect_fp=self.fp, now=self.now)
        self.assertTrue(res["ok"], res)
        self.assertEqual(lg.verify_code(code, expect_fp=self.fp, now=self.now + 86401)["reason"], "expired")
        # check_exp=False 用于续期宽限
        res2 = lg.verify_code(code, expect_fp=self.fp, now=self.now + 86401, check_exp=False)
        self.assertTrue(res2["ok"])

    def test_wrong_device_and_tamper(self):
        code, _ = self.make_code()
        other = lg.fingerprint_code(seed="another-machine")
        self.assertEqual(lg.verify_code(code, expect_fp=other, now=self.now)["reason"], "device")
        prefix, p, s, _crc = code.split(".")
        payload = lg._b64u_dec(p).decode()
        p2 = lg._b64u_enc(payload.replace("u-abc12345", "u-hacked99").encode())
        forged = f"{prefix}.{p2}.{s}.{lg._crc_tag(p2, s)}"
        self.assertEqual(lg.verify_code(forged, expect_fp=self.fp, now=self.now)["reason"], "signature")

    def test_bad_format(self):
        self.assertEqual(lg.verify_code("nope", expect_fp=self.fp, now=self.now)["reason"], "format")
        self.assertEqual(lg.verify_code("TT1.@@@.@@@.AAAA", expect_fp=self.fp, now=self.now)["reason"], "format")
        code, _ = self.make_code()
        bad = code[:-1] + ("A" if code[-1] != "A" else "B")
        self.assertEqual(lg.verify_code(bad, expect_fp=self.fp, now=self.now)["reason"], "checksum")

    def test_fingerprint_format(self):
        a = lg.fingerprint_code(seed="m1")
        self.assertRegex(a, r"^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$")
        self.assertEqual(a, lg.fingerprint_code(seed="m1"))
        self.assertNotEqual(a, lg.fingerprint_code(seed="m2"))


class LicenseFileAndEnforcementTests(unittest.TestCase):
    def setUp(self):
        self.seed_hex, self.pub_b64 = lg.generate_keypair()
        self.old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {lg.KID: self.pub_b64}
        self.tmp = tempfile.TemporaryDirectory()
        self.home = self.tmp.name
        self.now = 1_800_000_000

    def tearDown(self):
        lg.PUBLIC_KEYS = self.old_keys
        self.tmp.cleanup()

    def test_status_lifecycle(self):
        real_fp = lg.fingerprint_code()
        payload = lg.build_payload("u-life0001", "生命周期", real_fp, exp=self.now + 10, now=self.now)
        code = lg.encode_license(payload, self.seed_hex)
        self.assertEqual(lg.current_status(self.home, now=self.now)["reason"], "missing")
        lg.save_license_code(self.home, code)
        self.assertTrue(lg.current_status(self.home, now=self.now)["licensed"])
        self.assertEqual(lg.current_status(self.home, now=self.now + 11)["reason"], "expired")
        lg.clear_license(self.home)
        self.assertFalse(lg.is_licensed(self.home, now=self.now))

    def test_enforcement_flags(self):
        old_env = {k: os.environ.get(k) for k in ("TT_DEV", "TT_LICENSE_ENFORCE")}
        old_frozen = getattr(sys, "frozen", None)
        try:
            os.environ.pop("TT_DEV", None); os.environ.pop("TT_LICENSE_ENFORCE", None)
            if hasattr(sys, "frozen"): delattr(sys, "frozen")
            self.assertFalse(lg.enforcement_enabled())
            os.environ["TT_LICENSE_ENFORCE"] = "1"
            self.assertTrue(lg.enforcement_enabled())
            os.environ["TT_DEV"] = "1"
            self.assertFalse(lg.enforcement_enabled())
            os.environ.pop("TT_DEV", None); os.environ.pop("TT_LICENSE_ENFORCE", None)
            sys.frozen = True
            self.assertTrue(lg.enforcement_enabled())
            os.environ["TT_DEV"] = "1"
            self.assertFalse(lg.enforcement_enabled())
        finally:
            if old_frozen is None:
                if hasattr(sys, "frozen"): delattr(sys, "frozen")
            else:
                sys.frozen = old_frozen
            for k, v in old_env.items():
                if v is None: os.environ.pop(k, None)
                else: os.environ[k] = v


class StaticGateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        class Server(tt_serve.ThreadingHTTPServer):
            daemon_threads = True
        cls.tmp = tempfile.TemporaryDirectory()
        cls.srv = Server(("127.0.0.1", 0), tt_serve.Handler)
        cls.srv.root = str(ROOT)
        cls.srv.bin_dir = None
        cls.srv.license_home = cls.tmp.name
        cls.srv.license_enforced = True
        cls.srv.server_token = "test-token-123"
        cls.port = cls.srv.server_address[1]
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown(); cls.srv.server_close(); cls.tmp.cleanup()

    def request(self, method, path, headers=None, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            r = conn.getresponse(); data = r.read()
            return r.status, dict(r.getheaders()), data
        finally:
            conn.close()

    def test_unlicensed_gate_and_status(self):
        st, hdrs, _ = self.request("GET", "/app/dashboard.html")
        self.assertEqual(st, 302)
        self.assertTrue(hdrs.get("Location", "").endswith("/app/register.html"))
        st, _, _ = self.request("GET", "/app/register.html")
        self.assertEqual(st, 200)
        st, _, _ = self.request("GET", "/api/instruments")
        self.assertEqual(st, 403)
        self.assertTrue(json.loads(self.request("GET", "/api/instruments")[2])["needLicense"])
        st, _, _ = self.request("GET", "/data/manifest.json")
        self.assertEqual(st, 403)
        st, _, b = self.request("GET", "/api/license/status")
        self.assertEqual(st, 200)
        obj = json.loads(b)
        self.assertTrue(obj["enforced"])
        self.assertFalse(obj["licensed"])
        self.assertEqual(obj["reason"], "missing")
        self.assertRegex(obj["deviceCode"], r"^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$")
        st, _, b = self.request("GET", "/api/health")
        self.assertEqual(json.loads(b)["token"], "test-token-123")

    def test_offline_local_mode_apply_and_limits(self):
        seed, pub = lg.generate_keypair()
        old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {**old_keys, lg.OFFLINE_KID: pub}
        origin = {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{self.port}"}
        try:
            fp = lg.fingerprint_code()
            # 申请码不匹配的注册码必须拒绝
            wrong_payload = lg.build_payload("off-wrong", "别机", lg.fingerprint_code(seed="other-machine"), kid=lg.OFFLINE_KID)
            wrong_code = lg.encode_license(wrong_payload, seed)
            st, _, b = self.request("POST", "/api/license/apply", headers=origin,
                                    body=json.dumps({"code": wrong_code}).encode())
            self.assertEqual(st, 400)
            self.assertEqual(json.loads(b)["error"], "device")

            payload = lg.build_payload("off-000001", "离线测试机", fp, kid=lg.OFFLINE_KID)
            code = lg.encode_license(payload, seed)
            st, _, b = self.request("POST", "/api/license/apply", headers=origin,
                                    body=json.dumps({"code": code}).encode())
            self.assertEqual(st, 200)
            obj = json.loads(b)
            self.assertTrue(obj["ok"])
            self.assertTrue(obj["licensed"])
            self.assertTrue(obj["offline"])
            self.assertEqual(obj["mode"], "offline")
            self.assertIsNone(obj["user"])
            self.assertEqual(obj["license"]["sid"], "off-000001")

            st, _, b = self.request("GET", "/api/license/status")
            self.assertTrue(json.loads(b)["offline"])
            # 纯离线本地模式只禁用每日题面与排行榜
            for path in ("/api/cloud/daily-question", "/api/cloud/daily-status", "/api/leaderboard?scope=day"):
                st, _, b = self.request("GET", path)
                self.assertEqual(st, 403, path)
                self.assertEqual(json.loads(b)["error"], "offline_unavailable", path)
            for path in ("/api/cloud/daily-start", "/api/scores"):
                st, _, b = self.request("POST", path, headers=origin, body=b"{}")
                self.assertEqual(st, 403, path)
                self.assertEqual(json.loads(b)["error"], "offline_unavailable", path)
            # 本地行情接口仍可用
            st, _, _ = self.request("GET", "/api/instruments")
            self.assertEqual(st, 200)
        finally:
            lg.PUBLIC_KEYS = old_keys
            lg.clear_license(self.srv.license_home)

    def test_auth_post_requires_origin(self):
        st, _, _ = self.request("POST", "/api/auth/login",
                                headers={"Content-Type": "application/json"}, body=b"{}")
        self.assertEqual(st, 403)


class TraderTrainHealthTests(unittest.TestCase):
    def test_http_ok_requires_token(self):
        sys.path.insert(0, str(ROOT / "packaging"))
        tt = importlib.import_module("trader_train")

        class Server(tt_serve.ThreadingHTTPServer):
            daemon_threads = True

        srv = Server(("127.0.0.1", 0), tt_serve.Handler)
        srv.root = str(ROOT); srv.bin_dir = None
        srv.license_home = tempfile.mkdtemp(); srv.license_enforced = False
        srv.server_token = "tok-xyz"
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            self.assertTrue(tt.http_ok(port, token="tok-xyz"))
            self.assertFalse(tt.http_ok(port, token="wrong"))
            self.assertFalse(tt.existing_server_ok(srv.license_home, port=port))
            tt.write_server_token(srv.license_home, "tok-xyz")
            self.assertTrue(tt.existing_server_ok(srv.license_home, port=port))
        finally:
            srv.shutdown(); srv.server_close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
