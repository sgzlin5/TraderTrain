# -*- coding: utf-8 -*-
"""TraderTrain 离线注册授权：设备申请码 + Ed25519 签名注册码校验。

只依赖 Python 标准库（纯 Python Ed25519，已用 RFC 8032 向量校验）。
- 私钥只在本机签发工具（tools/issue_license.py）里，绝不进仓库/exe/服务器；
- 客户端（exe）只内置公钥；公钥按 kid 组织，便于以后轮换；
- license 保存为用户数据目录下的 license.json（app 升级重建目录不影响）；
- 开发/自检运行时默认不启用门控：未 frozen 或 TT_DEV=1 放行；可用 TT_LICENSE_ENFORCE=1 强制启用做测试。
"""
import base64
import hashlib
import json
import os
import re
import sys
import threading
import time
import uuid

# ---------------------------------------------------------------- Ed25519（RFC 8032）

_P = 2**255 - 19
_L = 2**252 + 27742317777372353535851937790883648493
_D = -121665 * pow(121666, _P - 2, _P) % _P
_I = pow(2, (_P - 1) // 4, _P)


def _inv(x):
    return pow(x, _P - 2, _P)


def _xrecover(y):
    xx = (y * y - 1) * _inv(_D * y * y + 1) % _P
    x = pow(xx, (_P + 3) // 8, _P)
    if (x * x - xx) % _P != 0:
        x = x * _I % _P
    if x % 2 != 0:
        x = _P - x
    return x


_BY = 4 * _inv(5) % _P
_BX = _xrecover(_BY)
_B = (_BX, _BY, 1, _BX * _BY % _P)
_ID = (0, 1, 1, 0)


def _pt_add(P, Q):
    X1, Y1, Z1, T1 = P
    X2, Y2, Z2, T2 = Q
    A = (Y1 - X1) * (Y2 - X2) % _P
    B = (Y1 + X1) * (Y2 + X2) % _P
    C = T1 * 2 * _D * T2 % _P
    D = Z1 * 2 * Z2 % _P
    E = (B - A) % _P
    F = (D - C) % _P
    G = (D + C) % _P
    H = (B + A) % _P
    return (E * F % _P, G * H % _P, F * G % _P, E * H % _P)


def _pt_dbl(P):
    X, Y, Z, _T = P
    A = X * X % _P
    B = Y * Y % _P
    C = 2 * Z * Z % _P
    D = -A % _P
    E = ((X + Y) * (X + Y) - A - B) % _P
    G = (D + B) % _P
    F = (G - C) % _P
    H = (D - B) % _P
    return (E * F % _P, G * H % _P, F * G % _P, E * H % _P)


def _pt_mul(P, n):
    R = _ID
    Q = P
    while n > 0:
        if n & 1:
            R = _pt_add(R, Q)
        Q = _pt_dbl(Q)
        n >>= 1
    return R


def _pt_eq(P, Q):
    X1, Y1, Z1, _ = P
    X2, Y2, Z2, _ = Q
    return ((X1 * Z2 - X2 * Z1) % _P == 0 and
            (Y1 * Z2 - Y2 * Z1) % _P == 0)


def _enc_point(P):
    X, Y, Z, _T = P
    zi = _inv(Z)
    x = X * zi % _P
    y = Y * zi % _P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _dec_point(b):
    if len(b) != 32:
        raise ValueError("bad point length")
    raw = int.from_bytes(b, "little")
    sign = raw >> 255
    y = raw & ((1 << 255) - 1)
    if y >= _P:
        raise ValueError("bad y")
    x = _xrecover(y)
    if (x & 1) != sign:
        x = _P - x
    if x == 0 and sign:
        raise ValueError("bad sign")
    if (-x * x + y * y - 1 - _D * x * x % _P * y * y) % _P != 0:
        raise ValueError("not on curve")
    return (x, y, 1, x * y % _P)


def ed25519_public_key(seed):
    if len(seed) != 32:
        raise ValueError("seed must be 32 bytes")
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    return _enc_point(_pt_mul(_B, a))


def ed25519_sign(seed, msg):
    if len(seed) != 32:
        raise ValueError("seed must be 32 bytes")
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], "little")
    a &= (1 << 254) - 8
    a |= 1 << 254
    prefix = h[32:]
    r = int.from_bytes(hashlib.sha512(prefix + msg).digest(), "little") % _L
    R = _enc_point(_pt_mul(_B, r))
    A = ed25519_public_key(seed)
    k = int.from_bytes(hashlib.sha512(R + A + msg).digest(), "little") % _L
    S = (r + k * a) % _L
    return R + S.to_bytes(32, "little")


