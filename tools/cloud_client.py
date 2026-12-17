# -*- coding: utf-8 -*-
"""TraderTrain 认证云端客户端：读 cloud.json/CA，转发注册/登录/续期到 ECS。

- 配置默认取同目录 cloud.json（{"baseUrl","caFile","timeout"}）；
  可用环境变量覆盖：TT_CLOUD_URL / TT_CLOUD_CA / TT_CLOUD_TIMEOUT。
- https 使用内置 CA 证书校验（不依赖系统信任库）；
- 返回的 Ed25519 租约在本机用 license_gate.verify_code 二次校验（kid/指纹/到期）后才落盘。
- 本模块只做网络与租约保存；密码不在本地存储、不写日志。
"""
import json
import os
import ssl
import time
import urllib.error
import urllib.request

import license_gate as lg

HERE = os.path.dirname(os.path.abspath(__file__))
REFRESH_WINDOW_SECONDS = 2 * 86400
REFRESH_GRACE_SECONDS = 7 * 86400


class CloudError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = int(status)
        self.code = code or "cloud_error"
        self.message = message or "认证服务错误"


def load_config():
    cfg = {"baseUrl": "", "caFile": "cloud_ca.pem", "timeout": 5}
    path = os.path.join(HERE, "cloud.json")
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            cfg.update(data)
    except Exception:
        pass
    url = os.environ.get("TT_CLOUD_URL")
    if url is not None:
        cfg["baseUrl"] = url
    ca = os.environ.get("TT_CLOUD_CA")
    if ca is not None:
        cfg["caFile"] = ca
    t = os.environ.get("TT_CLOUD_TIMEOUT")
    if t:
        try:
            cfg["timeout"] = float(t)
        except ValueError:
            pass
    ca_file = cfg.get("caFile") or ""
    if ca_file and not os.path.isabs(ca_file):
        ca_file = os.path.join(HERE, ca_file)
    cfg["caFile"] = ca_file
    try:
        cfg["timeout"] = float(cfg.get("timeout") or 5)
    except (TypeError, ValueError):
        cfg["timeout"] = 5.0
    return cfg


def _ssl_context(cfg):
    ca_file = cfg.get("caFile") or ""
    if not ca_file or not os.path.isfile(ca_file):
        raise CloudError(500, "ca_missing", "缺少认证服务器证书（cloud_ca.pem）")
    ctx = ssl.create_default_context(cafile=ca_file)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def request(method, path, body=None, cfg=None, timeout=None, headers=None):
    cfg = cfg or load_config()
    base = str(cfg.get("baseUrl") or "").strip()
    if not base:
        raise CloudError(503, "cloud_not_configured", "未配置认证服务器")
    base = base.rstrip("/")
    url = base + path
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    hdrs = {"Accept": "application/json", "Content-Type": "application/json",
            "User-Agent": "TraderTrain"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    timeout = float(timeout if timeout is not None else cfg.get("timeout") or 5)
    try:
        if url.startswith("https://"):
            opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=_ssl_context(cfg)))
            resp = opener.open(req, timeout=timeout)
        else:
            resp = urllib.request.urlopen(req, timeout=timeout)
        with resp:
            raw = resp.read()
            status = resp.status
    except urllib.error.HTTPError as e:
        raw = b""
        try:
            raw = e.read()
        except Exception:
            pass
        finally:
            try:
                e.close()
            except Exception:
                pass
        obj = {}
        try:
            obj = json.loads(raw.decode("utf-8"))
        except Exception:
            pass
        msg = obj.get("message") if isinstance(obj, dict) else None
        code = obj.get("error") if isinstance(obj, dict) else None
        raise CloudError(e.code, code or "request_failed", msg or f"认证服务器返回 HTTP {e.code}")
    except CloudError:
        raise
    except Exception:
        raise CloudError(502, "cloud_unreachable", "无法连接认证服务器，请检查网络后重试")
    try:
        obj = json.loads(raw.decode("utf-8")) if raw else {}
    except Exception:
        raise CloudError(502, "bad_response", "认证服务器返回了无法解析的数据")
    if not isinstance(obj, dict) or not obj.get("ok"):
        raise CloudError(502, "bad_response",
                         (obj.get("message") if isinstance(obj, dict) else None) or "认证服务器返回异常")
    return obj


