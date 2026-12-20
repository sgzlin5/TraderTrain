#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ECS 账号中心 + 本地代理 + 注册登录全流程自检：python tools/test_auth.py"""
import base64
import hashlib
import http.client
import json
import os
import random
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOOLS = ROOT / "tools"
SERVER = ROOT / "server"
sys.path.insert(0, str(TOOLS))
sys.path.insert(0, str(SERVER))

import license_gate as lg  # noqa: E402
import serve as tt_serve  # noqa: E402
import auth_server as auth  # noqa: E402

DAY = 86400
AVATAR_OVER = 64 * 1024
TINY_PNG = ("data:image/png;base64,"
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


@contextmanager
def db_session(svc):
    conn = svc.connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def make_key():
    seed_hex, pub_b64 = lg.generate_keypair()
    return {"alg": "ed25519", "kid": "s1", "seed": seed_hex, "public": pub_b64}


class AuthServiceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.db = os.path.join(self.tmp.name, "auth.db")
        self.key = make_key()
        self.old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {"s1": self.key["public"]}
        self.clock = [1_800_000_000]
        self.svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0], require_email_code=False)
        self.fp1 = lg.fingerprint_code(seed="device-one")
        self.fp2 = lg.fingerprint_code(seed="device-two")

    def tearDown(self):
        lg.PUBLIC_KEYS = self.old_keys
        self.tmp.cleanup()

    def add_invite(self, code, days, max_uses=None, expires_at=None, enabled=1):
        with db_session(self.svc) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO invite_codes(code_norm, code, duration_days, max_uses, used_count,"
                " expires_at, enabled, note, created_at) VALUES (?,?,?,?,0,?,?,?,?)",
                (auth.normalize_invite(code), code, days, max_uses, expires_at, enabled, "test", self.clock[0]))

    def verify_lease(self, code, fp, now=None):
        return lg.verify_code(code, expect_fp=fp, now=now or self.clock[0], public_keys={"s1": self.key["public"]})

    def test_register_default_30_days_lease_7_days(self):
        out = self.svc.register("alice@example.com", "password123", "", self.fp1, nickname="爱丽丝")
        self.assertTrue(out["ok"])
        user = out["user"]
        self.assertEqual(user["expiresAt"], self.clock[0] + 30 * DAY)
        self.assertEqual(user["leaseExpiresAt"], self.clock[0] + 7 * DAY)
        res = self.verify_lease(out["lease"], self.fp1)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["payload"]["aexp"], user["expiresAt"])
        self.assertEqual(res["payload"]["name"], "alice@example.com")
        self.assertEqual(res["payload"]["nick"], "爱丽丝")
        self.assertEqual(user["nickname"], "爱丽丝")
        with db_session(self.svc) as conn:
            row = conn.execute("SELECT * FROM users WHERE sid=?", (user["sid"],)).fetchone()
            self.assertTrue(row["password_hash"].startswith("scrypt$"))
            self.assertNotIn("password123", row["password_hash"])
            self.assertIsNone(row["invite_code"])

    def test_invite_durations_and_limits(self):
        self.add_invite("VIP-365", 365, max_uses=2)
        out = self.svc.register("bob01@example.com", "password123", " vip365 ", self.fp1)
        self.assertEqual(out["user"]["expiresAt"], self.clock[0] + 365 * DAY)
        self.assertEqual(out["user"]["inviteDays"], 365)
        out2 = self.svc.register("carol01@example.com", "password123", "VIP365", self.fp1)
        self.assertEqual(out2["user"]["expiresAt"], self.clock[0] + 365 * DAY)
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("dave01@example.com", "password123", "VIP-365", self.fp1)
        self.assertEqual(ctx.exception.code, "invite_exhausted")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("eve01@example.com", "password123", "NOPE-CODE", self.fp1)
        self.assertEqual(ctx.exception.code, "bad_invite")
        self.add_invite("OFF-180", 180, enabled=0)
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("frank01@example.com", "password123", "OFF-180", self.fp1)
        self.assertEqual(ctx.exception.code, "bad_invite")
        self.add_invite("OLD-99", 99, expires_at=self.clock[0] - 1)
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("grace01@example.com", "password123", "OLD-99", self.fp1)
        self.assertEqual(ctx.exception.code, "bad_invite")
        with db_session(self.svc) as conn:
            used = conn.execute("SELECT used_count FROM invite_codes WHERE code_norm='VIP365'").fetchone()[0]
        self.assertEqual(used, 2)

    def test_unlimited_invite_permanent_account(self):
        self.add_invite("pandawunian", 0)
        out = self.svc.register("pandauser@example.com", "password123", "PANDAWUNIAN", self.fp1)
        self.assertEqual(out["user"]["expiresAt"], auth.PERMANENT_EXP)
        self.assertEqual(out["user"]["inviteDays"], 0)
        res = self.verify_lease(out["lease"], self.fp1)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["payload"]["aexp"], auth.PERMANENT_EXP)
        self.assertEqual(res["payload"]["exp"], self.clock[0] + 7 * DAY)
        # 100 年后仍可登录，账号未过期
        self.clock[0] += 100 * 365 * DAY
        login_out = self.svc.login("pandauser@example.com", "password123", self.fp1)
        self.assertEqual(login_out["user"]["expiresAt"], auth.PERMANENT_EXP)
        self.assertEqual(login_out["user"]["leaseExpiresAt"], self.clock[0] + 7 * DAY)

    def test_long_email_lease_verifies(self):
        email = "long.email.address_123@example.com"
        out = self.svc.register(email, "password123", "", self.fp1)
        res = self.verify_lease(out["lease"], self.fp1)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["payload"]["name"], email)
        me = self.svc.me(out["lease"])
        self.assertTrue(me["ok"])
        self.assertEqual(me["user"]["username"], email)

    def test_avatar_set_persist_clear(self):
        out = self.svc.register("avataruser@example.com", "password123", "", self.fp1)
        res = self.svc.set_avatar(out["lease"], self.fp1, TINY_PNG)
        self.assertEqual(res["user"]["avatar"], TINY_PNG)
        verified = self.verify_lease(res["lease"], self.fp1)
        self.assertTrue(verified["ok"], verified)
        self.assertEqual(verified["payload"]["avatar"], TINY_PNG)
        self.assertEqual(self.svc.me(res["lease"])["user"]["avatar"], TINY_PNG)
        login_out = self.svc.login("avataruser@example.com", "password123", self.fp1)
        self.assertEqual(login_out["user"]["avatar"], TINY_PNG)
        self.assertEqual(self.verify_lease(login_out["lease"], self.fp1)["payload"]["avatar"], TINY_PNG)
        refreshed = self.svc.refresh(login_out["lease"], self.fp1)
        self.assertEqual(refreshed["user"]["avatar"], TINY_PNG)
        cleared = self.svc.set_avatar(refreshed["lease"], self.fp1, "")
        self.assertEqual(cleared["user"]["avatar"], "")
        self.assertNotIn("avatar", self.verify_lease(cleared["lease"], self.fp1)["payload"])
        big_png = base64.b64encode(bytes([0x89]) + b"PNG" + bytes([13, 10, 26, 10]) + b"x" * AVATAR_OVER).decode()
        bad_inputs = ["http://example.com/a.png",
                      "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
                      "data:image/png;base64,AAAA", "data:image/png;base64,@@@",
                      "data:image/png;base64," + big_png]
        for bad in bad_inputs:
            with self.assertRaises(auth.AuthError) as ctx:
                self.svc.set_avatar(cleared["lease"], self.fp1, bad)
            self.assertEqual(ctx.exception.code, "bad_avatar")

    def test_nickname_set_and_persist(self):
        out = self.svc.register("nickuser@example.com", "password123", "", self.fp1)
        self.assertEqual(out["user"]["nickname"], "")
        res = self.svc.set_nickname(out["lease"], self.fp1, "  小熊猫   哥 ")
        self.assertEqual(res["user"]["nickname"], "小熊猫 哥")
        verified = self.verify_lease(res["lease"], self.fp1)
        self.assertTrue(verified["ok"], verified)
        self.assertEqual(verified["payload"]["nick"], "小熊猫 哥")
        self.assertEqual(self.svc.me(res["lease"])["user"]["nickname"], "小熊猫 哥")
        login_out = self.svc.login("nickuser@example.com", "password123", self.fp1)
        self.assertEqual(login_out["user"]["nickname"], "小熊猫 哥")
        self.assertEqual(self.verify_lease(login_out["lease"], self.fp1)["payload"]["nick"], "小熊猫 哥")
        for bad in ("", "   ", "x" * 25):
            with self.assertRaises(auth.AuthError) as ctx:
                self.svc.set_nickname(res["lease"], self.fp1, bad)
            self.assertEqual(ctx.exception.code, "bad_nickname")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.set_nickname(res["lease"], self.fp2, "别的设备")
        self.assertEqual(ctx.exception.status, 401)

    def test_daily_question_persists_same_for_day(self):
        cal = {
            "version": 1, "snapshotId": "a" * 64, "openMin": 570, "closeMin": 960,
            "symbols": {"ES": {"profileId": "ES-1m", "years": {
                "2026": {"dataSha": "b" * 64, "days": ["2026-01-05", "2026-06-01"]}}}},
        }
        cal_path = os.path.join(self.tmp.name, "cal.json")
        with open(cal_path, "w", encoding="utf-8") as f:
            json.dump(cal, f)
        self.clock[0] = int(datetime(2026, 12, 17, 15, 59, 59, tzinfo=timezone.utc).timestamp())
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               calendar_path=cal_path, rng=random.Random(7), require_email_code=False)
        out1 = svc.get_daily_question()
        out2 = svc.get_daily_question()
        q = out1["question"]
        self.assertEqual(q, out2["question"])
        self.assertEqual(q["issueDay"], "2026-12-17")
        self.assertEqual(q["symbol"], "ES")
        self.assertEqual(q["profileId"], "ES-1m")
        self.assertIn(q["tradeDay"], ("2026-01-05", "2026-06-01"))
        self.assertEqual(q["startTs"], auth.et_utc_ms(q["tradeDay"], 570))
        self.assertEqual(q["endTs"], auth.et_utc_ms(q["tradeDay"], 960))
        self.assertGreater(q["endTs"], q["startTs"])
        self.assertEqual(q["dataSha"], "b" * 64)
        self.assertEqual(q["snapshotId"], "a" * 64)
        self.assertEqual(q["questionVersion"], 1)
        with db_session(svc) as conn:
            n = conn.execute("SELECT COUNT(*) FROM daily_questions").fetchone()[0]
        self.assertEqual(n, 1)
        # 北京时间 00:00 生成新题，此时纽约仍为同一天。
        self.clock[0] += 1
        q2 = svc.get_daily_question()["question"]
        self.assertEqual(q2["issueDay"], "2026-12-18")
        self.assertEqual(auth.et_day_of(self.clock[0]), "2026-12-17")
        self.assertNotEqual(q2["issueDay"], q["issueDay"])
        self.assertEqual(svc.get_daily_question(self.clock[0] - 1)["question"], q)

    def test_daily_attempt_once_per_day(self):
        cal = {
            "version": 1, "snapshotId": "a" * 64, "openMin": 570, "closeMin": 960,
            "symbols": {"ES": {"profileId": "ES-1m", "years": {
                "2026": {"dataSha": "b" * 64, "days": ["2026-06-01"]}}}},
        }
        cal_path = os.path.join(self.tmp.name, "cal_attempt.json")
        with open(cal_path, "w", encoding="utf-8") as f:
            json.dump(cal, f)
        self.clock[0] = int(datetime(2026, 5, 31, 15, 59, 59, tzinfo=timezone.utc).timestamp())
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               calendar_path=cal_path, rng=random.Random(1), require_email_code=False)
        a = svc.register("attempta@example.com", "password123", "", self.fp1)
        b = svc.register("attemptb@example.com", "password123", "", self.fp2)
        sid_a, sid_b = a["user"]["sid"], b["user"]["sid"]
        status = svc.get_daily_status(sid_a)
        self.assertFalse(status["attempted"])
        self.assertEqual(status["issueDay"], "2026-05-31")
        self.assertEqual(svc.get_leaderboard("week")["weekStart"], "2026-05-25")
        claim = svc.claim_daily_attempt(sid_a)
        self.assertTrue(claim["attempted"])
        self.assertTrue(svc.get_daily_status(sid_a)["attempted"])
        with self.assertRaises(auth.AuthError) as ctx:
            svc.claim_daily_attempt(sid_a)
        self.assertEqual(ctx.exception.code, "daily_already_played")
        # 其他用户不受影响
        self.assertFalse(svc.get_daily_status(sid_b)["attempted"])
        self.assertTrue(svc.claim_daily_attempt(sid_b)["attempted"])
        # 北京时间周一 00:00 同时刷新题目、领取资格和周榜。
        self.clock[0] += 1
        self.assertEqual(svc.get_daily_status(sid_a)["issueDay"], "2026-06-01")
        self.assertEqual(svc.get_leaderboard("week")["weekStart"], "2026-06-01")
        self.assertFalse(svc.get_daily_status(sid_a)["attempted"])
        self.assertTrue(svc.claim_daily_attempt(sid_a)["attempted"])
        # 测试解锁文件存在时可重复挑战
        unlock = os.path.join(os.path.dirname(svc.db_path), "DAILY_UNLOCKED")
        with open(unlock, "w") as f:
            f.write("1")
        try:
            self.assertFalse(svc.get_daily_status(sid_a)["attempted"])
            self.assertTrue(svc.claim_daily_attempt(sid_a)["attempted"])
            self.assertTrue(svc.claim_daily_attempt(sid_a)["attempted"])
        finally:
            os.remove(unlock)
        with self.assertRaises(auth.AuthError) as ctx:
            svc.claim_daily_attempt(sid_a)
        self.assertEqual(ctx.exception.code, "daily_already_played")

    def test_submit_score_and_leaderboard(self):
        start = auth.et_utc_ms("2026-06-01", 570)
        prices = (100000, 102070, 104070, 106070)
        candles = b"".join(struct.pack("<qiiiif", start + i * 60000, price, price, price, price, 1)
                           for i, price in enumerate(prices))
        data_dir = Path(self.tmp.name, "bin")
        (data_dir / "ES-1m").mkdir(parents=True)
        (data_dir / "ES-1m" / "ES-1m-2026.bin").write_bytes(candles)
        cal = {
            "version": 1, "snapshotId": "a" * 64, "openMin": 570, "closeMin": 960,
            "symbols": {"ES": {"profileId": "ES-1m", "years": {
                "2026": {"dataSha": hashlib.sha256(candles).hexdigest(), "days": ["2026-06-01"]}}}},
        }
        cal_path = os.path.join(self.tmp.name, "cal_lb.json")
        with open(cal_path, "w", encoding="utf-8") as f:
            json.dump(cal, f)
        self.clock[0] = int(datetime(2026, 6, 1, 15, 59, 59, tzinfo=timezone.utc).timestamp())
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               calendar_path=cal_path, rng=random.Random(1), require_email_code=False, daily_data_dir=data_dir)
        a = svc.register("lba@example.com", "password123", "", self.fp1, nickname="阿丽")
        b = svc.register("lbb@example.com", "password123", "", self.fp2)
        q = svc.get_daily_question()["question"]
        day = q["issueDay"]
        def trade(i):
            return {"side": "long", "entry": 100, "exit": prices[i] / 1000, "qty": 1, "initialStop": 98,
                    "sl": 98, "tp": None, "openTs": start, "closeTs": start + i * 60000, "why": "manual",
                    "entryOrder": {"kind": "market"}, "stopHistory": []}

        token = "daily-test-attempt-0000001"
        sid = a["user"]["sid"]
        base = {"issueDay": day, "questionVersion": 1, "symbol": "ES", "tradeDay": "2026-06-01",
                "attemptId": token, "trades": [trade(2)]}
        with self.assertRaises(auth.AuthError) as ctx:
            svc.submit_score(a["lease"], self.fp1, base)
        self.assertEqual(ctx.exception.code, "attempt_mismatch")
        claim = svc.claim_daily_attempt(sid, attempt_id=token, expected_day=day, expected_version=1)
        self.assertEqual(svc.claim_daily_attempt(sid, attempt_id=token), claim)
        with self.assertRaises(auth.AuthError) as ctx:
            svc.submit_score(a["lease"], self.fp1, {**base, "trades": [{**trade(2), "initialStop": 100}]})
        self.assertEqual(ctx.exception.code, "bad_trades")
        res = svc.submit_score(a["lease"], self.fp1, {**base, "net": 0, "riskSum": 0, "r": 0})
        self.assertTrue(res["ok"])
        self.assertFalse(res["duplicate"])
        self.assertEqual(res["score"]["r"], 2.0)
        self.assertTrue(res["score"]["rankable"])
        # 同日重复只取首次
        dup = svc.submit_score(a["lease"], self.fp1, {**base, "trades": [trade(3)]})
        self.assertTrue(dup["duplicate"])
        self.assertEqual(dup["score"]["net"], 200)
        self.assertTrue(svc.get_daily_status(sid)["completed"])
        with self.assertRaises(auth.AuthError) as ctx:
            svc.submit_score(a["lease"], self.fp1, {**base, "issueDay": "2026-05-31", "net": 10, "riskSum": 100})
        self.assertEqual(ctx.exception.code, "issue_day_mismatch")
        with self.assertRaises(auth.AuthError) as ctx:
            svc.submit_score(a["lease"], self.fp1, {**base, "symbol": "NQ", "net": 10, "riskSum": 100})
        self.assertEqual(ctx.exception.code, "question_mismatch")
        # 用户 B（无昵称）提交
        svc.claim_daily_attempt(b["user"]["sid"], attempt_id=token)
        svc.submit_score(b["lease"], self.fp2, {**base, "trades": [trade(1)]})
        board = svc.get_leaderboard("day", day=day, me_sid=a["user"]["sid"])
        self.assertEqual([e["nickname"] for e in board["entries"]], ["阿丽", b["user"]["sid"]])
        self.assertEqual([e["r"] for e in board["entries"]], [2.0, 1.0])
        self.assertTrue(board["entries"][0]["isMe"])
        self.assertNotIn("@", board["entries"][1]["nickname"])
        # 跨 3 个交易日累计 R（周/总榜至少 3 局）
        for i, advance in ((3, 1), (1, DAY)):
            self.clock[0] += advance
            q2 = svc.get_daily_question()["question"]
            if advance == 1:
                self.assertEqual(q2["issueDay"], "2026-06-02")
                self.assertFalse(svc.get_daily_status(sid)["attempted"])
                self.assertEqual(svc.get_leaderboard("day")["entries"], [])
                self.assertEqual(len(svc.get_leaderboard("day", day=day)["entries"]), 2)
                with self.assertRaises(auth.AuthError) as ctx:
                    svc.submit_score(a["lease"], self.fp1, base)
                self.assertEqual(ctx.exception.code, "issue_day_mismatch")
            svc.claim_daily_attempt(sid, attempt_id=token)
            svc.submit_score(a["lease"], self.fp1, {**base, "issueDay": q2["issueDay"], "trades": [trade(i)]})
        total = svc.get_leaderboard("total", me_sid=a["user"]["sid"])
        self.assertEqual(len(total["entries"]), 1)
        self.assertEqual(total["entries"][0]["nickname"], "阿丽")
        self.assertEqual(total["entries"][0]["games"], 3)
        self.assertEqual(total["entries"][0]["r"], 6.0)  # 2 + 3 + 1
        week = svc.get_leaderboard("week")
        self.assertEqual(week["minGames"], 3)
        self.assertEqual([e["nickname"] for e in week["entries"]], ["阿丽"])
        with self.assertRaises(auth.AuthError):
            svc.get_leaderboard("bad")

    def test_email_verification_flow(self):
        class FakeMailer:
            def __init__(self):
                self.sent = []
            def send_code(self, email, code):
                self.sent.append((email, code))

        mailer = FakeMailer()
        self.clock[0] = 1_800_000_000
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               require_email_code=True, mailer=mailer)
        out = svc.send_registration_code("mailuser@example.com")
        self.assertTrue(out["ok"])
        self.assertEqual(out["expiresIn"], 600)
        self.assertEqual(out["cooldown"], 60)
        self.assertEqual(len(mailer.sent), 1)
        email, code = mailer.sent[-1]
        self.assertRegex(code, r"^\d{6}$")
        # 冷却期内重发被拒
        with self.assertRaises(auth.AuthError) as ctx:
            svc.send_registration_code("mailuser@example.com")
        self.assertEqual(ctx.exception.code, "email_code_cooldown")
        # 未带验证码 / 错码拒绝
        with self.assertRaises(auth.AuthError) as ctx:
            svc.register("mailuser@example.com", "password123", "", self.fp1)
        self.assertEqual(ctx.exception.code, "bad_email_code")
        wrong = "000000" if code != "000000" else "111111"
        with self.assertRaises(auth.AuthError) as ctx:
            svc.register("mailuser@example.com", "password123", "", self.fp1, email_code=wrong)
        self.assertEqual(ctx.exception.code, "bad_email_code")
        # 输错也计入尝试次数并保留验证码
        with db_session(svc) as conn:
            row = conn.execute("SELECT attempts, code_hash FROM email_codes WHERE email_norm=?",
                               ("mailuser@example.com",)).fetchone()
        self.assertEqual(row["attempts"], 1)
        # 正确验证码注册成功并标记已验证，验证码被消费
        res = svc.register("mailuser@example.com", "password123", "", self.fp1, email_code=code)
        self.assertTrue(res["ok"])
        self.assertTrue(res["user"]["emailVerified"])
        me = svc.me(res["lease"])
        self.assertTrue(me["user"]["emailVerified"])
        with db_session(svc) as conn:
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM email_codes").fetchone()[0], 0)
        # 已注册邮箱不重发
        with self.assertRaises(auth.AuthError) as ctx:
            svc.send_registration_code("mailuser@example.com")
        self.assertEqual(ctx.exception.code, "username_taken")

    def test_email_code_expiry_attempts_and_smtp_presets(self):
        class FakeMailer:
            def __init__(self):
                self.sent = []
            def send_code(self, email, code):
                self.sent.append((email, code))

        mailer = FakeMailer()
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               require_email_code=True, mailer=mailer)
        # 过期
        svc.send_registration_code("exp@example.com")
        code = mailer.sent[-1][1]
        self.clock[0] += 601
        with self.assertRaises(auth.AuthError) as ctx:
            svc.register("exp@example.com", "password123", "", self.fp1, email_code=code)
        self.assertEqual(ctx.exception.code, "email_code_expired")
        # 错误次数上限
        svc.send_registration_code("lock@example.com")
        code2 = mailer.sent[-1][1]
        wrong = "000000" if code2 != "000000" else "111111"
        for _ in range(auth.EMAIL_CODE_ATTEMPTS):
            with self.assertRaises(auth.AuthError):
                svc.register("lock@example.com", "password123", "", self.fp1, email_code=wrong)
        with self.assertRaises(auth.AuthError) as ctx:
            svc.register("lock@example.com", "password123", "", self.fp1, email_code=code2)
        self.assertEqual(ctx.exception.code, "email_code_locked")
        # 每小时发送次数上限（退避冷却后继续发）
        for i in range(auth.EMAIL_CODE_HOUR_LIMIT):
            self.clock[0] += 61
            if i == 0:
                svc.send_registration_code("hour@example.com")
            else:
                svc.send_registration_code("hour@example.com")
        self.clock[0] += 61
        with self.assertRaises(auth.AuthError) as ctx:
            svc.send_registration_code("hour@example.com")
        self.assertEqual(ctx.exception.code, "email_code_limit")
        # 发送失败不留下可用验证码
        class BoomMailer:
            def send_code(self, email, code):
                raise auth.AuthError(502, "email_send_failed", "boom")
        svc2 = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                                require_email_code=True, mailer=BoomMailer())
        with self.assertRaises(auth.AuthError):
            svc2.send_registration_code("boom@example.com")
        with db_session(svc2) as conn:
            n = conn.execute("SELECT COUNT(*) FROM email_codes WHERE email_norm=?",
                             ("boom@example.com",)).fetchone()[0]
        self.assertEqual(n, 0)
        # Gmail / QQ 预设解析
        for provider, host in (("gmail", "smtp.gmail.com"), ("qq", "smtp.qq.com")):
            cfg_path = os.path.join(self.tmp.name, f"smtp_{provider}.json")
            with open(cfg_path, "w", encoding="utf-8") as f:
                json.dump({"provider": provider, "username": f"u@{host}", "password": "secret"}, f)
            cfg = auth.SmtpMailer(cfg_path)._config()
            self.assertEqual(cfg["host"], host)
            self.assertEqual(cfg["port"], 465)
            self.assertTrue(cfg["ssl"])
            self.assertEqual(cfg["name"], "TraderTrain")
        with self.assertRaises(auth.AuthError) as ctx:
            auth.SmtpMailer(os.path.join(self.tmp.name, "missing.json"))._config()
        self.assertEqual(ctx.exception.code, "email_unavailable")

    def test_email_rate_limits_day_and_global(self):
        class FakeMailer:
            def __init__(self):
                self.sent = []
            def send_code(self, email, code):
                self.sent.append((email, code))

        mailer = FakeMailer()
        self.clock[0] = 1_800_000_000
        svc = auth.AuthService(self.db, self.key, now_fn=lambda: self.clock[0],
                               require_email_code=True, mailer=mailer)
        # 单邮箱 24 小时最多 10 封（每小时最多 5 封）
        for i in range(auth.EMAIL_CODE_DAY_LIMIT):
            svc.send_registration_code("daylimit@example.com")
            self.clock[0] += 3601
        with self.assertRaises(auth.AuthError) as ctx:
            svc.send_registration_code("daylimit@example.com")
        self.assertEqual(ctx.exception.code, "email_day_limit")

        # 全局每小时上限（换独立库避免前面记录干扰）
        db2 = os.path.join(self.tmp.name, "auth_global.db")
        self.clock[0] = 1_800_000_000
        svc2 = auth.AuthService(db2, self.key, now_fn=lambda: self.clock[0],
                                require_email_code=True, mailer=mailer)
        for i in range(auth.EMAIL_GLOBAL_HOUR_LIMIT):
            svc2.send_registration_code(f"g{i}@example.com")
        with self.assertRaises(auth.AuthError) as ctx:
            svc2.send_registration_code("overflow@example.com")
        self.assertEqual(ctx.exception.code, "email_global_limit")

    def test_et_time_helpers(self):
        # 夏令时：2026-06-01 09:30 ET = 13:30 UTC；冬令时：2026-01-05 09:30 ET = 14:30 UTC
        from datetime import datetime, timezone
        self.assertEqual(auth.et_utc_ms("2026-06-01", 570),
                         int(datetime(2026, 6, 1, 13, 30, tzinfo=timezone.utc).timestamp()) * 1000)
        self.assertEqual(auth.et_utc_ms("2026-01-05", 570),
                         int(datetime(2026, 1, 5, 14, 30, tzinfo=timezone.utc).timestamp()) * 1000)
        self.assertEqual(auth.et_day_of(int(datetime(2026, 1, 6, 4, 0, tzinfo=timezone.utc).timestamp())), "2026-01-05")
        self.assertEqual(auth.et_day_of(int(datetime(2026, 6, 1, 3, 59, tzinfo=timezone.utc).timestamp())), "2026-05-31")

    def test_username_password_validation(self):
        self.svc.register("alice@example.com", "password123", "", self.fp1, nickname="爱丽丝")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("ALICE@EXAMPLE.COM", "password123", "", self.fp1)
        self.assertEqual(ctx.exception.status, 409)
        for bad in ("ab", "bad name", "foo@bar", "@example.com", "foo@.com",
                    "foo@bar.c", "a" * 250 + "@example.com"):
            with self.assertRaises(auth.AuthError) as ctx:
                self.svc.register(bad, "password123", "", self.fp1)
            self.assertEqual(ctx.exception.code, "bad_username")
        for username, bad in (("okuser01@example.com", "short"),
                              ("samepass@example.com", "samepass@example.com")):
            with self.assertRaises(auth.AuthError) as ctx:
                self.svc.register(username, bad, "", self.fp1)
            self.assertEqual(ctx.exception.code, "bad_password")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.register("okuser02@example.com", "password123", "", "BADFP")
        self.assertEqual(ctx.exception.code, "bad_fp")

    def test_login_lockout_and_unknown_user(self):
        self.svc.register("lockuser@example.com", "password123", "", self.fp1)
        ok = self.svc.login("LOCKUSER@EXAMPLE.COM", "password123", self.fp1)
        self.assertTrue(ok["ok"])
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.login("nobody999@example.com", "password123", self.fp1)
        self.assertEqual(ctx.exception.code, "bad_credentials")
        for i in range(4):
            with self.assertRaises(auth.AuthError) as ctx:
                self.svc.login("lockuser@example.com", "wrong-pass", self.fp1)
            self.assertEqual(ctx.exception.status, 401)
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.login("lockuser@example.com", "wrong-pass", self.fp1)
        self.assertEqual(ctx.exception.status, 429)
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.login("lockuser@example.com", "password123", self.fp1)
        self.assertEqual(ctx.exception.code, "locked")
        self.clock[0] += auth.LOCK_SECONDS + 1
        self.assertTrue(self.svc.login("lockuser@example.com", "password123", self.fp1)["ok"])

    def test_unlimited_devices(self):
        self.svc.register("multidev@example.com", "password123", "", self.fp1)
        a = self.svc.login("multidev@example.com", "password123", self.fp1)
        self.clock[0] += 5
        b = self.svc.login("multidev@example.com", "password123", self.fp2)
        self.assertTrue(self.verify_lease(a["lease"], self.fp1, self.clock[0])["ok"])
        self.assertTrue(self.verify_lease(b["lease"], self.fp2, self.clock[0])["ok"])
        self.assertFalse(self.verify_lease(b["lease"], self.fp1, self.clock[0])["ok"])
        with db_session(self.svc) as conn:
            n = conn.execute("SELECT COUNT(*) FROM devices d JOIN users u ON u.sid=d.user_id"
                             " WHERE u.username='multidev@example.com'").fetchone()[0]
        self.assertEqual(n, 2)

    def test_account_expired_and_lease_grace(self):
        # 1 天账号：租约 exp=1 天（min(账号,7天)）
        self.add_invite("ONE-DAY", 1)
        out = self.svc.register("oneuser@example.com", "password123", "ONE-DAY", self.fp1)
        self.assertEqual(out["user"]["leaseExpiresAt"], self.clock[0] + DAY)
        self.clock[0] += DAY + 1
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.login("oneuser@example.com", "password123", self.fp1)
        self.assertEqual(ctx.exception.code, "account_expired")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.refresh(out["lease"], self.fp1)
        self.assertEqual(ctx.exception.code, "account_expired")

        # 30 天账号：租约过期但未超宽限可续期；超过宽限拒绝
        out2 = self.svc.register("graceuser@example.com", "password123", "", self.fp1)
        t0 = self.clock[0]
        self.clock[0] = t0 + 8 * DAY  # 租约 7 天已过期 1 天，宽限 7 天内
        new = self.svc.refresh(out2["lease"], self.fp1)
        self.assertEqual(new["user"]["leaseExpiresAt"], self.clock[0] + 7 * DAY)
        self.assertTrue(self.verify_lease(new["lease"], self.fp1)["ok"])
        self.clock[0] = t0 + 7 * DAY + auth.LEASE_REFRESH_GRACE_DAYS * DAY + 1
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.refresh(out2["lease"], self.fp1)
        self.assertEqual(ctx.exception.code, "lease_expired")

    def test_refresh_revoked_and_banned(self):
        out = self.svc.register("revuser@example.com", "password123", "", self.fp1)
        with db_session(self.svc) as conn:
            conn.execute("UPDATE leases SET revoked=1 WHERE user_id=?", (out["user"]["sid"],))
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.refresh(out["lease"], self.fp1)
        self.assertEqual(ctx.exception.code, "lease_revoked")

        out2 = self.svc.register("banuser@example.com", "password123", "", self.fp1)
        with db_session(self.svc) as conn:
            conn.execute("UPDATE users SET status='banned' WHERE sid=?", (out2["user"]["sid"],))
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.refresh(out2["lease"], self.fp1)
        self.assertEqual(ctx.exception.code, "account_disabled")
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.login("banuser@example.com", "password123", self.fp1)
        self.assertEqual(ctx.exception.code, "account_disabled")

    def test_me(self):
        out = self.svc.register("meuser@example.com", "password123", "", self.fp1)
        info = self.svc.me(out["lease"])
        self.assertTrue(info["ok"])
        self.assertEqual(info["user"]["username"], "meuser@example.com")
        self.assertTrue(info["leaseValid"])
        with self.assertRaises(auth.AuthError) as ctx:
            self.svc.me("TT1.bad.bad.bad")
        self.assertEqual(ctx.exception.code, "bad_lease")


