#!/usr/bin/env bash
# TraderTrain Windows x64 构建脚本（Windows / git-bash）
#   用法：
#     bash packaging/build.sh                     # 同一次构建生成便携 EXE 与 x64 Setup
#     bash packaging/build_setup.sh               # 同上，显式 Setup 入口
#     WITH_SETUP=0 bash packaging/build.sh        # 仅便携 EXE（调试用）
#     WITH_DATA=1 bash packaging/build.sh         # 把 data/bin 一起打进包（+108 MB，本机演示用）
#     VER=0.3.22 bash packaging/build.sh          # 显式版本须与入口和 Inno 脚本一致
#   环境变量：
#     ISCC=...             指定 Inno Setup 6 的 ISCC.exe
#     TT_REQUIRE_SIGNING=1 要求 Authenticode 签名与验证
set -e
set -o pipefail
cd "$(dirname "$0")"
ROOT="$(cygpath -m "$(pwd)/..")"

VER="${VER:-0.3.22}"
ARCH="${ARCH:-x64}"
WITH_DATA="${WITH_DATA:-0}"
WITH_SETUP="${WITH_SETUP:-1}"
PY="py -3.12"

if [ "$ARCH" != "x64" ]; then
  echo "目前仅支持构建 Windows x64：ARCH=$ARCH" >&2
  exit 1
fi

