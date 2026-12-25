#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Windows 安装包 / 发行元数据 / 数据目录迁移回归测试。"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import artifact_meta
import data_sources
import license_gate as lg
import pe_arch
import release_update
import update_gate


def fake_pe(arch):
    machine = {"x64": 0x8664, "arm64": 0xAA64, "x86": 0x14C}[arch]
    return pe_arch._make_test_pe(machine)


class PeArchTests(unittest.TestCase):
    def test_pe_arch_and_require(self):
        with tempfile.TemporaryDirectory() as tmp:
            x64 = os.path.join(tmp, "a.exe")
            arm = os.path.join(tmp, "b.exe")
            with open(x64, "wb") as f:
                f.write(fake_pe("x64"))
            with open(arm, "wb") as f:
                f.write(fake_pe("arm64"))
            self.assertEqual(pe_arch.pe_arch(x64), "x64")
            self.assertEqual(pe_arch.require_arch(x64, "x64"), "x64")
            self.assertEqual(pe_arch.pe_arch(arm), "arm64")
            with self.assertRaises(pe_arch.PEError):
                pe_arch.require_arch(arm, "x64")
            bad = os.path.join(tmp, "bad.exe")
            with open(bad, "wb") as f:
                f.write(b"not a pe")
            with self.assertRaises(pe_arch.PEError):
                pe_arch.pe_arch(bad)


class DataSourcesTests(unittest.TestCase):
    def _make_data_dir(self, base):
        pdir = os.path.join(base, "bin", "ES-1m")
        os.makedirs(pdir, exist_ok=True)
        with open(os.path.join(pdir, "ES-1m-2024.bin"), "wb") as f:
            f.write(bytes(28))
        with open(os.path.join(pdir, "ES-1m.meta.json"), "w", encoding="utf-8") as f:
            json.dump({"symbol": "ES", "period": "1m", "layout": {"price_scale": 10000},
                       "years": {"2024": {"first": 1000, "last": 2000}}}, f)
        return base

    def test_persist_portable_data_dir_and_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = os.path.join(tmp, "home")
            os.makedirs(home)
            portable = self._make_data_dir(os.path.join(tmp, "portable"))
            other_exe = os.path.join(tmp, "Programs", "TraderTrain")
            os.makedirs(other_exe)
            # 安装版默认 exe 目录没有 data，但持久化原便携目录后可以继续读取
            self.assertEqual(data_sources.scan(home, exe_dir=other_exe)[0], None)
            dirs = data_sources.add_data_dir(home, portable)
            self.assertEqual(dirs, [os.path.abspath(portable)])
            with open(data_sources.config_path(home), encoding="utf-8") as f:
                saved = json.load(f)
            self.assertEqual(saved["version"], 1)
            bin_dir, bins, manifest = data_sources.scan(home, exe_dir=other_exe)
            self.assertEqual(bin_dir, os.path.join(os.path.abspath(portable), "bin"))
            self.assertEqual(len(bins), 1)
            self.assertEqual(manifest["profiles"][0]["id"], "ES-1m")
            data_sources.write_manifest(home, manifest)
            with open(os.path.join(home, "data", "manifest.json"), encoding="utf-8") as f:
                on_disk = json.load(f)
            self.assertEqual(on_disk["profiles"][0]["id"], "ES-1m")
            dirs = data_sources.remove_data_dir(home, portable)
            self.assertEqual(dirs, [])
            with self.assertRaises(ValueError):
                data_sources.add_data_dir(home, os.path.join(tmp, "missing"))
            # TT_DATA / --data-dir 候选优先于持久化目录
            env_dir = self._make_data_dir(os.path.join(tmp, "env"))
            cands = data_sources.data_candidates(home, exe_dir=other_exe,
                                                 env_dirs=[env_dir], cli_dirs=[portable])
            self.assertEqual(cands[0], os.path.abspath(env_dir))
            self.assertEqual(cands[1], os.path.abspath(portable))


