#!/usr/bin/env bash
# TraderTrain 发码机 exe 构建脚本（Windows / git-bash）
# 用法：bash packaging/build_issuer.sh
set -e
set -o pipefail
cd "$(dirname "$0")"
ROOT="$(cygpath -m "$(pwd)/..")"
PY="py -3.12"

# 私钥绝不进仓库/安装包；发码机 exe 运行时读取 %LOCALAPPDATA%\TraderTrain-issuer\private.key
for p in "$ROOT/tools/private.key" "$ROOT/packaging/private.key" "$ROOT/private.key" \
         "$ROOT/tools/issue_ui.html.key" "$ROOT/tools/license-ledger.jsonl"; do
  if [ -e "$p" ]; then
    echo "发现私钥或台账落在仓库里，拒绝打包：$p" >&2
    exit 1
  fi
done

echo "== 1) 准备打包 venv（PyInstaller 对 3.14 支持滞后，用 3.12）=="
if [ ! -x ".venv/Scripts/python.exe" ]; then
  $PY -m venv .venv
fi
./.venv/Scripts/python.exe -m pip install -q --upgrade pip
./.venv/Scripts/python.exe -m pip install -q pywebview 'pyinstaller==6.22.3' cffi

echo "== 2) PyInstaller（单文件 + 无控制台窗口）=="
./.venv/Scripts/python.exe -m PyInstaller \
  --onefile --noconsole --clean --noconfirm \
  --name "TraderTrain-Issuer" \
  --icon "$ROOT/app/assets/icon.ico" \
  --paths "$ROOT/tools" \
  --add-data "$ROOT/tools/issue_ui.html;tools" \
  --hidden-import issue_ui --hidden-import issue_license --hidden-import license_gate \
  --add-data "$ROOT/LICENSE;." \
  --add-data "$ROOT/NOTICE.md;." \
  --collect-all pythonnet \
  --collect-all clr_loader \
  --hidden-import clr \
  --hidden-import webview.platforms.edgechromium \
  --exclude-module numpy --exclude-module pandas --exclude-module matplotlib \
  --exclude-module PyQt5 --exclude-module PySide2 --exclude-module tkinter \
  --exclude-module test --exclude-module pydoc \
  issuer_entry.py 2>&1 | tail -8

echo "== 3) 输出 =="
ls -lh "dist/TraderTrain-Issuer.exe"