# 入口 VERSION 写在冻结的 Python 代码里，不能只改文件名/BUILD 戳。
SOURCE_VERSION="$(sed -n 's/^VERSION = "\([^"]*\)".*/\1/p' trader_train.py)"
ISS_VERSION="$(sed -n 's/^#define MyAppVersion "\([^"]*\)".*/\1/p' inno/TraderTrain.iss)"
if [ -z "$SOURCE_VERSION" ] || [ "$VER" != "$SOURCE_VERSION" ] || [ "$VER" != "$ISS_VERSION" ]; then
  echo "版本不一致：VER=$VER, trader_train.py VERSION=$SOURCE_VERSION, TraderTrain.iss MyAppVersion=$ISS_VERSION" >&2
  exit 1
fi

find_iscc() {
  if [ -n "${ISCC:-}" ] && [ -f "$ISCC" ]; then
    printf '%s\n' "$ISCC"
    return 0
  fi
  local local_app_u="" pf86_env="" pf86_u="" pf_u=""
  if [ -n "${LOCALAPPDATA:-}" ]; then local_app_u="$(cygpath -u "$LOCALAPPDATA" 2>/dev/null || true)"; fi
  pf86_env="$(printenv 'ProgramFiles(x86)' 2>/dev/null || true)"
  if [ -n "$pf86_env" ]; then pf86_u="$(cygpath -u "$pf86_env" 2>/dev/null || true)"; fi
  if [ -n "${PROGRAMFILES:-}" ]; then pf_u="$(cygpath -u "$PROGRAMFILES" 2>/dev/null || true)"; fi
  local c
  for c in \
    "${local_app_u:+$local_app_u/Programs/Inno Setup 6/ISCC.exe}" \
    "${pf86_u:+$pf86_u/Inno Setup 6/ISCC.exe}" \
    "${pf_u:+$pf_u/Inno Setup 6/ISCC.exe}" \
    "/c/Program Files (x86)/Inno Setup 6/ISCC.exe" \
    "/c/Program Files/Inno Setup 6/ISCC.exe"; do
    if [ -n "$c" ] && [ -f "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

ISCC_BIN=""
if [ "$WITH_SETUP" = "1" ]; then
  if ! ISCC_BIN="$(find_iscc)"; then
    echo "找不到 Inno Setup 6 的 ISCC.exe：请安装 Inno Setup 6，或设置 ISCC=/path/to/ISCC.exe；仅构建便携版可用 WITH_SETUP=0" >&2
    exit 1
  fi
  echo "   ISCC = $ISCC_BIN"
fi

echo "== 1) 生成 BUILD 戳 =="
STAMP="$VER+$(date +%Y%m%d-%H%M%S)"
printf '%s\n' "$STAMP" > ../app/BUILD
echo "   app/BUILD = $STAMP"
echo "   version=$VER arch=$ARCH setup=$WITH_SETUP"

echo "== 2) 行情数据 =="
EXTRA=()
if [ "$WITH_DATA" = "1" ]; then
  [ -d ../data/bin ] || { echo "   data/bin 不存在，无法 WITH_DATA=1"; exit 1; }
  echo "   WITH_DATA=1 → 内置 data/bin（$(du -sh ../data/bin | cut -f1)）"
  EXTRA+=(--add-data "$ROOT/data/bin;data/bin" --add-data "$ROOT/data/manifest.json;data")
else
  echo "   不内置历史：发行包默认由用户自行导入行情；启动时扫描盘上已有 data/bin（含持久化用户目录）"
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
  --add-data "$ROOT/tools/data_sources.py;tools" \
  --add-data "$ROOT/tools/license_gate.py;tools" \
  --add-data "$ROOT/tools/cloud_client.py;tools" \
  --add-data "$ROOT/tools/update_gate.py;tools" \
  --add-data "$ROOT/tools/pe_arch.py;tools" \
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

PORTABLE="dist/TraderTrain-$VER.exe"
[ -f "$PORTABLE" ] || { echo "便携 EXE 未生成：$PORTABLE" >&2; exit 1; }

echo "== 5) 架构检查与 Authenticode =="
PACK_PY="./.venv/Scripts/python.exe"
"$PACK_PY" "$ROOT/tools/pe_arch.py" --require "$ARCH" "$PORTABLE"
if [ "${TT_REQUIRE_SIGNING:-0}" = "1" ]; then
  "$PACK_PY" "$ROOT/tools/sign_windows.py" sign --require "$PORTABLE"
else
  "$PACK_PY" "$ROOT/tools/sign_windows.py" sign "$PORTABLE"
fi
"$PACK_PY" "$ROOT/tools/sign_windows.py" verify "$PORTABLE"

echo "== 6) 附带说明与安装标记 =="
cp README-EXE.txt "dist/README-EXE.txt"
cp "$ROOT/LICENSE" "dist/LICENSE"
cp "$ROOT/NOTICE.md" "dist/NOTICE.md"
cp "$ROOT/Vela-NOTICE.txt" "dist/Vela-NOTICE.txt"
"$PACK_PY" "$ROOT/tools/artifact_meta.py" make-layout \
  --out "dist/install-layout.json" --version "$VER" --build "$STAMP" --arch "$ARCH" \
  --app-src "$ROOT/app/src"

SETUP=""
if [ "$WITH_SETUP" = "1" ]; then
  echo "== 7) Inno Setup =="
  SETUP="dist/TraderTrain-$VER-$ARCH-setup.exe"
  MSYS_NO_PATHCONV=1 "$ISCC_BIN" /Qp "/DMyArch=$ARCH" "/DMyBuildStamp=$STAMP" "$(cygpath -w "$(pwd)/inno/TraderTrain.iss")"
  [ -f "$SETUP" ] || { echo "Setup 未生成：$SETUP" >&2; exit 1; }
  # Inno Setup 的安装引导程序为 32 位 PE（安装结果按 ArchitecturesInstallIn64BitMode=x64compatible
  # 投递 x64 文件）；这里只校验它是可识别的 PE，不要求引导程序本身是 x64。
  "$PACK_PY" "$ROOT/tools/pe_arch.py" "$SETUP" >/dev/null
  if [ "${TT_REQUIRE_SIGNING:-0}" = "1" ]; then
    "$PACK_PY" "$ROOT/tools/sign_windows.py" sign --require "$SETUP"
  else
    "$PACK_PY" "$ROOT/tools/sign_windows.py" sign "$SETUP"
  fi
  "$PACK_PY" "$ROOT/tools/sign_windows.py" verify "$SETUP"
fi

echo "== 8) 记录构建号 / 大小 / SHA-256 =="
RECORD_ARGS=(
  --out "dist/release-$VER-$ARCH.json"
  --version "$VER" --build "$STAMP" --arch "$ARCH"
  --portable "$PORTABLE"
)
if [ -n "$SETUP" ]; then
  RECORD_ARGS+=(--setup "$SETUP")
fi
"$PACK_PY" "$ROOT/tools/artifact_meta.py" record "${RECORD_ARGS[@]}"

ls -la dist
echo "== done: packaging/$PORTABLE${SETUP:+ + packaging/$SETUP} =="
