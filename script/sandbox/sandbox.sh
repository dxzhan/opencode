#!/usr/bin/env bash
# opencode 开发沙箱：代码在宿主（bind mount 到 /src），构建/测试/e2e 在容器。
# 契约见 script/sandbox/README.md。判据一律退出码；缺项显式报错，不静默降级。
set -uo pipefail

# 自检测宿主机环境：即使调用者没有 export 任何环境变量，也能找到 HOME / node / npm / bun / opencode。
if [ -z "${HOME:-}" ]; then
  HOME=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)
  [ -n "$HOME" ] || HOME=/
  export HOME
fi
PATH="${PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}"
add_path_front() {
  local d=$1
  [ -d "$d" ] || return 0
  case ":$PATH:" in *":$d:"*) return 0 ;; esac
  PATH="$d:$PATH"
}
add_path_back() {
  local d=$1
  [ -d "$d" ] || return 0
  case ":$PATH:" in *":$d:"*) return 0 ;; esac
  PATH="$PATH:$d"
}
_nvm_node_bin=$(ls -1d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -1 || true)
[ -n "$_nvm_node_bin" ] && add_path_front "$_nvm_node_bin"
add_path_front "$HOME/.opencode/bin"
add_path_front "$HOME/.local/bin"
[ -n "${BUN_INSTALL:-}" ] && add_path_front "$BUN_INSTALL/bin"
add_path_front "$HOME/.bun/bin"
add_path_back "/data/pnpm/bin"
add_path_back "/data/nodejs/bin"
export PATH

SELF=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO="${OC_SANDBOX_REPO:-$(cd "$SELF/../.." && pwd -P)}"
STATE="${OC_SANDBOX_HOME:-/tmp/opencode/opencode-sandbox}"
CONTAINER="${OC_SANDBOX_CONTAINER:-opencode-sandbox}"
ASSETS="$SELF/assets"
LOCAL_BIN="$REPO/packages/cli/dist-local/cli-linux-x64/bin/opencode"
AI_SYNC="$SELF/ai-sync.mjs"
PROJECT_SRC="${OC_SANDBOX_PROJECT:-/edata/ai/humanaigc/mylove-avatar}"
SNAPSHOT_AI="$STATE/snapshots/ai"
AI_BASE="$STATE/state/ai-base.json"
ARTIFACT_DIR="$STATE/work/artifacts"
ARTIFACT_ENV="$STATE/state/artifact.env"
VALIDATED_ENV="$STATE/state/validated.env"
# 本地更新暂存目录：stage 把验证通过的 npm 成品包放这里；opencode 会话 /update 从这里安装。
LOCAL_UPDATE_DIR="${OPENCODE_LOCAL_UPDATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/opencode/local-update}"

BASE_TAG="opencode-sandbox-base:local"
# 底座只认 node 官方镜像（避免引入第三方镜像的额外依赖）。
# 基础镜像由 Dockerfile 在其上只加 git；运行时不依赖 curl 等额外工具。
NODE_BASE="${OC_SANDBOX_NODE_BASE:-node:26-bookworm-slim}"
IMAGE_CANDIDATES=(
  "${OC_SANDBOX_IMAGE:-}"
  "$BASE_TAG"
  "$NODE_BASE"
)

# 容器底座的要求：node ≥ 22（node:sqlite）、git、bash。
PROBE='set -e
node -e "const [a,b]=process.versions.node.split(\".\").map(Number); if (a<22) { console.error(\"node-too-old:\"+process.versions.node); process.exit(3) } const s=require(\"node:sqlite\"); if (typeof s.DatabaseSync!==\"function\") { console.error(\"node-sqlite-missing\"); process.exit(4) }"
git --version >/dev/null
printf "node=%s git=%s\n" "$(node -v)" "$(git --version | awk "{print \$3}")"'

log() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 2; }
manifest_val() { grep -m1 "^$1=" "$STATE/state/sandbox.env" 2>/dev/null | cut -d= -f2-; }
env_val() { grep -m1 "^$2=" "$1" 2>/dev/null | cut -d= -f2- || true; }
need_docker() { docker info >/dev/null 2>&1 || die "docker 不可达（dockerd / 用户组）"; }
image_local() { docker image inspect "$1" >/dev/null 2>&1; }

probe_image() {
  local img=$1
  image_local "$img" || { printf 'not-local'; return 1; }
  local out
  out=$(docker run --rm --entrypoint sh "$img" -c "$PROBE" 2>&1) || { printf '%s' "$out" | tr '\n' ' '; return 1; }
  printf '%s' "$out"
  return 0
}

resolve_image() {
  local img
  for img in "${IMAGE_CANDIDATES[@]}"; do
    [ -n "$img" ] || continue
    probe_image "$img" >/dev/null && { printf '%s' "$img"; return 0; }
  done
  return 1
}

