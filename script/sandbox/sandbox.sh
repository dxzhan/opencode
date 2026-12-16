#!/usr/bin/env bash
# opencode 开发沙箱：代码在宿主（bind mount 到 /src），构建/测试/e2e 在容器。
# 契约见 script/sandbox/README.md。判据一律退出码；缺项显式报错，不静默降级。
set -uo pipefail

SELF=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO="${OC_SANDBOX_REPO:-$(cd "$SELF/../.." && pwd -P)}"
STATE="${OC_SANDBOX_HOME:-/tmp/opencode/opencode-sandbox}"
CONTAINER="${OC_SANDBOX_CONTAINER:-opencode-sandbox}"
ASSETS="$SELF/assets"
LOCAL_BIN="$REPO/packages/cli/dist-local/cli-linux-x64/bin/opencode"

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
  local consumer=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --consumer) consumer=${2:?}; shift 2 ;;
      *) die "未知参数 $1" ;;
    esac
  done
  need_docker
  image_local "$BASE_TAG" || cmd_image_build "" >/dev/null
  local chosen
  chosen=$(resolve_image) || die "无可用镜像（先 image 看候选）"

  mkdir -p "$STATE"/{home,work,assets,state,tmp}
  chmod 1777 "$STATE/tmp"
  cp -a "$ASSETS/." "$STATE/assets/"

  if container_exists; then
    label_ok || die "同名容器 $CONTAINER 不是本工具创建的（缺 label ai.sandbox=opencode-dev）"
    container_running && log "container   ✔ 已在运行：$CONTAINER" || {
      docker start "$CONTAINER" >/dev/null && log "container   ✔ 已启动：$CONTAINER"
    }
    log "提示：镜像/bun/挂载变了要 down && up 才生效"
  else
    local args=(
      --name "$CONTAINER" --label ai.sandbox=opencode-dev --init
      --user "$(id -u):$(id -g)"
      -e HOME=/home/sandbox
      -e BUN_INSTALL=/home/sandbox/.bun
      -e XDG_CONFIG_HOME=/home/sandbox/.config
      -e XDG_DATA_HOME=/home/sandbox/.local/share
      -e XDG_STATE_HOME=/home/sandbox/.local/state
      -e XDG_CACHE_HOME=/home/sandbox/.cache
      -e DO_NOT_TRACK=1
      -v "$REPO:/src"
      -v "$STATE/home:/home/sandbox"
      -v "$STATE/work:/work"
      -v "$STATE/tmp:/tmp"
      -v "$STATE/assets:/opt/sandbox:ro"
    )
    if [ -n "$consumer" ]; then
      consumer=$(cd "$consumer" && pwd -P) || die "consumer 路径不存在：$consumer"
      args+=(-v "$consumer:/consumer:ro")
    fi
    docker run -d "${args[@]}" --entrypoint sleep "$chosen" infinity >/dev/null || die "容器创建失败"
    log "container   ✔ 已创建：$CONTAINER ($chosen)"
  fi

  # 早期现场可能是 root 建的；一次性把沙箱目录归还宿主用户，否则容器内无法自清理。
  if ! docker exec -u 0 "$CONTAINER" chown -R "$(id -u):$(id -g)" /home/sandbox /work /tmp >/dev/null 2>&1; then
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
  if container_exists; then
    log "images      base=$BASE_TAG $(docker image inspect -f '{{.Size}}' "$BASE_TAG" 2>/dev/null | awk '{printf "%.1fG", $1/1e9}' || echo n/a)"
    log "dockerd     $(docker system df --format '{{.Type}}: {{.Size}} (reclaimable {{.Reclaimable}})' 2>/dev/null | tr '\n' ' ')"
  fi
  return "$fail"
}

cmd_shell() {
  ensure_running
  docker exec -it -w /src "$CONTAINER" bash
}

cmd_run() {
  [ $# -gt 0 ] || die "用法：run <cmd...>"
  ensure_running
  exec_in /src "$*"
}

cmd_test() {
  ensure_running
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
  ensure_running
  exec_in /src "bun turbo typecheck --concurrency=3"
}

cmd_build() {
  ensure_running
  # 与宿主建 local 版一致：channel=local 才会打开实验旗标；--skip-install 防止重拉跨平台包。
  exec_in /src/packages/cli \
    "OPENCODE_CHANNEL=local bun run script/build.ts --single --skip-web-ui --skip-ripgrep --skip-install --outdir=dist-local"
}

cmd_e2e() {
  local scenario="" consumer=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --scenario) scenario=${2:?}; shift 2 ;;
      --consumer) consumer=${2:?}; shift 2 ;;
      *) die "未知参数 $1" ;;
    esac
  done
  scenario=${scenario:-workloop}
  ensure_running
  [ -d "$STATE/work" ] || die "沙箱 work 目录缺失（重跑 up）"
  # 资产每次现同步：改了 e2e/mock 脚本不必 down && up。
  cp -a "$ASSETS/." "$STATE/assets/"
  if ! docker exec "$CONTAINER" test -d /consumer; then
    die "容器里没有 /consumer（先 up --consumer <项目路径>）"
  fi
  [ -n "$consumer" ] || die "用法：e2e --scenario workloop --consumer <项目路径>"
  docker exec -i -w /src "$CONTAINER" bash /opt/sandbox/e2e-workloop.sh "$scenario" /consumer
}

