#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""TraderTrain 账号中心（ECS 端，纯标准库）：注册 / 登录 / 租约续期 + HTTP(S) 服务。

- 数据库：SQLite（默认 ./data/auth.db）
- 密码：hashlib.scrypt（n=2^14, r=8, p=1，每用户随机盐）
- 租约：Ed25519 签名（复用 tools/license_gate.py 的编码/验签格式，kid=s1）
- 接口：
    POST /api/auth/register  {username(email),password,inviteCode?,fp,nickname?}
    POST /api/auth/login     {username,password,fp}
    POST /api/auth/refresh   {lease,fp}
    POST /api/auth/nickname  {lease,fp,nickname}
    POST /api/auth/avatar    {lease,fp,avatar(dataURL|"")}
    GET  /api/auth/me        Authorization: Bearer <lease>
    GET  /api/cloud/daily-question  Authorization: Bearer <lease>
    POST /api/scores                {lease,fp,score}   # 每日挑战结算成绩（仅当天，同日首次有效）
    GET  /api/leaderboard?scope=day|week|total&day=YYYY-MM-DD  Authorization: Bearer <lease>
    GET  /api/health
- 启用 TLS：--tls-cert / --tls-key
"""
import argparse
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import shutil
import smtplib
import sqlite3
import ssl
import sys
import threading
import time
import urllib.parse
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import formataddr
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    from .daily_score import DailyScoreVerifier, ScoreError
except ImportError:
    from daily_score import DailyScoreVerifier, ScoreError

HERE = os.path.dirname(os.path.abspath(__file__))
LOG = logging.getLogger("tradertrain.auth")
try:
    import license_gate as lg
except ImportError:
    sys.path.insert(0, os.path.join(HERE, "..", "tools"))
    import license_gate as lg

DEFAULT_LEASE_DAYS = 7
DEFAULT_ACCOUNT_DAYS = 30
EMAIL_CODE_TTL = 600
EMAIL_CODE_RESEND = 60
EMAIL_CODE_HOUR_LIMIT = 5
EMAIL_CODE_ATTEMPTS = 5
EMAIL_CODE_DAY_LIMIT = 10
EMAIL_GLOBAL_HOUR_LIMIT = 60
EMAIL_GLOBAL_DAY_LIMIT = 300
EMAIL_CODE_PURPOSE = "register"
# 邀请码 duration_days <= 0 表示“无限续期/永久账号”，账号到期时间写为 9999-12-31 UTC。
# 租约仍是 7 天 TTL，客户端联网自动续期，因此等价于一直可用。
PERMANENT_EXP = 253402300799
LEASE_REFRESH_GRACE_DAYS = 7
DAILY_QUESTION_VERSION = 1
DEFAULT_CALENDAR_FILE = "daily-calendar.json"


# ---------------------------------------------------------------- 北京日期 / 纽约交易时段

BEIJING_TZ = timezone(timedelta(hours=8))


def beijing_day_of(ts):
    """每日题、领取资格与排行榜统一使用北京时间自然日。"""
    return datetime.fromtimestamp(int(ts), BEIJING_TZ).date().isoformat()

def _second_sunday(year, month):
    first_weekday = datetime(year, month, 1).weekday()
    return 1 + (6 - first_weekday) % 7


def _first_sunday(year, month):
    first_weekday = datetime(year, month, 1).weekday()
    return 1 + (6 - first_weekday) % 7


def _et_offset_seconds(ts):
    """按美国夏令时规则返回该时刻的 ET 相对 UTC 偏移（-4h/-5h）。"""
    year = datetime.fromtimestamp(ts, timezone.utc).year
    start = int(datetime(year, 3, _second_sunday(year, 3), 7, tzinfo=timezone.utc).timestamp())
    end = int(datetime(year, 11, _first_sunday(year, 11), 6, tzinfo=timezone.utc).timestamp())
    return -4 * 3600 if start <= ts < end else -5 * 3600


def et_day_of(ts):
    off = _et_offset_seconds(int(ts))
    return datetime.fromtimestamp(int(ts) + off, timezone.utc).strftime("%Y-%m-%d")


def et_utc_ms(day, minutes):
    y, m, d = (int(x) for x in day.split("-"))
    wall = int(datetime(y, m, d, minutes // 60, minutes % 60, tzinfo=timezone.utc).timestamp())
    dst_start = datetime(y, 3, _second_sunday(y, 3)).date()
    dst_end = datetime(y, 11, _first_sunday(y, 11)).date()
    off = -4 * 3600 if dst_start <= datetime(y, m, d).date() < dst_end else -5 * 3600
    return (wall - off) * 1000
LOCK_THRESHOLD = 5
LOCK_SECONDS = 600
# 账号名即邮箱（昵称单独作为显示名）
EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@"
    r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+"
    r"[A-Za-z]{2,63}$")
EMAIL_MAX = 254
PASSWORD_MIN = 8
PASSWORD_MAX = 128
FP_RE = re.compile(r"^[A-Z2-7]{16}$")
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**14, 8, 1
LEASE_KID = "s1"


class AuthError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _b64e(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def _b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def hash_password(password, *, salt=None, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P):
    if salt is None:
        salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=n, r=r, p=p,
                        maxmem=64 * 1024 * 1024, dklen=32)
    return f"scrypt${n}${r}${p}${_b64e(salt)}${_b64e(dk)}"


def verify_password(password, stored):
    try:
        algo, n, r, p, salt_b64, hash_b64 = stored.split("$")
        if algo != "scrypt":
            return False
        dk = hashlib.scrypt(password.encode("utf-8"), salt=_b64d(salt_b64), n=int(n), r=int(r), p=int(p),
                            maxmem=64 * 1024 * 1024, dklen=len(_b64d(hash_b64)))
        return hmac.compare_digest(dk, _b64d(hash_b64))
    except Exception:
        return False


def normalize_username(username):
    return str(username or "").strip()


def normalize_invite(code):
    return re.sub(r"[^A-Z0-9]", "", str(code or "").upper())


def normalize_fp(fp):
    return lg.normalize_fp(fp)


def normalize_nickname(nickname):
    text = re.sub(r"[\x00-\x1f\x7f]", " ", str(nickname or ""))
    text = re.sub(r"\s+", " ", text).strip()
    if not text or len(text) > 24:
        raise AuthError(400, "bad_nickname", "昵称需为 1–24 个字符")
    return text


AVATAR_MAX_BYTES = 64 * 1024
AVATAR_DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$")


def normalize_avatar(value):
    """校验并规范化头像 data URL；空值表示清除头像。"""
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise AuthError(400, "bad_avatar", "头像格式不正确")
    text = value.strip()
    m = AVATAR_DATA_URL_RE.match(text)
    if not m:
        raise AuthError(400, "bad_avatar", "头像需为 png/jpeg/webp 图片")
    mime = "jpeg" if m.group(1) in ("jpeg", "jpg") else m.group(1)
    try:
        raw = base64.b64decode("".join(m.group(2).split()), validate=True)
    except Exception:
        raise AuthError(400, "bad_avatar", "头像图片数据无效")
    if not raw or len(raw) > AVATAR_MAX_BYTES:
        raise AuthError(400, "bad_avatar", "头像图片过大（上限 64KB）")
    if mime == "png" and not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise AuthError(400, "bad_avatar", "头像图片内容与格式不符")
    if mime == "jpeg" and not raw.startswith(b"\xff\xd8\xff"):
        raise AuthError(400, "bad_avatar", "头像图片内容与格式不符")
    if mime == "webp" and not (raw[:4] == b"RIFF" and raw[8:12] == b"WEBP"):
        raise AuthError(400, "bad_avatar", "头像图片内容与格式不符")
    return f"data:image/{mime};base64," + base64.b64encode(raw).decode("ascii")


def parse_exp_date(text):
    try:
        d = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    except ValueError:
        raise AuthError(400, "bad_request", "到期日需为 YYYY-MM-DD")
    return int(d.timestamp())


def _fmt_ts(ts):
    return datetime.fromtimestamp(int(ts), timezone.utc).isoformat() if ts else None


def load_server_key(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    seed_hex = data.get("seed")
    if not isinstance(seed_hex, str) or len(bytes.fromhex(seed_hex)) != 32:
        raise ValueError("服务端签名私钥格式不对")
    pub = lg._b64u_enc(lg.ed25519_public_key(bytes.fromhex(seed_hex)))
    if pub != data.get("public"):
        raise ValueError("服务端签名私钥与公钥不匹配")
    return {"alg": "ed25519", "kid": data.get("kid") or LEASE_KID,
            "seed": seed_hex, "public": data.get("public")}


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    sid TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_norm TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_login INTEGER,
    invite_code TEXT,
    nickname TEXT,
    avatar TEXT,
    email_verified INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS devices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    fp TEXT NOT NULL,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    login_count INTEGER NOT NULL DEFAULT 1,
    UNIQUE(user_id, fp)
);
CREATE TABLE IF NOT EXISTS invite_codes (
    code_norm TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    duration_days INTEGER NOT NULL,
    max_uses INTEGER,
    used_count INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    enabled INTEGER NOT NULL DEFAULT 1,
    note TEXT,
    created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS leases (
    jti TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    fp TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    exp INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_leases_user ON leases(user_id);

CREATE TABLE IF NOT EXISTS daily_questions (
    issue_day TEXT PRIMARY KEY,
    question_version INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    profile_id TEXT NOT NULL,
    trade_day TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    year TEXT NOT NULL,
    data_sha TEXT NOT NULL,
    snapshot_id TEXT NOT NULL,
    open_min INTEGER NOT NULL,
    close_min INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    issue_day TEXT NOT NULL,
    question_version INTEGER NOT NULL,
    symbol TEXT NOT NULL,
    trade_day TEXT NOT NULL,
    net REAL NOT NULL,
    risk_sum REAL NOT NULL,
    r REAL,
    count INTEGER NOT NULL,
    rankable INTEGER NOT NULL,
    at INTEGER NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, issue_day, question_version)
);
CREATE INDEX IF NOT EXISTS idx_scores_day ON scores(issue_day, question_version, rankable, r);
CREATE INDEX IF NOT EXISTS idx_scores_user ON scores(user_id);

CREATE TABLE IF NOT EXISTS email_codes (
    email_norm TEXT NOT NULL,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_sent_at INTEGER NOT NULL,
    send_count INTEGER NOT NULL DEFAULT 1,
    window_start INTEGER NOT NULL,
    day_count INTEGER NOT NULL DEFAULT 1,
    day_start INTEGER NOT NULL,
    PRIMARY KEY(email_norm, purpose)
);

CREATE TABLE IF NOT EXISTS email_send_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_send_log_at ON email_send_log(at);

CREATE TABLE IF NOT EXISTS daily_attempts (
    user_id TEXT NOT NULL,
    issue_day TEXT NOT NULL,
    question_version INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    attempt_id TEXT,
    PRIMARY KEY(user_id, issue_day, question_version)
);
CREATE INDEX IF NOT EXISTS idx_daily_attempts_day ON daily_attempts(issue_day);
"""