class AdminCliTests(unittest.TestCase):
    def test_invite_and_user_commands(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        db = os.path.join(tmp.name, "auth.db")
        key = make_key()
        old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {"s1": key["public"]}
        try:
            env = os.environ.copy()
            cmd = [sys.executable, str(SERVER / "admin_cli.py"), "--db", db]
            r = subprocess.run(cmd + ["invite", "add", "--days", "90", "--code", "TEST-CODE",
                                      "--max-uses", "1", "--note", "单元测试"],
                               capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
            svc = auth.AuthService(db, key, now_fn=lambda: 1_800_000_000, require_email_code=False)
            out = svc.register("cliinvite@example.com", "password123", "TESTCODE", lg.fingerprint_code(seed="cli-dev"))
            self.assertEqual(out["user"]["expiresAt"], 1_800_000_000 + 90 * DAY)
            r = subprocess.run(cmd + ["invite", "add", "--unlimited", "--code", "PANDA-UNLIM", "--note", "永久"],
                               capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
            self.assertIn("永久", r.stdout)
            svc2 = auth.AuthService(db, key, now_fn=lambda: 1_800_000_000, require_email_code=False)
            out_u = svc2.register("pancli@example.com", "password123", "pandaunlim", lg.fingerprint_code(seed="cli-dev2"))
            self.assertEqual(out_u["user"]["expiresAt"], auth.PERMANENT_EXP)
            r = subprocess.run(cmd + ["invite", "list"], capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertIn("TEST-CODE", r.stdout)
            self.assertIn("永久", r.stdout)
            r = subprocess.run(cmd + ["user", "list"], capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertIn("cliinvite@example.com", r.stdout)
            r = subprocess.run(cmd + ["user", "show", "cliinvite@example.com"], capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn("cliinvite@example.com", r.stdout)
            r = subprocess.run(cmd + ["user", "ban", "cliinvite@example.com"], capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            with self.assertRaises(auth.AuthError):
                svc.login("cliinvite@example.com", "password123", lg.fingerprint_code(seed="cli-dev"))
            r = subprocess.run(cmd + ["user", "unban", "cliinvite@example.com"], capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            r = subprocess.run(cmd + ["user", "expire", "cliinvite@example.com", "--days", "5"],
                               capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            # 改密
            r = subprocess.run(cmd + ["user", "passwd", "cliinvite@example.com", "--password", "newpassword9"],
                               capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            # keygen 输出可被 AuthService 加载
            key_out = os.path.join(tmp.name, "server.key")
            r = subprocess.run([sys.executable, str(SERVER / "admin_cli.py"), "keygen", "--out", key_out],
                               capture_output=True, text=True, encoding="utf-8", env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            loaded = auth.load_server_key(key_out)
            self.assertEqual(loaded["kid"], "s1")
        finally:
            lg.PUBLIC_KEYS = old_keys
            tmp.cleanup()

class ProxyIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        cls.key = make_key()
        cls.old_keys = lg.PUBLIC_KEYS
        lg.PUBLIC_KEYS = {"s1": cls.key["public"]}

        class FakeMailer:
            def __init__(self):
                self.sent = []
            def send_code(self, email, code):
                self.sent.append((email, code))

        cls.mailer = FakeMailer()
        cls.auth_svc = auth.AuthService(os.path.join(cls.tmp.name, "auth.db"), cls.key,
                                        require_email_code=True, mailer=cls.mailer)
        cls.auth_srv = auth.make_server("127.0.0.1", 0, cls.auth_svc)
        cls.auth_port = cls.auth_srv.server_address[1]
        threading.Thread(target=cls.auth_srv.serve_forever, daemon=True).start()

        class LocalServer(tt_serve.ThreadingHTTPServer):
            daemon_threads = True

        cls.home = os.path.join(cls.tmp.name, "home")
        os.makedirs(cls.home, exist_ok=True)
        cls.local_srv = LocalServer(("127.0.0.1", 0), tt_serve.Handler)
        cls.local_srv.root = str(ROOT)
        cls.local_srv.bin_dir = None
        cls.local_srv.license_home = cls.home
        cls.local_srv.license_enforced = True
        cls.local_srv.server_token = "local-token"
        cls.local_port = cls.local_srv.server_address[1]
        threading.Thread(target=cls.local_srv.serve_forever, daemon=True).start()

        cls.old_env = {k: os.environ.get(k) for k in ("TT_CLOUD_URL", "TT_CLOUD_TIMEOUT", "TT_CLOUD_CA")}
        os.environ["TT_CLOUD_URL"] = f"http://127.0.0.1:{cls.auth_port}"
        os.environ["TT_CLOUD_TIMEOUT"] = "5"
        os.environ.pop("TT_CLOUD_CA", None)

    @classmethod
    def tearDownClass(cls):
        cls.local_srv.shutdown(); cls.local_srv.server_close()
        cls.auth_srv.shutdown(); cls.auth_srv.server_close()
        for k, v in cls.old_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        lg.PUBLIC_KEYS = cls.old_keys
        cls.tmp.cleanup()

    def req(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.local_port, timeout=10)
        try:
            h = {"Content-Type": "application/json"}
            h.update(headers or {})
            conn.request(method, path, body=json.dumps(body).encode() if body is not None else None, headers=h)
            r = conn.getresponse(); data = r.read()
            return r.status, dict(r.getheaders()), data
        finally:
            conn.close()

    def origin(self):
        return f"http://127.0.0.1:{self.local_port}"

    def test_email_ip_rate_limit(self):
        old_short = self.auth_srv.mail_short_limiter
        old_long = self.auth_srv.mail_long_limiter
        self.auth_srv.mail_short_limiter = auth.RateLimiter(limit=2, window=600.0)
        self.auth_srv.mail_long_limiter = auth.RateLimiter(limit=20, window=3600.0)
        try:
            def post_auth(email):
                conn = http.client.HTTPConnection("127.0.0.1", self.auth_port, timeout=10)
                try:
                    conn.request("POST", "/api/auth/email/send-code",
                                 body=json.dumps({"email": email}).encode(),
                                 headers={"Content-Type": "application/json"})
                    r = conn.getresponse(); body = r.read()
                    return r.status, json.loads(body)
                finally:
                    conn.close()
            st1, _ = post_auth("iprate1@example.com")
            st2, _ = post_auth("iprate2@example.com")
            st3, obj3 = post_auth("iprate3@example.com")
            self.assertEqual((st1, st2), (200, 200))
            self.assertEqual(st3, 429)
            self.assertEqual(obj3["error"], "email_rate_limited")
        finally:
            self.auth_srv.mail_short_limiter = old_short
            self.auth_srv.mail_long_limiter = old_long

    def test_full_flow(self):
        # 初始未登录
        st, hdrs, _ = self.req("GET", "/app/dashboard.html")
        self.assertEqual(st, 302)
        self.assertTrue(hdrs.get("Location", "").endswith("/app/register.html"))
        st, _, b = self.req("GET", "/api/license/status")
        st0 = json.loads(b)
        self.assertTrue(st0["cloudConfigured"])
        self.assertFalse(st0["licensed"])

        # 邮箱验证码 → 注册（不带邀请码 → 30 天）
        base_sent = len(self.mailer.sent)
        st, _, b = self.req("POST", "/api/auth/email/send-code",
                            {"email": "proxyuser@example.com"}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        self.assertEqual(json.loads(b)["cooldown"], 60)
        self.assertEqual(len(self.mailer.sent), base_sent + 1)
        email_code = self.mailer.sent[-1][1]
        # 冷却期内重发被拒
        st, _, b = self.req("POST", "/api/auth/email/send-code",
                            {"email": "proxyuser@example.com"}, {"Origin": self.origin()})
        self.assertEqual(st, 429)
        self.assertEqual(json.loads(b)["error"], "email_code_cooldown")
        # 缺验证码 / 错码不能注册
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser@example.com", "password": "password123", "inviteCode": "",
                             "nickname": "代理用户"}, {"Origin": self.origin()})
        self.assertEqual(st, 400)
        self.assertEqual(json.loads(b)["error"], "bad_email_code")
        wrong = "000000" if email_code != "000000" else "111111"
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser@example.com", "password": "password123", "inviteCode": "",
                             "nickname": "代理用户", "emailCode": wrong}, {"Origin": self.origin()})
        self.assertEqual(st, 400)
        self.assertEqual(json.loads(b)["error"], "bad_email_code")
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser@example.com", "password": "password123", "inviteCode": "",
                             "nickname": "代理用户", "emailCode": email_code},
                            {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        obj = json.loads(b)
        self.assertTrue(obj["licensed"])
        self.assertEqual(obj["user"]["username"], "proxyuser@example.com")
        self.assertTrue(obj["userResult"]["emailVerified"])
        self.assertEqual(obj["license"]["name"], "proxyuser@example.com")
        exp_days = round((obj["license"]["aexp"] - time.time()) / DAY)
        self.assertIn(exp_days, (29, 30))
        self.assertGreater(obj["license"]["exp"], time.time())
        lic_path = os.path.join(self.home, "license.json")
        self.assertTrue(os.path.isfile(lic_path))
        with open(lic_path, encoding="utf-8") as f:
            raw = f.read()
        self.assertNotIn("password123", raw)

        # 门控放行
        st, _, _ = self.req("GET", "/app/dashboard.html")
        self.assertEqual(st, 200)
        st, hdrs, _ = self.req("GET", "/")
        self.assertEqual(st, 302)
        self.assertTrue(hdrs.get("Location", "").endswith("/app/dashboard.html"))

        # 退出登录
        st, _, b = self.req("POST", "/api/auth/logout", {}, {"Origin": self.origin()})
        self.assertEqual(st, 200)
        self.assertFalse(json.loads(b)["licensed"])
        st, hdrs, _ = self.req("GET", "/app/dashboard.html")
        self.assertEqual(st, 302)

        # 错误密码 / 正确登录
        st, _, b = self.req("POST", "/api/auth/login",
                            {"username": "proxyuser@example.com", "password": "wrongpass1"},
                            {"Origin": self.origin()})
        self.assertEqual(st, 401)
        self.assertEqual(json.loads(b)["error"], "bad_credentials")
        st, _, b = self.req("POST", "/api/auth/login",
                            {"username": "proxyuser@example.com", "password": "password123"},
                            {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        self.assertTrue(json.loads(b)["licensed"])

        # 续期
        st, _, b = self.req("POST", "/api/auth/refresh", {}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        self.assertTrue(json.loads(b)["licensed"])

        # 设置昵称（走本地代理 → ECS → 新租约落盘）
        st, _, b = self.req("POST", "/api/auth/nickname", {"nickname": "熊猫哥"}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        o = json.loads(b)
        self.assertEqual(o["user"]["nickname"], "熊猫哥")
        self.assertEqual(o["license"]["nick"], "熊猫哥")
        st, _, b = self.req("GET", "/api/license/status")
        self.assertEqual(json.loads(b)["user"]["nickname"], "熊猫哥")
        st, _, b = self.req("POST", "/api/auth/nickname", {"nickname": "   "}, {"Origin": self.origin()})
        self.assertEqual(st, 400)
        self.assertEqual(json.loads(b)["error"], "bad_nickname")

        # 头像：设置 / 状态返回 / 非法格式拒绝
        st, _, b = self.req("POST", "/api/auth/avatar", {"avatar": TINY_PNG}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        o = json.loads(b)
        self.assertEqual(o["user"]["avatar"], TINY_PNG)
        st, _, b = self.req("GET", "/api/license/status")
        self.assertEqual(json.loads(b)["user"]["avatar"], TINY_PNG)
        st, _, b = self.req("POST", "/api/auth/avatar", {"avatar": "not-a-data-url"}, {"Origin": self.origin()})
        self.assertEqual(st, 400)
        self.assertEqual(json.loads(b)["error"], "bad_avatar")

        # 每日题面：需登录，同一天重复取到同一题
        st, _, b = self.req("GET", "/api/cloud/daily-question")
        self.assertEqual(st, 200, b)
        o = json.loads(b)
        q = o["question"]
        self.assertIn(q["symbol"], ("ES", "NQ", "GC"))
        self.assertEqual(q["profileId"], q["symbol"] + "-1m")
        self.assertEqual(q["issueDay"], auth.beijing_day_of(int(time.time())))
        self.assertEqual(len(q["dataSha"]), 64)
        self.assertEqual(len(q["snapshotId"]), 64)
        self.assertGreater(q["endTs"], q["startTs"])
        st2, _, b2 = self.req("GET", "/api/cloud/daily-question")
        self.assertEqual(st2, 200)
        self.assertEqual(json.loads(b2)["question"], q)

        # 每日挑战：每天只能开始一次
        st, _, b = self.req("GET", "/api/cloud/daily-status")
        self.assertEqual(st, 200, b)
        self.assertFalse(json.loads(b)["attempted"])
        attempt = {"issueDay": q["issueDay"], "questionVersion": q["questionVersion"],
                   "attemptId": "browser-test-attempt-000001"}
        st, _, b = self.req("POST", "/api/cloud/daily-start", attempt, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        self.assertTrue(json.loads(b)["attempted"])
        st, _, b = self.req("GET", "/api/cloud/daily-status")
        self.assertTrue(json.loads(b)["attempted"])
        st, _, b = self.req("POST", "/api/cloud/daily-start", {**attempt, "attemptId": "browser-test-attempt-000002"},
                            {"Origin": self.origin()})
        self.assertEqual(st, 409, b)
        self.assertEqual(json.loads(b)["error"], "daily_already_played")

        # 结算提交成绩（必须在线）+ 日榜
        score_body = {**attempt, "symbol": q["symbol"], "tradeDay": q["tradeDay"], "trades": []}
        st, _, b = self.req("POST", "/api/scores", score_body, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        o = json.loads(b)
        self.assertTrue(o["ok"])
        self.assertFalse(o["duplicate"])
        self.assertIsNone(o["score"]["r"])
        self.assertFalse(o["score"]["rankable"])
        # 同日重复提交：保留首次
        st, _, b = self.req("POST", "/api/scores", {**score_body, "net": 999}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        o = json.loads(b)
        self.assertTrue(o["duplicate"])
        self.assertEqual(o["score"]["net"], 0)
        st, _, b = self.req("GET", "/api/leaderboard?scope=day")
        self.assertEqual(st, 200, b)
        board = json.loads(b)
        self.assertEqual(board["scope"], "day")
        mine = [e for e in board["entries"] if e["isMe"]]
        self.assertEqual(mine, [])
        st, _, b = self.req("GET", "/api/leaderboard?scope=total")
        self.assertEqual(st, 200, b)
        self.assertEqual(json.loads(b)["entries"], [])

        # 重复注册 / 无效邀请码
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "ProxyUser@example.com", "password": "password123", "inviteCode": ""},
                            {"Origin": self.origin()})
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(b)["error"], "username_taken")
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser2@example.com", "password": "password123", "inviteCode": "NOPE"},
                            {"Origin": self.origin()})
        self.assertEqual(st, 400)
        self.assertEqual(json.loads(b)["error"], "bad_invite")

        # 带邀请码注册（90 天）
        with db_session(self.auth_svc) as conn:
            conn.execute(
                "INSERT INTO invite_codes(code_norm, code, duration_days, max_uses, used_count, enabled, note, created_at)"
                " VALUES ('PROMO90', 'PROMO-90', 90, NULL, 0, 1, 'test', ?)", (int(time.time()),))
        # 先退出代理端当前登录（只是本地清掉，不影响服务器）
        self.req("POST", "/api/auth/logout", {}, {"Origin": self.origin()})
        st, _, b = self.req("POST", "/api/auth/email/send-code",
                            {"email": "proxyuser2@example.com"}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        code2 = self.mailer.sent[-1][1]
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser2@example.com", "password": "password123", "inviteCode": "promo90",
                             "emailCode": code2},
                            {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        obj2 = json.loads(b)
        exp_days2 = round((obj2["license"]["aexp"] - time.time()) / DAY)
        self.assertIn(exp_days2, (89, 90))

        # 无限续期邀请码
        with db_session(self.auth_svc) as conn:
            conn.execute(
                "INSERT INTO invite_codes(code_norm, code, duration_days, max_uses, used_count, enabled, note, created_at)"
                " VALUES ('PANDAWUNIAN', 'pandawunian', 0, NULL, 0, 1, 'test', ?)", (int(time.time()),))
        self.req("POST", "/api/auth/logout", {}, {"Origin": self.origin()})
        st, _, b = self.req("POST", "/api/auth/email/send-code",
                            {"email": "proxyuser3@example.com"}, {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        code3 = self.mailer.sent[-1][1]
        st, _, b = self.req("POST", "/api/auth/register",
                            {"username": "proxyuser3@example.com", "password": "password123", "inviteCode": "PandaWunian",
                             "emailCode": code3},
                            {"Origin": self.origin()})
        self.assertEqual(st, 200, b)
        obj3 = json.loads(b)
        self.assertEqual(obj3["license"]["aexp"], auth.PERMANENT_EXP)
        self.assertTrue(obj3["user"]["permanent"])
        self.assertGreater(obj3["license"]["exp"], time.time() + 6 * DAY)

    def test_origin_required(self):
        st, _, _ = self.req("POST", "/api/auth/login",
                            {"username": "x", "password": "password123"})
        self.assertEqual(st, 403)
        st, _, _ = self.req("POST", "/api/auth/register",
                            {"username": "x", "password": "password123"},
                            {"Origin": "http://evil.example"})
        self.assertEqual(st, 403)


if __name__ == "__main__":
    unittest.main(verbosity=2)
