# -*- coding: utf-8 -*-
"""TraderTrain 在线升级：清单验签、下载校验、Windows 自替换。

- 清单用独立 Ed25519 更新密钥签名（kid=u1）；公钥内置在客户端，不用于租约。
- 下载后必须 size 与 sha256 都与已验签清单一致。
- 仅打包版（sys.frozen）允许安装；开发环境可用 TT_UPDATE_ALLOW_SOURCE=1 测试。
- 自替换：把新 exe 暂存到目标同目录 .new，等待进程退出后替换并启动新 exe。
"""
import base64
import hashlib
import http.client
import json
import os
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

UPDATE_KID = "u1"
# 在线升级清单签名公钥（与租约签名密钥分离；私钥只在本机 %LOCALAPPDATA%/TraderTrain-update）
UPDATE_PUBLIC_KEYS = {
    "u1": "O8ZrBvUao4FyH9MBlvUS6TBiNK1rKtN9w2-sfYPD2AM",
}
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
FILE_RE = re.compile(r"^[A-Za-z0-9._-]+\.exe$")
MAX_UPDATE_BYTES = 300 * 1024 * 1024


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


def verify_manifest(manifest):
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
    return m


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


def fetch_manifest(cfg=None):
    if cloud_client is None:
        raise UpdateError(500, "update_unavailable", "更新模块不可用")
    try:
        out = cloud_client.request("GET", "/api/update/manifest", cfg=cfg)
    except cloud_client.CloudError as e:
        raise UpdateError(503, "update_unavailable", e.message if e.status == 404 else f"检查更新失败：{e.message}")
    manifest = out.get("manifest") if isinstance(out, dict) else None
    return verify_manifest(manifest)


def check_update(root, cfg=None):
    current = current_info(root)
    if not updates_supported():
        return {"ok": True, "supported": False, "updateAvailable": False,
                "currentVersion": current["version"], "currentBuild": current["build"],
                "message": "当前为源码/开发模式，不支持自动更新"}
    manifest = fetch_manifest(cfg=cfg)
    latest = {
        "version": manifest["version"], "build": manifest["build"], "file": manifest["file"],
        "size": manifest["size"], "sha256": manifest["sha256"].lower(),
        "notes": manifest.get("notes") or [], "publishedAt": manifest.get("publishedAt") or "",
        "minVersion": manifest.get("minVersion") or "",
    }
    available = is_newer(latest, current)
    return {"ok": True, "supported": True, "updateAvailable": available,
            "currentVersion": current["version"], "currentBuild": current["build"],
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
                    progress(total, manifest["size"])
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


def download_update(home, root, cfg=None):
    if not updates_supported():
        raise UpdateError(400, "update_unsupported", "当前为源码/开发模式，不支持在线更新")
    manifest = fetch_manifest(cfg=cfg)
    current = current_info(root)
    if not is_newer(manifest, current):
        raise UpdateError(400, "no_update", "当前已是最新版本")
    updates_dir = os.path.join(home, "updates")
    os.makedirs(updates_dir, exist_ok=True)
    dest = os.path.join(updates_dir, manifest["file"])
    info = _download_bytes(manifest, dest, cfg=cfg)
    pending = {"manifest": manifest, "file": info["path"], "downloadedAt": int(time.time())}
    tmp = pending_path(home) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(pending, f, ensure_ascii=False, indent=1)
    os.replace(tmp, pending_path(home))
    return {"ok": True, "version": manifest["version"], "build": manifest["build"],
            "file": manifest["file"], "size": info["size"], "sha256": info["sha256"],
            "notes": manifest.get("notes") or []}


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


def stage_install(home, root):
    """校验已下载更新并暂存到目标 exe 同目录，生成替换脚本；返回 (bat_path, target, manifest)。"""
    if not updates_supported():
        raise UpdateError(400, "update_unsupported", "当前为源码/开发模式，不支持安装更新")
    try:
        with open(pending_path(home), encoding="utf-8") as f:
            pending = json.load(f)
    except Exception:
        raise UpdateError(400, "no_pending_update", "还没有下载更新，请先检查并下载")
    manifest = verify_manifest(pending.get("manifest"))
    src = pending.get("file") or ""
    if not src or not os.path.isfile(src):
        raise UpdateError(400, "no_pending_update", "更新包不存在，请重新下载")
    size, digest = _sha256_file(src)
    if size != manifest["size"] or digest != manifest["sha256"].lower():
        raise UpdateError(502, "update_sha_mismatch", "更新包校验失败，请重新下载")
    target = _target_exe()
    if not target.lower().endswith(".exe") or not os.path.isfile(target):
        raise UpdateError(400, "update_target_missing", "找不到当前程序文件，无法自动替换")
    if not is_newer(manifest, current_info(root)):
        raise UpdateError(400, "no_update", "当前已是最新版本")
    updates_dir = os.path.join(home, "updates")
    os.makedirs(updates_dir, exist_ok=True)
    # 保留旧版本备份（失败可手工恢复）
    try:
        backup = os.path.join(updates_dir, "backup-" + (current_info(root)["build"] or "old").replace(":", "_") + ".exe")
        if not os.path.exists(backup):
            shutil.copy2(target, backup)
    except Exception:
        pass
    staged = target + ".new"
    try:
        shutil.copy2(src, staged)
    except Exception:
        raise UpdateError(500, "update_stage_failed", "写入更新包失败，请检查磁盘空间或权限")
    script = os.path.join(updates_dir, "apply-update.ps1")
    with open(script, "w", encoding="utf-8-sig") as f:
        f.write("""param([string]$Staged, [string]$Target)
Start-Sleep -Seconds 2
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    try {
        [System.IO.File]::Replace($Staged, $Target, [NullString]::Value)
    } catch {
        Start-Sleep -Milliseconds 500
        continue
    }
    Start-Process -FilePath $Target -WorkingDirectory ([System.IO.Path]::GetDirectoryName($Target))
    Remove-Item -LiteralPath $PSCommandPath -ErrorAction SilentlyContinue
    exit 0
}
exit 1
""")
    return script, target, manifest


def install_update(home, root, exit_delay=1.5):
    script, target, manifest = stage_install(home, root)
    try:
        flags = 0
        if os.name == "nt":
            flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0) \
                | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        subprocess.Popen(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                          "-File", script, target + ".new", target], cwd=os.path.dirname(script),
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                         creationflags=flags, close_fds=True)
    except Exception:
        raise UpdateError(500, "update_launch_failed", "启动更新程序失败，请手动重新安装")
    if exit_delay is not None:
        threading.Timer(float(exit_delay), lambda: os._exit(0)).start()
    return {"ok": True, "version": manifest["version"], "build": manifest["build"], "restarting": True}