# bun 不写死路径：显式 > PATH > 常见安装位置。
resolve_bun() {
  local c
  for c in "${OC_SANDBOX_BUN:-}" "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun" \
           $HOME/.nvm/versions/node/*/bin/bun "$HOME/.local/bin/bun"; do
    [ -n "$c" ] && [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  done
  return 1
}

container_exists() { docker container inspect "$CONTAINER" >/dev/null 2>&1; }
container_running() { [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" = "true" ]; }
label_ok() { [ "$(docker inspect -f '{{index .Config.Labels "ai.sandbox"}}' "$CONTAINER" 2>/dev/null)" = "opencode-dev" ]; }

ensure_running() {
  container_running && return 0
  container_exists || die "沙箱容器不存在（先 sandbox.sh up）"
  docker start "$CONTAINER" >/dev/null || die "容器启动失败"
}

sandbox_state_ready() {
  container_exists || return 1
  [ -f "$STATE/state/sandbox.env" ] || return 1
  [ -d "$SNAPSHOT_AI" ] || return 1
  local pm name
  pm=$(manifest_val PROJECT_MOUNT)
  [ -n "$pm" ] || return 1
  name=${pm#/projects/}
  [ -d "$STATE/snapshots/$name" ] || return 1
  return 0
}

# 任何子命令都可独立运行：容器或状态目录缺失时自动 up（/tmp 清理或重启后也能直接 build/pack/e2e）。
ensure_sandbox() {
  if ! sandbox_state_ready; then
    log "bootstrap   · 沙箱容器/状态不完整，自动执行 sandbox.sh up"
    cmd_up || die "自动 up 失败"
  fi
  ensure_running
}

artifact_current() {
  [ -f "$ARTIFACT_ENV" ] && [ -x "$LOCAL_BIN" ] || return 1
  local bsha tfile pfile tsha psha
  bsha=$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)
  [ "$(env_val "$ARTIFACT_ENV" BINARY_SHA256)" = "$bsha" ] || return 1
  tfile=$(env_val "$ARTIFACT_ENV" TARBALL)
  pfile=$(env_val "$ARTIFACT_ENV" PLATFORM_TARBALL)
  [ -n "$tfile" ] && [ -f "$tfile" ] && [ -n "$pfile" ] && [ -f "$pfile" ] || return 1
  tsha=$(sha256sum "$tfile" | cut -d' ' -f1)
  psha=$(sha256sum "$pfile" | cut -d' ' -f1)
  [ "$(env_val "$ARTIFACT_ENV" TARBALL_SHA256)" = "$tsha" ] || return 1
  [ "$(env_val "$ARTIFACT_ENV" PLATFORM_SHA256)" = "$psha" ] || return 1
  return 0
}

exec_in() { # <cwd> <cmd...>
  local wd=$1
  shift
  docker exec -i -w "$wd" "$CONTAINER" bash -lc "$*"
}

cmd_image_build() {
  need_docker
  local force=${1:-}
  if image_local "$BASE_TAG" && [ "$force" != "--rebuild" ]; then
    log "$BASE_TAG 已存在（sha256=$(docker image inspect -f '{{.Id}}' "$BASE_TAG" | cut -c8-19)）；要重建用 image build --rebuild"
    return 0
  fi
  # 底座从本地候选里挑（不联网）；挑不到就报错，不猜。
  local base="" img
  for img in "${IMAGE_CANDIDATES[@]}"; do
    [ -n "$img" ] || continue
    [ "$img" = "$BASE_TAG" ] && continue
    image_local "$img" && { base=$img; break; }
  done
  [ -n "$base" ] || die "没有可用的底座镜像（先 image --pull 或 OC_SANDBOX_IMAGE 指定）"
  local bun ctx
  bun=$(resolve_bun) || die "未找到 bun（OC_SANDBOX_BUN 指定），无法装入基础镜像"
  ctx=$(mktemp -d)
  cp "$SELF/Dockerfile" "$ctx/Dockerfile"
  cp "$(readlink -f "$bun")" "$ctx/bun"
  log "build       $BASE_TAG ← $base（+ git、bun $( "$bun" -v 2>/dev/null )）"
  if ! docker build -t "$BASE_TAG" --build-arg "BASE=$base" -f "$ctx/Dockerfile" "$ctx" >/dev/null 2>"$ctx/build.err"; then
    tail -20 "$ctx/build.err" >&2; rm -rf "$ctx"; die "基础镜像构建失败"
  fi
  rm -rf "$ctx"
  log "              ok（$(docker image inspect -f '{{.Size}}' "$BASE_TAG" | awk '{printf "%.1fG", $1/1e9}')，复用本机底座层，不重复拉取）"
}

cmd_image() {
  need_docker
  case "${1:-}" in
    build) cmd_image_build "${2:-}"; return $? ;;
    --rebuild) cmd_image_build --rebuild; return $? ;;
    --pull)
      local img
      for img in "${IMAGE_CANDIDATES[@]}"; do
        [ -n "$img" ] || continue
        image_local "$img" && continue
        log "pull $img ..."
        docker pull "$img" >/dev/null 2>&1 && log "  ok" || log "  fail（继续候选）"
      done
      ;;
  esac
  local chosen
  if chosen=$(resolve_image); then
    log "$chosen"
    return 0
  fi
  log "无可用镜像。候选探针：" >&2
  local img out
  for img in "${IMAGE_CANDIDATES[@]}"; do
    [ -n "$img" ] || continue
    if out=$(probe_image "$img"); then log "  ✔ $img → $out" >&2; else log "  ✘ $img → $out" >&2; fi
  done
  log "补法：OC_SANDBOX_IMAGE=<img>，或 image --pull（registry 可达时）" >&2
  return 1
}

cmd_preflight() {
  need_docker || return 1
  local fail=0 chosen bun out
  log "── 开发沙箱预检（repo=$REPO）──"
  log "  docker      ✔ $(docker version --format '{{.Server.Version}}') root=$(docker info --format '{{.DockerRootDir}}')"

  if chosen=$(resolve_image); then
    log "  image       ✔ $chosen"
  else
    log "  image       ✘ 无可用底座（跑 image 看候选）"; fail=1
  fi

  if bun=$(resolve_bun); then
    log "  bun-host    ✔ $bun ($("$bun" -v 2>/dev/null))（仅构建基础镜像时拷入）"
  else
    log "  bun-host    ✘ 未找到（OC_SANDBOX_BUN=/path/to/bun 指定）"; fail=1
  fi
  if [ -n "${chosen:-}" ] && image_local "$BASE_TAG"; then
    out=$(docker run --rm --entrypoint bun "$BASE_TAG" -v 2>&1) \
      && log "  bun-in-img  ✔ $out" || { log "  bun-in-img  ✘ $out"; fail=1; }
  elif [ -n "${chosen:-}" ]; then
    log "  bun-in-img  · 基础镜像未构建（up 时会自动 image build）"
  fi

  [ -f "$REPO/package.json" ] && [ -d "$REPO/packages/core" ] \
    && log "  repo        ✔ $REPO" || { log "  repo        ✘ 不像 opencode 仓库：$REPO"; fail=1; }
  [ -d "$REPO/node_modules" ] \
    && log "  deps        ✔ node_modules 已挂载（容器内不重装）" \
    || { log "  deps        ✘ 缺 node_modules（先在宿主 bun install）"; fail=1; }

  if [ -f "$LOCAL_BIN" ]; then
    log "  binary      ✔ $(basename "$(dirname "$(dirname "$LOCAL_BIN")")") sha256=$(sha256sum "$LOCAL_BIN" | cut -c1-12)"
  else
    log "  binary      · 未构建（e2e 前需先 build）"
  fi

  [ "$fail" = 0 ] && log "结论：READY" || log "结论：NOT-READY"
  return "$fail"
}

cmd_up() {
  local project="$PROJECT_SRC"
  while [ $# -gt 0 ]; do
    case "$1" in
      --project|--consumer) project=${2:?}; shift 2 ;;
      *) die "未知参数 $1" ;;
    esac
  done
  need_docker
  image_local "$BASE_TAG" || cmd_image_build "" >/dev/null
  local chosen
  chosen=$(resolve_image) || die "无可用镜像（先 image 看候选）"

  mkdir -p "$STATE"/{home,work,snapshots,backups,assets,state,tmp}
  chmod 1777 "$STATE/tmp"
  cp -a "$ASSETS/." "$STATE/assets/"

  # 1) ~/.ai 副本：复制到临时目录后挂载进沙箱，沙箱里随便改都不碰宿主；
  #    同步回宿主走 ai push（三向合并 + 备份）。只初始化一次，后续 up 保留沙箱改动。
  if [ ! -d "$SNAPSHOT_AI" ]; then
    mkdir -p "$SNAPSHOT_AI"
    rsync -a "$HOME/.ai/" "$SNAPSHOT_AI/" || die "复制 ~/.ai 快照失败"
    node "$AI_SYNC" manifest "$SNAPSHOT_AI" "$AI_BASE" >/dev/null || die "生成 ~/.ai 基线清单失败"
    log "snapshot    ~/.ai → $SNAPSHOT_AI（$(du -sh "$SNAPSHOT_AI" | cut -f1)）"
  fi

  # 2) 项目副本（默认 demo 项目）：排除大体积生成物/模型数据，只保留开发验证必需内容。
  [ -d "$project" ] || die "项目不存在：$project"
  project=$(cd "$project" && pwd -P)
  local pname
  pname=$(basename "$project")
  local snap_project="$STATE/snapshots/$pname"
  if [ ! -d "$snap_project" ]; then
    mkdir -p "$snap_project"
    rsync -a \
      --exclude '/.git' --exclude '/data' --exclude '/.run' --exclude '/.venv' \
      --exclude '/backend/.venv' --exclude '/web/node_modules' --exclude '/web/dist' \
      --exclude '/node_modules' --exclude '*.7z' --exclude '/.playwright-mcp' \
      "$project/" "$snap_project/" || die "复制项目快照失败：$project"
    log "snapshot    $project → $snap_project（$(du -sh "$snap_project" | cut -f1)）"
  fi

  if container_exists; then
    label_ok || die "同名容器 $CONTAINER 不是本工具创建的（缺 label ai.sandbox=opencode-dev）"
    local oldmount
    oldmount=$(manifest_val PROJECT_MOUNT)
    if [ -n "$oldmount" ] && [ "$oldmount" != "/projects/$pname" ]; then
      die "现有容器挂的是 $oldmount，与本次 --project 不一致；先 sandbox.sh down 再 up"
    fi
    if ! docker inspect -f '{{range .Mounts}}{{.Destination}} {{end}}' "$CONTAINER" 2>/dev/null | grep -q '/home/sandbox/.ai'; then
      die "现有容器的挂载是旧布局（没有 ~/.ai / 项目快照挂载）；先 sandbox.sh down 再 up"
    fi
    container_running && log "container   ✔ 已在运行：$CONTAINER" || {
      docker start "$CONTAINER" >/dev/null && log "container   ✔ 已启动：$CONTAINER"
    }
    log "提示：镜像/挂载变了要 down && up 才生效"
  else
    local args=(
      --name "$CONTAINER" --label ai.sandbox=opencode-dev --init
      --user "$(id -u):$(id -g)"
      -e HOME=/home/sandbox
      -e BUN_INSTALL=/home/sandbox/.bun
      -e PROJECT_DIR="/projects/$pname"
      -e XDG_CONFIG_HOME=/home/sandbox/.config
      -e XDG_DATA_HOME=/home/sandbox/.local/share
      -e XDG_STATE_HOME=/home/sandbox/.local/state
      -e XDG_CACHE_HOME=/home/sandbox/.cache
      -e DO_NOT_TRACK=1
      -v "$REPO:/src"
      -v "$STATE/home:/home/sandbox"
      -v "$SNAPSHOT_AI:/home/sandbox/.ai"
      -v "$snap_project:/projects/$pname"
      -v "$STATE/work:/work"
      -v "$STATE/tmp:/tmp"
      -v "$STATE/assets:/opt/sandbox:ro"
    )
    docker run -d "${args[@]}" --entrypoint sleep "$chosen" infinity >/dev/null || die "容器创建失败"
    log "container   ✔ 已创建：$CONTAINER ($chosen)"
  fi

  # 把沙箱内挂载点归属修成宿主 UID（早期现场或快照可能由其它 UID 建）。
  if ! docker exec -u 0 "$CONTAINER" chown -R "$(id -u):$(id -g)" /home/sandbox /work /tmp "/projects/$pname" >/dev/null 2>&1; then
    log "warn        归属修复失败（/home/sandbox 或 /work 只读？）"
  fi

  cat > "$STATE/state/sandbox.env" <<EOF
REPO=$REPO
IMAGE=$chosen
IMAGE_ID=$(docker image inspect -f '{{.Id}}' "$chosen")
CONTAINER=$CONTAINER
BUN_VERSION=$(docker run --rm --entrypoint bun "$chosen" -v 2>/dev/null || echo unknown)
HEAD=$(cd "$REPO" && git rev-parse HEAD 2>/dev/null || echo none)
CREATED_AT=$(date -Is)
SNAPSHOT_AI=$SNAPSHOT_AI
PROJECT_SOURCE=$project
PROJECT_MOUNT=/projects/$pname
PROJECT_SNAPSHOT=$snap_project
EOF
  log "manifest    → $STATE/state/sandbox.env"
  cmd_status
}

cmd_down() {
  need_docker
  container_exists || { log "container   不存在"; return 0; }
  label_ok || die "同名容器不是本工具创建的，拒绝删除"
  docker stop "$CONTAINER" >/dev/null 2>&1 || true
  docker rm "$CONTAINER" >/dev/null 2>&1 || die "删除容器失败"
  log "container   已停止并删除（状态目录保留：$STATE）"
}

cmd_status() {
  need_docker
  local fail=0
  log "── 沙箱状态 ──"
  log "state       $STATE ($(du -sh "$STATE" 2>/dev/null | cut -f1 || echo 不存在))"
  if container_exists; then
    log "container   $CONTAINER running=$(docker inspect -f '{{.State.Running}}' "$CONTAINER")"
    log "image       $(docker inspect -f '{{.Config.Image}}' "$CONTAINER")"
    log "mounts      $(docker inspect -f '{{range .Mounts}}{{.Source}}→{{.Destination}} {{end}}' "$CONTAINER")"
  else
    log "container   $CONTAINER 不存在"; fail=1
  fi
  if [ -f "$STATE/state/sandbox.env" ]; then
    # shellcheck disable=SC1091
    . "$STATE/state/sandbox.env"
    log "pinned      image=${IMAGE_ID:0:19} bun=$BUN_VERSION"
    if [ -f "$LOCAL_BIN" ] && [ "$(sha256sum "$LOCAL_BIN" | cut -c1-12)" != "none" ]; then
      log "binary      $(sha256sum "$LOCAL_BIN" | cut -c1-12) ($(stat -c %y "$LOCAL_BIN" | cut -d. -f1))"
    fi
    local head
    head=$(cd "$REPO" && git rev-parse HEAD 2>/dev/null || echo none)
    [ "$head" = "${HEAD:-none}" ] || log "            ⚠ 仓库 HEAD 已变（${HEAD:0:10} → ${head:0:10}），不影响运行，只影响复现记录"
  fi
  if [ -d "$SNAPSHOT_AI" ] && [ -f "$AI_BASE" ]; then
    local aiout
    if aiout=$(node "$AI_SYNC" status --base "$AI_BASE" --snapshot "$SNAPSHOT_AI" --host "$HOME/.ai" 2>&1); then
      log "ai-snapshot clean（沙箱 ~/.ai 无待同步改动）"
    else
      log "ai-snapshot $(printf '%s' "$aiout" | head -1)（同步：sandbox.sh ai push --yes）"
    fi
  else
    log "ai-snapshot · 尚未建立（up 时复制 ~/.ai）"
  fi
  if [ -f "$ARTIFACT_ENV" ]; then
    local atgz aver aptgz
    atgz=$(env_val "$ARTIFACT_ENV" TARBALL_NAME)
    aptgz=$(env_val "$ARTIFACT_ENV" PLATFORM_NAME)
    aver=$(env_val "$ARTIFACT_ENV" VERSION)
    if [ -f "$ARTIFACT_DIR/npm/$atgz" ] && [ -f "$ARTIFACT_DIR/npm/$aptgz" ]; then
      log "artifact    ✔ @opencode/cli@$aver 主包+平台包（$(printf '%s' "$atgz") / $(printf '%s' "$aptgz")）"
    else
      log "artifact    · 记录 $atgz/$aptgz 已不存在（重新 sandbox.sh pack）"
    fi
  else
    log "artifact    · 尚未打 npm 成品包（build → pack）"
  fi
  if [ -f "$LOCAL_UPDATE_DIR/manifest.json" ]; then
    local staged_ver
    staged_ver=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version||"")}catch{}' "$LOCAL_UPDATE_DIR/manifest.json" 2>/dev/null || true)
    [ -n "$staged_ver" ] && log "staged      ✔ $LOCAL_UPDATE_DIR（@opencode/cli@$staged_ver，可在会话内 /update）"
  else
    log "staged      · 尚无本地更新暂存（sandbox.sh stage 生成后可在会话内 /update）"
  fi
  if [ -f "$VALIDATED_ENV" ]; then
    local vsha vat vtsh vver
    vsha=$(env_val "$VALIDATED_ENV" BINARY_SHA256)
    vat=$(env_val "$VALIDATED_ENV" VALIDATED_AT)
    vtsh=$(env_val "$VALIDATED_ENV" TARBALL_SHA256)
    vver=$(env_val "$VALIDATED_ENV" VERSION)
    if [ -f "$LOCAL_BIN" ] && [ "$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)" = "$vsha" ]; then
      log "validated   ✔ v$vver tarball=${vtsh:0:12} @ $vat（可 deploy 到宿主 npm prefix）"
    else
      log "validated   · 记录 ${vsha:0:12} @ $vat 与当前产物不一致（需重新 pack → e2e）"
    fi
  fi
  if container_exists; then
    log "images      base=$BASE_TAG $(docker image inspect -f '{{.Size}}' "$BASE_TAG" 2>/dev/null | awk '{printf "%.1fG", $1/1e9}' || echo n/a)"
    log "dockerd     $(docker system df --format '{{.Type}}: {{.Size}} (reclaimable {{.Reclaimable}})' 2>/dev/null | tr '\n' ' ')"
  fi
  return "$fail"
}

cmd_shell() {
  ensure_sandbox
  docker exec -it -w /src "$CONTAINER" bash
}

cmd_run() {
  [ $# -gt 0 ] || die "用法：run <cmd...>"
  ensure_sandbox
  exec_in /src "$*"
}

cmd_test() {
  ensure_sandbox
  # 根 bunfig.toml 把 test root 指向不存在的目录：必须在包目录里跑。
  local pkg=core path=""
  if [ $# -gt 0 ] && [ -d "$REPO/packages/$1" ]; then
    pkg=$1
    shift
  fi
  path="$*"
  exec_in "/src/packages/$pkg" "bun test $path"
}

cmd_typecheck() {
  ensure_sandbox
  exec_in /src "bun turbo typecheck --concurrency=3"
}

cmd_build() {
  ensure_sandbox
  # 本地交付构建与官方同通道（latest），只以 +local.<时间戳> 标记本地包；--skip-install 防止重拉跨平台包。
  # OPENCODE_SOURCE_PATH 记录宿主源码仓库路径（编进本地包，供官方更新自动化从该目录触发）。
  exec_in /src/packages/cli \
    "OPENCODE_SOURCE_PATH=$(printf '%q' "$REPO") OPENCODE_LOCAL_BUILD=1 bun run script/build.ts --single --skip-web-ui --skip-ripgrep --skip-install --outdir=dist-local"
}

cmd_pack() {
  ensure_sandbox
  [ -x "$LOCAL_BIN" ] || die "缺构建产物：$LOCAL_BIN（先在沙箱 build）"
  cp -a "$ASSETS/." "$STATE/assets/"
  local ver
  ver=$(node -e 'console.log(require(process.argv[1]).version)' "$REPO/packages/cli/dist-local/cli-linux-x64/package.json") \
    || die "读不到构建产物版本号"
  local out
  out=$(docker exec -i "$CONTAINER" bash -lc "bash /opt/sandbox/pack-npm.sh $(printf '%q' "$ver")" 2>&1) \
    || { printf '%s\n' "$out" >&2; die "官方 npm 打包脚本失败（packages/cli/script/pack.ts）"; }
  local main platform
  main=$(printf '%s\n' "$out" | sed -n '1p')
  platform=$(printf '%s\n' "$out" | sed -n '2p')
  # pack-npm.sh 在容器内输出 /work/...（= 宿主 $STATE/work/...），转成宿主路径存档。
  main="$STATE/work/${main#/work/}"
  platform="$STATE/work/${platform#/work/}"
  [ -f "$main" ] || die "未找到主包：$main"
  [ -f "$platform" ] || die "未找到平台包：$platform"
  [ -f "$main" ] || die "未找到成品包：$main"
  local tsha psha bsha
  tsha=$(sha256sum "$main" | cut -d' ' -f1)
  psha=$(sha256sum "$platform" | cut -d' ' -f1)
  bsha=$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)
  cat > "$ARTIFACT_ENV" <<EOF
TARBALL=$main
TARBALL_NAME=$(basename "$main")
PLATFORM_TARBALL=$platform
PLATFORM_NAME=$(basename "$platform")
VERSION=$ver
TARBALL_SHA256=$tsha
PLATFORM_SHA256=$psha
BINARY_SHA256=$bsha
PACKED_AT=$(date -Is)
EOF
  log "pack        ✔ @opencode/cli@$ver 主包 $(basename "$main")（$(du -h "$main" | cut -f1) sha256=${tsha:0:12}）"
  log "            ✔ @opencode/cli-linux-x64@$ver 平台包 $(basename "$platform")（$(du -h "$platform" | cut -f1) sha256=${psha:0:12}）"
  log "            含 postinstall.mjs + 平台二进制（官方 script/pack.ts 产出）"
}

cmd_e2e() {
  local scenario="" project=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --scenario) scenario=${2:?}; shift 2 ;;
      --project|--consumer) project=${2:?}; shift 2 ;;
      *) die "未知参数 $1" ;;
    esac
  done
  scenario=${scenario:-workloop}
  local runner inner_scenario
  case "$scenario" in
    workloop|native|native-workloop)
      runner="/opt/sandbox/e2e-workloop.sh"
      inner_scenario=workloop
      ;;
    legacy-workloop)
      runner="/opt/sandbox/e2e-legacy-workloop.sh"
      inner_scenario=workloop
      ;;
    *) die "未知 scenario：$scenario（支持 workloop/native/native-workloop/legacy-workloop）" ;;
  esac
  ensure_sandbox
  [ -x "$LOCAL_BIN" ] || die "缺构建产物：$LOCAL_BIN（先 sandbox.sh build）"
  if ! artifact_current; then
    log "artifact    · 成品包缺失或与当前构建不一致，自动重新 pack"
    cmd_pack || die "自动 pack 失败（先 sandbox.sh pack 排查）"
  fi
  [ -d "$STATE/work" ] || die "沙箱 work 目录缺失（重跑 up）"
  cp -a "$ASSETS/." "$STATE/assets/"
  if [ "$scenario" = "legacy-workloop" ]; then
    project=${project:-$(manifest_val PROJECT_MOUNT)}
    [ -n "$project" ] || die "没有项目挂载（先 up）"
    docker exec "$CONTAINER" test -d "$project" \
      || die "容器里没有项目挂载：$project（先 sandbox.sh up）"
  else
    project=${project:-native-isolated}
  fi

  # shellcheck disable=SC1090
  . "$ARTIFACT_ENV"
  [ -f "${TARBALL:-}" ] || die "主包不存在：${TARBALL:-?}（重新 sandbox.sh pack）"
  [ -f "${PLATFORM_TARBALL:-}" ] || die "平台包不存在：${PLATFORM_TARBALL:-?}（重新 sandbox.sh pack）"
  local bsha tsha psha
  bsha=$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)
  tsha=$(sha256sum "$TARBALL" | cut -d' ' -f1)
  psha=$(sha256sum "$PLATFORM_TARBALL" | cut -d' ' -f1)
  [ "$BINARY_SHA256" = "$bsha" ] || die "成品包不是当前构建产物打的（先 sandbox.sh pack）"
  [ "$TARBALL_SHA256" = "$tsha" ] || die "主包已被改动或过期（先 sandbox.sh pack）"
  [ "$PLATFORM_SHA256" = "$psha" ] || die "平台包已被改动或过期（先 sandbox.sh pack）"
  local inner_main="/work/artifacts/npm/$TARBALL_NAME"
  local inner_platform="/work/artifacts/npm/$PLATFORM_NAME"
  docker exec "$CONTAINER" test -f "$inner_main" || die "容器里没有主包：$inner_main"
  docker exec "$CONTAINER" test -f "$inner_platform" || die "容器里没有平台包：$inner_platform"

  docker exec -i -w /src "$CONTAINER" bash "$runner" \
    "$inner_scenario" "$project" "$inner_main" "$inner_platform" "$bsha" \
    || die "e2e 失败（scenario=$scenario project=$project）；日志：sandbox.sh logs"
  printf 'BINARY_SHA256=%s\nTARBALL_SHA256=%s\nPLATFORM_SHA256=%s\nTARBALL_NAME=%s\nPLATFORM_NAME=%s\nVERSION=%s\nVALIDATED_AT=%s\nSCENARIO=%s\nPROJECT=%s\n' \
    "$bsha" "$tsha" "$psha" "$TARBALL_NAME" "$PLATFORM_NAME" "$VERSION" "$(date -Is)" "$scenario" "$project" > "$VALIDATED_ENV"
  log "validated   ✔ @opencode/cli@$VERSION 主包+平台包含 postinstall，e2e $scenario 通过（sha256=${tsha:0:12}）"
}

cmd_logs() {
  ensure_sandbox
  docker exec -i "$CONTAINER" bash -lc 'f=$(ls -t /work/e2e/*/service.log 2>/dev/null | head -1); [ -n "$f" ] && tail -n 80 "$f" || echo "（还没有服务日志）"'
}

