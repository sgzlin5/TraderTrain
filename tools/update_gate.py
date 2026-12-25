# -*- coding: utf-8 -*-
"""TraderTrain 在线升级：清单验签、下载校验、便携版自替换与安装版 Setup 更新。

- 清单用独立 Ed25519 更新密钥签名（kid=u1）；公钥内置在客户端，不用于租约。
- 新清单包含已签名的 kind（portable/setup）与 arch（x64/arm64）字段；旧清单
  缺省按 portable/x64 兼容。
- 下载后必须 size 与 sha256 都与已验签清单一致，安装前再次校验目标构建号和文件。
- 仅打包版（sys.frozen）允许安装；开发环境可用 TT_UPDATE_ALLOW_SOURCE=1 测试。
- 便携版：暂存到目标同目录 .new，退出后替换并启动新 EXE。
- 安装版：暂存 Setup，退出后静默运行同一安装目录（/DIR）并记录退出码、日志，
  等待新版本写入启动标记；启动失败时按数据结构兼容性检查决定是否自动回退。
"""
import base64
import hashlib
import http.client
import json
import os
import platform
import re
import shutil
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import license_gate as lg
except ImportError:  # 包内导入
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import license_gate as lg

try:
    import cloud_client
except ImportError:
    cloud_client = None

try:
    from pe_arch import pe_arch, PEError
except ImportError:
    pe_arch = None

    class PEError(ValueError):
        pass

UPDATE_KID = "u1"
# 在线升级清单签名公钥（与租约签名密钥分离；私钥只在本机 %LOCALAPPDATA%/TraderTrain-update）
UPDATE_PUBLIC_KEYS = {
    "u1": "O8ZrBvUao4FyH9MBlvUS6TBiNK1rKtN9w2-sfYPD2AM",
}
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
FILE_RE = re.compile(r"^[A-Za-z0-9._-]+\.exe$")
MAX_UPDATE_BYTES = 300 * 1024 * 1024
ALLOWED_KINDS = ("portable", "setup")
ALLOWED_ARCHES = ("x64", "arm64")
DEFAULT_KIND = "portable"
DEFAULT_ARCH = "x64"
PORTABLE_ENTRY = "TraderTrain.exe"
INSTALL_LAYOUT = "install-layout.json"

_STATUS_LOCK = threading.Lock()
_ACTIVE_STATUS = {}


class UpdateError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = int(status)
        self.code = code or "update_error"
        self.message = message or "更新失败"