class ArtifactMetaTests(unittest.TestCase):
    def test_layout_and_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            layout = os.path.join(tmp, "install-layout.json")
            rc = artifact_meta.main([
                "make-layout", "--out", layout, "--version", "0.3.20",
                "--build", "0.3.20+20261225-120000", "--arch", "x64",
                "--app-src", os.path.join(ROOT, "app", "src"),
            ])
            self.assertEqual(rc, 0)
            with open(layout, encoding="utf-8") as f:
                data = json.load(f)
            self.assertEqual(data["kind"], "setup")
            self.assertEqual(data["arch"], "x64")
            self.assertEqual(data["dataSchema"]["dbVersion"], 3)
            self.assertGreaterEqual(data["dataSchema"]["btArchiveSchema"], 1)
            self.assertGreaterEqual(data["dataSchema"]["factorStoreSchema"], 1)

            portable = os.path.join(tmp, "TraderTrain-0.3.20.exe")
            setup = os.path.join(tmp, "TraderTrain-0.3.20-x64-setup.exe")
            with open(portable, "wb") as f:
                f.write(fake_pe("x64"))
            with open(setup, "wb") as f:
                f.write(fake_pe("x86"))
            record_path = os.path.join(tmp, "release-0.3.20-x64.json")
            rc = artifact_meta.main([
                "record", "--out", record_path, "--version", "0.3.20",
                "--build", "0.3.20+20261225-120000", "--arch", "x64",
                "--portable", portable, "--setup", setup,
            ])
            self.assertEqual(rc, 0)
            with open(record_path, encoding="utf-8") as f:
                rec = json.load(f)
            self.assertEqual(rec["build"], "0.3.20+20261225-120000")
            self.assertEqual(rec["artifacts"]["portable"]["arch"], "x64")
            self.assertEqual(rec["artifacts"]["portable"]["size"], os.path.getsize(portable))
            with open(portable, "rb") as f:
                digest = hashlib.sha256(f.read()).hexdigest()
            self.assertEqual(rec["artifacts"]["portable"]["sha256"], digest)
            self.assertEqual(rec["artifacts"]["setup"]["arch"], "x64")
            self.assertEqual(rec["artifacts"]["setup"]["peArch"], "x86")

            # 便携版必须是 x64；错误架构拒绝记录
            arm_portable = os.path.join(tmp, "TraderTrain-arm.exe")
            with open(arm_portable, "wb") as f:
                f.write(fake_pe("arm64"))
            self.assertNotEqual(artifact_meta.main([
                "record", "--out", os.path.join(tmp, "bad.json"), "--version", "0.3.20",
                "--build", "b", "--arch", "x64", "--portable", arm_portable,
            ]), 0)


class ReleaseManifestTests(unittest.TestCase):
    def test_kind_and_arch_are_signed_and_verified(self):
        seed, pub = lg.generate_keypair()
        key = {"kid": "u1", "seed": seed, "public": pub}
        old = update_gate.UPDATE_PUBLIC_KEYS
        update_gate.UPDATE_PUBLIC_KEYS = {"u1": pub}
        try:
            with tempfile.TemporaryDirectory() as tmp:
                portable = os.path.join(tmp, "TraderTrain-0.3.21.exe")
                setup = os.path.join(tmp, "TraderTrain-0.3.21-x64-setup.exe")
                with open(portable, "wb") as f:
                    f.write(fake_pe("x64"))
                with open(setup, "wb") as f:
                    f.write(fake_pe("x86"))
                pm = release_update.sign_manifest(release_update.make_manifest(
                    portable, "portable", "x64", "0.3.21", "0.3.21+20261225-130000",
                    ["便携更新"]), key)
                sm = release_update.sign_manifest(release_update.make_manifest(
                    setup, "setup", "x64", "0.3.21", "0.3.21+20261225-130000",
                    ["安装版更新"]), key)
                update_gate.verify_manifest(pm, expect_kind="portable", expect_arch="x64")
                update_gate.verify_manifest(sm, expect_kind="setup", expect_arch="x64")
                self.assertEqual(pm["kind"], "portable")
                self.assertEqual(sm["kind"], "setup")
                self.assertEqual(sm["arch"], "x64")
                # 修改已签名清单里的 kind 或 arch 会破坏签名
                with self.assertRaises(update_gate.UpdateError) as ctx:
                    update_gate.verify_manifest(dict(sm, kind="portable"))
                self.assertEqual(ctx.exception.code, "bad_update_signature")
                with self.assertRaises(update_gate.UpdateError) as ctx:
                    update_gate.verify_manifest(sm, expect_arch="arm64")
                self.assertEqual(ctx.exception.code, "update_arch_mismatch")
                # 便携产物 PE 架构不匹配必须拒绝
                with self.assertRaises(SystemExit):
                    release_update.make_manifest(portable, "portable", "arm64", "0.3.21",
                                                 "0.3.21+20261225-130000")
                # 安装版文件名必须是 -setup.exe
                wrong_setup = os.path.join(tmp, "TraderTrain-0.3.21-x64.exe")
                with open(wrong_setup, "wb") as f:
                    f.write(fake_pe("x86"))
                with self.assertRaises(SystemExit):
                    release_update.make_manifest(wrong_setup, "setup", "x64", "0.3.21",
                                                 "0.3.21+20261225-130000")
        finally:
            update_gate.UPDATE_PUBLIC_KEYS = old

    def test_cli_writes_compatible_and_kind_specific_manifests(self):
        seed, pub = lg.generate_keypair()
        key = {"kid": "u1", "seed": seed, "public": pub}
        old = update_gate.UPDATE_PUBLIC_KEYS
        update_gate.UPDATE_PUBLIC_KEYS = {"u1": pub}
        old_argv = sys.argv
        try:
            with tempfile.TemporaryDirectory() as tmp:
                key_file = os.path.join(tmp, "key.json")
                with open(key_file, "w", encoding="utf-8") as f:
                    json.dump(key, f)
                portable = os.path.join(tmp, "TraderTrain-0.3.21.exe")
                setup = os.path.join(tmp, "TraderTrain-0.3.21-x64-setup.exe")
                with open(portable, "wb") as f:
                    f.write(fake_pe("x64") + b"-portable")
                with open(setup, "wb") as f:
                    f.write(fake_pe("x86") + b"-setup")
                out_dir = os.path.join(tmp, "out")
                sys.argv = [
                    "release_update.py", "--exe", portable, "--setup", setup,
                    "--version", "0.3.21", "--build", "0.3.21+20261225-140000",
                    "--arch", "x64", "--notes", "更新说明", "--key", key_file,
                    "--out-dir", out_dir,
                ]
                release_update.main()
                names = set(os.listdir(out_dir))
                for expected in (
                    "manifest.json", "update-manifest.json",
                    "manifest-portable-x64.json", "manifest-setup-x64.json",
                    "update-manifest-0.3.21-portable-x64.json",
                    "update-manifest-0.3.21-setup-x64.json",
                ):
                    self.assertIn(expected, names)
                with open(os.path.join(out_dir, "manifest.json"), encoding="utf-8") as f:
                    legacy = json.load(f)
                self.assertEqual(legacy["kind"], "portable")
                update_gate.verify_manifest(legacy, expect_kind="portable", expect_arch="x64")
                with open(os.path.join(out_dir, "manifest-setup-x64.json"), encoding="utf-8") as f:
                    setup_m = json.load(f)
                self.assertEqual(setup_m["kind"], "setup")
                self.assertEqual(setup_m["arch"], "x64")
                update_gate.verify_manifest(setup_m, expect_kind="setup", expect_arch="x64")
                self.assertEqual(setup_m["notes"], ["更新说明"])
        finally:
            sys.argv = old_argv
            update_gate.UPDATE_PUBLIC_KEYS = old