# 运行中进程是否正用着某个二进制（部署前必须确认，避免覆盖）。
running_uses() {
  local target pid exe
  target=$(readlink -f "$1" 2>/dev/null || printf '%s' "$1")
  for pid in $(pgrep -f opencode 2>/dev/null || true); do
    exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
    [ "$exe" = "$target" ] && return 0
  done
  return 1
}

db_stamp() {
  local db="$HOME/.local/share/opencode/opencode.db"
  if [ -e "$db" ]; then stat -c '%s %Y' "$db"; else echo absent; fi
}

# 部署目标（当前 prefix 或现存 npm 包）是否正被运行中进程使用。
deploy_target_in_use() {
  local prefix=$1
  running_uses "$prefix/bin/opencode" && return 0
  running_uses "$prefix/bin/opencode2" && return 0
  running_uses "$prefix/lib/node_modules/@opencode/cli/bin/opencode.exe" && return 0
  return 1
}

prefix_from_opencode_path() {
  local real=$1
  case "$real" in
    */lib/node_modules/@opencode/cli/*) printf '%s' "${real%%/lib/node_modules/@opencode/cli/*}" ;;
    */bin/opencode|*/bin/opencode.exe) printf '%s' "${real%/bin/*}" ;;
    *) return 1 ;;
  esac
}

