#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Create a local self-signed Authenticode code-signing certificate.

For controlled/internal environments only. Public distribution should use a
CA-issued code-signing certificate. The private key stays in the current user's
certificate store and is never written into the repository.

Example:
  py -3.12 tools/make_self_signed_cert.py --out-dir "%LOCALAPPDATA%\\TraderTrain-update\\self-signed"
  set TT_SIGN_THUMBPRINT=<printed thumbprint>
  set TT_SIGN_TIMESTAMP=none
  set TT_REQUIRE_SIGNING=1
  bash packaging/build.sh

Target machines must import the exported .cer file into "Trusted Root
Certification Authorities" (use --trust-current-user on the build/current
user as well if SignTool verify /pa should pass locally).
"""
import argparse
import json
import os
import subprocess
import sys


def run_ps(script, env=None):
    proc = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env)
    if proc.returncode != 0:
        raise RuntimeError((proc.stdout or "").strip() or f"PowerShell failed rc={proc.returncode}")
    return (proc.stdout or "").strip()


def main(argv=None):
    ap = argparse.ArgumentParser(description="生成 TraderTrain 自签名代码签名证书（仅限可控环境）")
    ap.add_argument("--name", default="TraderTrain Local Code Signing")
    ap.add_argument("--out-dir", default=os.path.join(
        os.environ.get("LOCALAPPDATA") or os.path.expanduser("~"),
        "TraderTrain-update", "self-signed"))
    ap.add_argument("--years", type=int, default=3)
    ap.add_argument("--pfx", action="store_true", help="同时导出 PFX 私钥文件")
    ap.add_argument("--pfx-password", default=os.environ.get("TT_SIGN_PASS", ""))
    ap.add_argument("--trust-current-user", action="store_true",
                    help="仅打印需要手动把 .cer 导入“受信任的根证书颁发机构”的说明（不自动修改信任存储）")
    args = ap.parse_args(argv)

    out_dir = os.path.abspath(os.path.expanduser(args.out_dir))
    repo = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    try:
        if os.path.commonpath([out_dir, repo]) == repo:
            raise SystemExit("证书输出目录不能位于仓库内")
    except ValueError:
        pass
    os.makedirs(out_dir, exist_ok=True)
    subject = "CN=" + args.name
    ps = f"""
$ErrorActionPreference = 'Stop'
$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject '{subject.replace("'", "''")}' `
  -FriendlyName '{args.name.replace("'", "''")}' -CertStoreLocation 'Cert:\\CurrentUser\\My' `
  -KeyUsage DigitalSignature -NotAfter (Get-Date).AddYears({int(args.years)}) `
  -TextExtension @('2.5.29.37={{text}}1.3.6.1.5.5.7.3.3')
$cer = Join-Path '{out_dir.replace("'", "''")}' 'TraderTrain-CodeSigning.cer'
Export-Certificate -Cert $cert -FilePath $cer -Type CERT | Out-Null
@{{ thumbprint = $cert.Thumbprint; subject = $cert.Subject; notAfter = $cert.NotAfter.ToString('o'); cer = $cer }} | ConvertTo-Json -Compress
"""
    out = run_ps(ps)
    info = json.loads(out.splitlines()[-1])
    if args.pfx:
        pfx_path = os.path.join(out_dir, "TraderTrain-CodeSigning.pfx")
        psw = args.pfx_password.replace("'", "''")
        export_ps = (
            "$ErrorActionPreference='Stop'; "
            f"$pw = ConvertTo-SecureString -String '{psw}' -Force -AsPlainText; "
            f"Export-PfxCertificate -Cert 'Cert:\\CurrentUser\\My\\{info['thumbprint']}' "
            f"-FilePath '{pfx_path.replace("'", "''")}' -Password $pw | Out-Null"
        )
        run_ps(export_ps)
        info["pfx"] = pfx_path
    info["manualTrustRequired"] = True
    print(json.dumps(info, ensure_ascii=False, indent=2))
    print("\n用法（PowerShell）:")
    print(f"  $env:TT_SIGN_THUMBPRINT='{info['thumbprint']}'")
    print("  $env:TT_SIGN_TIMESTAMP='none'   # 离线自签名；可联网时可省略")
    print("  $env:TT_REQUIRE_SIGNING='1'")
    print("  $env:TT_SIGN_ALLOW_UNTRUSTED_ROOT='1'  # 仅构建机尚未手动信任根证书时")
    print("  bash packaging/build.sh")
    print(f"\n目标机器/构建机需要手动把 .cer 导入“受信任的根证书颁发机构”: {info['cer']}")
    print("（Windows 会弹出安全警告，确认后签名验证 /pa 才会用受信任根通过）")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except RuntimeError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