def ed25519_verify(pubkey, msg, sig):
    if len(pubkey) != 32 or len(sig) != 64:
        return False
    try:
        A = _dec_point(pubkey)
        R = _dec_point(sig[:32])
    except ValueError:
        return False
    S = int.from_bytes(sig[32:], "little")
    if S >= _L:
        return False
    k = int.from_bytes(hashlib.sha512(sig[:32] + pubkey + msg).digest(), "little") % _L
    return _pt_eq(_pt_mul(_B, S), _pt_add(R, _pt_mul(A, k)))


def generate_keypair():
    """返回 (seed_hex, pubkey_b64)。仅签发工具/测试使用。"""
    seed = os.urandom(32)
    return seed.hex(), _b64u_enc(ed25519_public_key(seed))


# ---------------------------------------------------------------- 公钥（按 kid）

KID = "s1"
OFFLINE_KID = "k1"
# ECS 账号中心签发租约用的公钥（kid=s1）；私钥只在 ECS 上，绝不入库/进 exe。
# 离线注册码由本机发码机（kid=k1）签发；私钥只在本机 %LOCALAPPDATA%\TraderTrain-issuer，不入库/进 exe。
PUBLIC_KEYS = {
    "s1": "rYhnx7fCYt6vJHgi5N5f6JrrVnCS6CH22mTE1WgAAIY",
    "k1": "JzeFXTFchgXF7wlpelTfuphq-tPPz_RfehdPc6s2HEU",
}


def is_offline_payload(payload):
    """离线发码机签发的注册码（kid=k1）代表纯离线本地模式。"""
    return isinstance(payload, dict) and payload.get("kid") == OFFLINE_KID


def is_offline_code(code, expect_fp=None, now=None):
    res = verify_code(code, expect_fp=expect_fp, now=now) if isinstance(code, str) and code else {"ok": False}
    return bool(res.get("ok") and is_offline_payload(res.get("payload")))


# ---------------------------------------------------------------- 编码 / 校验

_B64U_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_SID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$")
_FP_RE = re.compile(r"^[A-Z2-7]{16}$")
CODE_PREFIX = "TT1"
_FP_SALT = b"TraderTrain/license/fp/v1:"
_FP_RAW_CACHE = None


def _b64u_enc(b):
    return base64.urlsafe_b64encode(b).decode("ascii").rstrip("=")