resolve_deploy_prefix() {
  if [ -n "${OC_SANDBOX_DEPLOY_PREFIX:-}" ]; then printf '%s' "${OC_SANDBOX_DEPLOY_PREFIX%/}"; return 0; fi
  local c real prefix="" svc pid exe cand
  # 1) PATH 里实际生效的 opencode（已自动补齐常用路径）
  if c=$(command -v opencode 2>/dev/null) && [ -n "$c" ]; then
    real=$(readlink -f "$c")
    prefix=$(prefix_from_opencode_path "$real") || prefix=""
    [ -n "$prefix" ] && { printf '%s' "$prefix"; return 0; }
  fi
  # 2) 当前注册的 opencode 服务进程二进制（/proc/<pid>/exe）
  svc="$HOME/.local/state/opencode/service.json"
  if [ -f "$svc" ]; then
    pid=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pid||"")}catch{}' "$svc" 2>/dev/null || true)
    if [ -n "$pid" ] && [ -r "/proc/$pid/exe" ]; then
      exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
      exe=${exe% (deleted)}
      if [ -n "$exe" ]; then
        prefix=$(prefix_from_opencode_path "$exe") || prefix=""
        [ -n "$prefix" ] && { printf '%s' "$prefix"; return 0; }
      fi
    fi
  fi
  # 3) 常见安装位置兜底（npm 全局布局或官方 <prefix>/bin/opencode 单文件）
  for cand in \
    "$HOME/.opencode/bin/opencode" \
    "$HOME/.opencode/lib/node_modules/@opencode/cli/bin/opencode.exe" \
    "/data/nodejs/bin/opencode" \
    "/data/nodejs/lib/node_modules/@opencode/cli/bin/opencode.exe" \
    "/usr/local/bin/opencode" \
    "/opt/homebrew/bin/opencode" \
    "/usr/bin/opencode" \
    "$HOME/.local/bin/opencode"; do
    [ -e "$cand" ] || [ -L "$cand" ] || continue
    real=$(readlink -f "$cand")
    prefix=$(prefix_from_opencode_path "$real") || prefix=""
    [ -n "$prefix" ] && { printf '%s' "$prefix"; return 0; }
  done
  die "自动检测不到可部署的 opencode（PATH 与常见安装位置均未发现；可用 OC_SANDBOX_DEPLOY_PREFIX 指定）"
}