cmd_logs() {
  ensure_running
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

cmd_deploy() {
  local mode=install yes=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --check) mode=check; shift ;;
      --rollback) mode=rollback; shift ;;
      --yes) yes=1; shift ;;
      *) die "未知参数 $1" ;;
    esac
  done
  local dest="${OC_SANDBOX_DEPLOY_TARGET:-$HOME/.local/bin/opencode-local}"

  if [ "$mode" = rollback ]; then
    [ "$yes" = 1 ] || die "rollback 会恢复/删除 $dest，需 --yes"
    local prev
    prev=$(ls -1t "$dest".prev-* 2>/dev/null | head -1 || true)
    if [ -n "${prev:-}" ]; then
      mv -f "$prev" "$dest"
      log "已恢复 $dest ← $prev"
    elif [ -e "$dest" ]; then
      rm -f "$dest"
      log "已删除 $dest（无备份）"
    else
      log "无需回滚：$dest 不存在"
    fi
    return 0
  fi

  [ -x "$LOCAL_BIN" ] || die "缺构建产物：$LOCAL_BIN（先 sandbox.sh build）"
  running_uses "$dest" && die "拒绝：$dest 正被运行中的进程使用（切换需先停服务，不能热覆盖）"

  # 隔离验证：独立 HOME/XDG 跑 --version，真实运行库签名必须不变。
  local before after version tmp
  before=$(db_stamp)
  tmp=$(mktemp -d)
  version=$(env -i HOME="$tmp" XDG_CONFIG_HOME="$tmp/c" XDG_DATA_HOME="$tmp/d" \
    XDG_STATE_HOME="$tmp/s" XDG_CACHE_HOME="$tmp/x" PATH=/usr/bin:/bin \
    "$LOCAL_BIN" --version 2>&1) || { rm -rf "$tmp"; die "隔离验证失败：$version"; }
  rm -rf "$tmp"
  after=$(db_stamp)
  [ "$before" = "$after" ] || die "拒绝：--version 改动了真实运行库（$before → $after）"
  log "check       ✔ 隔离运行 $version；真实运行库未变"
  [ "$mode" = check ] && return 0

  mkdir -p "$(dirname "$dest")"
  [ -e "$dest" ] && cp -a "$dest" "$dest.prev-$(date +%Y%m%d-%H%M%S)"
  cp -f "$LOCAL_BIN" "$dest.tmp" && chmod +x "$dest.tmp" && mv -f "$dest.tmp" "$dest" \
    || die "安装失败（$dest 未改动）"
  log "install     ✔ $dest ← $LOCAL_BIN (sha256=$(sha256sum "$dest" | cut -c1-12))"
  log "生效        · 只对新进程生效；不重启当前服务（切换由你决定）"
  log "回滚        script/sandbox/sandbox.sh deploy --rollback --yes"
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
  up [--consumer <path>]        创建/启动容器；consumer 只读挂到 /consumer
  down                          停并删容器（状态目录保留）
  status                        容器、钉住版本、挂载、占用
  shell                         交互 shell（/src）
  run <cmd...>                  在 /src 跑命令
  test [args...]                bun test（默认 packages/core/test）
  typecheck                     bun turbo typecheck
  build                         OPENCODE_CHANNEL=local 构建到 packages/cli/dist-local
  e2e --scenario <s> --consumer <path>
                                workloop：起服务→认领→证据→done，再验 blocked
  logs                          最近一次 e2e 的服务日志尾部
  deploy [--check|--rollback --yes]  从源码产物装到 ~/.local/bin/opencode-local（带备份/隔离验证）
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
    e2e) cmd_e2e "$@" ;;
    logs) cmd_logs "$@" ;;
    deploy) cmd_deploy "$@" ;;
    gc) cmd_gc "$@" ;;
    clean) cmd_clean "$@" ;;
    ""|-h|--help|help) usage ;;
    *) usage; die "未知命令：$cmd" ;;
  esac
}

main "$@"