def ensure_schema(conn):
    """建表 + 兼容旧库迁移（重复调用安全）。"""
    conn.executescript(SCHEMA)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "nickname" not in cols:
        conn.execute("ALTER TABLE users ADD COLUMN nickname TEXT")
    if "avatar" not in cols:
        conn.execute("ALTER TABLE users ADD COLUMN avatar TEXT")
    if "email_verified" not in cols:
        conn.execute("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0")
        # 老账号视为已验证，避免升级后无法登录/被要求补验证
        conn.execute("UPDATE users SET email_verified=1")
    ec_cols = {r[1] for r in conn.execute("PRAGMA table_info(email_codes)").fetchall()}
    if ec_cols:
        if "day_count" not in ec_cols:
            conn.execute("ALTER TABLE email_codes ADD COLUMN day_count INTEGER NOT NULL DEFAULT 1")
        if "day_start" not in ec_cols:
            conn.execute("ALTER TABLE email_codes ADD COLUMN day_start INTEGER NOT NULL DEFAULT 0")
    if "attempt_id" not in {row[1] for row in conn.execute("PRAGMA table_info(daily_attempts)")}:
        conn.execute("ALTER TABLE daily_attempts ADD COLUMN attempt_id TEXT")
    if "verified" not in {row[1] for row in conn.execute("PRAGMA table_info(scores)")}:
        conn.execute("ALTER TABLE scores ADD COLUMN verified INTEGER NOT NULL DEFAULT 0")
    conn.commit()


# ---------------------------------------------------------------- 邮件发送（Gmail / QQ / 通用 SMTP）
SMTP_PRESETS = {
    "gmail": {"host": "smtp.gmail.com", "port": 465, "ssl": True},
    "qq": {"host": "smtp.qq.com", "port": 465, "ssl": True},
}


def hash_email_code(email_norm, code):
    return hashlib.sha256(f"email-code:{email_norm}:{code}".encode("utf-8")).hexdigest()


class SmtpMailer:
    """从 smtp.json 读取配置发注册验证码；支持 Gmail / QQ / 通用 SMTP。"""

    def __init__(self, config_path):
        self.config_path = config_path

    def _config(self):
        try:
            with open(self.config_path, encoding="utf-8") as f:
                cfg = json.load(f)
        except FileNotFoundError:
            raise AuthError(503, "email_unavailable", "邮件服务尚未配置，请联系管理员")
        except Exception:
            raise AuthError(503, "email_unavailable", "邮件服务配置无效，请联系管理员")
        if not isinstance(cfg, dict):
            raise AuthError(503, "email_unavailable", "邮件服务配置无效，请联系管理员")
        provider = str(cfg.get("provider") or "smtp").strip().lower()
        preset = SMTP_PRESETS.get(provider, {})
        host = str(cfg.get("host") or preset.get("host") or "").strip()
        port = int(cfg.get("port") or preset.get("port") or 465)
        use_ssl = bool(cfg.get("ssl", preset.get("ssl", True)))
        username = str(cfg.get("username") or "").strip()
        password = str(cfg.get("password") or "")
        sender = str(cfg.get("from") or username).strip()
        name = str(cfg.get("fromName") or "TraderTrain").strip()
        if not host or not username or not password or "@" not in sender:
            raise AuthError(503, "email_unavailable", "邮件服务配置不完整，请联系管理员")
        return {"host": host, "port": port, "ssl": use_ssl, "username": username,
                "password": password, "sender": sender, "name": name}

    def send_code(self, email, code):
        cfg = self._config()
        msg = EmailMessage()
        msg["Subject"] = "TraderTrain 注册验证码"
        msg["From"] = formataddr((cfg["name"], cfg["sender"]))
        msg["To"] = email
        msg.set_content(
            "你好，\n\n"
            f"你的 TraderTrain 注册验证码是：{code}\n"
            f"验证码 {EMAIL_CODE_TTL // 60} 分钟内有效，请勿转发给他人。\n\n"
            "如果这不是你本人的操作，请忽略此邮件。\n"
        )
        try:
            context = ssl.create_default_context()
            if cfg["ssl"]:
                smtp = smtplib.SMTP_SSL(cfg["host"], cfg["port"], timeout=15, context=context)
            else:
                smtp = smtplib.SMTP(cfg["host"], cfg["port"], timeout=15)
            try:
                if not cfg["ssl"]:
                    smtp.starttls(context=context)
                smtp.login(cfg["username"], cfg["password"])
                smtp.send_message(msg)
            finally:
                try:
                    smtp.quit()
                except Exception:
                    pass
        except AuthError:
            raise
        except Exception:
            if os.environ.get("TT_AUTH_LOG"):
                sys.stderr.write("[auth] smtp send failed\n")
            raise AuthError(502, "email_send_failed", "验证码邮件发送失败，请稍后重试")