def send_email_code(email, cfg=None):
    return request("POST", "/api/auth/email/send-code", {"email": email}, cfg=cfg)


def register(username, password, invite_code, fp, cfg=None, nickname=None, email_code=None):
    body = {"username": username, "password": password, "fp": fp}
    if invite_code:
        body["inviteCode"] = invite_code
    if nickname:
        body["nickname"] = nickname
    if email_code:
        body["emailCode"] = email_code
    return request("POST", "/api/auth/register", body, cfg=cfg)


def login(username, password, fp, cfg=None):
    return request("POST", "/api/auth/login", {"username": username, "password": password, "fp": fp}, cfg=cfg)


def refresh(lease, fp, cfg=None):
    return request("POST", "/api/auth/refresh", {"lease": lease, "fp": fp}, cfg=cfg)


def set_nickname(lease, nickname, fp, cfg=None):
    return request("POST", "/api/auth/nickname",
                   {"lease": lease, "fp": fp, "nickname": nickname}, cfg=cfg)


def set_avatar(lease, avatar, fp, cfg=None):
    return request("POST", "/api/auth/avatar",
                   {"lease": lease, "fp": fp, "avatar": avatar}, cfg=cfg)


def accept_lease(home, code, fp=None, now=None):
    """校验服务器返回的租约（kid/签名/指纹/到期）并写入 home/license.json。"""
    fp = fp or lg.fingerprint_code()
    res = lg.verify_code(code, expect_fp=fp, now=now)
    if not res["ok"]:
        raise CloudError(502, "bad_lease", f"服务器返回的租约校验失败：{res['message']}")
    lg.save_license_code(home, code.strip())
    return res["payload"]


def get_daily_question(lease, cfg=None):
    return request("GET", "/api/cloud/daily-question", cfg=cfg,
                   headers={"Authorization": f"Bearer {lease}"})


def get_daily_status(lease, cfg=None):
    return request("GET", "/api/cloud/daily-status", cfg=cfg,
                   headers={"Authorization": f"Bearer {lease}"})


def claim_daily_attempt(lease, attempt, cfg=None):
    return request("POST", "/api/cloud/daily-start", attempt, cfg=cfg,
                   headers={"Authorization": f"Bearer {lease}"})


def submit_score(lease, fp, score, cfg=None):
    return request("POST", "/api/scores", {"lease": lease, "fp": fp, "score": score}, cfg=cfg)


def get_leaderboard(lease, scope="day", day=None, cfg=None):
    from urllib.parse import urlencode
    q = {"scope": scope}
    if day:
        q["day"] = day
    return request("GET", "/api/leaderboard?" + urlencode(q), cfg=cfg,
                   headers={"Authorization": f"Bearer {lease}"})


def maybe_refresh_lease(home, now=None, force=False, cfg=None, fp=None):
    """启动时调用：租约快到期/已过宽限期前尝试联网续期；失败不抛异常。"""
    now = int(time.time() if now is None else now)
    code = lg.load_license_code(home)
    if not code:
        return False
    fp = fp or lg.fingerprint_code()
    res = lg.verify_code(code, expect_fp=fp, now=now, check_exp=False)
    if not res["ok"]:
        return False
    if lg.is_offline_payload(res["payload"]):
        return True  # 纯离线本地模式不联网续期
    exp = int(res["payload"].get("exp") or 0)
    if not force:
        if exp - now > REFRESH_WINDOW_SECONDS:
            return True  # 还没到续期窗口，不联网
        if exp + REFRESH_GRACE_SECONDS <= now:
            return False  # 超出续期宽限，必须重新登录
    try:
        out = refresh(code, fp, cfg=cfg)
        if lg.load_license_code(home) != code:
            return False
        accept_lease(home, out.get("lease") or "", fp=fp, now=now)
        return True
    except Exception:
        return False
