#!/usr/bin/env bash
# 在容器里用仓库官方打包脚本（packages/cli/script/pack.ts + script/postinstall.mjs）
# 把已构建的二进制打成符合 npm 安装规范的成品包（含 postinstall + 平台包）。
#
# 与上游发布一致：输出 @opencode/cli 主包 tarball 与 @opencode/cli-linux-x64 平台包 tarball。
# 不联网、不拉依赖；只写 /work/artifacts（宿主 $STATE/work/artifacts）。
set -euo pipefail

VERSION=${1:?usage: pack-npm.sh <version>}
export OPENCODE_LOCAL_BUILD=1
export OPENCODE_VERSION="$VERSION"
export OPENCODE_PACK_ROOT=/src/packages/cli/dist-local
export OPENCODE_NPM_DIR=/work/artifacts/npm
export OPENCODE_ARCHIVE_DIR=/work/artifacts/archives

mkdir -p "$OPENCODE_NPM_DIR" "$OPENCODE_ARCHIVE_DIR"
cd /src/packages/cli
bun run script/pack.ts >/work/artifacts/pack.log 2>&1 || { tail -30 /work/artifacts/pack.log >&2; exit 1; }

MAIN="$OPENCODE_NPM_DIR/opencode-cli-$VERSION.tgz"
PLATFORM="$OPENCODE_NPM_DIR/opencode-cli-linux-x64-$VERSION.tgz"
[ -f "$MAIN" ] || { echo "缺主包：$MAIN" >&2; exit 2; }
[ -f "$PLATFORM" ] || { echo "缺平台包：$PLATFORM" >&2; exit 2; }

# 构建期判据：npm 包必须带 postinstall 与完整 package.json（不是半成品）。
node -e '
  const { execFileSync } = require("node:child_process")
  const [, main] = process.argv
  const list = execFileSync("tar", ["-tzf", main], { encoding: "utf8" }).trim().split("\n")
  for (const required of ["package/postinstall.mjs", "package/bin/opencode.exe", "package/package.json"]) {
    if (!list.includes(required)) { console.error(`主包缺 ${required}`); process.exit(1) }
  }
' "$MAIN" || exit 2
printf '%s\n' "$MAIN"
printf '%s\n' "$PLATFORM"