def _b64u_dec(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def canonical_manifest(manifest):
    body = {k: v for k, v in manifest.items() if k != "signature"}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def verify_manifest(manifest, expect_kind=None, expect_arch=None):
    if not isinstance(manifest, dict):
        raise UpdateError(502, "bad_update_manifest", "更新清单格式不正确")
    kid = str(manifest.get("kid") or UPDATE_KID)
    pub = UPDATE_PUBLIC_KEYS.get(kid)
    if not pub:
        raise UpdateError(502, "bad_update_manifest", "更新清单签名密钥未知")
    sig_text = manifest.get("signature")
    if not isinstance(sig_text, str) or not sig_text.strip():
        raise UpdateError(502, "bad_update_signature", "更新清单缺少签名")
    try:
        sig = _b64u_dec(sig_text.strip())
    except Exception:
        raise UpdateError(502, "bad_update_signature", "更新清单签名格式不正确")
    if len(sig) != 64 or not lg.ed25519_verify(_b64u_dec(pub), canonical_manifest(manifest), sig):
        raise UpdateError(502, "bad_update_signature", "更新清单签名校验失败")
    _validate_fields(manifest)
    kind = manifest_kind(manifest)
    arch = manifest_arch(manifest)
    if expect_kind and kind != expect_kind:
        raise UpdateError(502, "update_manifest_mismatch", "更新清单类型与当前客户端不匹配")
    if expect_arch and arch != expect_arch:
        raise UpdateError(502, "update_arch_mismatch", "更新清单架构与当前客户端不匹配")
    return manifest


def _validate_fields(m):
    if not isinstance(m.get("version"), str) or not m["version"].strip():
        raise UpdateError(502, "bad_update_manifest", "更新清单缺少版本号")
    if not isinstance(m.get("build"), str) or not m["build"].strip():
        raise UpdateError(502, "bad_update_manifest", "更新清单缺少构建号")
    if not isinstance(m.get("file"), str) or not FILE_RE.match(m["file"]):
        raise UpdateError(502, "bad_update_manifest", "更新清单文件名不合法")
    sha = str(m.get("sha256") or "").lower()
    if not SHA256_RE.match(sha):
        raise UpdateError(502, "bad_update_manifest", "更新清单校验值不合法")
    size = m.get("size")
    if not isinstance(size, int) or isinstance(size, bool) or size <= 0 or size > MAX_UPDATE_BYTES:
        raise UpdateError(502, "bad_update_manifest", "更新清单文件大小不合法")
    notes = m.get("notes")
    if notes is not None and not isinstance(notes, (list, str)):
        raise UpdateError(502, "bad_update_manifest", "更新说明格式不正确")
    kind = m.get("kind")
    if kind is not None and kind not in ALLOWED_KINDS:
        raise UpdateError(502, "bad_update_manifest", "更新清单类型不合法")
    arch = m.get("arch")
    if arch is not None and arch not in ALLOWED_ARCHES:
        raise UpdateError(502, "bad_update_manifest", "更新清单架构不合法")
    return m


def manifest_kind(manifest):
    return manifest.get("kind") or DEFAULT_KIND


def manifest_arch(manifest):
    return manifest.get("arch") or DEFAULT_ARCH


def current_info(root):
    build = ""
    try:
        with open(os.path.join(root, "app", "BUILD"), encoding="utf-8") as f:
            build = f.read().strip()
    except Exception:
        pass
    version = build.split("+", 1)[0] if build else ""
    return {"version": version or "0.0.0", "build": build}


def _version_key(v):
    text = str(v or "").strip()
    if text.startswith("v"):
        text = text[1:]
    main, _, pre = text.partition("-")
    nums = []
    for part in main.split("."):
        try:
            nums.append(int(part))
        except ValueError:
            nums.append(0)
    while len(nums) < 3:
        nums.append(0)
    # 正式版高于预发布版
    return (tuple(nums[:3]), 1 if not pre else 0, pre)


def is_newer(latest, current):
    lv, cv = _version_key(latest.get("version")), _version_key(current.get("version"))
    if lv != cv:
        return lv > cv
    lb, cb = str(latest.get("build") or ""), str(current.get("build") or "")
    return bool(lb) and lb != cb and lb > cb


def updates_supported():
    if getattr(sys, "frozen", False):
        return True
    return os.environ.get("TT_UPDATE_ALLOW_SOURCE") == "1"


def _frozen_exe():
    if getattr(sys, "frozen", False):
        return os.path.abspath(sys.executable)
    return ""


def _env_override(name, allowed):
    value = str(os.environ.get(name) or "").strip().lower()
    return value if value in allowed else ""


def detect_client_kind(exe_path=None):
    """Return 'setup' for installed clients, otherwise 'portable'."""
    override = _env_override("TT_UPDATE_KIND", ALLOWED_KINDS)
    if override:
        return override
    exe = os.path.abspath(exe_path or _frozen_exe() or os.environ.get("TT_UPDATE_TARGET") or "")
    if exe and os.path.isfile(exe):
        layout = os.path.join(os.path.dirname(exe), INSTALL_LAYOUT)
        try:
            with open(layout, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and data.get("kind") == "setup":
                return "setup"
        except Exception:
            pass
        # 兜底：默认安装目录中的固定入口也视为安装版（即使标记被误删）。
        if os.path.basename(exe).lower() == PORTABLE_ENTRY.lower():
            local = os.environ.get("LOCALAPPDATA") or ""
            if local:
                default_dir = os.path.join(local, "Programs", "TraderTrain")
                try:
                    if os.path.samefile(os.path.dirname(exe), default_dir):
                        return "setup"
                except Exception:
                    if os.path.normcase(os.path.dirname(exe)) == os.path.normcase(default_dir):
                        return "setup"
    return "portable"


def detect_client_arch(exe_path=None):
    """Match updates by the binary architecture of the installed/running client."""
    override = _env_override("TT_UPDATE_ARCH", ALLOWED_ARCHES)
    if override:
        return override
    exe = os.path.abspath(exe_path or _frozen_exe() or os.environ.get("TT_UPDATE_TARGET") or "")
    if exe and os.path.isfile(exe) and pe_arch is not None:
        try:
            arch = pe_arch(exe)
            if arch in ALLOWED_ARCHES:
                return arch
        except PEError:
            pass
    machine = platform.machine().lower()
    if machine in ("arm64", "aarch64"):
        return "arm64"
    return "x64"


def client_identity(exe_path=None):
    return {
        "kind": detect_client_kind(exe_path),
        "arch": detect_client_arch(exe_path),
    }


def setup_in_app_enabled():
    """安装版应用内更新默认开启。

    安装版与便携版升级路径均通过端到端验收后，按计划默认启用安装版应用内
    Setup 更新；仍可用 TT_SETUP_IN_APP_UPDATE=0 显式退回“下载 Setup 手动覆盖升级”。
    """
    raw = os.environ.get("TT_SETUP_IN_APP_UPDATE")
    if raw is None:
        return True
    return str(raw).strip().lower() not in ("0", "false", "no", "manual", "off")


def fetch_manifest(cfg=None, kind=None, arch=None):
    if cloud_client is None:
        raise UpdateError(500, "update_unavailable", "更新模块不可用")
    identity = client_identity()
    kind = kind or identity["kind"]
    arch = arch or identity["arch"]
    path = "/api/update/manifest"
    # 便携 x64 继续走旧接口，保证与旧服务端及旧客户端完全兼容；
    # 安装版和其它架构使用带 kind/arch 的查询接口。
    if kind != DEFAULT_KIND or arch != DEFAULT_ARCH:
        path += "?" + urllib.parse.urlencode({"kind": kind, "arch": arch})
    try:
        out = cloud_client.request("GET", path, cfg=cfg)
    except cloud_client.CloudError as e:
        if e.status == 404:
            raise UpdateError(503, "update_unavailable", e.message or "暂时没有适用于当前客户端的更新")
        raise UpdateError(503, "update_unavailable", f"检查更新失败：{e.message}")
    manifest = out.get("manifest") if isinstance(out, dict) else None
    return verify_manifest(manifest, expect_kind=kind, expect_arch=arch)


def check_update(root, cfg=None, kind=None, arch=None):
    current = current_info(root)
    identity = client_identity()
    kind = kind or identity["kind"]
    arch = arch or identity["arch"]
    if not updates_supported():
        return {"ok": True, "supported": False, "updateAvailable": False,
                "currentVersion": current["version"], "currentBuild": current["build"],
                "currentKind": kind, "currentArch": arch, "updateMode": kind,
                "message": "当前为源码/开发模式，不支持自动更新"}
    manifest = fetch_manifest(cfg=cfg, kind=kind, arch=arch)
    manual = kind == "setup" and not setup_in_app_enabled()
    latest = {
        "version": manifest["version"], "build": manifest["build"], "file": manifest["file"],
        "size": manifest["size"], "sha256": manifest["sha256"].lower(),
        "notes": manifest.get("notes") or [], "publishedAt": manifest.get("publishedAt") or "",
        "minVersion": manifest.get("minVersion") or "",
        "kind": manifest_kind(manifest), "arch": manifest_arch(manifest),
    }
    if manual:
        latest["manual"] = True
    try:
        base = str((cfg or cloud_client.load_config()).get("baseUrl") or "").strip().rstrip("/")
    except Exception:
        base = ""
    if kind == "setup" and base and isinstance(manifest.get("url"), str):
        latest["downloadUrl"] = base + manifest["url"]
    available = is_newer(latest, current)
    return {"ok": True, "supported": True, "updateAvailable": available,
            "currentVersion": current["version"], "currentBuild": current["build"],
            "currentKind": kind, "currentArch": arch,
            "updateMode": ("setup-manual" if manual else kind),
            "latest": latest if available else None,
            "latestVersion": latest["version"], "latestBuild": latest["build"]}


def _download_bytes(manifest, dest_path, cfg=None, progress=None):
    cfg = cfg or cloud_client.load_config()
    base = str(cfg.get("baseUrl") or "").strip().rstrip("/")
    if not base:
        raise UpdateError(503, "cloud_not_configured", "未配置更新服务器")
    url = base + "/api/update/download/" + urllib.parse.quote(manifest["file"])
    timeout = max(30.0, float(cfg.get("timeout") or 5))
    req = urllib.request.Request(url, headers={"User-Agent": "TraderTrain-Updater"})
    tmp = dest_path + ".part"

    def consume(resp):
        h = hashlib.sha256()
        total = 0
        with open(tmp, "wb") as f:
            while True:
                chunk = resp.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > manifest["size"]:
                    raise UpdateError(502, "update_size_mismatch", "更新包大小与清单不一致")
                f.write(chunk)
                h.update(chunk)
                if progress:
                    try:
                        progress(total, manifest["size"])
                    except Exception:
                        pass
        if total < manifest["size"] and resp.headers.get("Content-Length") == str(manifest["size"]):
            raise http.client.IncompleteRead(b"", manifest["size"] - total)
        return total, h.hexdigest()

    try:
        try:
            (total, digest), _ = cloud_client.exchange(req, cfg, timeout, consume, retry_safe=True)
        except urllib.error.HTTPError as e:
            e.close()
            raise UpdateError(502, "update_download_failed", f"下载更新包失败（HTTP {e.code}）") from e
        except (urllib.error.URLError, ConnectionError, TimeoutError, ssl.SSLError,
                http.client.HTTPException, cloud_client.CloudError) as e:
            raise UpdateError(502, "update_download_failed", "无法连接或读取更新服务器，请检查网络后重试") from e
        if total != manifest["size"]:
            raise UpdateError(502, "update_size_mismatch", "更新包大小与清单不一致")
        if digest != manifest["sha256"].lower():
            raise UpdateError(502, "update_sha_mismatch", "更新包校验失败，已丢弃")
        os.replace(tmp, dest_path)
        return {"path": dest_path, "size": total, "sha256": digest}
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def pending_path(home):
    return os.path.join(home, "updates", "pending.json")


def state_path(home):
    return os.path.join(home, "updates", "state.json")


def status_path(home):
    return os.path.join(home, "updates", "status.json")


def _read_json(path):
    try:
        # PowerShell 5.1 Set-Content -Encoding UTF8 writes a BOM; accept both.
        with open(path, encoding="utf-8-sig") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _write_json_atomic(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _set_status(home, phase, **extra):
    now = time.time()
    with _STATUS_LOCK:
        prev = _ACTIVE_STATUS.get(os.path.abspath(home), {})
        if prev.get("phase") == phase and phase == "downloading":
            data = dict(prev)
        else:
            data = {}
        data.update(extra)
        data["phase"] = phase
        data["updatedAt"] = int(now)
        data.setdefault("startedAt", int(now))
        _ACTIVE_STATUS[os.path.abspath(home)] = data
    try:
        _write_json_atomic(status_path(home), data)
    except Exception:
        pass
    return data


def _get_active_status(home):
    with _STATUS_LOCK:
        data = _ACTIVE_STATUS.get(os.path.abspath(home))
        return dict(data) if data else None


def _save_state(home, state):
    state["updatedAt"] = _now_iso()
    _write_json_atomic(state_path(home), state)
    return state


def _load_state(home):
    state = _read_json(state_path(home)) or {}
    target = state.get("target") if isinstance(state.get("target"), dict) else {}
    result = _read_json(target.get("resultPath") or "") if target.get("resultPath") else None
    if result:
        for key in ("phase", "stage", "error", "message", "setupExitCode", "logPath",
                    "rollback", "verifiedBuild", "finishedAt"):
            if key in result and result[key] not in (None, ""):
                state[key] = result[key]
    return state


def download_update(home, root, cfg=None, expected_build=None):
    if not updates_supported():
        raise UpdateError(400, "update_unsupported", "当前为源码/开发模式，不支持在线更新")
    identity = client_identity()
    kind, arch = identity["kind"], identity["arch"]
    try:
        manifest = fetch_manifest(cfg=cfg, kind=kind, arch=arch)
    except UpdateError as e:
        _set_status(home, "failed", stage="check", code=e.code, message=e.message)
        raise
    current = current_info(root)
    if expected_build and str(expected_build) != manifest["build"]:
        raise UpdateError(409, "update_target_changed", "更新目标已变化，请重新检查更新")
    if not is_newer(manifest, current):
        raise UpdateError(400, "no_update", "当前已是最新版本")
    updates_dir = os.path.join(home, "updates")
    os.makedirs(updates_dir, exist_ok=True)
    dest = os.path.join(updates_dir, manifest["file"])
    _set_status(home, "downloading", downloaded=0, total=manifest["size"], build=manifest["build"],
                kind=manifest_kind(manifest), arch=manifest_arch(manifest), stage="download")

    def on_progress(done, total):
        with _STATUS_LOCK:
            data = _ACTIVE_STATUS.get(os.path.abspath(home), {})
            data.update({"phase": "downloading", "downloaded": int(done), "total": int(total),
                         "build": manifest["build"], "updatedAt": int(time.time())})
            _ACTIVE_STATUS[os.path.abspath(home)] = data

    try:
        info = _download_bytes(manifest, dest, cfg=cfg, progress=on_progress)
    except UpdateError as e:
        _set_status(home, "failed", stage="download", code=e.code, message=e.message,
                    build=manifest["build"], downloaded=0, total=manifest["size"])
        raise
    _set_status(home, "ready", stage="download", downloaded=info["size"], total=info["size"],
                build=manifest["build"], kind=manifest_kind(manifest), arch=manifest_arch(manifest),
                code="", message="")
    pending = {"manifest": manifest, "file": info["path"], "downloadedAt": int(time.time()),
               "expectedBuild": manifest["build"], "size": info["size"], "sha256": info["sha256"]}
    _write_json_atomic(pending_path(home), pending)
    return {"ok": True, "version": manifest["version"], "build": manifest["build"],
            "file": manifest["file"], "path": info["path"], "size": info["size"],
            "sha256": info["sha256"], "kind": manifest_kind(manifest),
            "arch": manifest_arch(manifest), "notes": manifest.get("notes") or []}


def _target_exe():
    if os.environ.get("TT_UPDATE_ALLOW_SOURCE") == "1" and os.environ.get("TT_UPDATE_TARGET"):
        return os.path.abspath(os.environ["TT_UPDATE_TARGET"])
    if getattr(sys, "frozen", False):
        return os.path.abspath(sys.executable)
    raise UpdateError(400, "update_unsupported", "当前为源码/开发模式，不支持安装更新")


def _sha256_file(path):
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        while True:
            chunk = f.read(256 * 1024)
            if not chunk:
                break
            size += len(chunk)
            h.update(chunk)
    return size, h.hexdigest()


def _read_db_version(root):
    try:
        with open(os.path.join(root, "app", "src", "db.js"), encoding="utf-8") as f:
            text = f.read()
        m = re.search(r"\bDB_VERSION\s*=\s*(\d+)", text)
        if m:
            return int(m.group(1))
    except Exception:
        pass
    data = _read_json(os.path.join(root if root else "", "data-schema.json"))
    if data and isinstance(data.get("dbVersion"), int):
        return data["dbVersion"]
    return 3


def _read_previous_layout(exe_path):
    dirname = os.path.dirname(exe_path)
    return _read_json(os.path.join(dirname, INSTALL_LAYOUT)) or {}


def _previous_db_version(layout, root):
    schema = layout.get("dataSchema") if isinstance(layout, dict) else None
    if isinstance(schema, dict) and isinstance(schema.get("dbVersion"), int):
        return schema["dbVersion"]
    if isinstance(layout, dict) and isinstance(layout.get("dataVersion"), int):
        return layout["dataVersion"]
    return _read_db_version(root)


def _safe_name(text):
    return re.sub(r"[^A-Za-z0-9._-]+", "_", str(text or "update"))[:80]


def _ps_detached():
    flags = 0
    if os.name == "nt":
        # 注意：PowerShell 在 DETACHED_PROCESS 下会立即以 0 退出而不执行脚本；
        # 使用独立进程组 + 隐藏窗口，父进程退出后子进程继续运行。
        flags = (getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
                 | getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return flags


def _spawn_powershell(script, args, cwd):
    try:
        subprocess.Popen(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
             "-File", script] + [str(a) for a in args],
            cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=_ps_detached(), close_fds=True)
    except Exception:
        raise UpdateError(500, "update_launch_failed", "启动更新程序失败，请手动重新安装或重试")


PORTABLE_UPDATE_SCRIPT = r"""param(
  [Parameter(Mandatory=$true)][string]$Staged,
  [Parameter(Mandatory=$true)][string]$Target,
  [string]$Backup = "",
  [string]$HomeDir = "",
  [string]$ExpectedBuild = "",
  [int]$OldPid = 0,
  [string]$Result = "",
  [int]$PreviousDbVersion = 0,
  [int]$RetryCount = 120
)
$ErrorActionPreference = 'Continue'
function Write-UpdateResult([hashtable]$fields) {
  if (-not $Result) { return }
  try {
    $dir = Split-Path -Parent $Result
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $obj = [ordered]@{}
    foreach ($k in $fields.Keys) { $obj[$k] = $fields[$k] }
    $obj['finishedAt'] = [DateTimeOffset]::UtcNow.ToString('o')
    ($obj | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $Result -Encoding UTF8
  } catch {}
}
function Write-UpdateState([string]$phase, [string]$message = "") {
  if (-not $HomeDir) { return }
  try {
    $sp = Join-Path (Join-Path $HomeDir 'updates') 'state.json'
    if (Test-Path -LiteralPath $sp) {
      $st = Get-Content -LiteralPath $sp -Raw -Encoding UTF8 | ConvertFrom-Json
      $st.phase = $phase
      if ($message) { $st.error = $message }
      $st.updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
      ($st | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $sp -Encoding UTF8
    }
  } catch {}
}
function Test-DataSchemaCompatible() {
  if (-not $HomeDir -or $PreviousDbVersion -le 0) { return $true }
  try {
    $ds = Join-Path $HomeDir 'data-schema.json'
    if (-not (Test-Path -LiteralPath $ds)) { return $true }
    $cur = Get-Content -LiteralPath $ds -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $cur.dbVersion -and [int]$cur.dbVersion -gt $PreviousDbVersion) { return $false }
  } catch {}
  return $true
}
function Start-Client([string]$exe) {
  try { Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null } catch {}
}
if ($OldPid -gt 0) {
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 400
  }
  if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {
    Write-UpdateResult @{ phase = 'failed'; stage = 'wait_exit'; error = 'client_exit_timeout'; message = '旧版本客户端未在超时时间内退出' }
    exit 2
  }
}
$replaced = $false
if ($RetryCount -lt 1) { $RetryCount = 1 }
for ($attempt = 0; $attempt -lt $RetryCount; $attempt++) {
  try {
    [System.IO.File]::Replace($Staged, $Target, [NullString]::Value)
    $replaced = $true
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
if (-not $replaced) {
  Write-UpdateState 'failed' 'update_replace_failed'
  if ($Result) { Write-UpdateResult @{ phase = 'failed'; stage = 'replace'; error = 'update_replace_failed'; message = '无法替换正在使用的程序文件（文件占用或权限不足）' } }
  Start-Client $Target
  Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
  exit 1
}
$newProc = $null
try {
  $newProc = Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target) -PassThru
} catch { $newProc = $null }
$started = $false
if ($newProc -ne $null) {
  $deadline = (Get-Date).AddSeconds(45)
  while ((Get-Date) -lt $deadline) {
    if ($newProc.HasExited) { break }
    if ($HomeDir -and $ExpectedBuild) {
      $marker = Join-Path (Join-Path $HomeDir 'updates') 'last-start.json'
      if (Test-Path -LiteralPath $marker) {
        try {
          $m = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($m.build -eq $ExpectedBuild) { $started = $true; break }
        } catch {}
      }
    }
    Start-Sleep -Milliseconds 400
  }
}
if (-not $ExpectedBuild -or $started) {
  Write-UpdateState 'succeeded' ''
  if ($Result) { Write-UpdateResult @{ phase = 'succeeded'; stage = 'started'; verifiedBuild = $ExpectedBuild } }
  Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
  exit 0
}
if ($newProc -ne $null -and -not $newProc.HasExited) {
  try { Stop-Process -Id $newProc.Id -Force -ErrorAction SilentlyContinue } catch {}
}
if (-not (Test-DataSchemaCompatible)) {
  Write-UpdateState 'rollback_blocked' 'data_schema_incompatible'
  if ($Result) { Write-UpdateResult @{ phase = 'rollback_blocked'; stage = 'startup'; error = 'data_schema_incompatible'; message = '新版本未能正常启动，且本地数据已升级，旧版本可能无法读取，已停止自动回退' } }
  exit 3
}
if ($Backup -and (Test-Path -LiteralPath $Backup)) {
  $restored = $false
  for ($i = 0; $i -lt 40; $i++) {
    try { Copy-Item -LiteralPath $Backup -Destination $Target -Force; $restored = $true; break }
    catch { Start-Sleep -Milliseconds 500 }
  }
  if ($restored) {
    Start-Client $Target
    Write-UpdateState 'rolled_back' 'new_version_startup_failed'
    if ($Result) { Write-UpdateResult @{ phase = 'rolled_back'; stage = 'startup'; error = 'new_version_startup_failed'; message = '新版本启动失败，已恢复上一版本'; rollback = $true } }
    Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
    exit 0
  }
}
Write-UpdateState 'failed' 'new_version_startup_failed'
if ($Result) { Write-UpdateResult @{ phase = 'failed'; stage = 'startup'; error = 'new_version_startup_failed'; message = '新版本启动失败，且未能自动恢复上一版本' } }
Start-Client $Target
Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
exit 1
"""


SETUP_UPDATE_SCRIPT = r"""param(
  [int]$OldPid = 0,
  [string]$Setup = "",
  [string]$InstallDir = "",
  [string]$Exe = "",
  [string]$Log = "",
  [string]$Result = "",
  [string]$HomeDir = "",
  [string]$ExpectedBuild = "",
  [string]$ExpectedSha256 = "",
  [string]$Backup = "",
  [string]$PreviousLayout = "",
  [int]$PreviousDbVersion = 0
)
$ErrorActionPreference = 'Continue'
function Write-UpdateResult([hashtable]$fields) {
  if (-not $Result) { return }
  try {
    $dir = Split-Path -Parent $Result
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $obj = [ordered]@{}
    foreach ($k in $fields.Keys) { $obj[$k] = $fields[$k] }
    $obj['finishedAt'] = [DateTimeOffset]::UtcNow.ToString('o')
    ($obj | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $Result -Encoding UTF8
  } catch {}
}
function Write-UpdateState([string]$phase, [string]$message = "", [int]$exitCode = -999) {
  if (-not $HomeDir) { return }
  try {
    $sp = Join-Path (Join-Path $HomeDir 'updates') 'state.json'
    if (Test-Path -LiteralPath $sp) {
      $st = Get-Content -LiteralPath $sp -Raw -Encoding UTF8 | ConvertFrom-Json
      $st.phase = $phase
      if ($message) { $st.error = $message }
      if ($exitCode -ne -999) { $st.setupExitCode = $exitCode }
      $st.updatedAt = [DateTimeOffset]::UtcNow.ToString('o')
      ($st | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $sp -Encoding UTF8
    }
  } catch {}
}
function Test-DataSchemaCompatible() {
  if (-not $HomeDir -or $PreviousDbVersion -le 0) { return $true }
  try {
    $ds = Join-Path $HomeDir 'data-schema.json'
    if (-not (Test-Path -LiteralPath $ds)) { return $true }
    $cur = Get-Content -LiteralPath $ds -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $cur.dbVersion -and [int]$cur.dbVersion -gt $PreviousDbVersion) { return $false }
  } catch {}
  return $true
}
function Start-Client([string]$exe) {
  try {
    if ($exe -and (Test-Path -LiteralPath $exe)) {
      Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) | Out-Null
    }
  } catch {}
}
function SetupFailureMessage([int]$code) {
  if ($code -eq 1) { return '用户取消了安装' }
  if ($code -eq 2) { return '安装程序发生致命错误' }
  return ('安装程序失败，退出码 ' + $code)
}
if ($OldPid -gt 0) {
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 400
  }
  if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {
    Write-UpdateState 'failed' 'client_exit_timeout'
    Write-UpdateResult @{ phase = 'failed'; stage = 'wait_exit'; error = 'client_exit_timeout'; message = '旧版本客户端未在超时时间内退出' }
    exit 2
  }
}
$actualSha = ''
try { $actualSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $Setup).Hash.ToLower() } catch {}
if (-not $actualSha -or $actualSha -ne $ExpectedSha256.ToLower()) {
  Write-UpdateState 'failed' 'update_sha_mismatch'
  Write-UpdateResult @{ phase = 'failed'; stage = 'verify'; error = 'update_sha_mismatch'; message = '安装包校验失败，请重新下载'; logPath = $Log }
  Start-Client $Exe
  exit 1
}
Write-UpdateState 'installing' ''
$argline = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /DIR="' + $InstallDir + '" /LOG="' + $Log + '"'
$setupCode = 2
try {
  $p = Start-Process -FilePath $Setup -ArgumentList $argline -Wait -PassThru
  $setupCode = [int]$p.ExitCode
} catch {
  $setupCode = 2
}
if ($setupCode -ne 0) {
  $msg = SetupFailureMessage $setupCode
  Write-UpdateState 'failed' ('setup_exit_' + $setupCode) $setupCode
  Write-UpdateResult @{ phase = 'failed'; stage = 'setup'; error = ('setup_exit_' + $setupCode); message = $msg; setupExitCode = $setupCode; logPath = $Log }
  Start-Client $Exe
  exit $setupCode
}
$newProc = $null
try {
  $newProc = Start-Process -FilePath $Exe -WorkingDirectory $InstallDir -PassThru
} catch { $newProc = $null }
$started = $false
if ($newProc -ne $null) {
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    if ($newProc.HasExited) { break }
    $marker = Join-Path (Join-Path $HomeDir 'updates') 'last-start.json'
    if (Test-Path -LiteralPath $marker) {
      try {
        $m = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($m.build -eq $ExpectedBuild) { $started = $true; break }
      } catch {}
    }
    Start-Sleep -Milliseconds 400
  }
}
if ($started) {
  Write-UpdateState 'succeeded' '' 0
  Write-UpdateResult @{ phase = 'succeeded'; stage = 'started'; setupExitCode = 0; logPath = $Log; verifiedBuild = $ExpectedBuild }
  Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
  exit 0
}
if ($newProc -ne $null -and -not $newProc.HasExited) {
  try { Stop-Process -Id $newProc.Id -Force -ErrorAction SilentlyContinue } catch {}
}
if (-not (Test-DataSchemaCompatible)) {
  Write-UpdateState 'rollback_blocked' 'data_schema_incompatible' 0
  Write-UpdateResult @{ phase = 'rollback_blocked'; stage = 'startup'; error = 'data_schema_incompatible'; message = '新版本启动失败，且本地数据已升级，旧版本可能无法读取，已停止自动回退'; setupExitCode = 0; logPath = $Log; verifiedBuild = $ExpectedBuild }
  exit 3
}
if ($Backup -and (Test-Path -LiteralPath $Backup)) {
  $restored = $false
  for ($i = 0; $i -lt 60; $i++) {
    try { Copy-Item -LiteralPath $Backup -Destination $Exe -Force; $restored = $true; break }
    catch { Start-Sleep -Milliseconds 500 }
  }
  if ($restored) {
    if ($PreviousLayout -and (Test-Path -LiteralPath $PreviousLayout)) {
      try { Copy-Item -LiteralPath $PreviousLayout -Destination (Join-Path $InstallDir 'install-layout.json') -Force } catch {}
    }
    Start-Client $Exe
    Write-UpdateState 'rolled_back' 'new_version_startup_failed' 0
    Write-UpdateResult @{ phase = 'rolled_back'; stage = 'startup'; error = 'new_version_startup_failed'; message = '新版本启动失败，已恢复上一版本'; setupExitCode = 0; logPath = $Log; rollback = $true }
    Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
    exit 0
  }
}
Write-UpdateState 'failed' 'new_version_startup_failed' 0
Write-UpdateResult @{ phase = 'failed'; stage = 'startup'; error = 'new_version_startup_failed'; message = '新版本启动失败，且未能自动恢复上一版本'; setupExitCode = 0; logPath = $Log }
Start-Client $Exe
Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
exit 1
"""


ROLLBACK_SCRIPT = r"""param(
  [int]$OldPid = 0,
  [string]$Target = "",
  [string]$Backup = "",
  [string]$Layout = "",
  [string]$LayoutDest = "",
  [string]$Result = ""
)
$ErrorActionPreference = 'Continue'
if ($OldPid -gt 0) {
  $deadline = (Get-Date).AddSeconds(120)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 400
  }
}
$restored = $false
for ($i = 0; $i -lt 120; $i++) {
  try {
    Copy-Item -LiteralPath $Backup -Destination $Target -Force
    $restored = $true
    break
  } catch { Start-Sleep -Milliseconds 500 }
}
if ($restored) {
  if ($Layout -and $LayoutDest -and (Test-Path -LiteralPath $Layout)) {
    try { Copy-Item -LiteralPath $Layout -Destination $LayoutDest -Force } catch {}
  }
  try { Start-Process -FilePath $Target -WorkingDirectory (Split-Path -Parent $Target) | Out-Null } catch {}
}
if ($Result) {
  try {
    $obj = [ordered]@{ phase = $(if ($restored) { 'rolling_back' } else { 'failed' }); restored = $restored; finishedAt = [DateTimeOffset]::UtcNow.ToString('o') }
    ($obj | ConvertTo-Json -Depth 4) | Set-Content -LiteralPath $Result -Encoding UTF8
  } catch {}
}
Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
if ($restored) { exit 0 } else { exit 1 }
"""


def _copy_verified(src, dest, manifest):
    try:
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        shutil.copy2(src, dest)
    except Exception:
        raise UpdateError(500, "update_stage_failed", "写入更新包失败，请检查磁盘空间或权限")
    size, digest = _sha256_file(dest)
    if size != manifest["size"] or digest != manifest["sha256"].lower():
        try:
            os.remove(dest)
        except OSError:
            pass
        raise UpdateError(502, "update_sha_mismatch", "暂存安装包校验失败，请重新下载")


def stage_install(home, root, expected_build=None):
    """校验已下载更新并准备安装脚本；返回 (script_path, target, manifest)。"""
    if not updates_supported():
        raise UpdateError(400, "update_unsupported", "当前为源码/开发模式，不支持安装更新")
    try:
        with open(pending_path(home), encoding="utf-8") as f:
            pending = json.load(f)
    except Exception:
        raise UpdateError(400, "no_pending_update", "还没有下载更新，请先检查并下载")
    identity = client_identity()
    kind, arch = identity["kind"], identity["arch"]
    manifest = verify_manifest(pending.get("manifest"), expect_kind=kind, expect_arch=arch)
    if manifest_kind(manifest) not in ALLOWED_KINDS or manifest_arch(manifest) not in ALLOWED_ARCHES:
        raise UpdateError(502, "bad_update_manifest", "更新清单类型不合法")
    if expected_build and str(expected_build) != manifest["build"]:
        raise UpdateError(409, "update_target_changed", "更新目标已变化，请重新检查更新")
    if pending.get("expectedBuild") and pending["expectedBuild"] != manifest["build"]:
        raise UpdateError(409, "update_target_changed", "更新目标已变化，请重新检查更新")
    src = pending.get("file") or ""
    if not src or not os.path.isfile(src):
        _set_status(home, "failed", stage="stage", code="no_pending_update", message="更新包不存在，请重新下载")
        raise UpdateError(400, "no_pending_update", "更新包不存在，请重新下载")
    size, digest = _sha256_file(src)
    if size != manifest["size"] or digest != manifest["sha256"].lower():
        _set_status(home, "failed", stage="verify", code="update_sha_mismatch", message="更新包校验失败，请重新下载")
        raise UpdateError(502, "update_sha_mismatch", "更新包校验失败，请重新下载")
    target = _target_exe()
    if not target.lower().endswith(".exe") or not os.path.isfile(target):
        raise UpdateError(400, "update_target_missing", "找不到当前程序文件，无法自动更新")
    current = current_info(root)
    if not is_newer(manifest, current):
        raise UpdateError(400, "no_update", "当前已是最新版本")
    updates_dir = os.path.join(home, "updates")
    os.makedirs(updates_dir, exist_ok=True)
    old_build = _safe_name(current["build"] or "old")
    backup = os.path.join(updates_dir, f"backup-{old_build}-{arch}.exe")
    try:
        if not os.path.exists(backup):
            shutil.copy2(target, backup)
    except Exception:
        raise UpdateError(500, "update_stage_failed", "保存上一版本备份失败，请检查磁盘空间或权限")
    result_path = os.path.join(updates_dir, "update-result.json")
    try:
        os.remove(result_path)
    except OSError:
        pass
    previous_layout = _read_previous_layout(target)
    prev_db = _previous_db_version(previous_layout, root)
    ts = time.strftime("%Y%m%d-%H%M%S", time.localtime())
    state = {
        "phase": "staged", "kind": kind, "arch": arch,
        "startedAt": _now_iso(), "updatedAt": _now_iso(),
        "current": {"version": current["version"], "build": current["build"]},
        "target": {
            "version": manifest["version"], "build": manifest["build"],
            "file": manifest["file"], "size": manifest["size"], "sha256": manifest["sha256"].lower(),
            "executable": target, "resultPath": result_path,
        },
        "previous": {
            "version": current["version"], "build": current["build"],
            "executable": target, "backupPath": backup,
            "layoutPath": os.path.join(updates_dir, "previous-layout.json"),
            "dataSchema": {"dbVersion": prev_db},
        },
    }
    if kind == "portable":
        staged = target + ".new"
        _copy_verified(src, staged, manifest)
        state["target"]["stagedPath"] = staged
        script = os.path.join(updates_dir, "apply-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(PORTABLE_UPDATE_SCRIPT)
        state["target"]["scriptPath"] = script
        state["target"]["logPath"] = ""
    else:
        install_dir = os.path.dirname(target)
        if os.path.basename(target).lower() != PORTABLE_ENTRY.lower():
            raise UpdateError(400, "update_target_missing", "安装目录入口应为 TraderTrain.exe")
        staged = os.path.join(updates_dir, f"setup-{_safe_name(manifest['build'])}-{arch}.exe")
        _copy_verified(src, staged, manifest)
        layout_dst = os.path.join(updates_dir, "previous-layout.json")
        if previous_layout:
            try:
                _write_json_atomic(layout_dst, previous_layout)
            except Exception:
                pass
        log_path = os.path.join(updates_dir, f"setup-install-{ts}.log")
        script = os.path.join(updates_dir, "apply-setup-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(SETUP_UPDATE_SCRIPT)
        state["target"].update({
            "stagedPath": staged, "installDir": install_dir, "logPath": log_path,
            "scriptPath": script, "previousLayout": layout_dst,
        })
    _save_state(home, state)
    _set_status(home, "staged", stage="stage", build=manifest["build"],
                kind=kind, arch=arch, downloaded=manifest["size"], total=manifest["size"],
                code="", message="", logPath=state["target"].get("logPath") or "")
    return script, target, manifest


def install_update(home, root, exit_delay=1.5, expected_build=None):
    script, target, manifest = stage_install(home, root, expected_build=expected_build)
    state = _load_state(home)
    kind = manifest_kind(manifest)
    target_info = state.get("target") or {}
    previous = state.get("previous") or {}
    result_path = target_info.get("resultPath") or os.path.join(home, "updates", "update-result.json")
    prev_db = int((previous.get("dataSchema") or {}).get("dbVersion") or _read_db_version(root))
    if kind == "portable":
        args = [
            "-Staged", target_info.get("stagedPath") or (target + ".new"),
            "-Target", target,
            "-Backup", previous.get("backupPath") or "",
            "-HomeDir", home,
            "-ExpectedBuild", manifest["build"],
            "-OldPid", str(os.getpid()),
            "-Result", result_path,
            "-PreviousDbVersion", str(prev_db),
        ]
    else:
        args = [
            "-OldPid", str(os.getpid()),
            "-Setup", target_info.get("stagedPath") or "",
            "-InstallDir", target_info.get("installDir") or os.path.dirname(target),
            "-Exe", target,
            "-Log", target_info.get("logPath") or "",
            "-Result", result_path,
            "-HomeDir", home,
            "-ExpectedBuild", manifest["build"],
            "-ExpectedSha256", manifest["sha256"].lower(),
            "-Backup", previous.get("backupPath") or "",
            "-PreviousLayout", target_info.get("previousLayout") or "",
            "-PreviousDbVersion", str(prev_db),
        ]
    try:
        _spawn_powershell(script, args, os.path.dirname(script))
    except UpdateError:
        _set_status(home, "failed", stage="launch", code="update_launch_failed",
                    message="启动更新程序失败，请重试或手动安装")
        raise
    state["phase"] = "installing"
    _save_state(home, state)
    _set_status(home, "installing", stage="install", build=manifest["build"], kind=kind,
                arch=manifest_arch(manifest), code="", message="",
                logPath=target_info.get("logPath") or "")
    if exit_delay is not None:
        threading.Timer(float(exit_delay), lambda: os._exit(0)).start()
    return {"ok": True, "version": manifest["version"], "build": manifest["build"],
            "kind": kind, "arch": manifest_arch(manifest), "restarting": True,
            "logPath": target_info.get("logPath") or ""}


def record_startup(home, build=None):
    """Called by the desktop entry after startup; verifies build and reconciles update state."""
    if build is None:
        try:
            with open(os.path.join(home, "app", "BUILD"), encoding="utf-8") as f:
                build = f.read().strip()
        except Exception:
            build = ""
    version = build.split("+", 1)[0] if build else ""
    identity = client_identity()
    now = _now_iso()
    marker = {"build": build, "version": version, "kind": identity["kind"],
              "arch": identity["arch"], "startedAt": now}
    try:
        _write_json_atomic(os.path.join(home, "updates", "last-start.json"), marker)
    except Exception:
        pass
    try:
        db_version = _read_db_version(home)
        _write_json_atomic(os.path.join(home, "data-schema.json"),
                           {"dbVersion": db_version, "build": build, "updatedAt": now})
    except Exception:
        pass
    state = _load_state(home)
    if state:
        target = state.get("target") if isinstance(state.get("target"), dict) else {}
        previous = state.get("previous") if isinstance(state.get("previous"), dict) else {}
        phase = state.get("phase")
        if build and target.get("build") == build and phase in ("staged", "installing", "succeeded"):
            state["phase"] = "succeeded"
            state["verifiedAt"] = now
            _save_state(home, state)
            try:
                os.remove(pending_path(home))
            except OSError:
                pass
            _set_status(home, "succeeded", stage="started", build=build,
                        kind=state.get("kind") or identity["kind"], code="", message="")
        elif build and previous.get("build") == build and phase in ("rolling_back", "installing", "rolled_back"):
            if phase in ("rolling_back",):
                state["phase"] = "rolled_back"
                state["error"] = "manual_rollback"
                state["verifiedAt"] = now
                _save_state(home, state)
                _set_status(home, "rolled_back", stage="rollback", build=build,
                            kind=state.get("kind") or identity["kind"], code="rolled_back",
                            message="已恢复到上一已验证版本")
        if state.get("phase") in ("failed", "rolled_back", "rollback_blocked"):
            _set_status(
                home, state.get("phase"),
                stage=state.get("stage") or "startup",
                build=build or "",
                kind=state.get("kind") or identity["kind"],
                code=state.get("error") or state.get("phase"),
                message=state.get("message") or ("已恢复到上一已验证版本" if state.get("phase") == "rolled_back" else ""),
                logPath=state.get("logPath") or "",
            )
    return marker


def update_status(home, root=None):
    root = root or home
    state = _load_state(home)
    active = _get_active_status(home)
    persisted = _read_json(status_path(home)) or {}
    phase = (active or {}).get("phase")
    if not active or phase in ("succeeded", "failed", "rolled_back", "rollback_blocked"):
        status = active or persisted or {}
    else:
        status = active
    result = {}
    if state:
        result = {
            "phase": state.get("phase") or "",
            "stage": state.get("stage") or "",
            "error": state.get("error") or "",
            "message": state.get("message") or "",
            "setupExitCode": state.get("setupExitCode"),
            "logPath": state.get("logPath") or ((state.get("target") or {}).get("logPath") if isinstance(state.get("target"), dict) else ""),
            "rollback": bool(state.get("rollback")),
            "target": {k: (state.get("target") or {}).get(k) for k in ("version", "build", "file")},
            "previous": {k: (state.get("previous") or {}).get(k) for k in ("version", "build")},
            "updatedAt": state.get("updatedAt") or "",
        }
        prev = state.get("previous") if isinstance(state.get("previous"), dict) else {}
        backup = prev.get("backupPath") or ""
        prev_db = int((prev.get("dataSchema") or {}).get("dbVersion") or 0) if isinstance(prev.get("dataSchema"), dict) else 0
        current_schema = _read_json(os.path.join(home, "data-schema.json")) or {}
        cur_db = int(current_schema.get("dbVersion") or 0) if isinstance(current_schema, dict) else 0
        compatible = not (prev_db > 0 and cur_db > prev_db)
        result["canRollback"] = bool(backup and os.path.isfile(backup) and compatible)
        result["rollbackBlockedReason"] = "" if compatible else "数据已由新版本升级，旧版本可能无法读取"
        result["canRetry"] = True
    return {
        "ok": True,
        "currentVersion": current_info(root)["version"],
        "currentBuild": current_info(root)["build"],
        "pending": os.path.isfile(pending_path(home)),
        "status": status,
        "lastUpdate": result,
    }


def recover_update(home, root, action="rollback", exit_delay=1.5):
    action = str(action or "").strip().lower()
    if action == "retry":
        _set_status(home, "idle", stage="", code="", message="")
        return {"ok": True, "action": "retry", "message": "请重新检查更新并重试"}
    if action != "rollback":
        raise UpdateError(400, "bad_request", "不支持的恢复操作")
    state = _load_state(home)
    prev = state.get("previous") if isinstance(state.get("previous"), dict) else {}
    backup = prev.get("backupPath") or ""
    if not backup or not os.path.isfile(backup):
        raise UpdateError(409, "no_backup", "找不到上一版本的备份，无法恢复")
    current_schema = _read_json(os.path.join(home, "data-schema.json")) or {}
    cur_db = int(current_schema.get("dbVersion") or 0) if isinstance(current_schema, dict) else 0
    prev_schema = prev.get("dataSchema") if isinstance(prev.get("dataSchema"), dict) else {}
    prev_db = int(prev_schema.get("dbVersion") or 0)
    if prev_db > 0 and cur_db > prev_db:
        raise UpdateError(409, "rollback_incompatible",
                          "本地数据已由新版本升级，上一版本可能无法读取，不能直接恢复；请重新安装新版本或重试更新")
    target = prev.get("executable") or _target_exe()
    if not os.path.isfile(target):
        raise UpdateError(400, "update_target_missing", "找不到当前程序文件，无法恢复")
    updates_dir = os.path.join(home, "updates")
    os.makedirs(updates_dir, exist_ok=True)
    script = os.path.join(updates_dir, "apply-rollback.ps1")
    with open(script, "w", encoding="utf-8-sig") as f:
        f.write(ROLLBACK_SCRIPT)
    result_path = os.path.join(updates_dir, "rollback-result.json")
    try:
        os.remove(result_path)
    except OSError:
        pass
    state = dict(state)
    state["phase"] = "rolling_back"
    state["error"] = ""
    state["rollbackResultPath"] = result_path
    _save_state(home, state)
    layout_src = prev.get("layoutPath") or ""
    if not (layout_src and os.path.isfile(layout_src)):
        layout_src = ""
    layout_dest = os.path.join(os.path.dirname(target), INSTALL_LAYOUT)
    args = ["-OldPid", str(os.getpid()), "-Target", target, "-Backup", backup,
            "-Layout", layout_src, "-LayoutDest", layout_dest, "-Result", result_path]
    _spawn_powershell(script, args, updates_dir)
    _set_status(home, "rolling_back", stage="rollback", code="", message="正在恢复上一版本")
    if exit_delay is not None:
        threading.Timer(float(exit_delay), lambda: os._exit(0)).start()
    return {"ok": True, "action": "rollback", "restarting": True,
            "previous": {"version": prev.get("version"), "build": prev.get("build")}}