# 每个部署 prefix 独立记录 last-install（避免多 prefix 时 rollback 拿错备份）。
last_install_file() {
  local key
  key=$(printf '%s' "$1" | sha256sum | cut -c1-16)
  printf '%s/state/last-install-%s.env' "$STATE" "$key"
}

# 隔离 HOME/XDG 运行 --version，输出实际结果；期望版本不符或失败返回非 0。
check_bin_version() { # <bin> <expected-version>
  local bin=$1 expected=$2 out tmp
  [ -x "$bin" ] || { printf '缺少可执行文件：%s' "$bin"; return 1; }
  tmp=$(mktemp -d)
  out=$(env -i HOME="$tmp" XDG_CONFIG_HOME="$tmp/c" XDG_DATA_HOME="$tmp/d" \
    XDG_STATE_HOME="$tmp/s" XDG_CACHE_HOME="$tmp/x" PATH=/usr/bin:/bin \
    "$bin" --version 2>&1) || { rm -rf "$tmp"; printf '%s' "$out"; return 1; }
  rm -rf "$tmp"
  printf '%s' "$out"
  [ "$out" = "opencode v$expected" ]
}

# 在宿主同文件系统的暂存 prefix 里完成 npm 安装与校验；不碰真实安装目录。
stage_npm_install() { # <stage-prefix> <platform-tarball> <main-tarball> <expect-bin-sha> <expect-version>
  local stage=$1 platform=$2 main=$3 expect_sha=$4 expect_ver=$5 log="$STATE/state/deploy-stage.log"
  mkdir -p "$STATE/state" "$STATE/check/npm-cache"
  NPM_CONFIG_CACHE="$STATE/check/npm-cache" NPM_CONFIG_UPDATE_NOTIFIER=false \
    npm install -g --prefix "$stage" --offline --no-audit --no-fund --loglevel=error \
    "$platform" "$main" >"$log" 2>&1 || { tail -20 "$log" >&2; return 1; }
  local pkg="$stage/lib/node_modules/@opencode/cli"
  local plat="$stage/lib/node_modules/@opencode/cli-linux-x64"
  [ -f "$pkg/package.json" ] || { printf '暂存安装缺 %s/package.json' "$pkg" >&2; return 1; }
  [ -f "$pkg/bin/opencode.exe" ] || { printf '暂存安装缺 %s/bin/opencode.exe' "$pkg" >&2; return 1; }
  [ -f "$plat/package.json" ] || { printf '暂存安装缺 %s/package.json' "$plat" >&2; return 1; }
  local got_ver plat_ver got_sha out
  got_ver=$(node -e 'console.log(require(process.argv[1]).version)' "$pkg/package.json") || return 1
  [ "$got_ver" = "$expect_ver" ] || { printf '暂存安装版本=%s，期望 %s' "$got_ver" "$expect_ver" >&2; return 1; }
  plat_ver=$(node -e 'console.log(require(process.argv[1]).version)' "$plat/package.json") || return 1
  [ "$plat_ver" = "$expect_ver" ] || { printf '暂存平台包版本=%s，期望 %s' "$plat_ver" "$expect_ver" >&2; return 1; }
  got_sha=$(sha256sum "$pkg/bin/opencode.exe" | cut -d' ' -f1)
  [ "$got_sha" = "$expect_sha" ] || { printf '暂存安装二进制 sha 不符（%s）' "$got_sha" >&2; return 1; }
  out=$(check_bin_version "$stage/bin/opencode" "$expect_ver") \
    || { printf '暂存安装无法运行：%s' "$out" >&2; return 1; }
  return 0
}

# 同文件系统内重命名切换：旧包目录 → 备份目录，暂存包 → 正式目录，最后原子替换 bin 链接。
apply_prefix_swap() { # <stage-prefix> <prefix> <backup-dir>
  local stage=$1 prefix=$2 backup=$3
  local sp="$stage/lib/node_modules/@opencode"
  local tp="$prefix/lib/node_modules/@opencode"
  local name
  mkdir -p "$tp" "$backup/bin" "$prefix/bin"
  for name in opencode opencode2; do
    if [ -e "$prefix/bin/$name" ] || [ -L "$prefix/bin/$name" ]; then
      cp -a "$prefix/bin/$name" "$backup/bin/$name" || return 1
    fi
  done
  for name in cli cli-linux-x64; do
    if [ -e "$tp/$name" ] || [ -L "$tp/$name" ]; then
      mv "$tp/$name" "$backup/$name" || return 1
    fi
  done
  for name in cli cli-linux-x64; do
    [ -d "$sp/$name" ] || return 1
    mv "$sp/$name" "$tp/$name" || return 1
  done
  for name in opencode opencode2; do
    ln -s "../lib/node_modules/@opencode/cli/bin/opencode.exe" "$prefix/bin/.$name.next.$$" || return 1
    mv -Tf "$prefix/bin/.$name.next.$$" "$prefix/bin/$name" \
      || { rm -f "$prefix/bin/.$name.next.$$"; return 1; }
  done
  return 0
}

# 恢复备份目录里的包目录与 bin 链接；当前（失败的）新包移到 .failed-* 便于排查。
restore_prefix_backup() { # <prefix> <backup-dir>
  local prefix=$1 backup=$2
  local tp="$prefix/lib/node_modules/@opencode"
  local failed="$tp/.failed-$(date +%Y%m%d-%H%M%S)-$$"
  local name restored=0
  mkdir -p "$tp" "$prefix/bin"
  for name in cli cli-linux-x64; do
    if [ -e "$tp/$name" ] || [ -L "$tp/$name" ]; then
      mkdir -p "$failed"
      mv "$tp/$name" "$failed/$name" || return 1
    fi
    if [ -e "$backup/$name" ] || [ -L "$backup/$name" ]; then
      mv "$backup/$name" "$tp/$name" || return 1
      restored=1
    fi
  done
  for name in opencode opencode2; do
    if [ -e "$backup/bin/$name" ] || [ -L "$backup/bin/$name" ]; then
      cp -a "$backup/bin/$name" "$prefix/bin/.$name.prev.$$" || return 1
      mv -Tf "$prefix/bin/.$name.prev.$$" "$prefix/bin/$name" || return 1
    elif [ "$restored" = 1 ]; then
      rm -f "$prefix/bin/$name"
    fi
  done
  return 0
}

