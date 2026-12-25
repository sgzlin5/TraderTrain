#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Authenticode signing / verification through Microsoft SignTool.

Policy:
  * Signing is optional for local development builds. Provide either a PFX
    file or a certificate thumbprint in the Windows certificate store.
  * Set TT_REQUIRE_SIGNING=1 (or pass --require) to fail the build when no
    signing configuration is available or verification fails.
  * SignTool is located from TT_SIGNTOOL, PATH, or the Windows Kits folders.

Environment:
  TT_SIGNTOOL        full path to signtool.exe
  TT_SIGN_PFX        path to a .pfx code-signing certificate
  TT_SIGN_PASS       password for TT_SIGN_PFX (optional for empty password)
  TT_SIGN_THUMBPRINT SHA-1 thumbprint of an installed code-signing cert
  TT_SIGN_TIMESTAMP  RFC 3161 timestamp URL (default DigiCert)
  TT_REQUIRE_SIGNING "1" to require signing/verification
"""
import argparse
import os
import shutil
import subprocess
import sys

DEFAULT_TIMESTAMP = "http://timestamp.digicert.com"


def _candidate_signtools():
    env = os.environ.get("TT_SIGNTOOL")
    if env:
        yield env
    for name in ("signtool.exe", "signtool"):
        found = shutil.which(name)
        if found:
            yield found
    bases = [
        os.environ.get("ProgramFiles(x86)") or r"C:\Program Files (x86)",
        os.environ.get("ProgramFiles") or r"C:\Program Files",
    ]
    versions = ("10.0.26100.0", "10.0.22621.0", "10.0.19041.0", "10.0.17763.0")
    for base in bases:
        for ver in versions:
            yield os.path.join(base, "Windows Kits", "10", "bin", ver, "x64", "signtool.exe")
            yield os.path.join(base, "Windows Kits", "10", "bin", ver, "x86", "signtool.exe")


def find_signtool():
    for path in _candidate_signtools():
        if path and os.path.isfile(path):
            return path
    return None


def signing_configured():
    return bool(os.environ.get("TT_SIGN_PFX") or os.environ.get("TT_SIGN_THUMBPRINT"))


def require_signing():
    return os.environ.get("TT_REQUIRE_SIGNING") == "1"


def _run(cmd):
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return proc.returncode, (proc.stdout or "").strip()


def sign_file(path, require=False):
    """Sign a PE file. Returns {'signed': bool, 'skipped': bool, 'detail': str}."""
    if not os.path.isfile(path):
        raise RuntimeError(f"待签名文件不存在：{path}")
    if not signing_configured():
        if require or require_signing():
            raise RuntimeError("缺少 Authenticode 签名配置（TT_SIGN_PFX 或 TT_SIGN_THUMBPRINT）")
        return {"signed": False, "skipped": True, "detail": "未配置 Authenticode 签名，跳过"}
    tool = find_signtool()
    if not tool:
        if require or require_signing():
            raise RuntimeError("找不到 signtool.exe，请安装 Windows SDK 或设置 TT_SIGNTOOL")
        return {"signed": False, "skipped": True, "detail": "未找到 SignTool，跳过签名"}
    cmd = [tool, "sign", "/fd", "SHA256"]
    timestamp = os.environ.get("TT_SIGN_TIMESTAMP", DEFAULT_TIMESTAMP).strip()
    if timestamp.lower() not in ("", "none", "off", "no"):
        cmd += ["/td", "SHA256", "/tr", timestamp]
    pfx = os.environ.get("TT_SIGN_PFX")
    if pfx:
        if not os.path.isfile(pfx):
            raise RuntimeError(f"签名证书不存在：{pfx}")
        cmd += ["/f", pfx]
        password = os.environ.get("TT_SIGN_PASS")
        if password is not None and password != "":
            cmd += ["/p", password]
    else:
        cmd += ["/sha1", os.environ["TT_SIGN_THUMBPRINT"].replace(" ", "")]
    cmd.append(path)
    code, out = _run(cmd)
    if code != 0:
        raise RuntimeError(f"Authenticode 签名失败：{out or code}")
    return {"signed": True, "skipped": False, "detail": out}


def _verify_untrusted_self_signed(path, expected_thumbprint=""):
    """Controlled self-signed mode: check Authenticode signature/thumbprint without a trusted root."""
    escaped = path.replace("'", "''")
    ps = (
        "$ErrorActionPreference='Stop'; "
        f"$s = Get-AuthenticodeSignature -LiteralPath '{escaped}'; "
        "if (-not $s.SignerCertificate -or $s.SignatureType -ne 'Authenticode') { exit 2 }; "
        "if ($s.Status -notin @('UnknownError','NotTrusted')) { exit 3 }; "
        "Write-Output $s.SignerCertificate.Thumbprint"
    )
    code, out = _run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                      "-Command", ps])
    if code != 0:
        raise RuntimeError(f"自签名 Authenticode 校验失败（状态码 {code}）：{out}")
    thumb = (out.splitlines()[-1].strip() if out else "").upper()
    if expected_thumbprint and thumb != expected_thumbprint.replace(" ", "").upper():
        raise RuntimeError(f"自签名证书指纹不匹配：{thumb}")
    return {"verified": True, "skipped": False, "selfSigned": True,
            "detail": f"self-signed Authenticode signature present; thumbprint={thumb}; root not trusted on this build machine"}


def verify_file(path, require=False):
    """Verify a PE file with SignTool verify /pa."""
    if not os.path.isfile(path):
        raise RuntimeError(f"待验证文件不存在：{path}")
    if not signing_configured() and not require_signing() and not require:
        return {"verified": False, "skipped": True, "detail": "未启用 Authenticode 校验"}
    tool = find_signtool()
    if not tool:
        if require or require_signing():
            raise RuntimeError("找不到 signtool.exe，无法执行 Authenticode 验证")
        return {"verified": False, "skipped": True, "detail": "未找到 SignTool"}
    code, out = _run([tool, "verify", "/pa", "/v", path])
    if code == 0:
        return {"verified": True, "skipped": False, "detail": out}
    if os.environ.get("TT_SIGN_ALLOW_UNTRUSTED_ROOT") == "1" and "not trusted" in (out or "").lower():
        return _verify_untrusted_self_signed(path, os.environ.get("TT_SIGN_THUMBPRINT", ""))
    raise RuntimeError(f"Authenticode 验证失败：{out or code}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="TraderTrain Authenticode 签名 / 验证")
    sub = ap.add_subparsers(dest="action", required=True)
    for name in ("sign", "verify"):
        p = sub.add_parser(name)
        p.add_argument("path")
        p.add_argument("--require", action="store_true")
    args = ap.parse_args(argv)
    try:
        out = sign_file(args.path, require=args.require) if args.action == "sign" else verify_file(args.path, require=args.require)
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        return 1
    if out.get("skipped"):
        print(f"skip: {out['detail']}")
    else:
        print(f"{args.action} OK: {args.path}")
        if out.get("detail"):
            print(out["detail"])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
