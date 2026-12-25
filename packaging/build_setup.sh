#!/usr/bin/env bash
# TraderTrain Windows x64 Setup 构建入口
# 同一次构建同时产出：
#   packaging/dist/TraderTrain-<版本>.exe
#   packaging/dist/TraderTrain-<版本>-x64-setup.exe
#   packaging/dist/release-<版本>-x64.json
# 用法：bash packaging/build_setup.sh   （支持 VER / WITH_DATA / ISCC / TT_REQUIRE_SIGNING）
set -e
set -o pipefail
cd "$(dirname "$0")"
export WITH_SETUP=1
exec bash ./build.sh "$@"
