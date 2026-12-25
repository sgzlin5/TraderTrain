#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Automated Windows installer / migration / update acceptance checks.

Runs in isolated temp LOCALAPPDATA/APPDATA/USERPROFILE/TEMP directories against
the real built portable EXE, Setup installer and the real Windows UI/server.

Usage:
  py -3.12 tools/acceptance_windows_installer.py
  py -3.12 tools/acceptance_windows_installer.py --keep-root

It never uploads anything. All temporary uninstall registry entries/shortcuts are
removed by the normal Inno Setup uninstaller in the cleanup path.
"""
import argparse
import asyncio
import base64
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import license_gate as lg
import pe_arch
import update_gate

APP_ID = "{7C2B1E4A-9D3F-4E2A-9A1B-5D6F0C3B8E11}"


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(256 * 1024)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def port_is_free(port):
    try:
        with socket.socket() as s:
            s.bind(("127.0.0.1", port))
            return True
    except OSError:
        return False


def wait_port_free(port, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if port_is_free(port):
            return True
        time.sleep(0.2)
    return False


def http_json(port, path, method="GET", body=None, timeout=4):
    headers = {"Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Origin"] = f"http://127.0.0.1:{port}"
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data,
                                 headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def wait_server(proc, port, home, timeout=60):
    deadline = time.time() + timeout
    last_err = ""
    while time.time() < deadline:
        if proc.poll() is not None:
            log = ""
            try:
                with open(os.path.join(home, "server.log"), encoding="utf-8", errors="replace") as f:
                    log = f.read()[-2000:]
            except Exception:
                pass
            raise RuntimeError(f"app exited early code={proc.returncode}: {log}")
        try:
            h = http_json(port, "/api/health", timeout=1)
            if h.get("app") == "TraderTrain":
                return h
        except Exception as e:
            last_err = str(e)
        time.sleep(0.35)
    raise RuntimeError(f"server not ready on {port}: {last_err}")


def wait_start_marker(home, expected_build, timeout=45):
    marker = os.path.join(home, "updates", "last-start.json")
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            with open(marker, encoding="utf-8-sig") as f:
                last = json.load(f)
            if last.get("build") == expected_build:
                return last
        except Exception:
            pass
        time.sleep(0.35)
    raise RuntimeError(f"startup marker missing expected={expected_build} last={last}")


class App:
    def __init__(self, exe, env, home, port=None, debug=False):
        self.exe = os.path.abspath(exe)
        self.env = env.copy()
        self.port = port or free_port()
        self.env["TT_PORT"] = str(self.port)
        self.env["TT_DEV"] = "1"
        self.home = home
        self.proc = None
        self.debug_port = free_port() if debug else None
        if debug:
            self.env["TT_WEBVIEW_DEBUG_PORT"] = str(self.debug_port)

    def start(self, expect_build=None, wait_marker=True):
        wait_port_free(self.port)
        self.proc = subprocess.Popen(
            [self.exe], cwd=os.path.dirname(self.exe), env=self.env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        health = wait_server(self.proc, self.port, self.home)
        if expect_build and wait_marker:
            wait_start_marker(self.home, expect_build)
        if self.debug_port:
            wait_debug_target(self.debug_port)
        return health

    def stop(self):
        if not self.proc:
            return
        if self.proc.poll() is None:
            subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                self.proc.wait(timeout=10)
            except Exception:
                pass
        self.proc = None


def wait_debug_target(debug_port, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(f"http://127.0.0.1:{debug_port}/json/list", timeout=1) as r:
                targets = json.loads(r.read().decode("utf-8"))
            if any(t.get("type") == "page" and "/app/" in (t.get("url") or "") and t.get("webSocketDebuggerUrl")
                   for t in targets):
                return targets
        except Exception:
            pass
        time.sleep(0.3)
    raise RuntimeError(f"WebView2 debug target not ready on {debug_port}")


def cdp_eval(debug_port, expression, timeout=45):
    async def run():
        import websockets
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{debug_port}/json/list", timeout=3) as r:
            targets = json.loads(r.read().decode("utf-8"))
        target = next(t for t in targets if t.get("type") == "page" and "/app/" in (t.get("url") or ""))
        async with websockets.connect(target["webSocketDebuggerUrl"], max_size=32 * 1024 * 1024,
                                      open_timeout=timeout) as ws:
            await ws.send(json.dumps({
                "id": 1, "method": "Runtime.evaluate",
                "params": {"expression": expression, "awaitPromise": True, "returnByValue": True},
            }))
            deadline = time.time() + timeout
            while time.time() < deadline:
                raw = await asyncio.wait_for(ws.recv(), timeout=max(1, deadline - time.time()))
                data = json.loads(raw)
                if data.get("id") != 1:
                    continue
                if data.get("error"):
                    raise RuntimeError(f"CDP error: {data['error']}")
                res = data.get("result") or {}
                if res.get("exceptionDetails"):
                    raise RuntimeError(f"page JS exception: {res['exceptionDetails']}")
                return (res.get("result") or {}).get("value")
            raise RuntimeError("CDP evaluate timeout")
    return asyncio.run(run())


def kill_processes_under(path_prefix):
    prefix = os.path.abspath(path_prefix).replace("'", "''")
    ps = (
        "Get-CimInstance Win32_Process | Where-Object { "
        "$_.ExecutablePath -and $_.ExecutablePath.StartsWith('" + prefix + "', "
        "[System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "
        "try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }"
    )
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)


def registry_uninstall_keys():
    import winreg
    hits = []
    for root in (winreg.HKEY_CURRENT_USER,):
        try:
            with winreg.OpenKey(root, r"Software\Microsoft\Windows\CurrentVersion\Uninstall") as k:
                i = 0
                while True:
                    try:
                        name = winreg.EnumKey(k, i)
                    except OSError:
                        break
                    i += 1
                    if APP_ID in name:
                        hits.append(name)
        except OSError:
            pass
    return hits


def run_setup(setup, app_dir, group, env, log_path):
    args = [
        "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-",
        f"/DIR={app_dir}", f"/GROUP={group}",
        "/MERGETASKS=!desktopicon", f"/LOG={log_path}",
    ]
    proc = subprocess.run([setup] + args, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, timeout=240)
    return proc.returncode, (proc.stdout or b"").decode("utf-8", "replace")


def make_fake_exe(path, exit_code):
    ps = (
        "$ErrorActionPreference='Stop'; "
        "Add-Type -TypeDefinition 'public class P { public static int Main(string[] a) { return "
        + str(int(exit_code)) + "; } }' -OutputAssembly '" + path.replace("'", "''") + "' "
        "-OutputType ConsoleApplication"
    )
    proc = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", ps],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=60)
    if proc.returncode != 0 or not os.path.isfile(path):
        raise RuntimeError(f"make_fake_exe failed: {proc.stdout}")
    return path


def sign_manifest(manifest, key):
    body = {k: v for k, v in manifest.items() if k != "signature"}
    body["kid"] = key["kid"]
    body["signature"] = base64.urlsafe_b64encode(
        lg.ed25519_sign(bytes.fromhex(key["seed"]), update_gate.canonical_manifest(body))
    ).decode("ascii").rstrip("=")
    return body


def write_pending(home, artifact_path, manifest, key):
    updates = os.path.join(home, "updates")
    os.makedirs(updates, exist_ok=True)
    dest = os.path.join(updates, manifest["file"])
    if os.path.abspath(dest) != os.path.abspath(artifact_path):
        shutil.copy2(artifact_path, dest)
    signed = sign_manifest(manifest, key)
    pending = {
        "manifest": signed, "file": dest, "downloadedAt": int(time.time()),
        "expectedBuild": manifest["build"], "size": manifest["size"],
        "sha256": manifest["sha256"],
    }
    with open(os.path.join(updates, "pending.json"), "w", encoding="utf-8") as f:
        json.dump(pending, f, ensure_ascii=False, indent=1)
    return dest


def manifest_for(artifact_path, kind, version, build):
    return {
        "version": version, "build": build, "kind": kind, "arch": "x64",
        "file": os.path.basename(artifact_path),
        "url": "/api/update/download/" + os.path.basename(artifact_path),
        "size": os.path.getsize(artifact_path),
        "sha256": sha256_file(artifact_path),
        "notes": ["acceptance"], "publishedAt": "2026-01-01 00:00:00 UTC",
    }


def helper_install(config_path):
    cfg = json.load(open(config_path, encoding="utf-8"))
    update_gate.UPDATE_PUBLIC_KEYS = {"u1": cfg["public"]}
    if cfg.get("setup_in_app"):
        os.environ["TT_SETUP_IN_APP_UPDATE"] = "1"
    out = update_gate.install_update(cfg["home"], cfg["root"], exit_delay=None,
                                     expected_build=cfg["build"])
    print(json.dumps(out, ensure_ascii=False), flush=True)
    return 0


class Acceptance:
    def __init__(self, keep_root=False):
        self.keep_root = keep_root
        self.events = []
        self.root = tempfile.mkdtemp(prefix="tt-accept-")
        self.local = os.path.join(self.root, "Local")
        self.roaming = os.path.join(self.root, "Roaming")
        self.user = os.path.join(self.root, "User")
        self.temp = os.path.join(self.root, "Temp")
        for d in (self.local, self.roaming, self.user, self.temp):
            os.makedirs(d, exist_ok=True)
        self.home = os.path.join(self.local, "TraderTrain")
        self.env = os.environ.copy()
        self.env.update({
            "LOCALAPPDATA": self.local, "APPDATA": self.roaming,
            "USERPROFILE": self.user, "TEMP": self.temp, "TMP": self.temp,
            "TT_DEV": "1", "TT_LOG_REQ": "1",
        })
        for key in ("TT_UPDATE_ALLOW_SOURCE", "TT_UPDATE_TARGET", "TT_UPDATE_KIND",
                    "TT_UPDATE_ARCH", "TT_SETUP_IN_APP_UPDATE", "TT_CLOUD_URL",
                    "TT_CLOUD_CA", "TT_CLOUD_TIMEOUT", "TT_DATA"):
            self.env.pop(key, None)
        self.apps = []
        self.installed_dirs = []
        # 便携版与安装版迁移验收必须使用同一本地服务地址（同一 origin/IndexedDB）。
        self.app_port = 8733 if port_is_free(8733) else free_port()
        print(f"acceptance app port: {self.app_port}", flush=True)
        self.app_id = APP_ID
        with open(os.path.join(ROOT, "packaging", "trader_train.py"), encoding="utf-8") as f:
            ver_match = re.search(r'^VERSION = "([^"]+)"', f.read(), re.M)
        if not ver_match:
            raise RuntimeError("trader_train.py VERSION not found")
        source_version = ver_match.group(1)
        rec_path = os.path.join(ROOT, "packaging", "dist", f"release-{source_version}-x64.json")
        with open(rec_path, encoding="utf-8") as f:
            self.record = json.load(f)
        self.version = self.record["version"]
        self.build = self.record["build"]
        self.portable = os.path.join(ROOT, "packaging", "dist", self.record["artifacts"]["portable"]["file"])
        self.setup = os.path.join(ROOT, "packaging", "dist", self.record["artifacts"]["setup"]["file"])
        with open(os.path.join(ROOT, "app", "BUILD"), encoding="utf-8") as f:
            self.app_build = f.read().strip()

    def check(self, cond, message):
        if not cond:
            raise AssertionError(message)
        self.events.append({"ok": True, "check": message})
        print("OK:", message, flush=True)

    def start_app(self, exe, expect_build=None, debug=False):
        app = App(exe, self.env, self.home, port=self.app_port, debug=debug)
        self.apps.append(app)
        health = app.start(expect_build=expect_build)
        self.check(health.get("app") == "TraderTrain", f"local server started from {os.path.basename(exe)}")
        return app

    def stop_all(self):
        for app in self.apps:
            try:
                app.stop()
            except Exception:
                pass
        self.apps.clear()
        kill_processes_under(self.root)

    def cleanup(self, keep=False):
        self.stop_all()
        for app_dir in reversed(self.installed_dirs):
            uninst = os.path.join(app_dir, "unins000.exe")
            if os.path.isfile(uninst):
                try:
                    subprocess.run([uninst, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
                                   env=self.env, timeout=120,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except Exception:
                    pass
        time.sleep(0.8)
        if not keep:
            shutil.rmtree(self.root, ignore_errors=True)

    def run(self):
        # ---------------- artifacts / default policy ----------------
        self.check(self.app_build == self.build, "app/BUILD matches release record build")
        self.check(sha256_file(self.portable) == self.record["artifacts"]["portable"]["sha256"],
                   "portable artifact hash matches record")
        self.check(sha256_file(self.setup) == self.record["artifacts"]["setup"]["sha256"],
                   "setup artifact hash matches record")
        self.check(pe_arch.pe_arch(self.portable) == "x64", "portable EXE is x64 PE")
        saved = os.environ.pop("TT_SETUP_IN_APP_UPDATE", None)
        try:
            self.check(update_gate.setup_in_app_enabled() is True,
                       "installed in-app update is enabled by default after E2E acceptance")
            os.environ["TT_SETUP_IN_APP_UPDATE"] = "0"
            self.check(update_gate.setup_in_app_enabled() is False,
                       "installed in-app update can fall back to manual Setup download")
        finally:
            if saved is None:
                os.environ.pop("TT_SETUP_IN_APP_UPDATE", None)
            else:
                os.environ["TT_SETUP_IN_APP_UPDATE"] = saved

        # ---------------- portable launch + sibling data ----------------
        portable_dir = os.path.join(self.root, "portable")
        os.makedirs(portable_dir)
        portable_exe = os.path.join(portable_dir, os.path.basename(self.portable))
        shutil.copy2(self.portable, portable_exe)
        pdata = os.path.join(portable_dir, "data")
        pbin = os.path.join(pdata, "bin", "ES-1m")
        os.makedirs(pbin)
        with open(os.path.join(pbin, "ES-1m-2024.bin"), "wb") as f:
            f.write(bytes(28))
        with open(os.path.join(pbin, "ES-1m.meta.json"), "w", encoding="utf-8") as f:
            json.dump({"symbol": "ES", "period": "1m", "layout": {"price_scale": 10000},
                       "years": {"2024": {"first": 1000, "last": 2000}}}, f)
        app = self.start_app(portable_exe, expect_build=self.build)
        ds = http_json(app.port, "/api/data-sources")
        self.check(any("portable" in (s or "") and s.endswith(os.path.join("data", "bin")) for s in ds.get("sources", [])),
                   "portable app scans sibling data/bin")
        self.check(any(p.get("id") == "ES-1m" for p in ds.get("manifest", {}).get("profiles", [])),
                   "portable manifest lists sibling ES-1m data")
        sentinel = os.path.join(self.home, "user-migration-sentinel.json")
        with open(sentinel, "w", encoding="utf-8") as f:
            json.dump({"replay": True, "drawings": ["d1"], "challenge": "2026-12-25",
                       "pf": "exam-1", "factor": "exp-1"}, f)
        os.makedirs(os.path.join(self.home, "webview"), exist_ok=True)
        with open(os.path.join(self.home, "webview", "profile-sentinel.txt"), "w", encoding="utf-8") as f:
            f.write("keep")
        deadline = time.time() + 15
        while time.time() < deadline and not os.path.isdir(os.path.join(self.home, "webview", "EBWebView")):
            time.sleep(0.3)
        self.check(os.path.isdir(os.path.join(self.home, "webview", "EBWebView")),
                   "portable WebView2 profile directory created")
        app.stop()
        samples = self.create_real_samples(portable_exe)
        self.check(samples.get("id") and samples.get("challengeDay") == "2024-01-02"
                   and "exp-migration" in (samples.get("factorIds") or []),
                   "portable app created real replay/drawing/challenge/PF/factor samples in IndexedDB")

        # ---------------- install over existing isolated home ----------------
        setup_root = os.path.join(self.root, "setup")
        os.makedirs(setup_root)
        app_dir = os.path.join(setup_root, "Programs", "TraderTrain")
        self.installed_dirs.append(app_dir)
        group = f"TraderTrainAcceptance{os.getpid()}"
        install_log = os.path.join(self.root, "install-1.log")
        code, out = run_setup(self.setup, app_dir, group, self.env, install_log)
        self.check(code == 0, f"first silent install exit=0 (got {code})")
        installed_exe = os.path.join(app_dir, "TraderTrain.exe")
        self.check(os.path.isfile(installed_exe), "fixed entry TraderTrain.exe installed")
        self.check(sha256_file(installed_exe) == self.record["artifacts"]["portable"]["sha256"],
                   "installed entry is the x64 portable client binary")
        with open(os.path.join(app_dir, "install-layout.json"), encoding="utf-8") as f:
            layout = json.load(f)
        self.check(layout["kind"] == "setup" and layout["arch"] == "x64",
                   "install-layout records setup/x64")
        for legal in ("LICENSE", "NOTICE.md", "Vela-NOTICE.txt"):
            self.check(os.path.isfile(os.path.join(app_dir, legal)), f"installer ships {legal}")
        self.check(len(registry_uninstall_keys()) == 1, "one uninstall registry record after install")
        self.check(os.path.isfile(sentinel), "shared user data directory preserved by install")

        # launch installed app on same isolated home, then add original portable data dir
        app = self.start_app(installed_exe, expect_build=self.build)
        self.check(self.version in (open(os.path.join(self.home, "app", "BUILD"), encoding="utf-8").read().strip()),
                   "installed app unpacks shared app/BUILD")
        self.check(os.path.isfile(sentinel) and os.path.isfile(
            os.path.join(self.home, "webview", "profile-sentinel.txt")),
            "installed app shares existing user/WebView data")
        app.stop()
        migrated = self.verify_real_samples(installed_exe, samples.get("id"))
        self.check(migrated.get("name") == "迁移回放样本" and migrated.get("trades") == 1,
                   "installed app reads portable replay session and trades")
        self.check(migrated.get("drawCount") == 1 and migrated.get("drawId") == "draw-migration-1",
                   "installed app reads portable drawings")
        self.check(migrated.get("challengeCount", 0) >= 1 and migrated.get("challengeDay") == "2024-01-02",
                   "installed app reads portable challenge history")
        self.check(any(e.get("id") == "PF-MIGRATION" and e.get("status") == "passed"
                       for e in migrated.get("exams", [])),
                   "installed app reads portable PF exam result")
        self.check("exp-migration" in (migrated.get("factorIds") or []),
                   "installed app reads portable factor experiment history")
        # 验证脚本读取后停止当前窗口，恢复 dashboard.html 再继续后续接口检查
        app.stop()
        self.restore_dashboard()
        app = self.start_app(installed_exe, expect_build=self.build)
        res = http_json(app.port, "/api/data-sources", "POST",
                        {"action": "add", "path": pdata})
        self.check(any(p.get("id") == "ES-1m" for p in res.get("manifest", {}).get("profiles", [])),
                   "installed app imports original portable data dir")
        self.check(os.path.isfile(os.path.join(self.home, "data-sources.json")),
                   "original portable data path persisted")
        app.stop()
        # restart installed app: persisted dir still active
        app = self.start_app(installed_exe, expect_build=self.build)
        ds = http_json(app.port, "/api/data-sources")
        self.check(any(os.path.normcase(d) == os.path.normcase(os.path.abspath(pdata))
                       for d in ds.get("dirs", [])),
                   "persisted portable data dir survives restart")
        self.check(any(p.get("id") == "ES-1m" for p in ds.get("manifest", {}).get("profiles", [])),
                   "manifest still lists ES-1m after restart")
        app.stop()

        # ---------------- manual overwrite upgrade + uninstall/reinstall ----------------
        user_file = os.path.join(app_dir, "user-note.txt")
        with open(user_file, "w", encoding="utf-8") as f:
            f.write("keep me")
        upgrade_log = os.path.join(self.root, "install-2.log")
        code, _ = run_setup(self.setup, app_dir, group, self.env, upgrade_log)
        self.check(code == 0, "manual overwrite upgrade exit=0")
        self.check(os.path.isfile(user_file) and open(user_file, encoding="utf-8").read() == "keep me",
                   "overwrite upgrade preserves user file in install dir")
        self.check(len(registry_uninstall_keys()) == 1, "overwrite upgrade keeps single install record")
        self.check(os.path.isfile(upgrade_log), "upgrade log written")

        uninst = os.path.join(app_dir, "unins000.exe")
        proc = subprocess.run([uninst, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"],
                              env=self.env, timeout=120,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.check(proc.returncode == 0, "silent uninstall exit=0")
        time.sleep(0.8)
        self.check(not os.path.exists(installed_exe), "uninstall removes managed TraderTrain.exe")
        self.check(not os.path.exists(os.path.join(app_dir, "README-EXE.txt")),
                   "uninstall removes managed README")
        self.check(os.path.isfile(user_file), "uninstall preserves user file in install dir")
        self.check(len(registry_uninstall_keys()) == 0, "uninstall removes install record")
        self.check(os.path.isfile(sentinel), "uninstall preserves shared user data")

        # reinstall, verify user file still there and app runs
        reinstall_log = os.path.join(self.root, "install-3.log")
        code, _ = run_setup(self.setup, app_dir, group, self.env, reinstall_log)
        self.check(code == 0, "reinstall after uninstall exit=0")
        self.check(os.path.isfile(installed_exe), "reinstall restores TraderTrain.exe")
        self.check(os.path.isfile(user_file), "reinstall keeps user file")
        app = self.start_app(installed_exe, expect_build=self.build)
        self.check(os.path.isfile(sentinel), "reinstalled app still sees user data")
        app.stop()
        # leave installed dir for later setup update E2E; final cleanup uninstalls it

        # ---------------- update script failure/recovery paths ----------------
        self.run_script_failures()

        # ---------------- real installed Setup in-app update path ----------------
        self.run_installed_update_e2e(app_dir, group)
        # reinstall app_dir because setup update reinstalled it; uninstall cleanup at end

        # ---------------- portable self-replace update path ----------------
        self.run_portable_update_e2e(portable_exe)

        print("\nACCEPTANCE OK:", len(self.events), "checks passed", flush=True)
        return True

    def _instrument_script(self, token, body):
        return f"""
