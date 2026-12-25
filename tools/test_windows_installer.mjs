import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const readExists = p => fs.existsSync(path.join(root, p));

test('Inno Setup installer keeps AppId, per-user fixed entry and preserves user files', () => {
  const iss = read('packaging/inno/TraderTrain.iss');
  assert.match(iss, /AppId=\{\{7C2B1E4A-9D3F-4E2A-9A1B-5D6F0C3B8E11\}/);
  assert.match(iss, /PrivilegesRequired=lowest/);
  assert.match(iss, /DefaultDirName=\{localappdata\}\\Programs\\\{#MyAppName\}/);
  assert.match(iss, /UsePreviousAppDir=yes/);
  assert.match(iss, /UsePreviousTasks=yes/);
  assert.match(iss, /#define MyAppExeName "TraderTrain\.exe"/);
  assert.match(iss, /DestName: "\{#MyAppExeName\}"/);
  assert.match(iss, /OutputBaseFilename=TraderTrain-\{#MyAppVersion\}-\{#MyArch\}-setup/);
  assert.match(iss, /ArchitecturesAllowed=x64compatible/);
  assert.match(iss, /ArchitecturesInstallIn64BitMode=x64compatible/);
  for (const legal of ['LICENSE', 'NOTICE.md', 'Vela-NOTICE.txt']) {
    assert.ok(iss.includes(legal), `installer should ship ${legal}`);
  }
  assert.ok(iss.includes('..\\dist\\install-layout.json'));
  assert.doesNotMatch(iss, /\[UninstallDelete\]/);
  assert.doesNotMatch(iss, /CurUninstallStepChanged/);
  assert.doesNotMatch(iss, /是否同时删除行情数据与配置/);
  assert.match(iss, /UsePreviousGroup=yes/);
});

test('installer checks WebView2 Runtime and running client before install', () => {
  const iss = read('packaging/inno/TraderTrain.iss');
  assert.match(iss, /F3017226-FE2A-4295-8BDF-00C3A9A7E4C5/);
  assert.match(iss, /https:\/\/go\.microsoft\.com\/fwlink\/p\/\?LinkId=2124703/);
  assert.match(iss, /Invoke-WebRequest/);
  assert.match(iss, /EnsureWebView2Runtime/);
  assert.match(iss, /tasklist \/FI "IMAGENAME eq TraderTrain\.exe"/);
  assert.match(iss, /CheckAndStopRunningClient/);
  assert.match(iss, /function PrepareToInstall/);
  assert.match(iss, /请先保存当前回放、模拟交易或 PF 考试进度，并正常退出客户端/);
  assert.match(iss, /缺少 Microsoft Edge WebView2 Runtime/);
});

test('unified build script produces portable and setup artifacts with checks and records', () => {
  const build = read('packaging/build.sh');
  assert.ok(readExists('packaging/build_setup.sh'));
  const setupEntry = read('packaging/build_setup.sh');
  assert.match(setupEntry, /WITH_SETUP=1/);
  assert.match(setupEntry, /build\.sh/);
  for (const tool of ['pe_arch.py', 'artifact_meta.py', 'data_sources.py', 'sign_windows.py', 'update_gate.py']) {
    assert.ok(build.includes(tool), `build.sh should invoke/embed ${tool}`);
  }
  assert.match(build, /ISS_VERSION=.*TraderTrain\.iss/);
  assert.match(build, /WITH_SETUP="\$\{WITH_SETUP:-1\}"/);
  assert.match(build, /pe_arch\.py" --require "\$ARCH" "\$PORTABLE"/);
  assert.match(build, /MakeLayout|make-layout/);
  assert.match(build, /make-layout/);
  assert.match(build, /record "\$\{RECORD_ARGS\[@\]\}"/);
  assert.match(build, /release-\$VER-\$ARCH\.json/);
  assert.match(build, /ISCC_BIN/);
  assert.match(build, /\/DMyBuildStamp=\$STAMP/);
  assert.match(build, /sign_windows\.py/);
  assert.match(build, /TT_REQUIRE_SIGNING/);
  assert.match(build, /TraderTrain-\$VER-\$ARCH-setup\.exe/);
  assert.match(build, /data_sources\.py;tools/);
  assert.match(build, /pe_arch\.py;tools/);
});

test('release tooling signs kind/arch and switches manifests only after artifact verification', () => {
  const rel = read('tools/release_update.py');
  assert.match(rel, /"kind": kind/);
  assert.match(rel, /"arch": arch/);
  assert.match(rel, /manifest-portable-\{kind\}-\{arch\}|manifest-\{kind\}-\{arch\}/);
  assert.match(rel, /manifest-setup-\{arch\}|manifest-\{kind\}-\{arch\}/);
  assert.match(rel, /verify_manifest\(manifest, expect_kind=kind, expect_arch=arch\)/);
  assert.match(rel, /remote_sha256/);
  assert.match(rel, /upload_artifacts/);
  assert.match(rel, /upload_manifest/);
  const verifyIdx = rel.indexOf('def upload_artifacts');
  const manifestIdx = rel.indexOf('def upload_manifest');
  assert.ok(verifyIdx > 0 && manifestIdx > verifyIdx);
  assert.ok(rel.indexOf('upload_artifacts(args.ssh_target') < rel.indexOf('upload_manifest(args.ssh_target'));
  assert.match(rel, /sha256sum/);
  // 旧服务端/旧客户端兼容：app 内清单接口继续提供 manifest.json
  const auth = read('server/auth_server.py');
  assert.match(auth, /def get_update_manifest\(self, kind=None, arch=None\)/);
  assert.match(auth, /filename = "manifest\.json"/);
  assert.match(auth, /manifest-\{kind\}-\{arch\}\.json/);
  assert.match(auth, /qs\.get\("kind"\)/);
  assert.match(auth, /qs\.get\("arch"\)/);
});

test('update gate verifies architecture, expected build, setup install journal and rollback guards', () => {
  const gate = read('tools/update_gate.py');
  assert.match(gate, /def setup_in_app_enabled\(\):[\s\S]*?raw = os\.environ\.get\("TT_SETUP_IN_APP_UPDATE"\)[\s\S]*?if raw is None:\s*\n\s*return True/);
  for (const needle of [
    'detect_client_kind', 'detect_client_arch', 'pe_arch',
    'expect_kind', 'expect_arch', 'update_target_changed',
    'SETUP_UPDATE_SCRIPT', 'PORTABLE_UPDATE_SCRIPT', 'ROLLBACK_SCRIPT',
    '/VERYSILENT', '/DIR="', '/LOG="', 'setupExitCode', 'last-start.json',
    'Test-DataSchemaCompatible', 'rollback_blocked', 'update_sha_mismatch',
    'record_startup', 'update_status', 'recover_update', 'data-schema.json',
    'expectedBuild', 'downloaded', 'stage="download"', 'stage="stage"',
  ]) {
    assert.ok(gate.includes(needle), `update_gate.py missing ${needle}`);
  }
  const serve = read('tools/serve.py');
  for (const route of ['/api/update/status', '/api/update/recover', '/api/data-sources', 'expectedBuild']) {
    assert.ok(serve.includes(route), `serve.py missing ${route}`);
  }
  const rt = read('packaging/trader_train.py');
  assert.match(rt, /def mark_startup/);
  assert.match(rt, /update_gate\.record_startup/);
  assert.match(rt, /--data-dir/);
  assert.match(rt, /data_sources/);
  assert.match(rt, /srv\.exe_dir = _exe_dir\(\)/);
  const ds = read('tools/data_sources.py');
  assert.match(ds, /data-sources\.json/);
  assert.match(ds, /def add_data_dir/);
  assert.match(ds, /def data_candidates/);
  assert.match(ds, /def scan\(/);
});

test('updater UI shows kind/size/progress and pauses replay before restart', () => {
  const updater = read('app/src/updater.js');
  assert.match(updater, /registerBeforeUpdate/);
  assert.match(updater, /runBeforeUpdate\(\)/);
  const hookIdx = updater.indexOf('await runBeforeUpdate()');
  assert.ok(hookIdx > 0);
  assert.ok(updater.indexOf('await downloadUpdate(latest.build', hookIdx) > hookIdx);
  assert.ok(updater.indexOf('await installUpdate(latest.build', hookIdx) > hookIdx);
  assert.match(updater, /downloadUpdate\(latest\.build/);
  assert.match(updater, /installUpdate\(latest\.build/);
  assert.match(updater, /expectedBuild/);
  assert.match(updater, /updateMode === 'setup-manual'/);
  assert.match(updater, /updater\.kind\.setup/);
  assert.match(updater, /updater\.size/);
  assert.match(updater, /updater\.downloadingProgress/);
  assert.match(updater, /STATUS_API/);
  assert.match(updater, /RECOVER_API/);
  assert.match(updater, /updater\.downloadSetup/);
  const main = read('app/src/main.js');
  assert.match(main, /promptUpdateIfAvailable\(\{ interactive: false \}\)/);
  assert.match(main, /registerBeforeUpdate\(prepareForUpdate\)/);
  assert.match(main, /async function prepareForUpdate\(\)/);
  assert.match(main, /state\.replay\?\.pause\(\)/);
  assert.match(main, /await state\.replay\?\._currentStep/);
  assert.match(main, /saveReplayProgress\(session, cursor/);
  assert.match(main, /state\.draw\?\.persist/);
  const profile = read('app/src/profile.js');
  for (const needle of ['getUpdateStatus', 'recoverUpdate', 'profUpdateRetry', 'profUpdateRollback', 'renderUpdateState']) {
    assert.ok(profile.includes(needle), `profile.js missing ${needle}`);
  }
  const html = read('app/profile.html');
  assert.match(html, /id="profUpdateRecovery"/);
  assert.match(html, /id="profUpdateRollback"/);
  const markup = read('app/src/dataMarkup.js');
  assert.match(markup, /id="dataDirInput"/);
  assert.match(markup, /id="dataDirAdd"/);
});

test('Windows distribution docs cover installer migration and update recovery', () => {
  const txt = read('packaging/README-EXE.txt');
  const version = read('packaging/trader_train.py').match(/^VERSION = "([^"]+)"/m)?.[1];
  assert.ok(version);
  for (const needle of [
    `TraderTrain-${version}-x64-setup.exe`, 'TraderTrain.exe', '%LOCALAPPDATA%\\Programs\\TraderTrain',
    'data-sources.json', '--data-dir', 'WebView2', 'setup-install-', 'kind=setup', '恢复上一版本',
    'build_setup.sh', `release-${version}-x64.json`, 'TT_REQUIRE_SIGNING'
  ]) {
    assert.ok(txt.includes(needle), `README-EXE.txt missing ${needle}`);
  }
  const readme = read('README.md');
  assert.match(readme, /TraderTrain-<版本>-x64-setup\.exe/);
  assert.match(readme, /数据目录/);
  const en = read('README.en.md');
  assert.match(en, /x64-setup\.exe/);
});