class UpdateScriptRuntimeRegressionTests(unittest.TestCase):
    def test_scripts_avoid_readonly_home_variable_and_bom_state(self):
        for name in ("PORTABLE_UPDATE_SCRIPT", "SETUP_UPDATE_SCRIPT"):
            text = getattr(update_gate, name)
            self.assertIn("$HomeDir", text, name)
            self.assertNotRegex(text, r"\[string\]\$Home\s*=", name)
        # PowerShell Set-Content -Encoding UTF8 写出 BOM；状态/结果读取必须兼容
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "state.json")
            with open(path, "w", encoding="utf-8-sig") as f:
                f.write('{"phase":"succeeded"}')
            self.assertEqual(update_gate._read_json(path)["phase"], "succeeded")

    def test_powershell_detach_flags_do_not_use_detached_process(self):
        if os.name != "nt":
            self.skipTest("Windows only")
        flags = update_gate._ps_detached()
        detached = getattr(subprocess, "DETACHED_PROCESS", 0)
        self.assertEqual(flags & detached, 0)
        self.assertTrue(flags & getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0))


class PowerShellScriptSyntaxTests(unittest.TestCase):
    def test_update_scripts_parse(self):
        ps = shutil.which("powershell") or shutil.which("powershell.exe")
        if not ps:
            self.skipTest("PowerShell not available")
        with tempfile.TemporaryDirectory() as tmp:
            parser = os.path.join(tmp, "parse.ps1")
            with open(parser, "w", encoding="utf-8-sig") as f:
                f.write(
                    "param([string]$Target)\n"
                    "$errors = $null\n"
                    "[System.Management.Automation.Language.Parser]::ParseFile($Target, [ref]$null, [ref]$errors) | Out-Null\n"
                    "if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }\n"
                )
            for name, content in (
                ("portable.ps1", update_gate.PORTABLE_UPDATE_SCRIPT),
                ("setup.ps1", update_gate.SETUP_UPDATE_SCRIPT),
                ("rollback.ps1", update_gate.ROLLBACK_SCRIPT),
            ):
                path = os.path.join(tmp, name)
                with open(path, "w", encoding="utf-8-sig") as f:
                    f.write(content)
                proc = subprocess.run([ps, "-NoProfile", "-NonInteractive", "-File", parser, path],
                                      stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                self.assertEqual(proc.returncode, 0, f"{name}: {proc.stdout}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