ai_pending() {
  [ -d "$SNAPSHOT_AI" ] && [ -f "$AI_BASE" ] || return 1
  node "$AI_SYNC" status --base "$AI_BASE" --snapshot "$SNAPSHOT_AI" --host "$HOME/.ai" >/dev/null 2>&1
}

# 用宿主 npm 在临时 prefix 上安装成品包并跑 --version：验证 npm 可用、包可装、可运行。
host_npm_check() {
  local main=$1 platform=$2 expect_sha=$3 check="$STATE/check/npm-prefix" ver got
  rm -rf "$check"
  mkdir -p "$check"
  command -v npm >/dev/null 2>&1 || die "宿主 PATH 缺 npm（node 通过 nvm 安装时先 nvm use/default）"
  NPM_CONFIG_CACHE="$STATE/check/npm-cache" NPM_CONFIG_UPDATE_NOTIFIER=false \
    npm install -g --prefix "$check" --offline --no-audit --no-fund --force --loglevel=error \
    "$platform" "$main" >/dev/null 2>&1 \
    || die "宿主 npm 安装成品包失败（含 postinstall）：$main"
  [ -x "$check/bin/opencode" ] || die "宿主 npm 安装后缺 $check/bin/opencode"
  got=$(sha256sum "$check/lib/node_modules/@opencode/cli/bin/opencode.exe" | cut -d' ' -f1)
  [ "$got" = "$expect_sha" ] || die "宿主 npm 安装后二进制 sha 不符（$got）"
  ver=$("$check/bin/opencode" --version 2>&1) || die "宿主 npm 安装的成品无法运行：$ver"
  printf '%s' "$ver"
}

cmd_deploy() {
  local mode=install yes=0 allow_running=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) mode=check; shift ;;
      --rollback) mode=rollback; shift ;;
      --allow-running) allow_running=1; shift ;;
      --yes) yes=1; shift ;;
      *) die "未知参数 $1" ;;
    esac
  done
  local prefix
  prefix=$(resolve_deploy_prefix) || exit $?
  local pkg_dir="$prefix/lib/node_modules/@opencode/cli"
  local target_bin="$pkg_dir/bin/opencode.exe"

  if [ "$mode" = rollback ]; then
    [ "$yes" = 1 ] || die "rollback 会恢复宿主 opencode 安装，需 --yes"
    local record
    record=$(last_install_file "$prefix")
    if [ ! -f "$record" ] && [ -f "$STATE/state/last-install.env" ] \
      && [ "$(env_val "$STATE/state/last-install.env" PREFIX)" = "$prefix" ]; then
      record="$STATE/state/last-install.env"
    fi
    if [ ! -f "$record" ]; then
      # STATE 在 /tmp 易重启丢失；退回到 prefix 内最近的备份目录里持久化的 install.env。
      record=$(ls -1dt "$prefix/lib/node_modules/@opencode"/.deploy-backup-*/install.env 2>/dev/null | head -1 || true)
    fi
    [ -f "$record" ] || die "没有可回滚的安装记录（$record）"
    local bdir oldver
    bdir=$(env_val "$record" BACKUP_DIR)
    oldver=$(env_val "$record" OLD_VERSION)
    [ -n "$bdir" ] || die "$record 缺 BACKUP_DIR"
    deploy_target_in_use "$prefix" && die "拒绝：$prefix 的 opencode 正被运行中的进程使用（先停服务）"
    running_uses "$bdir/cli/bin/opencode.exe" && die "拒绝：$bdir 里的旧版本正被运行中的进程使用（先停服务）"
    if [ -d "$bdir/cli" ] || [ -d "$bdir/cli-linux-x64" ] || [ -d "$bdir/bin" ]; then
      restore_prefix_backup "$prefix" "$bdir" || die "回滚失败（备份：$bdir）"
      local got
      got=$("$prefix/bin/opencode" --version 2>&1 || true)
      log "rollback    ✔ $prefix ← $bdir（版本 ${oldver:-?}；实测 $got）"
      log "被替换版本已移到 $prefix/lib/node_modules/@opencode/.failed-*"
      return 0
    fi
    # 兼容旧格式备份（<backup>/@opencode/cli）
    [ -d "$bdir/@opencode/cli" ] || die "备份不存在：$bdir/cli 或 $bdir/@opencode/cli"
    local ts now_backup had_top top_platform
    ts=$(date +%Y%m%d-%H%M%S)
    now_backup="$STATE/backups/replaced-$ts/@opencode"
    mkdir -p "$now_backup"
    top_platform="$prefix/lib/node_modules/@opencode/cli-linux-x64"
    had_top=$(env_val "$record" HAD_TOP_PLATFORM)
    [ -d "$pkg_dir" ] && mv "$pkg_dir" "$now_backup/cli"
    [ -d "$top_platform" ] && mv "$top_platform" "$now_backup/cli-linux-x64"
    mkdir -p "$prefix/lib/node_modules/@opencode"
    cp -a "$bdir/@opencode/cli" "$pkg_dir" || die "恢复备份失败"
    if [ "$had_top" = "1" ] && [ -d "$bdir/@opencode/cli-linux-x64" ]; then
      cp -a "$bdir/@opencode/cli-linux-x64" "$top_platform" || die "恢复顶层平台包失败"
    fi
    local got
    got=$("$prefix/bin/opencode" --version 2>&1 || true)
    log "rollback    ✔ $pkg_dir ← $bdir/@opencode/cli（版本 ${oldver:-?}；实测 $got）"
    log "被替换版本已移到 $now_backup"
    return 0
  fi

  [ -x "$LOCAL_BIN" ] || die "缺构建产物：$LOCAL_BIN（先在沙箱 build）"
  [ -f "$ARTIFACT_ENV" ] || die "缺 npm 成品包记录（先在沙箱 pack）"
  [ -f "$VALIDATED_ENV" ] || die "缺 e2e 验证凭证（先 sandbox.sh e2e --scenario workloop）"
  # shellcheck disable=SC1090
  . "$ARTIFACT_ENV"
  local bsha tsha psha
  bsha=$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)
  [ "$BINARY_SHA256" = "$bsha" ] || die "成品包不是当前构建产物打的（重新 pack → e2e）"
  [ -f "$TARBALL" ] || die "成品包不存在：$TARBALL"
  [ -f "$PLATFORM_TARBALL" ] || die "平台包不存在：$PLATFORM_TARBALL"
  tsha=$(sha256sum "$TARBALL" | cut -d' ' -f1)
  psha=$(sha256sum "$PLATFORM_TARBALL" | cut -d' ' -f1)
  [ "$TARBALL_SHA256" = "$tsha" ] || die "主包内容已被改动（sha256 不符）"
  [ "$PLATFORM_SHA256" = "$psha" ] || die "平台包内容已被改动（sha256 不符）"
  local v_sh v_ts v_bin v_ver v_psh
  v_sh=$(env_val "$VALIDATED_ENV" TARBALL_SHA256)
  v_psh=$(env_val "$VALIDATED_ENV" PLATFORM_SHA256)
  v_ts=$(env_val "$VALIDATED_ENV" TARBALL_NAME)
  v_bin=$(env_val "$VALIDATED_ENV" BINARY_SHA256)
  v_ver=$(env_val "$VALIDATED_ENV" VERSION)
  [ "$v_sh" = "$tsha" ] && [ "$v_psh" = "$psha" ] && [ "$v_ts" = "$TARBALL_NAME" ] && [ "$v_bin" = "$bsha" ] && [ "$v_ver" = "$VERSION" ] \
    || die "拒绝：成品包 v$VERSION sha256=${tsha:0:12} 未通过当前沙箱 e2e（先 build → pack → e2e）"

  # ~/.ai 先行同步：新功能若改了 ~/.ai，必须在部署前同步回宿主。
  if [ -d "$SNAPSHOT_AI" ] && [ -f "$AI_BASE" ] && ! ai_pending; then
    die "拒绝：沙箱里 ~/.ai 有未同步到宿主的改动（先 sandbox.sh ai diff，再 sandbox.sh ai push --yes）"
  fi

  # 宿主 npm 侧预演：临时 prefix 真装成品包并运行，不碰真实安装。
  local tmp_ver
  tmp_ver=$(host_npm_check "$TARBALL" "$PLATFORM_TARBALL" "$bsha") || exit $?
  log "npm-check   ✔ 宿主 npm 离线安装成品包（含 postinstall）→ $tmp_ver"

  # 真实运行库签名必须不变（--version 不碰数据）。
  local before after
  before=$(db_stamp)
  tmp_ver=$("$STATE/check/npm-prefix/bin/opencode" --version 2>&1) || die "临时安装产物运行失败"
  after=$(db_stamp)
  [ "$before" = "$after" ] || die "拒绝：运行成品改动了真实运行库（$before → $after）"

  [ -d "$prefix" ] || die "prefix 不存在：$prefix"
  command -v npm >/dev/null 2>&1 || die "宿主 PATH 缺 npm（node 通过 nvm 安装时先 nvm use/default）"
  if deploy_target_in_use "$prefix"; then
    if [ "$mode" = check ]; then
      log "target      ✘ $prefix 的 opencode 正被运行中的进程使用（安装前需停掉服务/会话后在外部终端执行）"
      return 1
    fi
    if [ "$allow_running" = 1 ]; then
      log "allow-run   ⚠ 目标正被运行中进程使用：只原子替换磁盘上的包目录与链接，运行中进程继续用旧镜像；重启后生效"
    else
      die "拒绝：$prefix 的 opencode 正被运行中的进程使用（停掉后执行；确需热替换用 --allow-running）"
    fi
  fi
  [ "$mode" = check ] && {
    log "target      ✔ $prefix（@opencode/cli，当前未被运行中进程占用）"
    log "check       ✔ 成品包 v$VERSION sha256=${tsha:0:12}；~/.ai 已同步；e2e 通过"
    return 0
  }

  # 不用 npm 直接改正在使用的 prefix（FUSE 上移动在用文件会留下 .fuse_hidden/空目录，曾把宿主安装搞坏）：
  # 先在同文件系统的暂存 prefix 完整安装并校验，再原子重命名切换包目录与 bin 链接；任何一步失败自动回滚。
  local ts oldver stage
  ts=$(date +%Y%m%d-%H%M%S)
  oldver=$("$prefix/bin/opencode" --version 2>&1 | tail -1 || true)
  stage=$(mktemp -d "$prefix/.opencode-deploy-XXXXXX") || die "无法在 $prefix 创建暂存目录（权限？）"
  if ! stage_npm_install "$stage" "$PLATFORM_TARBALL" "$TARBALL" "$bsha" "$VERSION"; then
    rm -rf "$stage"
    die "暂存安装失败（宿主安装未改动）"
  fi
  log "stage       ✔ 暂存 prefix 安装并校验通过：@opencode/cli@$VERSION，宿主安装尚未改动"

  local parent="$prefix/lib/node_modules/@opencode"
  local backup="$parent/.deploy-backup-$ts"
  if ! apply_prefix_swap "$stage" "$prefix" "$backup"; then
    restore_prefix_backup "$prefix" "$backup" >/dev/null 2>&1 || true
    rm -rf "$stage"
    die "安装切换失败，已自动回滚宿主安装（备份：$backup）"
  fi
  rm -rf "$stage"

  local installed_sha gotver
  installed_sha=$(sha256sum "$target_bin" | cut -d' ' -f1)
  if [ "$installed_sha" != "$bsha" ]; then
    restore_prefix_backup "$prefix" "$backup" >/dev/null 2>&1 || true
    die "安装后二进制 sha256=${installed_sha:0:12} 与构建产物不符，已自动回滚"
  fi
  if ! gotver=$(check_bin_version "$prefix/bin/opencode" "$VERSION"); then
    restore_prefix_backup "$prefix" "$backup" >/dev/null 2>&1 || true
    die "安装后隔离运行校验失败（${gotver:-无输出}），已自动回滚"
  fi
  local record
  record=$(last_install_file "$prefix")
  cat > "$record" <<EOF