class AuthService:
    def __init__(self, db_path, key_path_or_dict, lease_days=DEFAULT_LEASE_DAYS,
                 account_days=DEFAULT_ACCOUNT_DAYS, now_fn=None, calendar_path=None, rng=None,
                 require_email_code=True, mailer=None, smtp_config_path=None, update_dir=None, daily_data_dir=None):
        self.db_path = os.path.abspath(db_path)
        self.require_email_code = bool(require_email_code)
        self.smtp_config_path = smtp_config_path or os.environ.get("TT_SMTP_CONFIG") or os.path.join(
            os.path.dirname(self.db_path), "smtp.json")
        self.mailer = mailer or SmtpMailer(self.smtp_config_path)
        self.update_dir = os.path.abspath(update_dir or os.path.join(os.path.dirname(self.db_path), "update"))
        self.calendar_path = calendar_path or os.path.join(HERE, DEFAULT_CALENDAR_FILE)
        self.score_verifier = DailyScoreVerifier(daily_data_dir or os.path.join(HERE, "..", "data", "bin"))
        self.rng = rng or secrets.SystemRandom()
        self._calendar = None
        if isinstance(key_path_or_dict, dict):
            self.key = key_path_or_dict
        else:
            self.key = load_server_key(key_path_or_dict)
        self.lease_days = lease_days
        self.account_days = account_days
        self.now = now_fn or (lambda: int(time.time()))
        os.makedirs(os.path.dirname(self.db_path), exist_ok=True)
        self.init_db()

    def connect(self):
        conn = sqlite3.connect(self.db_path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def check_health(self):
        # 只读、短超时，数据库消失时不允许健康检查创建新的空库。
        uri = Path(self.db_path).resolve().as_uri() + "?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=1)
        try:
            conn.execute("SELECT 1 FROM users LIMIT 1").fetchone()
        finally:
            conn.close()

    def init_db(self):
        conn = self.connect()
        try:
            ensure_schema(conn)
        finally:
            conn.close()

    # ---------------------------------------------------------------- 内部工具
    def _sign_lease(self, conn, sid, username, fp, account_exp, now, nickname=None, avatar=None):
        lease_exp = min(int(account_exp), now + self.lease_days * 86400)
        jti = secrets.token_hex(8)
        payload = {
            "v": 1, "kid": self.key.get("kid") or LEASE_KID,
            "sid": sid, "name": username, "fp": fp,
            "iat": now, "exp": lease_exp, "aexp": int(account_exp), "jti": jti,
        }
        if nickname:
            payload["nick"] = nickname
        if avatar:
            payload["avatar"] = avatar
        code = lg.encode_license(payload, self.key["seed"])
        conn.execute("INSERT INTO leases(jti, user_id, fp, issued_at, exp) VALUES (?,?,?,?,?)",
                     (jti, sid, fp, now, lease_exp))
        return code, payload

    def _touch_device(self, conn, sid, fp, now):
        row = conn.execute("SELECT id FROM devices WHERE user_id=? AND fp=?", (sid, fp)).fetchone()
        if row:
            conn.execute("UPDATE devices SET last_seen=?, login_count=login_count+1 WHERE id=?",
                         (now, row["id"]))
        else:
            conn.execute("INSERT INTO devices(user_id, fp, first_seen, last_seen, login_count) VALUES (?,?,?,?,1)",
                         (sid, fp, now, now))

    def _validate_fp(self, fp):
        fp = normalize_fp(fp)
        if not FP_RE.match(fp):
            raise AuthError(400, "bad_fp", "申请码格式不对")
        return fp

    def _validate_username(self, username):
        username = normalize_username(username)
        if len(username) > EMAIL_MAX or not EMAIL_RE.match(username):
            raise AuthError(400, "bad_username", "请输入有效的邮箱地址")
        return username

    def _validate_password(self, password, username=""):
        if not isinstance(password, str):
            raise AuthError(400, "bad_password", "密码格式不对")
        if len(password) < PASSWORD_MIN or len(password.encode("utf-8")) > PASSWORD_MAX:
            raise AuthError(400, "bad_password", f"密码需为 {PASSWORD_MIN}–{PASSWORD_MAX} 个字符")
        if username and password.lower() == username.lower():
            raise AuthError(400, "bad_password", "密码不能与用户名相同")
        return password

    def _new_sid(self, conn):
        for _ in range(20):
            sid = "u-" + secrets.token_hex(4)
            if not conn.execute("SELECT 1 FROM users WHERE sid=?", (sid,)).fetchone():
                return sid
        raise AuthError(500, "sid_failed", "用户编号生成失败")

    def _user_public(self, row):
        return {
            "sid": row["sid"], "username": row["username"], "nickname": row["nickname"] or "",
            "avatar": row["avatar"] or "", "status": row["status"], "expiresAt": row["expires_at"],
            "emailVerified": bool(row["email_verified"]),
        }

    # ---------------------------------------------------------------- 邮箱验证码
    def send_registration_code(self, username):
        now = int(self.now())
        email = self._validate_username(username)
        email_norm = email.casefold()
        conn = self.connect()
        code = None
        try:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM users WHERE username_norm=?", (email_norm,)).fetchone():
                raise AuthError(409, "username_taken", "该邮箱已注册，请直接登录")
            # 全局发送量限制（防刷邮件 / 保护 SMTP 配额；按小时与 24 小时滚动）
            conn.execute("DELETE FROM email_send_log WHERE at<=?", (now - 86400,))
            hour_count = conn.execute("SELECT COUNT(*) FROM email_send_log WHERE at>?", (now - 3600,)).fetchone()[0]
            if hour_count >= EMAIL_GLOBAL_HOUR_LIMIT:
                raise AuthError(429, "email_global_limit", "邮件发送量已达上限，请稍后再试")
            day_count_all = conn.execute("SELECT COUNT(*) FROM email_send_log WHERE at>?", (now - 86400,)).fetchone()[0]
            if day_count_all >= EMAIL_GLOBAL_DAY_LIMIT:
                raise AuthError(429, "email_global_limit", "今日邮件发送量已达上限，请明天再试")
            row = conn.execute(
                "SELECT * FROM email_codes WHERE email_norm=? AND purpose=?",
                (email_norm, EMAIL_CODE_PURPOSE)).fetchone()
            if row:
                wait = EMAIL_CODE_RESEND - (now - int(row["last_sent_at"]))
                if wait > 0:
                    raise AuthError(429, "email_code_cooldown", f"发送过于频繁，请 {wait} 秒后重试")
                in_day = now - int(row["day_start"]) < 86400
                if in_day and int(row["day_count"]) >= EMAIL_CODE_DAY_LIMIT:
                    raise AuthError(429, "email_day_limit", "该邮箱今日验证码发送次数过多，请明天再试")
                day_count = int(row["day_count"]) + 1 if in_day else 1
                day_start = int(row["day_start"]) if in_day else now
                in_window = now - int(row["window_start"]) < 3600
                if in_window and int(row["send_count"]) >= EMAIL_CODE_HOUR_LIMIT:
                    raise AuthError(429, "email_code_limit", "该邮箱验证码发送次数过多，请稍后再试")
                send_count = int(row["send_count"]) + 1 if in_window else 1
                window_start = int(row["window_start"]) if in_window else now
            else:
                send_count, window_start = 1, now
                day_count, day_start = 1, now
            code = f"{secrets.randbelow(1000000):06d}"
            conn.execute(
                "INSERT INTO email_codes(email_norm, purpose, code_hash, expires_at, attempts, created_at,"
                " last_sent_at, send_count, window_start, day_count, day_start)"
                " VALUES (?,?,?,?,0,?,?,?,?,?,?)"
                " ON CONFLICT(email_norm, purpose) DO UPDATE SET code_hash=excluded.code_hash,"
                " expires_at=excluded.expires_at, attempts=0, created_at=excluded.created_at,"
                " last_sent_at=excluded.last_sent_at, send_count=excluded.send_count,"
                " window_start=excluded.window_start, day_count=excluded.day_count, day_start=excluded.day_start",
                (email_norm, EMAIL_CODE_PURPOSE, hash_email_code(email_norm, code),
                 now + EMAIL_CODE_TTL, now, now, send_count, window_start, day_count, day_start))
            conn.execute("INSERT INTO email_send_log(at) VALUES (?)", (now,))
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        try:
            self.mailer.send_code(email, code)
        except Exception:
            conn = self.connect()
            try:
                conn.execute("DELETE FROM email_codes WHERE email_norm=? AND purpose=? AND code_hash=?",
                             (email_norm, EMAIL_CODE_PURPOSE, hash_email_code(email_norm, code)))
                conn.commit()
            finally:
                conn.close()
            raise
        return {"ok": True, "expiresIn": EMAIL_CODE_TTL, "cooldown": EMAIL_CODE_RESEND}

    def _verify_email_code(self, conn, email_norm, code, now):
        row = conn.execute(
            "SELECT * FROM email_codes WHERE email_norm=? AND purpose=?",
            (email_norm, EMAIL_CODE_PURPOSE)).fetchone()
        if not row:
            raise AuthError(400, "bad_email_code", "请先获取邮箱验证码")
        if int(row["expires_at"]) < now:
            conn.execute("DELETE FROM email_codes WHERE email_norm=? AND purpose=?",
                         (email_norm, EMAIL_CODE_PURPOSE))
            conn.commit()
            raise AuthError(400, "email_code_expired", "验证码已过期，请重新获取")
        if int(row["attempts"]) >= EMAIL_CODE_ATTEMPTS:
            raise AuthError(400, "email_code_locked", "验证码错误次数过多，请重新获取")
        if not hmac.compare_digest(str(row["code_hash"]), hash_email_code(email_norm, code)):
            conn.execute(
                "UPDATE email_codes SET attempts=attempts+1 WHERE email_norm=? AND purpose=?",
                (email_norm, EMAIL_CODE_PURPOSE))
            conn.commit()
            raise AuthError(400, "bad_email_code", "验证码不正确")
        conn.execute("DELETE FROM email_codes WHERE email_norm=? AND purpose=?",
                     (email_norm, EMAIL_CODE_PURPOSE))

    # ---------------------------------------------------------------- 注册
    def register(self, username, password, invite_code, fp, nickname=None, email_code=None):
        now = int(self.now())
        username = self._validate_username(username)
        self._validate_password(password, username)
        fp = self._validate_fp(fp)
        nick = normalize_nickname(nickname) if nickname not in (None, "") else None
        username_norm = username.casefold()
        invite_norm = normalize_invite(invite_code)
        if str(invite_code or "").strip() and not invite_norm:
            raise AuthError(400, "bad_invite", "邀请码无效")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM users WHERE username_norm=?", (username_norm,)).fetchone():
                raise AuthError(409, "username_taken", "用户名已被占用")
            invite_row = None
            if invite_norm:
                invite_row = conn.execute("SELECT * FROM invite_codes WHERE code_norm=?", (invite_norm,)).fetchone()
                if not invite_row:
                    raise AuthError(400, "bad_invite", "邀请码无效")
                if not invite_row["enabled"]:
                    raise AuthError(400, "bad_invite", "邀请码已停用")
                if invite_row["expires_at"] and invite_row["expires_at"] <= now:
                    raise AuthError(400, "bad_invite", "邀请码已过期")
                if invite_row["max_uses"] is not None and invite_row["used_count"] >= invite_row["max_uses"]:
                    raise AuthError(400, "invite_exhausted", "邀请码已用完")
                days = int(invite_row["duration_days"])
            else:
                days = int(self.account_days)
            if days <= 0:
                account_exp = PERMANENT_EXP
            else:
                account_exp = now + days * 86400
            if self.require_email_code:
                if not isinstance(email_code, str) or not re.fullmatch(r"\d{6}", email_code.strip()):
                    raise AuthError(400, "bad_email_code", "请输入 6 位邮箱验证码")
                self._verify_email_code(conn, username_norm, email_code.strip(), now)
            sid = self._new_sid(conn)
            pw_hash = hash_password(password)
            conn.execute(
                "INSERT INTO users(sid, username, username_norm, password_hash, status, expires_at, created_at,"
                " invite_code, nickname, email_verified) VALUES (?,?,?,?, 'active', ?,?,?,?,?)",
                (sid, username, username_norm, pw_hash, account_exp, now, invite_row["code"] if invite_row else None, nick,
                 1 if self.require_email_code else 0))
            if invite_row:
                cur = conn.execute(
                    "UPDATE invite_codes SET used_count=used_count+1 WHERE code_norm=? AND enabled=1"
                    " AND (max_uses IS NULL OR used_count < max_uses)",
                    (invite_norm,))
                if cur.rowcount != 1:
                    raise AuthError(400, "invite_exhausted", "邀请码已用完")
            self._touch_device(conn, sid, fp, now)
            lease_code, payload = self._sign_lease(conn, sid, username, fp, account_exp, now, nickname=nick)
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except sqlite3.IntegrityError:
            conn.rollback()
            raise AuthError(409, "username_taken", "用户名已被占用")
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {
            "ok": True, "lease": lease_code,
            "user": {"sid": sid, "username": username, "nickname": nick or "", "avatar": "",
                     "emailVerified": bool(self.require_email_code),
                     "expiresAt": account_exp,
                     "leaseExpiresAt": payload["exp"],
                     "inviteDays": (max(days, 0) if invite_row else None)},
        }

    # ---------------------------------------------------------------- 登录
    def login(self, username, password, fp):
        now = int(self.now())
        username = normalize_username(username)
        username_norm = username.casefold()
        fp = self._validate_fp(fp)
        if not isinstance(password, str) or not password:
            raise AuthError(400, "bad_password", "请输入密码")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM users WHERE username_norm=?", (username_norm,)).fetchone()
            if not row:
                raise AuthError(401, "bad_credentials", "用户名或密码错误")
            if row["locked_until"] and row["locked_until"] > now:
                raise AuthError(429, "locked", "登录失败次数过多，请稍后再试")
            if not verify_password(password, row["password_hash"]):
                attempts = int(row["failed_attempts"] or 0) + 1
                locked_until = now + LOCK_SECONDS if attempts >= LOCK_THRESHOLD else 0
                if locked_until:
                    attempts = 0
                conn.execute("UPDATE users SET failed_attempts=?, locked_until=? WHERE sid=?",
                             (attempts, locked_until, row["sid"]))
                conn.commit()
                if locked_until:
                    raise AuthError(429, "locked", "登录失败次数过多，请 10 分钟后再试")
                raise AuthError(401, "bad_credentials", "用户名或密码错误")
            if row["status"] != "active":
                raise AuthError(403, "account_disabled", "账号已被停用")
            if row["expires_at"] <= now:
                raise AuthError(403, "account_expired", "账号已过期")
            conn.execute("UPDATE users SET failed_attempts=0, locked_until=0, last_login=? WHERE sid=?",
                         (now, row["sid"]))
            self._touch_device(conn, row["sid"], fp, now)
            lease_code, payload = self._sign_lease(conn, row["sid"], row["username"], fp, row["expires_at"], now,
                                                   nickname=row["nickname"], avatar=row["avatar"])
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {
            "ok": True, "lease": lease_code,
            "user": {"sid": row["sid"], "username": row["username"], "nickname": row["nickname"] or "",
                     "avatar": row["avatar"] or "", "emailVerified": bool(row["email_verified"]),
                     "expiresAt": row["expires_at"],
                     "leaseExpiresAt": payload["exp"]},
        }

    # ---------------------------------------------------------------- 续期
    def refresh(self, lease, fp):
        now = int(self.now())
        fp = self._validate_fp(fp)
        if not isinstance(lease, str) or not lease.strip():
            raise AuthError(400, "bad_request", "缺少租约")
        public_keys = {self.key.get("kid") or LEASE_KID: self.key["public"]}
        res = lg.verify_code(lease.strip(), expect_fp=fp, now=now, public_keys=public_keys, check_exp=False)
        if not res["ok"]:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        payload = res["payload"]
        jti = payload.get("jti")
        if not isinstance(jti, str) or not jti:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            lease_row = conn.execute("SELECT * FROM leases WHERE jti=?", (jti,)).fetchone()
            if not lease_row or lease_row["revoked"]:
                raise AuthError(401, "lease_revoked", "租约已失效，请重新登录")
            if lease_row["user_id"] != payload.get("sid") or lease_row["fp"] != fp:
                raise AuthError(401, "bad_lease", "租约无效，请重新登录")
            if int(payload.get("exp") or 0) + LEASE_REFRESH_GRACE_DAYS * 86400 <= now:
                raise AuthError(401, "lease_expired", "租约已过期，请重新登录")
            row = conn.execute("SELECT * FROM users WHERE sid=?", (payload.get("sid"),)).fetchone()
            if not row:
                raise AuthError(401, "bad_lease", "账号不存在")
            if row["status"] != "active":
                raise AuthError(403, "account_disabled", "账号已被停用")
            if row["expires_at"] <= now:
                raise AuthError(403, "account_expired", "账号已过期")
            conn.execute("UPDATE users SET last_login=? WHERE sid=?", (now, row["sid"]))
            self._touch_device(conn, row["sid"], fp, now)
            lease_code, new_payload = self._sign_lease(conn, row["sid"], row["username"], fp, row["expires_at"], now,
                                                      nickname=row["nickname"], avatar=row["avatar"])
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {
            "ok": True, "lease": lease_code,
            "user": {"sid": row["sid"], "username": row["username"], "nickname": row["nickname"] or "",
                     "avatar": row["avatar"] or "", "emailVerified": bool(row["email_verified"]),
                     "expiresAt": row["expires_at"],
                     "leaseExpiresAt": new_payload["exp"]},
        }

    # ---------------------------------------------------------------- 昵称
    def set_nickname(self, lease, fp, nickname):
        now = int(self.now())
        fp = self._validate_fp(fp)
        nickname = normalize_nickname(nickname)
        if not isinstance(lease, str) or not lease.strip():
            raise AuthError(400, "bad_request", "缺少租约")
        public_keys = {self.key.get("kid") or LEASE_KID: self.key["public"]}
        res = lg.verify_code(lease.strip(), expect_fp=fp, now=now, public_keys=public_keys, check_exp=False)
        if not res["ok"]:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        payload = res["payload"]
        jti = payload.get("jti")
        if not isinstance(jti, str) or not jti:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            lease_row = conn.execute("SELECT * FROM leases WHERE jti=?", (jti,)).fetchone()
            if not lease_row or lease_row["revoked"]:
                raise AuthError(401, "lease_revoked", "租约已失效，请重新登录")
            if lease_row["user_id"] != payload.get("sid") or lease_row["fp"] != fp:
                raise AuthError(401, "bad_lease", "租约无效，请重新登录")
            if int(payload.get("exp") or 0) + LEASE_REFRESH_GRACE_DAYS * 86400 <= now:
                raise AuthError(401, "lease_expired", "租约已过期，请重新登录")
            row = conn.execute("SELECT * FROM users WHERE sid=?", (payload.get("sid"),)).fetchone()
            if not row:
                raise AuthError(401, "bad_lease", "账号不存在")
            if row["status"] != "active":
                raise AuthError(403, "account_disabled", "账号已被停用")
            if row["expires_at"] <= now:
                raise AuthError(403, "account_expired", "账号已过期")
            conn.execute("UPDATE users SET nickname=? WHERE sid=?", (nickname, row["sid"]))
            lease_code, new_payload = self._sign_lease(conn, row["sid"], row["username"], fp,
                                                      row["expires_at"], now, nickname=nickname,
                                                      avatar=row["avatar"])
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {
            "ok": True, "lease": lease_code,
            "user": {"sid": row["sid"], "username": row["username"], "nickname": nickname,
                     "avatar": row["avatar"] or "", "expiresAt": row["expires_at"],
                     "leaseExpiresAt": new_payload["exp"]},
        }


    # ---------------------------------------------------------------- 头像
    def set_avatar(self, lease, fp, avatar):
        now = int(self.now())
        fp = self._validate_fp(fp)
        avatar = normalize_avatar(avatar)
        if not isinstance(lease, str) or not lease.strip():
            raise AuthError(400, "bad_request", "缺少租约")
        public_keys = {self.key.get("kid") or LEASE_KID: self.key["public"]}
        res = lg.verify_code(lease.strip(), expect_fp=fp, now=now, public_keys=public_keys, check_exp=False)
        if not res["ok"]:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        payload = res["payload"]
        jti = payload.get("jti")
        if not isinstance(jti, str) or not jti:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            lease_row = conn.execute("SELECT * FROM leases WHERE jti=?", (jti,)).fetchone()
            if not lease_row or lease_row["revoked"]:
                raise AuthError(401, "lease_revoked", "租约已失效，请重新登录")
            if lease_row["user_id"] != payload.get("sid") or lease_row["fp"] != fp:
                raise AuthError(401, "bad_lease", "租约无效，请重新登录")
            if int(payload.get("exp") or 0) + LEASE_REFRESH_GRACE_DAYS * 86400 <= now:
                raise AuthError(401, "lease_expired", "租约已过期，请重新登录")
            row = conn.execute("SELECT * FROM users WHERE sid=?", (payload.get("sid"),)).fetchone()
            if not row:
                raise AuthError(401, "bad_lease", "账号不存在")
            if row["status"] != "active":
                raise AuthError(403, "account_disabled", "账号已被停用")
            if row["expires_at"] <= now:
                raise AuthError(403, "account_expired", "账号已过期")
            conn.execute("UPDATE users SET avatar=? WHERE sid=?", (avatar, row["sid"]))
            lease_code, new_payload = self._sign_lease(conn, row["sid"], row["username"], fp,
                                                      row["expires_at"], now, nickname=row["nickname"],
                                                      avatar=avatar)
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {
            "ok": True, "lease": lease_code,
            "user": {"sid": row["sid"], "username": row["username"], "nickname": row["nickname"] or "",
                     "avatar": avatar, "expiresAt": row["expires_at"], "leaseExpiresAt": new_payload["exp"]},
        }

    # ---------------------------------------------------------------- 查询
    # ---------------------------------------------------------------- 每日挑战成绩 / 排行榜
    def _check_lease_for_write(self, lease, fp, now):
        fp = self._validate_fp(fp)
        if not isinstance(lease, str) or not lease.strip():
            raise AuthError(400, "bad_request", "缺少租约")
        public_keys = {self.key.get("kid") or LEASE_KID: self.key["public"]}
        res = lg.verify_code(lease.strip(), expect_fp=fp, now=now, public_keys=public_keys, check_exp=False)
        if not res["ok"]:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        payload = res["payload"]
        jti = payload.get("jti")
        if not isinstance(jti, str) or not jti:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        conn = self.connect()
        try:
            lease_row = conn.execute("SELECT * FROM leases WHERE jti=?", (jti,)).fetchone()
            if not lease_row or lease_row["revoked"]:
                raise AuthError(401, "lease_revoked", "租约已失效，请重新登录")
            if lease_row["user_id"] != payload.get("sid") or lease_row["fp"] != fp:
                raise AuthError(401, "bad_lease", "租约无效，请重新登录")
            if int(payload.get("exp") or 0) + LEASE_REFRESH_GRACE_DAYS * 86400 <= now:
                raise AuthError(401, "lease_expired", "租约已过期，请重新登录")
            row = conn.execute("SELECT * FROM users WHERE sid=?", (payload.get("sid"),)).fetchone()
            if not row:
                raise AuthError(401, "bad_lease", "账号不存在")
            if row["status"] != "active":
                raise AuthError(403, "account_disabled", "账号已被停用")
            if row["expires_at"] <= now:
                raise AuthError(403, "account_expired", "账号已过期")
        finally:
            conn.close()
        return row

    @staticmethod
    def _score_public(row):
        return {
            "issueDay": row["issue_day"],
            "questionVersion": int(row["question_version"]),
            "symbol": row["symbol"],
            "tradeDay": row["trade_day"],
            "net": round(float(row["net"]), 2),
            "riskSum": round(float(row["risk_sum"]), 2),
            "r": None if row["r"] is None else round(float(row["r"]), 2),
            "count": int(row["count"]),
            "rankable": bool(row["rankable"]),
            "at": int(row["at"]),
        }

    def submit_score(self, lease, fp, score):
        now = int(self.now())
        if not isinstance(score, dict):
            raise AuthError(400, "bad_score", "成绩格式不正确")
        issue_day = str(score.get("issueDay") or "").strip()
        if issue_day != beijing_day_of(now):
            raise AuthError(409, "issue_day_mismatch", "只能提交当天（北京时间）的每日挑战成绩")
        q = self.get_daily_question(now)["question"]
        try:
            qv = int(score.get("questionVersion") if score.get("questionVersion") is not None
                     else q["questionVersion"])
        except (TypeError, ValueError):
            raise AuthError(400, "bad_score", "题面版本不正确")
        if qv != int(q["questionVersion"]):
            raise AuthError(409, "question_mismatch", "题面版本与今日题目不一致")
        symbol = str(score.get("symbol") or "")
        trade_day = str(score.get("tradeDay") or score.get("day") or "")
        if symbol and symbol != q["symbol"]:
            raise AuthError(409, "question_mismatch", "题面品种与今日题目不一致")
        if trade_day and trade_day != q["tradeDay"]:
            raise AuthError(409, "question_mismatch", "题面交易日与今日题目不一致")

        user_row = self._check_lease_for_write(lease, fp, now)
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            attempt = conn.execute(
                "SELECT attempt_id FROM daily_attempts WHERE user_id=? AND issue_day=? AND question_version=?",
                (user_row["sid"], issue_day, qv)).fetchone()
            attempt_id = score.get("attemptId")
            if not attempt or not isinstance(attempt_id, str) or not attempt["attempt_id"] or attempt["attempt_id"] != attempt_id:
                raise AuthError(409, "attempt_mismatch", "成绩必须对应当前账号已开始的每日挑战")
            existing = conn.execute(
                "SELECT * FROM scores WHERE user_id=? AND issue_day=? AND question_version=? AND verified=1",
                (user_row["sid"], issue_day, qv)).fetchone()
            if existing:
                conn.commit()
                return {"ok": True, "duplicate": True, "score": self._score_public(existing)}
            try:
                net, risk_sum, count, r, rankable = self.score_verifier.verify(q, score.get("trades"))
            except ScoreError as error:
                raise AuthError(error.status, error.code, str(error)) from error
            conn.execute(
                "INSERT INTO scores(user_id, issue_day, question_version, symbol, trade_day, net, risk_sum,"
                " r, count, rankable, at, verified) VALUES (?,?,?,?,?,?,?,?,?,?,?,1)"
                " ON CONFLICT(user_id, issue_day, question_version) DO UPDATE SET symbol=excluded.symbol,"
                " trade_day=excluded.trade_day,net=excluded.net,risk_sum=excluded.risk_sum,r=excluded.r,"
                " count=excluded.count,rankable=excluded.rankable,at=excluded.at,verified=1",
                (user_row["sid"], issue_day, qv, q["symbol"], q["tradeDay"], net, risk_sum,
                 r, count, rankable, now))
            row = conn.execute(
                "SELECT * FROM scores WHERE user_id=? AND issue_day=? AND question_version=?",
                (user_row["sid"], issue_day, qv)).fetchone()
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"ok": True, "duplicate": False, "score": self._score_public(row)}

    @staticmethod
    def _leaderboard_name(user_row):
        nick = (user_row["nickname"] or "").strip()
        # 没有昵称时不暴露登录邮箱，回退到用户编号
        return nick if nick else user_row["sid"]

    @staticmethod
    def _parse_day(text):
        if text is None:
            return None
        try:
            d = date.fromisoformat(str(text))
        except Exception:
            raise AuthError(400, "bad_day", "日期格式需为 YYYY-MM-DD")
        return d

    def get_leaderboard(self, scope="day", day=None, now=None, me_sid=None, limit=100):
        now = int(self.now() if now is None else now)
        scope = str(scope or "day").lower()
        if scope in ("all", "total"):
            scope = "total"
        elif scope not in ("day", "week"):
            raise AuthError(400, "bad_scope", "榜单类型不正确")
        conn = self.connect()
        try:
            if scope == "day":
                issue_day = str(day) if day else beijing_day_of(now)
                self._parse_day(issue_day)
                qrow = conn.execute("SELECT question_version FROM daily_questions WHERE issue_day=?",
                                    (issue_day,)).fetchone()
                qv = int(qrow["question_version"]) if qrow else DAILY_QUESTION_VERSION
                rows = conn.execute(
                    "SELECT s.*, u.sid AS u_sid, u.nickname AS u_nick, u.username AS u_name"
                    " FROM scores s JOIN users u ON u.sid=s.user_id"
                    " WHERE s.issue_day=? AND s.question_version=? AND s.rankable=1 AND s.verified=1"
                    " ORDER BY s.r DESC, s.net DESC, s.at ASC, s.user_id ASC LIMIT ?",
                    (issue_day, qv, limit)).fetchall()
                entries = []
                for idx, row in enumerate(rows, 1):
                    entries.append({
                        "rank": idx,
                        "nickname": self._leaderboard_name({"nickname": row["u_nick"], "sid": row["u_sid"]}),
                        "r": round(float(row["r"]), 2),
                        "net": round(float(row["net"]), 2),
                        "trades": int(row["count"]),
                        "isMe": bool(me_sid and row["user_id"] == me_sid),
                    })
                return {"ok": True, "scope": "day", "issueDay": issue_day,
                        "questionVersion": qv, "entries": entries}
            base_day = self._parse_day(day) if day else date.fromisoformat(beijing_day_of(now))
            week_start = week_end = None
            if scope == "week":
                week_start = (base_day - timedelta(days=base_day.weekday())).isoformat()
                week_end = (base_day + timedelta(days=6 - base_day.weekday())).isoformat()
                rows = conn.execute(
                    "SELECT s.user_id, u.sid AS u_sid, u.nickname AS u_nick, SUM(s.r) AS sum_r,"
                    " COUNT(*) AS games, SUM(s.net) AS sum_net"
                    " FROM scores s JOIN users u ON u.sid=s.user_id"
                    " WHERE s.rankable=1 AND s.verified=1 AND s.issue_day BETWEEN ? AND ?"
                    " GROUP BY s.user_id HAVING COUNT(*) >= 3"
                    " ORDER BY sum_r DESC, games DESC, s.user_id ASC LIMIT ?",
                    (week_start, week_end, limit)).fetchall()
            else:
                rows = conn.execute(
                    "SELECT s.user_id, u.sid AS u_sid, u.nickname AS u_nick, SUM(s.r) AS sum_r,"
                    " COUNT(*) AS games, SUM(s.net) AS sum_net"
                    " FROM scores s JOIN users u ON u.sid=s.user_id"
                    " WHERE s.rankable=1 AND s.verified=1 GROUP BY s.user_id HAVING COUNT(*) >= 3"
                    " ORDER BY sum_r DESC, games DESC, s.user_id ASC LIMIT ?", (limit,)).fetchall()
                week_start = week_end = None
            entries = []
            for idx, row in enumerate(rows, 1):
                entries.append({
                    "rank": idx,
                    "nickname": self._leaderboard_name({"nickname": row["u_nick"], "sid": row["u_sid"]}),
                    "r": round(float(row["sum_r"]), 2),
                    "games": int(row["games"]),
                    "net": round(float(row["sum_net"]), 2),
                    "isMe": bool(me_sid and row["user_id"] == me_sid),
                })
            out = {"ok": True, "scope": scope, "minGames": 3, "entries": entries}
            if scope == "week":
                out["weekStart"] = week_start
                out["weekEnd"] = week_end
            return out
        finally:
            conn.close()

    # ---------------------------------------------------------------- 每日题面
    def _load_calendar(self):
        if self._calendar is not None:
            return self._calendar
        if not os.path.isfile(self.calendar_path):
            raise AuthError(503, "daily_unavailable", "每日挑战题面尚未配置")
        try:
            with open(self.calendar_path, encoding="utf-8") as f:
                cal = json.load(f)
        except Exception:
            raise AuthError(503, "daily_unavailable", "每日挑战题面配置无法读取")
        if not isinstance(cal, dict) or not isinstance(cal.get("symbols"), dict):
            raise AuthError(503, "daily_unavailable", "每日挑战题面配置无效")
        self._calendar = cal
        return cal

    @staticmethod
    def _question_public(row):
        return {
            "issueDay": row["issue_day"],
            "questionVersion": int(row["question_version"]),
            "symbol": row["symbol"],
            "profileId": row["profile_id"],
            "tradeDay": row["trade_day"],
            "day": row["trade_day"],
            "startTs": int(row["start_ts"]),
            "endTs": int(row["end_ts"]),
            "year": row["year"],
            "dataSha": row["data_sha"],
            "snapshotId": row["snapshot_id"],
            "openMin": int(row["open_min"]),
            "closeMin": int(row["close_min"]),
        }

    def get_daily_question(self, now=None):
        """返回（必要时生成并持久化）北京时间当天的全员同题题面。"""
        now = int(self.now() if now is None else now)
        issue_day = beijing_day_of(now)
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM daily_questions WHERE issue_day=?", (issue_day,)).fetchone()
            if row:
                conn.commit()
                return {"ok": True, "question": self._question_public(row), "serverTime": now}
            cal = self._load_calendar()
            choices = []
            for symbol, sinfo in cal["symbols"].items():
                for year, yinfo in (sinfo.get("years") or {}).items():
                    days = yinfo.get("days") or []
                    if days:
                        choices.append((symbol, sinfo, year, yinfo, days))
            total = sum(len(item[4]) for item in choices)
            if total <= 0:
                raise AuthError(503, "daily_unavailable", "每日挑战日历为空")
            pick = self.rng.randrange(total)
            symbol = profile_id = trade_day = year = data_sha = snapshot_id = None
            for sym, sinfo, yr, yinfo, days in choices:
                if pick < len(days):
                    symbol, profile_id = sym, sinfo.get("profileId") or f"{sym}-1m"
                    trade_day, year, data_sha = days[pick], yr, yinfo.get("dataSha")
                    snapshot_id = cal.get("snapshotId")
                    break
                pick -= len(days)
            open_min = int(cal.get("openMin") or 570)
            close_min = int(cal.get("closeMin") or 960)
            start_ts = et_utc_ms(trade_day, open_min)
            end_ts = et_utc_ms(trade_day, close_min)
            conn.execute(
                "INSERT INTO daily_questions(issue_day, question_version, symbol, profile_id, trade_day,"
                " start_ts, end_ts, year, data_sha, snapshot_id, open_min, close_min, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (issue_day, DAILY_QUESTION_VERSION, symbol, profile_id, trade_day, start_ts, end_ts,
                 year, data_sha, snapshot_id, open_min, close_min, now))
            row = conn.execute("SELECT * FROM daily_questions WHERE issue_day=?", (issue_day,)).fetchone()
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"ok": True, "question": self._question_public(row), "serverTime": now}

    # ---------------------------------------------------------------- 每日挑战：每日一次
    def daily_unlocked(self):
        """测试用解锁开关：data 目录存在 DAILY_UNLOCKED 文件时允许重复挑战每日一题。"""
        return os.path.exists(os.path.join(os.path.dirname(self.db_path), "DAILY_UNLOCKED"))

    def get_daily_status(self, sid, now=None):
        now = int(self.now() if now is None else now)
        issue_day = beijing_day_of(now)
        unlocked = self.daily_unlocked()
        conn = self.connect()
        try:
            qrow = conn.execute("SELECT question_version FROM daily_questions WHERE issue_day=?",
                                (issue_day,)).fetchone()
            qv = int(qrow["question_version"]) if qrow else DAILY_QUESTION_VERSION
            row = conn.execute(
                "SELECT * FROM daily_attempts WHERE user_id=? AND issue_day=? AND question_version=?",
                (sid, issue_day, qv)).fetchone()
            completed = conn.execute(
                "SELECT 1 FROM scores WHERE user_id=? AND issue_day=? AND question_version=? AND verified=1",
                (sid, issue_day, qv)).fetchone()
            return {
                "ok": True, "issueDay": issue_day, "questionVersion": qv,
                "attempted": False if unlocked else bool(row and row["attempt_id"]),
                "completed": False if unlocked else bool(completed),
                "unlocked": unlocked,
                "startedAt": int(row["started_at"]) if row and row["attempt_id"] and not unlocked else None,
            }
        finally:
            conn.close()

    def claim_daily_attempt(self, sid, now=None, *, attempt_id=None, expected_day=None, expected_version=None):
        now = int(self.now() if now is None else now)
        issue_day = beijing_day_of(now)
        q = self.get_daily_question(now)["question"]
        qv = int(q.get("questionVersion") or DAILY_QUESTION_VERSION)
        if expected_day is not None and (expected_day != issue_day or expected_version != qv):
            raise AuthError(409, "question_mismatch", "每日挑战题面已变更，请重新打开题目")
        if attempt_id is None:
            attempt_id = secrets.token_hex(16)
        if not isinstance(attempt_id, str) or not re.fullmatch(r"[a-zA-Z0-9-]{24,64}", attempt_id):
            raise AuthError(400, "bad_attempt", "每日挑战标识无效")
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            unlocked = self.daily_unlocked()
            existing = conn.execute(
                "SELECT * FROM daily_attempts WHERE user_id=? AND issue_day=? AND question_version=?",
                (sid, issue_day, qv)).fetchone()
            if existing and existing["attempt_id"] and not unlocked:
                conn.commit()
                if existing["attempt_id"] == attempt_id:
                    return {"ok": True, "issueDay": issue_day, "questionVersion": qv,
                            "attempted": True, "startedAt": existing["started_at"]}
                raise AuthError(409, "daily_already_played", "今日挑战已挑战过，明天再来")
            conn.execute(
                "INSERT OR REPLACE INTO daily_attempts(user_id, issue_day, question_version, started_at, attempt_id) VALUES (?,?,?,?,?)",
                (sid, issue_day, qv, now, attempt_id))
            conn.commit()
        except AuthError:
            conn.rollback()
            raise
        except sqlite3.IntegrityError:
            conn.rollback()
            raise AuthError(409, "daily_already_played", "今日挑战已挑战过，明天再来")
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        return {"ok": True, "issueDay": issue_day, "questionVersion": qv, "attempted": True, "startedAt": now}

    # ---------------------------------------------------------------- 在线升级清单 / 更新包
    def get_update_manifest(self, kind=None, arch=None):
        filename = "manifest.json"
        if kind or arch:
            kind = (kind or "portable").strip().lower()
            arch = (arch or "x64").strip().lower()
            if kind not in ("portable", "setup") or arch not in ("x64", "arm64"):
                raise AuthError(400, "bad_update_request", "更新清单类型或架构不合法")
            filename = f"manifest-{kind}-{arch}.json"
            if kind == "portable" and arch == "x64" and not os.path.isfile(os.path.join(self.update_dir, filename)):
                # 兼容尚未拆分清单的旧发布目录。
                filename = "manifest.json"
        path = os.path.join(self.update_dir, filename)
        try:
            with open(path, encoding="utf-8") as f:
                manifest = json.load(f)
        except FileNotFoundError:
            raise AuthError(404, "update_unavailable", "暂时没有可用更新")
        except Exception:
            raise AuthError(500, "update_unavailable", "更新清单无效")
        if not isinstance(manifest, dict):
            raise AuthError(500, "update_unavailable", "更新清单无效")
        return {"ok": True, "manifest": manifest}

    def update_file_path(self, filename):
        if not isinstance(filename, str) or not re.match(r"^[A-Za-z0-9._-]+\.exe$", filename):
            raise AuthError(404, "not_found", "更新包不存在")
        path = os.path.abspath(os.path.join(self.update_dir, filename))
        if os.path.dirname(path) != self.update_dir or not os.path.isfile(path):
            raise AuthError(404, "not_found", "更新包不存在")
        return path

    def me(self, lease, fp=None, require_fp=False):
        now = int(self.now())
        if not isinstance(lease, str) or not lease.strip():
            raise AuthError(401, "bad_lease", "缺少租约")
        public_keys = {self.key.get("kid") or LEASE_KID: self.key["public"]}
        res = lg.verify_code(lease.strip(), now=now, public_keys=public_keys, check_exp=False)
        if not res["ok"]:
            raise AuthError(401, "bad_lease", "租约无效，请重新登录")
        payload = res["payload"]
        if fp is not None and str(fp).strip():
            if normalize_fp(fp) != normalize_fp(payload.get("fp")):
                raise AuthError(401, "bad_lease", "设备指纹不匹配，请重新登录")
        elif require_fp:
            raise AuthError(401, "bad_lease", "缺少设备指纹")
        conn = self.connect()
        try:
            row = conn.execute("SELECT * FROM users WHERE sid=?", (payload.get("sid"),)).fetchone()
            if not row:
                raise AuthError(401, "bad_lease", "账号不存在")
            lease_row = conn.execute("SELECT * FROM leases WHERE jti=?", (payload.get("jti"),)).fetchone()
            return {
                "ok": True,
                "user": self._user_public(row),
                "leaseExpiresAt": payload.get("exp"),
                "leaseValid": int(payload.get("exp") or 0) > now,
                "leaseRevoked": bool(lease_row and lease_row["revoked"]),
                "accountActive": int(row["expires_at"]) > now,
            }
        finally:
            conn.close()


