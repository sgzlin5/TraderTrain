# -*- coding: utf-8 -*-
"""TraderTrain 认证云端客户端：按客户端手动配置的服务器地址连接认证服务。

- 内置 cloud.json 仅作为默认模板（不保存固定服务器 IP/端口）；
- 用户在本机数据目录（license_home/cloud.json）保存的地址优先；
  可用环境变量覆盖：TT_CLOUD_URL / TT_CLOUD_CA / TT_CLOUD_TIMEOUT / TT_CLOUD_CONFIG。
- https 使用内置 CA 证书校验（不依赖系统信任库）；
- 返回的 Ed25519 租约在本机用 license_gate.verify_code 二次校验（kid/指纹/到期）后才落盘。
- 本模块只做网络与租约保存；密码不在本地存储、不写日志。
"""
import ipaddress
import json
import http.client
import logging
import os
import random
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from email.utils import parsedate_to_datetime

import license_gate as lg

HERE = os.path.dirname(os.path.abspath(__file__))
REFRESH_WINDOW_SECONDS = 2 * 86400
REFRESH_GRACE_SECONDS = 7 * 86400
MAX_ATTEMPTS = 3
RETRYABLE_HTTP = {408, 502, 503, 504}
LOG = logging.getLogger("tradertrain.cloud")
_route_lock = threading.Lock()
_preferred_routes = {}
_config_home = None


class CloudError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = int(status)
        self.code = code or "cloud_error"
        self.message = message or "认证服务错误"


class ServerConfigError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def set_config_home(home):
    """Set the directory holding this client's user cloud configuration."""
    global _config_home
    _config_home = os.path.abspath(home) if home else None


def _user_config_path(home=None):
    if home:
        return os.path.join(os.path.abspath(home), "cloud.json")
    env_path = os.environ.get("TT_CLOUD_CONFIG")
    if env_path:
        return os.path.abspath(env_path)
    if _config_home:
        return os.path.join(_config_home, "cloud.json")
    env_home = os.environ.get("TT_LICENSE_HOME")
    if env_home:
        return os.path.join(os.path.abspath(env_home), "cloud.json")
    return ""


def _read_config_dict(path):
    if not path:
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def load_config(home=None):
    cfg = {"baseUrl": "", "caFile": "cloud_ca.pem", "timeout": 5}
    cfg.update(_read_config_dict(os.path.join(HERE, "cloud.json")))
    local_path = _user_config_path(home)
    if local_path and os.path.abspath(local_path) != os.path.abspath(os.path.join(HERE, "cloud.json")):
        local = _read_config_dict(local_path)
        if local:
            cfg.update(local)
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


def normalize_server_host(value):
    host = str(value or "").strip()
    if not host or len(host) > 253:
        raise ServerConfigError("invalid_host", "请输入有效的服务器地址或 IP")
    if "://" in host or any(ch in host for ch in "/\\?#@") or any(ch.isspace() for ch in host):
        raise ServerConfigError("invalid_host", "服务器地址只填写主机名或 IP，不要包含协议、路径或空格")
    if ":" in host:
        raw = host[1:-1] if host.startswith("[") and host.endswith("]") else host
        try:
            ipaddress.IPv6Address(raw)
        except ValueError:
            raise ServerConfigError("invalid_host", "请输入有效的服务器地址或 IP")
        return f"[{raw}]"
    if not re.fullmatch(r"[A-Za-z0-9._-]+", host):
        raise ServerConfigError("invalid_host", "请输入有效的服务器地址或 IP")
    if host.startswith(".") or host.endswith(".") or ".." in host:
        raise ServerConfigError("invalid_host", "请输入有效的服务器地址或 IP")
    return host


def normalize_server_port(value):
    text = str(value if value is not None else "").strip()
    if not re.fullmatch(r"\d{1,5}", text):
        raise ServerConfigError("invalid_port", "端口必须是 1–65535 的整数")
    port = int(text)
    if not 1 <= port <= 65535:
        raise ServerConfigError("invalid_port", "端口必须是 1–65535 的整数")
    return port