PREFIX=$prefix
BACKUP_DIR=$backup
OLD_VERSION=$oldver
NEW_VERSION=$VERSION
TARBALL=$TARBALL
INSTALLED_AT=$(date -Is)
EOF
  cp -f "$record" "$backup/install.env" 2>/dev/null || true
  log "backup      → $backup（旧版本：${oldver:-?}）"
  log "install     ✔ 原子切换完成：$prefix/bin/opencode → @opencode/cli@$VERSION（$gotver）"
  log "生效        · 重启 opencode 服务/新进程生效（本脚本不重启当前服务）"
  log "回滚        script/sandbox/sandbox.sh deploy --rollback --yes"
}

cmd_stage() {
  local dir="$LOCAL_UPDATE_DIR"
  while [ $# -gt 0 ]; do
    case "$1" in
      --dir) dir=${2:?}; shift 2 ;;
      *) die "未知参数 $1" ;;
    esac
  done
  [ -x "$LOCAL_BIN" ] || die "缺构建产物：$LOCAL_BIN（先在沙箱 build）"
  [ -f "$ARTIFACT_ENV" ] || die "缺 npm 成品包记录（先在沙箱 pack）"
  [ -f "$VALIDATED_ENV" ] || die "缺 e2e 验证凭证（先 sandbox.sh e2e --scenario workloop）"
  # shellcheck disable=SC1090
  . "$ARTIFACT_ENV"
  local bsha tsha psha
  bsha=$(sha256sum "$LOCAL_BIN" | cut -d' ' -f1)
  [ "$BINARY_SHA256" = "$bsha" ] || die "成品包不是当前构建产物打的（重新 pack → e2e）"
  [ -f "$TARBALL" ] || die "主包不存在：$TARBALL"
  [ -f "$PLATFORM_TARBALL" ] || die "平台包不存在：$PLATFORM_TARBALL"
  tsha=$(sha256sum "$TARBALL" | cut -d' ' -f1)
  psha=$(sha256sum "$PLATFORM_TARBALL" | cut -d' ' -f1)
  [ "$TARBALL_SHA256" = "$tsha" ] || die "主包内容已被改动（sha256 不符）"
  [ "$PLATFORM_SHA256" = "$psha" ] || die "平台包内容已被改动（sha256 不符）"
  local v_sh v_psh v_ts v_bin v_ver
  v_sh=$(env_val "$VALIDATED_ENV" TARBALL_SHA256)
  v_psh=$(env_val "$VALIDATED_ENV" PLATFORM_SHA256)
  v_ts=$(env_val "$VALIDATED_ENV" TARBALL_NAME)
  v_bin=$(env_val "$VALIDATED_ENV" BINARY_SHA256)
  v_ver=$(env_val "$VALIDATED_ENV" VERSION)
  [ "$v_sh" = "$tsha" ] && [ "$v_psh" = "$psha" ] && [ "$v_ts" = "$TARBALL_NAME" ] && [ "$v_bin" = "$bsha" ] && [ "$v_ver" = "$VERSION" ] \
    || die "拒绝：成品包 v$VERSION 未通过当前沙箱 e2e（先 build → pack → e2e）"
  if [ -d "$SNAPSHOT_AI" ] && [ -f "$AI_BASE" ] && ! ai_pending; then
    die "拒绝：沙箱里 ~/.ai 有未同步到宿主的改动（先 sandbox.sh ai push --yes）"
  fi
  mkdir -p "$dir" || die "无法创建暂存目录：$dir"
  cp -f "$TARBALL" "$dir/$TARBALL_NAME" || die "复制主包失败"
  cp -f "$PLATFORM_TARBALL" "$dir/$PLATFORM_NAME" || die "复制平台包失败"
  local upstream
  upstream=$(node -e 'console.log(require(process.argv[1]).version)' "$REPO/packages/cli/package.json")
  node -e '
    const fs = require("node:fs")
    const path = require("node:path")
    const [dir, version, upstreamVersion, mainTarball, mainSha256, platformTarball, platformSha256, binarySha256] = process.argv.slice(1)
    const manifest = {
      name: "@opencode/cli",
      version,
      upstreamVersion,
      mainTarball,
      mainSha256,
      platformTarball,
      platformSha256,
      binarySha256,
      stagedAt: new Date().toISOString(),
    }
    const tmp = path.join(dir, "manifest.json.tmp")
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n")
    fs.renameSync(tmp, path.join(dir, "manifest.json"))
  ' "$dir" "$VERSION" "$upstream" "$TARBALL_NAME" "$tsha" "$PLATFORM_NAME" "$psha" "$bsha" \
    || die "写暂存 manifest 失败"
  log "stage       ✔ @opencode/cli@$VERSION → $dir"
  log "            manifest.json（主包/平台包 sha256、binary sha256）已就绪"
  log "下一步      · 在 opencode 会话里输入 /update → Update 安装本地新版本 → 重启"
}