def _b64u_dec(s):
    if not s or not _B64U_RE.match(s):
        raise ValueError("bad base64url")
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _canonical(payload):
    return json.dumps(payload, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("utf-8")


def _crc_tag(payload_b64, sig_b64):
    digest = hashlib.sha256(f"{payload_b64}.{sig_b64}".encode("ascii")).digest()[:2]
    return base64.b32encode(digest).decode("ascii").rstrip("=")


def normalize_fp(text):
    return "".join(ch for ch in (text or "").upper() if ch.isalnum())


def _clean_name(name):
    # 租约 payload 的 name 字段使用登录邮箱（最长 254），昵称单独放 nick 字段。
    name = re.sub(r"[\x00-\x1f\x7f]", "", str(name or "")).strip()
    if not name or len(name) > 254:
        raise ValueError("账号名需为 1–254 个字符")
    return name


def build_payload(sid, name, fp_code, exp=None, kid=KID, now=None, public_keys=None):
    """构造 license payload；exp 为 Unix 秒或 None（永久）。"""
    sid = str(sid or "").strip()
    if not _SID_RE.match(sid):
        raise ValueError("sid 需为 3–32 位字母/数字/-/_")
    fp = normalize_fp(fp_code)
    if not _FP_RE.match(fp):
        raise ValueError("申请码格式不对")
    keys = PUBLIC_KEYS if public_keys is None else public_keys
    if kid not in keys:
        raise ValueError(f"未知 key id: {kid}")
    now = int(time.time() if now is None else now)
    if exp is not None:
        exp = int(exp)
        if exp <= now:
            raise ValueError("到期时间必须晚于当前时间")
    return {
        "v": 1,
        "kid": kid,
        "sid": sid,
        "name": _clean_name(name),
        "fp": fp,
        "iat": now,
        "exp": exp,
    }


def encode_license(payload, seed_hex):
    seed = bytes.fromhex(seed_hex) if isinstance(seed_hex, str) else bytes(seed_hex)
    payload_b64 = _b64u_enc(_canonical(payload))
    sig = ed25519_sign(seed, _canonical(payload))
    sig_b64 = _b64u_enc(sig)
    return f"{CODE_PREFIX}.{payload_b64}.{sig_b64}.{_crc_tag(payload_b64, sig_b64)}"


_ERRORS = {
    "format": "注册码格式不对",
    "checksum": "注册码输入有误（校验不一致）",
    "payload": "注册码内容无法解析",
    "version": "注册码版本不受支持",
    "kid": "注册码密钥版本不受信任",
    "signature": "注册码签名校验失败",
    "device": "注册码不适用于本机（申请码不匹配）",
    "expired": "注册码已过期",
    "name": "注册码昵称不合法",
}


def verify_code(code, expect_fp=None, now=None, public_keys=None, check_exp=True):
    """校验注册码。返回 {ok, reason, message, payload}。"""
    def fail(reason):
        return {"ok": False, "reason": reason, "message": _ERRORS.get(reason, reason), "payload": None}

    if not isinstance(code, str):
        return fail("format")
    text = "".join(code.split())
    parts = text.split(".")
    if len(parts) != 4 or parts[0] != CODE_PREFIX:
        return fail("format")
    prefix, payload_b64, sig_b64, crc = parts
    if not payload_b64 or not sig_b64 or not _B64U_RE.match(payload_b64) or not _B64U_RE.match(sig_b64):
        return fail("format")
    if not crc or crc.upper() != _crc_tag(payload_b64, sig_b64).upper():
        return fail("checksum")
    try:
        payload_raw = _b64u_dec(payload_b64)
        sig = _b64u_dec(sig_b64)
        payload = json.loads(payload_raw.decode("utf-8"))
    except Exception:
        return fail("payload")
    if not isinstance(payload, dict):
        return fail("payload")
    if payload.get("v") != 1:
        return fail("version")
    kid = payload.get("kid")
    keys = PUBLIC_KEYS if public_keys is None else public_keys
    pub_b64 = keys.get(kid) if isinstance(keys, dict) else None
    if not pub_b64 or pub_b64 == "PLACEHOLDER_PUBLIC_KEY":
        return fail("kid")
    try:
        pub = _b64u_dec(pub_b64)
        canonical = _canonical(payload)
    except Exception:
        return fail("payload")
    if len(sig) != 64 or not ed25519_verify(pub, canonical, sig):
        return fail("signature")
    fp = payload.get("fp")
    if expect_fp is not None:
        if not isinstance(fp, str) or normalize_fp(fp) != normalize_fp(expect_fp):
            return fail("device")
    sid = payload.get("sid")
    if not isinstance(sid, str) or not _SID_RE.match(sid):
        return fail("payload")
    try:
        _clean_name(payload.get("name"))
    except ValueError:
        return fail("name")
    now = int(time.time() if now is None else now)
    exp = payload.get("exp")
    if exp is not None:
        if not isinstance(exp, int) or isinstance(exp, bool):
            return fail("payload")
        if check_exp and exp <= now:
            return fail("expired")
    return {"ok": True, "reason": None, "message": "已注册", "payload": payload}


# ---------------------------------------------------------------- 设备指纹 / 申请码

def _win_machine_guid():
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r"SOFTWARE\Microsoft\Cryptography") as k:
            value, _kind = winreg.QueryValueEx(k, "MachineGuid")
            return str(value or "")
    except Exception:
        return ""