# ---------------------------------------------------------------- HTTP 层

class RateLimiter:
    def __init__(self, limit=60, window=60.0, max_keys=20000):
        self.limit = limit
        self.window = window
        self.max_keys = max(1, int(max_keys))
        self._hits = OrderedDict()
        self._last_sweep = 0.0
        self._lock = threading.Lock()

    def allow(self, key, now=None):
        now = time.time() if now is None else now
        with self._lock:
            if now - self._last_sweep >= self.window:
                stale = [k for k, times in self._hits.items()
                         if not any(now - t < self.window for t in times)]
                for k in stale:
                    del self._hits[k]
                self._last_sweep = now
            bucket = [t for t in self._hits.get(key, []) if now - t < self.window]
            allowed = len(bucket) < self.limit
            if allowed:
                bucket.append(now)
            self._hits[key] = bucket
            self._hits.move_to_end(key)
            while len(self._hits) > self.max_keys:
                self._hits.popitem(last=False)
            return allowed


class Handler(BaseHTTPRequestHandler):
    server_version = "TraderTrainAuth/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("TT_AUTH_LOG"):
            sys.stderr.write("[auth] " + (fmt % args) + "\n")

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, status, code, message):
        return self._json({"ok": False, "error": code, "message": message}, status)

    def _read_json(self, limit=256 * 1024):
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            raise AuthError(400, "bad_request", "Content-Length 不合法")
        if length < 0 or length > limit:
            raise AuthError(413, "too_large", "请求体过大")
        raw = self.rfile.read(length) if length else b""
        try:
            obj = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            raise AuthError(400, "bad_request", "请求体不是 JSON")
        if not isinstance(obj, dict):
            raise AuthError(400, "bad_request", "请求体需为 JSON 对象")
        return obj

    def _rate_ok(self, bucket):
        ip = (self.client_address or ("?",))[0]
        limiter = self.server.rate_limiter
        if not limiter.allow(f"{bucket}:{ip}"):
            raise AuthError(429, "rate_limited", "请求过于频繁，请稍后再试")

    def _mail_rate_ok(self):
        """发验证码专用 IP 限流：10 分钟 5 次、1 小时 20 次（防邮件轰炸/SMTP 配额攻击）。"""
        ip = (self.client_address or ("?",))[0]
        key = f"email_code:{ip}"
        if not self.server.mail_short_limiter.allow(key):
            raise AuthError(429, "email_rate_limited", "验证码请求过于频繁，请稍后再试")
        if not self.server.mail_long_limiter.allow(key):
            raise AuthError(429, "email_rate_limited", "验证码请求过于频繁，请稍后再试")

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            if path == "/api/health":
                return self._health()
            if path == "/api/auth/me":
                auth = self.headers.get("Authorization") or ""
                lease = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                info = self.server.service.me(lease, self.headers.get("X-TT-FP"), require_fp=True)
                if info.get("leaseRevoked") or not info.get("leaseValid"):
                    raise AuthError(401, "bad_lease", "租约已失效，请重新登录")
                if not info.get("accountActive"):
                    raise AuthError(403, "account_expired", "账号已过期")
                return self._json(info)
            if path == "/api/cloud/daily-question":
                self._rate_ok("daily_question")
                auth = self.headers.get("Authorization") or ""
                lease = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                info = self.server.service.me(lease, self.headers.get("X-TT-FP"), require_fp=True)
                if info.get("leaseRevoked") or not info.get("leaseValid"):
                    raise AuthError(401, "bad_lease", "租约已失效，请重新登录")
                if not info.get("accountActive"):
                    raise AuthError(403, "account_expired", "账号已过期")
                if info.get("user", {}).get("status") != "active":
                    raise AuthError(403, "account_disabled", "账号已被停用")
                return self._json(self.server.service.get_daily_question())
            if path == "/api/cloud/daily-status":
                self._rate_ok("daily_status")
                auth = self.headers.get("Authorization") or ""
                lease = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                info = self.server.service.me(lease, self.headers.get("X-TT-FP"), require_fp=True)
                if info.get("leaseRevoked") or not info.get("leaseValid"):
                    raise AuthError(401, "bad_lease", "租约已失效，请重新登录")
                if not info.get("accountActive"):
                    raise AuthError(403, "account_expired", "账号已过期")
                if info.get("user", {}).get("status") != "active":
                    raise AuthError(403, "account_disabled", "账号已被停用")
                return self._json(self.server.service.get_daily_status(info["user"]["sid"]))
            if path == "/api/leaderboard":
                self._rate_ok("leaderboard")
                auth = self.headers.get("Authorization") or ""
                lease = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                info = self.server.service.me(lease, self.headers.get("X-TT-FP"), require_fp=True)
                if info.get("leaseRevoked") or not info.get("leaseValid"):
                    raise AuthError(401, "bad_lease", "租约已失效，请重新登录")
                if not info.get("accountActive"):
                    raise AuthError(403, "account_expired", "账号已过期")
                if info.get("user", {}).get("status") != "active":
                    raise AuthError(403, "account_disabled", "账号已被停用")
                qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                scope = (qs.get("scope") or ["day"])[0]
                day = (qs.get("day") or [None])[0]
                return self._json(self.server.service.get_leaderboard(
                    scope=scope, day=day, me_sid=info.get("user", {}).get("sid")))
            if path == "/api/update/manifest":
                self._rate_ok("update_manifest")
                qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                kind = (qs.get("kind") or [None])[0]
                arch = (qs.get("arch") or [None])[0]
                return self._json(self.server.service.get_update_manifest(kind=kind, arch=arch))
            if path.startswith("/api/update/download/"):
                filename = urllib.parse.unquote(path[len("/api/update/download/"):])
                fpath = self.server.service.update_file_path(filename)
                size = os.path.getsize(fpath)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                try:
                    with open(fpath, "rb") as f:
                        shutil.copyfileobj(f, self.wfile, 64 * 1024)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return
            return self._error(404, "not_found", "未知接口")
        except AuthError as e:
            return self._error(e.status, e.code, e.message)
        except Exception as exc:
            LOG.warning("GET failed path=%s type=%s", path, type(exc).__name__)
            return self._error(500, "internal", "服务器内部错误")

    def _health(self):
        try:
            self.server.service.check_health()
        except (sqlite3.Error, OSError) as exc:
            LOG.warning("health database unavailable type=%s", type(exc).__name__)
            return self._json({"ok": False, "app": "TraderTrainCloud", "error": "database_unavailable",
                               "message": "服务器数据库暂不可用", "time": int(time.time())}, 503)
        return self._json({"ok": True, "app": "TraderTrainCloud", "time": int(time.time()),
                           "uptimeSec": int(time.monotonic() - self.server.started_at), "database": "ready"})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            if path == "/api/cloud/daily-start":
                self._rate_ok("daily_start")
                auth = self.headers.get("Authorization") or ""
                lease = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
                info = self.server.service.me(lease, self.headers.get("X-TT-FP"), require_fp=True)
                if info.get("leaseRevoked") or not info.get("leaseValid"):
                    raise AuthError(401, "bad_lease", "租约已失效，请重新登录")
                if not info.get("accountActive"):
                    raise AuthError(403, "account_expired", "账号已过期")
                if info.get("user", {}).get("status") != "active":
                    raise AuthError(403, "account_disabled", "账号已被停用")
                body = self._read_json(limit=4096)
                if not all(body.get(key) for key in ("attemptId", "issueDay", "questionVersion")):
                    raise AuthError(400, "bad_attempt", "缺少每日挑战标识或题面版本，请更新客户端")
                return self._json(self.server.service.claim_daily_attempt(info["user"]["sid"],
                    attempt_id=body["attemptId"], expected_day=body["issueDay"], expected_version=body["questionVersion"]))
            if path == "/api/auth/email/send-code":
                self._mail_rate_ok()
                body = self._read_json()
                out = self.server.service.send_registration_code(body.get("email") or body.get("username"))
                return self._json(out)
            if path == "/api/auth/register":
                self._rate_ok("register")
                body = self._read_json()
                out = self.server.service.register(
                    body.get("username"), body.get("password"), body.get("inviteCode"), body.get("fp"),
                    body.get("nickname"), body.get("emailCode"))
                return self._json(out)
            if path == "/api/auth/login":
                self._rate_ok("login")
                body = self._read_json()
                out = self.server.service.login(body.get("username"), body.get("password"), body.get("fp"))
                return self._json(out)
            if path == "/api/auth/refresh":
                self._rate_ok("refresh")
                body = self._read_json()
                out = self.server.service.refresh(body.get("lease"), body.get("fp"))
                return self._json(out)
            if path == "/api/auth/nickname":
                self._rate_ok("nickname")
                body = self._read_json()
                out = self.server.service.set_nickname(body.get("lease"), body.get("fp"), body.get("nickname"))
                return self._json(out)
            if path == "/api/auth/avatar":
                self._rate_ok("avatar")
                body = self._read_json()
                out = self.server.service.set_avatar(body.get("lease"), body.get("fp"), body.get("avatar"))
                return self._json(out)
            if path == "/api/scores":
                self._rate_ok("scores")
                body = self._read_json()
                out = self.server.service.submit_score(body.get("lease"), body.get("fp"), body.get("score"))
                return self._json(out)
            return self._error(404, "not_found", "未知接口")
        except AuthError as e:
            return self._error(e.status, e.code, e.message)
        except Exception as exc:
            LOG.warning("POST failed path=%s type=%s", path, type(exc).__name__)
            return self._error(500, "internal", "服务器内部错误")


class AuthHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    handshake_timeout = 8.0
    request_timeout = 60.0
    tls_context = None

    def process_request_thread(self, request, client_address):
        if self.tls_context is not None:
            try:
                request.settimeout(self.handshake_timeout)
                request = self.tls_context.wrap_socket(request, server_side=True)
                request.settimeout(self.request_timeout)
            except OSError as exc:
                LOG.warning("TLS handshake failed client=%s type=%s errno=%s reason=%s",
                            client_address[0], type(exc).__name__, getattr(exc, "errno", None),
                            getattr(exc, "reason", None))
                self.shutdown_request(request)
                return
        else:
            try:
                request.settimeout(self.request_timeout)
            except OSError as exc:
                LOG.warning("plaintext request setup failed client=%s type=%s",
                            client_address[0], type(exc).__name__)
                self.shutdown_request(request)
                return
        super().process_request_thread(request, client_address)


def make_server(host, port, service, cert=None, key=None):
    if bool(cert) != bool(key):
        raise ValueError("TLS 需要同时提供证书和私钥")
    if cert and key:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(certfile=cert, keyfile=key)
    else:
        ctx = None
    srv = AuthHTTPServer((host, port), Handler)
    srv.started_at = time.monotonic()
    srv.tls_context = ctx
    srv.service = service
    srv.rate_limiter = RateLimiter(limit=120, window=60.0)
    srv.mail_short_limiter = RateLimiter(limit=5, window=600.0)
    srv.mail_long_limiter = RateLimiter(limit=20, window=3600.0)
    return srv


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    ap = argparse.ArgumentParser(description="TraderTrain 账号中心（ECS）")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8443)
    ap.add_argument("--db", default=os.path.join(HERE, "data", "auth.db"))
    ap.add_argument("--key", default=os.path.join(HERE, "server.key"), help="Ed25519 租约签名私钥文件")
    ap.add_argument("--tls-cert", default=None)
    ap.add_argument("--tls-key", default=None)
    ap.add_argument("--lease-days", type=int, default=DEFAULT_LEASE_DAYS)
    ap.add_argument("--account-days", type=int, default=DEFAULT_ACCOUNT_DAYS)
    ap.add_argument("--daily-data-dir", default=None, help="每日题标准 1 分钟行情 bin 目录")
    args = ap.parse_args()
    service = AuthService(args.db, args.key, lease_days=args.lease_days, account_days=args.account_days,
                          daily_data_dir=args.daily_data_dir)
    srv = make_server(args.host, args.port, service, cert=args.tls_cert, key=args.tls_key)
    if srv.tls_context is None and args.host not in ("127.0.0.1", "localhost", "::1"):
        raise SystemExit("对外监听必须同时配置 --tls-cert 与 --tls-key")
    scheme = "https" if srv.tls_context is not None else "http"
    print(f"TraderTrain cloud auth {scheme}://{args.host}:{args.port} db={service.db_path} kid={service.key.get('kid')}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