(async () => {{
  const enc = s => btoa(unescape(encodeURIComponent(s))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  try {{
    const out = await (async () => {{
{body}
    }})();
    await fetch('/api/health?{token}=' + enc(JSON.stringify(out)));
  }} catch (e) {{
    await fetch('/api/health?{token}_error=' + enc(String(e && (e.stack || e.message) || e)));
  }}
}})();
"""

    def inject_dashboard(self, token, body):
        path = os.path.join(self.home, "app", "dashboard.html")
        orig = os.path.join(self.home, "app", "dashboard.acceptance-orig.html")
        if not os.path.isfile(orig):
            shutil.copy2(path, orig)
        with open(orig, encoding="utf-8") as f:
            html = f.read()
        if "</body>" not in html:
            raise RuntimeError("dashboard.html missing </body>")
        script = self._instrument_script(token, body)
        html = html.replace("</body>", '<script type="module">\n' + script + '\n</script>\n</body>', 1)
        with open(path, "w", encoding="utf-8") as f:
            f.write(html)
        self.injected_dashboard = True

    def restore_dashboard(self):
        path = os.path.join(self.home, "app", "dashboard.html")
        orig = os.path.join(self.home, "app", "dashboard.acceptance-orig.html")
        if os.path.isfile(orig) and getattr(self, "injected_dashboard", False):
            shutil.copy2(orig, path)
            self.injected_dashboard = False

    def _wait_log_result(self, token, timeout=45):
        log_path = os.path.join(self.home, "server.log")
        ok_pat = re.compile(re.escape(token) + r"=([A-Za-z0-9_-]+)")
        err_pat = re.compile(re.escape(token) + r"_error=([A-Za-z0-9_-]+)")
        deadline = time.time() + timeout

        def decode(value):
            pad = "=" * (-len(value) % 4)
            return base64.urlsafe_b64decode(value + pad).decode("utf-8")

        while time.time() < deadline:
            try:
                with open(log_path, encoding="utf-8", errors="replace") as f:
                    text = f.read()
                err = err_pat.findall(text)
                if err:
                    raise RuntimeError("page instrumentation error: " + decode(err[-1]))
                matches = ok_pat.findall(text)
                if matches:
                    return json.loads(decode(matches[-1]))
            except RuntimeError:
                raise
            except Exception:
                pass
            time.sleep(0.3)
        raise RuntimeError(f"instrumentation result timeout for {token}")

    def create_real_samples(self, portable_exe):
        body = r"""
    const { kvGet, kvSet } = await import('/app/src/db.js');
    const { SessionStore } = await import('/app/src/session.js');
    const { saveFactorExperiment, loadFactorHistory } = await import('/app/src/factorStore.js');
    const { factorVersions } = await import('/app/src/factorVersion.js');
    const { saveChallengeResult, loadChallengeHistory } = await import('/app/src/challenge.js');
    const store = new SessionStore();
    for (const row of (await store.list()).filter(r => r && r.name === '迁移回放样本')) {
      await store.remove(row.id);
    }
    const startTs = 1704067200000;
    const s = await store.create({ symbol: 'ES', name: '迁移回放样本', period: '1m', startTs });
    Object.assign(s, {
      note: '便携版迁移验收样本',
      trades: [{ side: 'long', qty: 1, entry: 4700, exit: 4710, pnl: 500, why: 'target',
        openTs: startTs + 300000, closeTs: startTs + 900000 }],
      cursor: startTs + 900000, tags: ['migration'], rating: 5, conclusion: '迁移后保留',
      initialCapital: 100000, account: { equity: 100000, realized: 500 },
      replayCfg: { kind: 'continuous', startDate: '2024-01-01' }
    });
    await store.save(s);
    await store.end(s);
    const drawKey = `draw-session:${s.id}:ES:1m`;
    const drawing = [{ id: 'draw-migration-1', name: 'segment',
      points: [{ timestamp: startTs + 300000, value: 4700 }, { timestamp: startTs + 600000, value: 4710 }],
      styles: { line: { color: '#00e5ff', size: 1 } } }];
    await kvSet(drawKey, drawing);
    await kvSet('draw:ES:1m', drawing);
    await saveChallengeResult(kvGet, kvSet, {
      day: '2024-01-02', issueDay: '2024-01-02', mode: 'daily', net: 500, r: 1.5,
      trades: 1, symbol: 'ES', startedAt: Date.now() - 600000, endedAt: Date.now() - 300000
    });
    await kvSet('pf:exam:PF-MIGRATION', {
      id: 'PF-MIGRATION', schema: 3, revision: 1, profileId: 'ES-1m',
      tag: 'migration-sample', createdAt: Date.now() - 86400000,
      completedAt: Date.now() - 3600000, tradeCount: 0,
      ledger: { slots: [], deltaCount: 0 },
      account: {
        micro: false, equity: 53000, realized: 3000, balance: 53000, trades: [], orders: [],
        exam: { version: 1, symbol: 'ES', status: 'passed', mode: 'random',
          startTs: 1704067200000, cursor: 1704074400000, endTs: 1704074400000,
          finishedAt: 1704074400000, daily: { '2024-01-02': 3000 }, day: '2024-01-02',
          dayStartBalance: 50000, switches: [], riskPolicy: 'stop-first-v1' }
      }
    });
    await kvSet('pf:history', ['PF-MIGRATION']);
    await saveFactorExperiment({
      id: 'exp-migration', schemaVersion: 4, at: Date.now(),
      config: { profileId: 'ES-1m', symbol: 'ES', periodMin: 1, features: ['RET'],
        operators: ['ADD'], fee: 1.75, slippage: 0 },
      results: [{ id: 'candidate-migration', name: '迁移候选', tokens: ['RET'], expr: 'RET',
        features: ['RET'], score: 1.2, passed: true, validPassed: true,
        metrics: { netPct: 3.5, trades: 12 } }],
      versions: factorVersions(),
      dataSnapshot: { profileId: 'ES-1m', symbol: 'ES', periodMin: 1, bars: 1000,
        fingerprint: 'acceptance' }
    });
    const history = await loadChallengeHistory(kvGet);
    const factors = await loadFactorHistory();
    return { id: s.id, drawKey, challengeCount: history.length,
      challengeDay: history[0] && history[0].day, factorIds: factors.map(x => x.id) };
"""
        self.inject_dashboard("seed_done", body)
        app = None
        try:
            app = self.start_app(portable_exe, expect_build=self.build)
            return self._wait_log_result("seed_done")
        finally:
            if app:
                app.stop()
            self.restore_dashboard()

    def verify_real_samples(self, installed_exe, expected_id):
        body = r"""
    const { kvGet } = await import('/app/src/db.js');
    const { SessionStore } = await import('/app/src/session.js');
    const { loadFactorHistory } = await import('/app/src/factorStore.js');
    const { listExamSummaries } = await import('/app/src/propFirmStore.js');
    const { loadChallengeHistory } = await import('/app/src/challenge.js');
    const store = new SessionStore();
    const row = (await store.list()).find(x => x && x.name === '迁移回放样本');
    const session = row ? await store.get(row.id) : null;
    const drawing = row ? await kvGet(`draw-session:${row.id}:ES:1m`) : null;
    const challenge = await loadChallengeHistory(kvGet);
    const exams = await listExamSummaries();
    const factors = await loadFactorHistory();
    return {
      id: row && row.id, name: session && session.name,
      trades: (session && session.trades && session.trades.length) || 0,
      drawCount: Array.isArray(drawing) ? drawing.length : 0,
      drawId: Array.isArray(drawing) && drawing[0] && drawing[0].id,
      challengeCount: challenge.length,
      challengeDay: challenge[0] && challenge[0].day,
      exams: exams.map(e => ({ id: e.id, status: e.account && e.account.exam && e.account.exam.status,
        realized: e.account && e.account.realized })),
      factorIds: factors.map(f => f.id)
    };
"""
        self.inject_dashboard("migrate_done", body)
        app = None
        try:
            app = self.start_app(installed_exe, expect_build=self.build)
            out = self._wait_log_result("migrate_done")
        finally:
            if app:
                app.stop()
            self.restore_dashboard()
        if expected_id and out.get("id") != expected_id:
            raise AssertionError(f"migrated session id mismatch: expected={expected_id} got={out}")
        return out

    def run_script_failures(self):
        sroot = os.path.join(self.root, "scripts")
        os.makedirs(sroot)
        where = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "where.exe")
        whoami = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32", "whoami.exe")
        self.check(os.path.isfile(where) and os.path.isfile(whoami), "system helper executables present")

        # Portable script: new version starts and exits without marker -> rollback to backup
        d1 = os.path.join(sroot, "portable-rollback")
        os.makedirs(os.path.join(d1, "home", "updates"))
        target = os.path.join(d1, "TraderTrain.exe")
        staged = target + ".new"
        backup = os.path.join(d1, "backup.exe")
        shutil.copy2(whoami, target)
        shutil.copy2(where, staged)
        shutil.copy2(whoami, backup)
        with open(os.path.join(d1, "home", "data-schema.json"), "w", encoding="utf-8") as f:
            json.dump({"dbVersion": 3}, f)
        with open(os.path.join(d1, "home", "updates", "state.json"), "w", encoding="utf-8") as f:
            json.dump({"phase": "installing", "kind": "portable", "arch": "x64"}, f)
        script = os.path.join(d1, "apply-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(update_gate.PORTABLE_UPDATE_SCRIPT)
        result = os.path.join(d1, "result.json")
        proc = subprocess.run([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", script, "-Staged", staged, "-Target", target, "-Backup", backup,
            "-HomeDir", os.path.join(d1, "home"), "-ExpectedBuild", "0.3.99+accept",
            "-OldPid", "0", "-Result", result, "-PreviousDbVersion", "3",
        ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        with open(result, encoding="utf-8-sig") as f:
            r1 = json.load(f)
        self.check(r1.get("phase") == "rolled_back" and r1.get("rollback") is True,
                   "portable update startup failure rolls back automatically")
        self.check(sha256_file(target) == sha256_file(backup),
                   "rollback restores previous verified EXE bytes")

        # Rollback blocked when data schema was upgraded by the failed new version
        d2 = os.path.join(sroot, "portable-rollback-blocked")
        os.makedirs(os.path.join(d2, "home", "updates"))
        target = os.path.join(d2, "TraderTrain.exe")
        staged = target + ".new"
        backup = os.path.join(d2, "backup.exe")
        shutil.copy2(whoami, target)
        shutil.copy2(where, staged)
        shutil.copy2(whoami, backup)
        staged_hash = sha256_file(staged)
        with open(os.path.join(d2, "home", "data-schema.json"), "w", encoding="utf-8") as f:
            json.dump({"dbVersion": 4}, f)
        script = os.path.join(d2, "apply-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(update_gate.PORTABLE_UPDATE_SCRIPT)
        result = os.path.join(d2, "result.json")
        proc = subprocess.run([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", script, "-Staged", staged, "-Target", target, "-Backup", backup,
            "-HomeDir", os.path.join(d2, "home"), "-ExpectedBuild", "0.3.99+accept",
            "-OldPid", "0", "-Result", result, "-PreviousDbVersion", "3",
        ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        with open(result, encoding="utf-8-sig") as f:
            r2 = json.load(f)
        self.check(r2.get("phase") == "rollback_blocked",
                   "rollback blocked when data schema is incompatible")
        self.check(sha256_file(target) == staged_hash,
                   "blocked rollback leaves new version executable in place")

        # File occupied: target held with exclusive handle, retry limit makes failure explicit
        d3 = os.path.join(sroot, "portable-occupied")
        os.makedirs(os.path.join(d3, "home", "updates"))
        target = os.path.join(d3, "TraderTrain.exe")
        staged = target + ".new"
        backup = os.path.join(d3, "backup.exe")
        shutil.copy2(whoami, target)
        shutil.copy2(where, staged)
        shutil.copy2(whoami, backup)
        script = os.path.join(d3, "apply-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(update_gate.PORTABLE_UPDATE_SCRIPT)
        result = os.path.join(d3, "result.json")
        import ctypes
        from ctypes import wintypes
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                    wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
        k32.CreateFileW.restype = wintypes.HANDLE
        handle = k32.CreateFileW(target, 0xC0000000, 0, None, 3, 0x80, None)
        invalid = wintypes.HANDLE(-1).value
        self.check(handle not in (0, None, invalid), "exclusive file handle acquired for occupancy test")
        try:
            proc = subprocess.run([
                "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                "-File", script, "-Staged", staged, "-Target", target, "-Backup", backup,
                "-HomeDir", os.path.join(d3, "home"), "-ExpectedBuild", "0.3.99+accept",
                "-OldPid", "0", "-Result", result, "-PreviousDbVersion", "3", "-RetryCount", "2",
            ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=30)
        finally:
            k32.CloseHandle(handle)
        with open(result, encoding="utf-8-sig") as f:
            r3 = json.load(f)
        self.check(r3.get("phase") == "failed" and r3.get("stage") == "replace"
                   and r3.get("error") == "update_replace_failed",
                   "file occupied reports replace failure after retries")

        # Setup script: user cancelled install (exit code 1)
        d4 = os.path.join(sroot, "setup-cancel")
        os.makedirs(os.path.join(d4, "home", "updates"))
        fake_setup = make_fake_exe(os.path.join(d4, "fake-setup.exe"), 1)
        exe = os.path.join(d4, "TraderTrain.exe")
        shutil.copy2(whoami, exe)
        with open(os.path.join(d4, "home", "updates", "state.json"), "w", encoding="utf-8") as f:
            json.dump({"phase": "installing", "kind": "setup", "arch": "x64"}, f)
        script = os.path.join(d4, "apply-setup-update.ps1")
        with open(script, "w", encoding="utf-8-sig") as f:
            f.write(update_gate.SETUP_UPDATE_SCRIPT)
        result = os.path.join(d4, "result.json")
        log = os.path.join(d4, "setup.log")
        proc = subprocess.run([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
            "-File", script, "-OldPid", "0", "-Setup", fake_setup, "-InstallDir", d4,
            "-Exe", exe, "-Log", log, "-Result", result, "-HomeDir", os.path.join(d4, "home"),
            "-ExpectedBuild", "0.3.99+accept", "-ExpectedSha256", sha256_file(fake_setup),
            "-Backup", "", "-PreviousLayout", "", "-PreviousDbVersion", "3",
        ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=60)
        with open(result, encoding="utf-8-sig") as f:
            r4 = json.load(f)
        self.check(r4.get("phase") == "failed" and r4.get("stage") == "setup"
                   and r4.get("setupExitCode") == 1 and "取消" in (r4.get("message") or ""),
                   "setup cancellation records exit code and clear message")
        self.check(r4.get("logPath") == log, "setup failure records install log path")

    def _run_helper_update(self, home, root, target, artifact, kind, key, port, expected_build,
                           wait_result_timeout=120):
        # caller sets up pending/manifest and home/app/BUILD old; helper invokes install_update
        helper_env = self.env.copy()
        helper_env.update({
            "TT_PORT": str(port), "TT_DEV": "1",
            "TT_UPDATE_ALLOW_SOURCE": "1", "TT_UPDATE_TARGET": target,
            "TT_UPDATE_KIND": kind, "TT_UPDATE_ARCH": "x64",
        })
        if kind == "setup":
            helper_env["TT_SETUP_IN_APP_UPDATE"] = "1"
        cfg = {
            "home": home, "root": root, "build": expected_build,
            "public": key["public"], "setup_in_app": kind == "setup",
        }
        cfg_path = os.path.join(home, "updates", "helper-config.json")
        with open(cfg_path, "w", encoding="utf-8") as f:
            json.dump(cfg, f)
        proc = subprocess.Popen([sys.executable, os.path.abspath(__file__), "--helper-install", cfg_path],
                                env=helper_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, err = proc.communicate(timeout=30)
        if proc.returncode != 0:
            raise RuntimeError(f"helper failed rc={proc.returncode}: {out} {err}")
        result_path = os.path.join(home, "updates", "update-result.json")
        deadline = time.time() + wait_result_timeout
        last = None
        while time.time() < deadline:
            try:
                with open(result_path, encoding="utf-8-sig") as f:
                    last = json.load(f)
                if last.get("phase") in ("succeeded", "failed", "rolled_back", "rollback_blocked"):
                    return last
            except Exception:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"update result timeout last={last}")

    def run_installed_update_e2e(self, app_dir, group):
        # fresh isolated update home: but reuse self.home app files with old BUILD to force newer check
        update_root = os.path.join(self.root, "update-setup")
        local = os.path.join(update_root, "Local")
        os.makedirs(local, exist_ok=True)
        home = os.path.join(local, "TraderTrain")
        os.makedirs(os.path.join(home, "updates"), exist_ok=True)
        # create app/BUILD old marker so update_gate sees current < target build
        os.makedirs(os.path.join(home, "app"), exist_ok=True)
        with open(os.path.join(home, "app", "BUILD"), "w", encoding="utf-8") as f:
            f.write(f"{self.version}+20000101-000000\n")
        old_env = self.env
        self.env = self.env.copy()
        self.env["LOCALAPPDATA"] = local
        try:
            # ensure installed app exists at app_dir and has setup layout
            self.check(os.path.isfile(os.path.join(app_dir, "TraderTrain.exe")),
                       "installed app available for setup update E2E")
            seed, pub = lg.generate_keypair()
            key = {"kid": "u1", "seed": seed, "public": pub}
            manifest = manifest_for(self.setup, "setup", self.version, self.build)
            write_pending(home, self.setup, manifest, key)
            port = free_port()
            target = os.path.join(app_dir, "TraderTrain.exe")
            # point target into install layout? already installed app dir
            result = self._run_helper_update(home, home, target, self.setup, "setup", key, port, self.build)
            self.check(result.get("phase") == "succeeded" and result.get("setupExitCode") == 0,
                       "installed in-app Setup update succeeds and verifies build")
            self.check(os.path.isfile(os.path.join(home, "updates", "setup-install-"
                                                   + result.get("logPath", "").split("setup-install-")[-1]))
                       if "setup-install-" in (result.get("logPath") or "") else bool(result.get("logPath")),
                       "installed in-app update records setup log")
            self.check(os.path.isfile(result.get("logPath") or ""),
                       "setup install log file exists")
            self.check(os.path.isfile(os.path.join(app_dir, "TraderTrain.exe")),
                       "installed entry remains TraderTrain.exe after setup update")
            self.check(sha256_file(target) == self.record["artifacts"]["portable"]["sha256"],
                       "installed in-app update switched to expected target build binary")
            with open(os.path.join(home, "updates", "state.json"), encoding="utf-8-sig") as f:
                state = json.load(f)
            self.check(state.get("phase") == "succeeded", "update state persists succeeded")
            # result includes log path; verify log content mentions success
            log_text = open(result["logPath"], encoding="utf-8", errors="replace").read()
            self.check("Installation process succeeded" in log_text or "successfully" in log_text.lower(),
                       "Inno setup log records successful installation")
        finally:
            self.stop_all()
            self.env = old_env

    def run_portable_update_e2e(self, portable_exe):
        update_root = os.path.join(self.root, "update-portable")
        local = os.path.join(update_root, "Local")
        os.makedirs(local, exist_ok=True)
        home = os.path.join(local, "TraderTrain")
        os.makedirs(os.path.join(home, "updates"), exist_ok=True)
        os.makedirs(os.path.join(home, "app"), exist_ok=True)
        with open(os.path.join(home, "app", "BUILD"), "w", encoding="utf-8") as f:
            f.write(f"{self.version}+20000101-000000\n")
        old_env = self.env
        self.env = self.env.copy()
        self.env["LOCALAPPDATA"] = local
        try:
            seed, pub = lg.generate_keypair()
            key = {"kid": "u1", "seed": seed, "public": pub}
            manifest = manifest_for(self.portable, "portable", self.version, self.build)
            write_pending(home, self.portable, manifest, key)
            port = free_port()
            result = self._run_helper_update(home, home, portable_exe, self.portable, "portable",
                                             key, port, self.build)
            self.check(result.get("phase") == "succeeded" and result.get("rollback") is not True,
                       "portable update self-replace succeeds and verifies build")
            self.check(sha256_file(portable_exe) == manifest["sha256"],
                       "portable target switched to expected target build binary")
            with open(os.path.join(home, "updates", "state.json"), encoding="utf-8-sig") as f:
                state = json.load(f)
            self.check(state.get("phase") == "succeeded", "portable update state persists succeeded")
            backups = [f for f in os.listdir(os.path.join(home, "updates")) if f.startswith("backup-")]
            self.check(len(backups) >= 1, "portable update keeps previous version backup")
        finally:
            self.stop_all()
            self.env = old_env


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--helper-install":
        return helper_install(sys.argv[2])
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep-root", action="store_true")
    args = ap.parse_args()
    acc = Acceptance(keep_root=args.keep_root)
    ok = False
    keep = args.keep_root
    try:
        ok = acc.run()
    finally:
        keep = keep or not ok
        acc.cleanup(keep=keep)
        if keep:
            print("kept root:", acc.root)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