cmd_ai() {
  local sub=${1:-status}
  shift || true
  [ -d "$SNAPSHOT_AI" ] && [ -f "$AI_BASE" ] || die "沙箱 ~/.ai 快照不存在（先 sandbox.sh up）"
  command -v node >/dev/null 2>&1 || die "宿主 PATH 缺 node（无法运行 ai-sync）"
  case "$sub" in
    status|diff)
      node "$AI_SYNC" "$sub" --base "$AI_BASE" --snapshot "$SNAPSHOT_AI" --host "$HOME/.ai"
      ;;
    push)
      local yes=""
      for a in "$@"; do [ "$a" = "--yes" ] && yes="--yes"; done
      node "$AI_SYNC" push --base "$AI_BASE" --snapshot "$SNAPSHOT_AI" --host "$HOME/.ai" --backup "$STATE/backups/ai" $yes
      ;;
    *) die "用法：ai status|diff|push [--yes]" ;;
  esac
}

cmd_refresh() {
  local what=${1:-all} yes=0
  shift || true
  for a in "$@"; do [ "$a" = "--yes" ] && yes=1; done
  [ "$yes" = 1 ] || die "refresh 会用宿主内容覆盖沙箱快照（旧快照先备份），需 --yes"
  case "$what" in all|ai) ;; *) die "refresh 参数：ai|project|all" ;; esac
  local ts
  ts=$(date +%Y%m%d-%H%M%S)
  if [ "$what" = all ] || [ "$what" = ai ]; then
    [ -d "$SNAPSHOT_AI" ] && cp -a "$SNAPSHOT_AI" "$STATE/backups/ai-snapshot-$ts"
    rm -rf "$SNAPSHOT_AI"
    mkdir -p "$SNAPSHOT_AI"
    rsync -a "$HOME/.ai/" "$SNAPSHOT_AI/" || die "刷新 ~/.ai 快照失败"
    node "$AI_SYNC" manifest "$SNAPSHOT_AI" "$AI_BASE" >/dev/null || die "刷新 ~/.ai 基线清单失败"
    log "refresh     ~/.ai 已从宿主重拍（旧快照 → $STATE/backups/ai-snapshot-$ts）"
  fi
  if [ "$what" = all ] || [ "$what" = project ]; then
    local src snap
    src=$(manifest_val PROJECT_SOURCE); snap=$(manifest_val PROJECT_SNAPSHOT)
    [ -n "$src" ] && [ -d "$src" ] || die "缺项目快照元数据（先 up）"
    [ -n "$snap" ] || die "缺项目快照路径（先 up）"
    [ -d "$snap" ] && cp -a "$snap" "$STATE/backups/project-snapshot-$ts"
    rm -rf "$snap"
    mkdir -p "$snap"
    rsync -a \
      --exclude '/.git' --exclude '/data' --exclude '/.run' --exclude '/.venv' \
      --exclude '/backend/.venv' --exclude '/web/node_modules' --exclude '/web/dist' \
      --exclude '/node_modules' --exclude '*.7z' --exclude '/.playwright-mcp' \
      "$src/" "$snap/" || die "刷新项目快照失败"
    log "refresh     项目快照已从 $src 重拍（旧快照 → $STATE/backups/project-snapshot-$ts）"
  fi
}

cmd_gc() {
  need_docker
  local yes=0
  [ "${1:-}" = "--yes" ] && yes=1
  log "── 镜像/构建缓存占用 ──"
  docker system df 2>/dev/null
  log "将执行（只清悬空层与构建缓存，不删其他项目的镜像）："
  log "  docker image prune -f"
  log "  docker builder prune -f"
  [ "$yes" = 1 ] || { log "未执行（需要 --yes）"; return 0; }
  docker image prune -f
  docker builder prune -f
}

cmd_clean() {
  local yes=0
  [ "${1:-}" = "--yes" ] && yes=1
  local size
  size=$(du -sh "$STATE" 2>/dev/null | cut -f1 || echo none)
  log "将删除："
  log "  - 容器 $CONTAINER（仅 label ai.sandbox=opencode-dev）"
  log "  - 目录 $STATE（$size，沙箱 HOME/工作区/资产）"
  log "可恢复性：目录可从本仓库与 bun 重建；宿主仓库与运行中的服务不受影响。"
  log "原样命令：docker stop $CONTAINER && docker rm $CONTAINER ; rm -rf $STATE"
  [ "$yes" = 1 ] || { log "未执行（需要 --yes）"; return 0; }
  if container_exists; then
    label_ok || die "同名容器不是本工具创建的，拒绝删除"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf "$STATE"
  log "已清理，释放 $size"
}

usage() {
  cat <<'EOF'
opencode 开发沙箱（代码在宿主，执行在容器）

  preflight                     判据：docker/镜像/bun/仓库/依赖（非 0 = 不可用）
  image [build [--rebuild]]     解析可用镜像；build 建基础镜像（已存在则跳过）
  image --pull                  先尝试拉取候选
  up [--project <path>]           创建/启动容器；~/.ai 与项目先复制到临时快照再挂载
  refresh <ai|project|all> --yes  从宿主重拍快照（旧快照备份到 state/backups）
  ai status|diff|push [--yes]    沙箱 ~/.ai 改动查看/同步回宿主（三向合并 + 备份）
  down                          停并删容器（状态目录保留）
  status                        容器、钉住版本、挂载、占用
  shell                         交互 shell（/src）
  run <cmd...>                  在 /src 跑命令
  test [args...]                bun test（默认 packages/core/test）
  typecheck                     bun turbo typecheck
  build                         OPENCODE_LOCAL_BUILD=1（channel=latest）构建到 packages/cli/dist-local
  pack                          把构建产物打成 npm 成品包 dist 到 work/artifacts（@opencode/cli tarball）
  e2e --scenario <s> [--project <容器内挂载路径>]
                                先 npm 装成品包再跑原生 workloop 全链路（workloop/native 默认）；
                                legacy-workloop 保留旧 SuperAgent 场景；通过后记可部署凭证
  logs                          最近一次 e2e 的服务日志尾部
  stage [--dir <dir>]            把已验证成品包写入本地更新暂存目录（默认 ~/.local/state/opencode/local-update）
  deploy [--check|--rollback --yes]  暂存安装 + 原子切换宿主 opencode（需 e2e 通过 + ~/.ai 已同步 + 未被占用）
  deploy --allow-running          显式热替换正在占用的安装（只换磁盘包，不重启旧进程）
  gc [--yes]                    清悬空镜像与构建缓存（防镜像膨胀）
  clean [--yes]                 打印清理清单；--yes 才执行

环境变量：OC_SANDBOX_REPO / OC_SANDBOX_HOME / OC_SANDBOX_IMAGE / OC_SANDBOX_BUN / OC_SANDBOX_CONTAINER
EOF
}

main() {
  local cmd=${1:-}
  shift || true
  case "$cmd" in
    preflight) cmd_preflight "$@" ;;
    image) cmd_image "$@" ;;
    up) cmd_up "$@" ;;
    down) cmd_down "$@" ;;
    status) cmd_status "$@" ;;
    shell) cmd_shell "$@" ;;
    run) cmd_run "$@" ;;
    test) cmd_test "$@" ;;
    typecheck) cmd_typecheck "$@" ;;
    build) cmd_build "$@" ;;
    pack) cmd_pack "$@" ;;
    e2e) cmd_e2e "$@" ;;
    logs) cmd_logs "$@" ;;
    deploy) cmd_deploy "$@" ;;
    stage) cmd_stage "$@" ;;
    ai) cmd_ai "$@" ;;
    refresh) cmd_refresh "$@" ;;
    gc) cmd_gc "$@" ;;
    clean) cmd_clean "$@" ;;
    ""|-h|--help|help) usage ;;
    *) usage; die "未知命令：$cmd" ;;
  esac
}

main "$@"
