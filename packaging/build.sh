#!/usr/bin/env bash
# TraderTrain exe 构建脚本（Windows / git-bash）
#   用法：
#     bash packaging/build.sh                  # 默认：不带历史数据（清单为空），给外部测试
#     WITH_DATA=1 bash packaging/build.sh      # 把 data/bin 一起打进包（+108 MB，本机演示用）
#     VER=0.3.18 bash packaging/build.sh   # 显式版本须与入口 VERSION 相同
set -e
set -o pipefail
cd "$(dirname "$0")"
ROOT="$(cygpath -m "$(pwd)/..")"

VER="${VER:-0.3.18}"
WITH_DATA="${WITH_DATA:-0}"
PY="py -3.12"
# 入口 VERSION 写在冻结的 Python 代码里，不能只改文件名/BUILD 戳。
SOURCE_VERSION="$(sed -n 's/^VERSION = "\([^"]*\)".*/\1/p' trader_train.py)"
if [ -z "$SOURCE_VERSION" ] || [ "$VER" != "$SOURCE_VERSION" ]; then
  echo "版本不一致：VER=$VER, trader_train.py VERSION=$SOURCE_VERSION" >&2
  exit 1
fi

echo "== 1) 生成 BUILD 戳 =="
STAMP="$VER+$(date +%Y%m%d-%H%M%S)"
printf '%s\n' "$STAMP" > ../app/BUILD
echo "   app/BUILD = $STAMP"

echo "== 2) 行情数据 =="
EXTRA=()
if [ "$WITH_DATA" = "1" ]; then
  [ -d ../data/bin ] || { echo "   data/bin 不存在，无法 WITH_DATA=1"; exit 1; }
  echo "   WITH_DATA=1 → 内置 data/bin（$(du -sh ../data/bin | cut -f1)）"
  EXTRA+=(--add-data "$ROOT/data/bin;data/bin" --add-data "$ROOT/data/manifest.json;data")
else
  echo "   不内置历史：启动时扫描盘上的 data/bin（exe 同级 / TT_DATA / 仓库 / 用户目录），扫到啥就能导入啥"
fi

# 私钥绝不能进仓库/安装包（默认放 %LOCALAPPDATA%\TraderTrain-issuer）
if [ -e "$ROOT/tools/private.key" ] || [ -e "$ROOT/packaging/private.key" ] || [ -e "$ROOT/private.key" ] || [ -e "$ROOT/server.key" ] || [ -e "$ROOT/server/server.key" ] || [ -e "$ROOT/packaging/server.key" ]; then
  echo "发现私钥文件落在仓库里，拒绝打包：请移到仓库外再构建。" >&2
  exit 1
fi

echo "== 3) 准备打包 venv（PyInstaller 对 3.14 支持滞后，用 3.12）=="
if [ ! -x ".venv/Scripts/python.exe" ]; then
  $PY -m venv .venv
fi
./.venv/Scripts/python.exe -m pip install -q --upgrade pip
./.venv/Scripts/python.exe -m pip install -q pywebview 'pyinstaller==6.22.3' cffi

echo "== 4) PyInstaller =="
./.venv/Scripts/python.exe -m PyInstaller \
  --onefile --noconsole --clean --noconfirm \
  --name "TraderTrain-$VER" \
  --icon "$ROOT/app/assets/icon.ico" \
  --add-data "$ROOT/app;app" \
  --add-data "$ROOT/tools/serve.py;tools" \
  --add-data "$ROOT/tools/make_manifest.py;tools" \
  --add-data "$ROOT/tools/license_gate.py;tools" \
  --add-data "$ROOT/tools/cloud_client.py;tools" \
  --add-data "$ROOT/tools/update_gate.py;tools" \
  --add-data "$ROOT/tools/cloud.json;tools" \
  --add-data "$ROOT/tools/cloud_ca.pem;tools" \
  --add-data "$ROOT/tools/fixtures;tools/fixtures" \
  --add-data "$ROOT/LICENSE;." \
  --add-data "$ROOT/NOTICE.md;." \
  --add-data "$ROOT/Vela-NOTICE.txt;." \
  "${EXTRA[@]}" \
  --collect-all pythonnet \
  --collect-all clr_loader \
  --hidden-import clr \
  --hidden-import webview.platforms.edgechromium \
  --exclude-module numpy --exclude-module pandas --exclude-module matplotlib \
  --exclude-module PyQt5 --exclude-module PySide2 --exclude-module tkinter \
  --exclude-module test --exclude-module pydoc \
  trader_train.py 2>&1 | tail -6

echo "== 4) 附带说明 =="
cp README-EXE.txt "dist/README-EXE.txt"
cp "$ROOT/LICENSE" "dist/LICENSE"
cp "$ROOT/NOTICE.md" "dist/NOTICE.md"
cp "$ROOT/Vela-NOTICE.txt" "dist/Vela-NOTICE.txt"
ls -la dist
echo "== done: packaging/dist/TraderTrain-$VER.exe =="