def save_server_config(home, host, port):
    host_value = normalize_server_host(host)
    port_value = normalize_server_port(port)
    if not home:
        raise ServerConfigError("save_failed", "无法确定本地配置目录")
    base_url = f"https://{host_value}:{port_value}"
    cfg = {"baseUrl": base_url, "caFile": "cloud_ca.pem", "timeout": 5}
    try:
        os.makedirs(home, exist_ok=True)
        target = os.path.join(home, "cloud.json")
        tmp = target + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, ensure_ascii=False, indent=2)
        os.replace(tmp, target)
    except OSError as exc:
        raise ServerConfigError("save_failed", f"保存服务器配置失败：{exc}")
    set_config_home(home)
    with _route_lock:
        _preferred_routes.clear()
    return server_config_summary(home)


def server_config_summary(home=None):
    cfg = load_config(home)
    base = str(cfg.get("baseUrl") or "").strip().rstrip("/")
    if not base:
        return {"configured": False, "host": "", "port": ""}
    try:
        parsed = urllib.parse.urlsplit(base)
        host = parsed.hostname or ""
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
    except ValueError:
        return {"configured": False, "host": "", "port": ""}
    return {"configured": bool(host), "host": host, "port": port}


def _ssl_context(cfg):
    ca_file = cfg.get("caFile") or ""
    if not ca_file or not os.path.isfile(ca_file):
        raise CloudError(500, "ca_missing", "缺少认证服务器证书（cloud_ca.pem）")
    ctx = ssl.create_default_context(cafile=ca_file)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


class _ConnectFailure(OSError):
    """TCP、代理 CONNECT 或 TLS 握手失败，此时业务请求尚未发送。"""
    def __init__(self, cause):
        super().__init__(type(cause).__name__)
        self.cause = cause


class _ConnectPhase:
    def connect(self):
        try:
            return super().connect()
        except (OSError, http.client.HTTPException) as exc:
            raise _ConnectFailure(exc) from exc


class _HTTPConnection(_ConnectPhase, http.client.HTTPConnection):
    pass


class _HTTPSConnection(_ConnectPhase, http.client.HTTPSConnection):
    pass


class _HTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(_HTTPConnection, req)


class _HTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_HTTPSConnection, req, context=self._context)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # 避免重定向后重发业务请求或把认证头发送给其他主机


def _routes(url):
    parsed = urllib.parse.urlsplit(url)
    origin = (parsed.scheme, parsed.hostname, parsed.port)
    proxies = urllib.request.getproxies()
    routes = [("direct", {})]
    if proxies.get(parsed.scheme) and not urllib.request.proxy_bypass(parsed.netloc):
        routes.append(("system-proxy", proxies))
    with _route_lock:
        preferred, expires = _preferred_routes.get(origin, (None, 0))
    if expires > time.monotonic() and preferred == "system-proxy" and len(routes) == 2:
        routes.reverse()
    return origin, routes


def _remember_route(origin, route):
    with _route_lock:
        previous = _preferred_routes.get(origin, (None, 0))[0]
        _preferred_routes[origin] = (route, time.monotonic() + 600)
    if route != previous:
        LOG.info("cloud route=%s host=%s", route, origin[1])


def _network_cause(exc):
    cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
    before_send = isinstance(cause, _ConnectFailure)
    return (cause.cause if before_send else cause), before_send


def _error_kind(cause):
    if isinstance(cause, ssl.SSLCertVerificationError):
        return "certificate_verification"
    if isinstance(cause, ssl.SSLError):
        return "tls"
    if isinstance(cause, socket.gaierror):
        return "dns"
    if isinstance(cause, TimeoutError):
        return "timeout"
    if isinstance(cause, ConnectionError):
        return "connection"
    if isinstance(cause, http.client.HTTPException):
        return "http_transport"
    if isinstance(cause, OSError) and str(cause).startswith("Tunnel connection failed:"):
        return "proxy_tunnel"
    return "network"