def _win_volume_serial(root="C:\\"):
    try:
        import ctypes
        from ctypes import wintypes
        serial = wintypes.DWORD()
        ok = ctypes.windll.kernel32.GetVolumeInformationW(
            wintypes.LPCWSTR(root), None, 0, ctypes.byref(serial), None, None, None, 0)
        if ok:
            return str(serial.value)
    except Exception:
        pass
    return ""


def fingerprint_raw():
    """本机原始指纹材料（只在本地参与哈希，不上传、不写日志）。"""
    global _FP_RAW_CACHE
    if _FP_RAW_CACHE is not None:
        return _FP_RAW_CACHE
    guid = _win_machine_guid()
    serial = _win_volume_serial()
    if not guid and not serial:
        # 非 Windows（自检/开发机）：稳定但不可跨机的回退
        raw = f"{os.environ.get('COMPUTERNAME', '')}|{uuid.getnode()}|{sys.platform}"
    else:
        raw = f"{guid}|{serial}"
    _FP_RAW_CACHE = raw
    return raw


def fingerprint_code(seed=None):
    """申请码：16 位 Base32，按 4 位分组显示。"""
    raw = fingerprint_raw() if seed is None else str(seed)
    digest = hashlib.sha256(_FP_SALT + raw.encode("utf-8")).digest()[:10]
    code = base64.b32encode(digest).decode("ascii").rstrip("=")
    return "-".join(code[i:i + 4] for i in range(0, 16, 4))


# ---------------------------------------------------------------- license 文件 / 状态

LICENSE_FILE = "license.json"


def enforcement_enabled():
    """源码/dev 运行默认不门控；frozen 默认门控；TT_DEV=1 放行，TT_LICENSE_ENFORCE=1 强制。"""
    if os.environ.get("TT_DEV") == "1":
        return False
    if os.environ.get("TT_LICENSE_ENFORCE") == "1":
        return True
    return bool(getattr(sys, "frozen", False))


def license_path(home):
    return os.path.join(home, LICENSE_FILE)


def load_license_code(home):
    try:
        with open(license_path(home), encoding="utf-8") as f:
            data = json.load(f)
        code = data.get("code") if isinstance(data, dict) else None
        return code if isinstance(code, str) else ""
    except Exception:
        return ""


_license_write_lock = threading.Lock()


def save_license_code(home, code, expected_code=None):
    with _license_write_lock:
        if expected_code is not None and load_license_code(home) != expected_code:
            return False
        os.makedirs(home, exist_ok=True)
        target = license_path(home)
        tmp = target + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "code": code, "savedAt": int(time.time())}, f, ensure_ascii=False)
        os.replace(tmp, target)
        return True


def clear_license(home):
    with _license_write_lock:
        try:
            os.remove(license_path(home))
        except OSError:
            pass


def current_status(home, now=None, fp_seed=None):
    """给前端/门控用的完整状态（含申请码）。"""
    device = fingerprint_code(seed=fp_seed)
    code = load_license_code(home)
    if not code:
        return {"enforced": enforcement_enabled(), "licensed": False, "reason": "missing",
                "message": "尚未注册", "payload": None, "deviceCode": device}
    res = verify_code(code, expect_fp=device, now=now)
    return {"enforced": enforcement_enabled(), "licensed": bool(res["ok"]),
            "reason": res["reason"], "message": res["message"],
            "payload": res["payload"], "deviceCode": device}


def is_licensed(home, now=None):
    return bool(current_status(home, now=now)["licensed"])