def _retry_after(headers):
    value = headers.get("Retry-After") if headers else None
    if not value:
        return 0.0
    try:
        return max(0.0, float(value))
    except ValueError:
        try:
            return max(0.0, parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return 0.0


def exchange(req, cfg, timeout, consume, *, retry_safe=False):
    """执行请求，并把安全重试策略统一用于认证、挑战和更新下载。"""
    origin, routes = _routes(req.full_url)
    context = _ssl_context(cfg) if origin[0] == "https" else None
    path = urllib.parse.urlsplit(req.full_url).path
    for attempt in range(MAX_ATTEMPTS):
        route, proxies = routes[attempt % len(routes)]
        handlers = [urllib.request.ProxyHandler(proxies), _HTTPHandler(), _NoRedirect()]
        if context is not None:
            handlers.append(_HTTPSHandler(context=context))
        opener = urllib.request.build_opener(*handlers)
        # ProxyHandler 会修改 Request 的 host/selector，下一次必须使用新对象。
        current = urllib.request.Request(req.full_url, data=req.data, headers=dict(req.header_items()),
                                         method=req.get_method(), origin_req_host=req.origin_req_host,
                                         unverifiable=req.unverifiable)
        started = time.monotonic()
        phase = "request"
        retry_after = 0.0
        try:
            with opener.open(current, timeout=timeout) as response:
                phase = "response"
                result = consume(response)
            _remember_route(origin, route)
            return result, route
        except urllib.error.HTTPError as exc:
            retry_after = _retry_after(exc.headers)
            retry = retry_safe and exc.code in RETRYABLE_HTTP and retry_after <= 4
            LOG.warning("cloud HTTP method=%s path=%s route=%s attempt=%d status=%d elapsed_ms=%d",
                        req.get_method(), path, route, attempt + 1, exc.code,
                        (time.monotonic() - started) * 1000)
            if not retry or attempt + 1 == MAX_ATTEMPTS:
                if exc.code not in RETRYABLE_HTTP and exc.code != 407:
                    _remember_route(origin, route)
                raise
            exc.close()
        except (OSError, http.client.HTTPException) as exc:
            cause, before_send = _network_cause(exc)
            kind = _error_kind(cause)
            # 业务响应已开始时，普通文件 I/O 错误不应被当成网络错误重试。
            if phase == "response" and kind == "network" and not isinstance(exc, urllib.error.URLError):
                raise
            LOG.warning("cloud transport method=%s path=%s route=%s attempt=%d phase=%s kind=%s "
                        "type=%s errno=%s tls_reason=%s verify_code=%s elapsed_ms=%d",
                        req.get_method(), path, route, attempt + 1,
                        "connect" if before_send else phase, kind, type(cause).__name__,
                        getattr(cause, "errno", None), getattr(cause, "reason", None) if isinstance(cause, ssl.SSLError) else None,
                        getattr(cause, "verify_code", None),
                        (time.monotonic() - started) * 1000)
            retry = kind != "certificate_verification" and (before_send or retry_safe)
            if not retry or attempt + 1 == MAX_ATTEMPTS:
                raise
        delay = min(4.0, 0.4 * (2 ** attempt) + random.uniform(0, 0.2))
        time.sleep(max(delay, retry_after))


def request(method, path, body=None, cfg=None, timeout=None, headers=None, *, retry_safe=False, details=None):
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
        raw, route = exchange(req, cfg, timeout, lambda resp: resp.read(),
                              retry_safe=retry_safe or method.upper() in ("GET", "HEAD"))
        if details is not None:
            details["route"] = route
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
    except Exception as exc:
        cause, _ = _network_cause(exc)
        kind = _error_kind(cause)
        message = {"certificate_verification": "认证服务器证书校验失败，请检查系统时间与证书配置",
                   "tls": "认证服务器 TLS 握手失败，请检查网络或代理后重试",
                   "proxy_tunnel": "系统代理无法建立服务器连接，请检查代理后重试",
                   "dns": "无法解析认证服务器地址，请检查网络后重试",
                   "timeout": "认证服务器连接或响应超时，请稍后重试"}.get(
                       kind, "无法连接认证服务器，请检查网络后重试")
        if details is not None:
            details["errorKind"] = kind
        raise CloudError(502, "cloud_unreachable", message) from exc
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


def accept_lease(home, code, fp=None, now=None, expected_code=None):
    """校验服务器返回的租约（kid/签名/指纹/到期）并写入 home/license.json。"""
    fp = fp or lg.fingerprint_code()
    res = lg.verify_code(code, expect_fp=fp, now=now)
    if not res["ok"]:
        raise CloudError(502, "bad_lease", f"服务器返回的租约校验失败：{res['message']}")
    if not lg.save_license_code(home, code.strip(), expected_code=expected_code):
        raise CloudError(409, "lease_changed", "本机登录状态已变更")
    return res["payload"]


def _lease_headers(lease):
    return {"Authorization": f"Bearer {lease}", "X-TT-FP": lg.fingerprint_code()}


def get_daily_question(lease, cfg=None):
    return request("GET", "/api/cloud/daily-question", cfg=cfg,
                   headers=_lease_headers(lease))


def get_daily_status(lease, cfg=None):
    return request("GET", "/api/cloud/daily-status", cfg=cfg,
                   headers=_lease_headers(lease))


def claim_daily_attempt(lease, attempt, cfg=None):
    return request("POST", "/api/cloud/daily-start", attempt, cfg=cfg,
                   headers=_lease_headers(lease),
                   retry_safe=isinstance(attempt, dict) and all(attempt.get(k) for k in ("attemptId", "issueDay", "questionVersion")))


def submit_score(lease, fp, score, cfg=None):
    return request("POST", "/api/scores", {"lease": lease, "fp": fp, "score": score}, cfg=cfg,
                   retry_safe=isinstance(score, dict) and all(score.get(k) for k in ("attemptId", "issueDay", "questionVersion")))


def get_leaderboard(lease, scope="day", day=None, cfg=None):
    from urllib.parse import urlencode
    q = {"scope": scope}
    if day:
        q["day"] = day
    return request("GET", "/api/leaderboard?" + urlencode(q), cfg=cfg,
                   headers=_lease_headers(lease))


def can_refresh_expired_lease(code, fp, now=None):
    now = int(time.time() if now is None else now)
    res = lg.verify_code(code, expect_fp=fp, now=now, check_exp=False)
    if not res["ok"] or lg.is_offline_payload(res["payload"]):
        return False
    payload = res["payload"]
    exp = int(payload.get("exp") or 0)
    account_exp = int(payload.get("aexp") or 0)
    return exp <= now < exp + REFRESH_GRACE_SECONDS and (not account_exp or account_exp > now)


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
        out = refresh(code, fp, cfg=cfg or load_config(home))
        accept_lease(home, out.get("lease") or "", fp=fp, now=now, expected_code=code)
        return True
    except CloudError as exc:
        LOG.warning("lease refresh failed code=%s status=%d", exc.code, exc.status)
        return False
    except Exception as exc:
        LOG.warning("lease refresh failed type=%s", type(exc).__name__)
        return False


class CloudHealthMonitor:
    """后台探测云端状态，本地接口可直接读取最近一次结果。"""
    def __init__(self, home):
        self.home = home
        self._lock = threading.Lock()
        self._status = {"status": "unknown", "checkedAt": None, "latencyMs": None,
                        "route": None, "consecutiveFailures": 0, "error": None}

    def snapshot(self):
        with self._lock:
            return dict(self._status)

    def reset(self):
        with self._lock:
            self._status = {"status": "unknown", "checkedAt": None, "latencyMs": None,
                            "route": None, "consecutiveFailures": 0, "error": None}

    def check_async(self):
        threading.Thread(target=self.check_once, name="cloud-health-check", daemon=True).start()

    def check_once(self):
        cfg = load_config(self.home)
        license_status = lg.current_status(self.home)
        started = time.monotonic()
        details = {}
        error = None
        if license_status["licensed"] and lg.is_offline_payload(license_status["payload"]):
            status = "offline"
        elif not str(cfg.get("baseUrl") or "").strip():
            status = "unconfigured"
        else:
            try:
                health = request("GET", "/api/health", cfg=cfg, details=details)
                if health.get("app") != "TraderTrainCloud":
                    raise CloudError(502, "bad_health_response", "服务器健康检查响应异常")
                status = "healthy"
            except CloudError as exc:
                status = "unreachable" if exc.code == "cloud_unreachable" else "degraded"
                error = details.get("errorKind") or exc.code
        with self._lock:
            previous = self._status["status"]
            failures = self._status["consecutiveFailures"] + 1 if error else 0
            self._status = {"status": status, "checkedAt": int(time.time()),
                            "latencyMs": round((time.monotonic() - started) * 1000) if status == "healthy" else None,
                            "route": details.get("route"), "consecutiveFailures": failures, "error": error}
        if status != previous or error:
            LOG.log(logging.WARNING if error else logging.INFO,
                    "cloud health status=%s route=%s failures=%d error=%s", status, details.get("route"), failures, error)
        return self.snapshot()

    def start(self):
        def monitor():
            while True:
                try:
                    result = self.check_once()
                    failures = result["consecutiveFailures"]
                except Exception as exc:
                    LOG.warning("cloud health check failed type=%s", type(exc).__name__)
                    failures = 1
                # 正常每分钟探测；故障时逐步降低探测频率，避免加重服务器负担。
                time.sleep(min(300, 30 * (2 ** min(failures, 4))) if failures else 60)

        threading.Thread(target=monitor, name="cloud-health", daemon=True).start()
