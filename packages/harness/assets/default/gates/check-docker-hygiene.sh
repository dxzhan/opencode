#!/usr/bin/env bash
# 门禁：docker 磁盘卫生 —— 项目自产镜像/构建缓存不得无界增长
# 判据来源：core-rules §零「机械性大于自律」+ §2「门禁被调用才算防护」
# 事实来源：某 C++/Rust 项目按内容哈希给 world-node 打 tag，每次重建新增 ~1 GB
#           且无人回收；裸构建留下悬空镜像、--no-cache-filter 留下 40+ GB 构建缓存。
#           一天 E2E 后 `docker system df` 报 35 GB 镜像可回收、42 GB 构建缓存。
# 判据：项目有 docker/gc.sh 时委托它 `--check`（单一事实源，不在门禁里重复阈值）；
#       无 gc.sh 时用全局底线：悬空镜像 > 50 或构建缓存 > 40 GB 判负。
#       docker 不可用（无命令或 daemon 未起）时显式披露范围后跳过，不静默。
# 契约（~/.ai/gates/CONTRACT.md）：check-docker-hygiene.sh｜无参数（--self-test 自检）/
#       0=通过 1=有问题｜最后一行 `docker-hygiene: OK`
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"

# 反向样本（内置）：正控 + 负控，均注入到临时项目/假 docker，不碰真实项目与全局状态。
if [ "${1:-}" = "--self-test" ]; then
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    fail=0

    mkdir -p "$tmp/good/.ai" "$tmp/good/docker" "$tmp/bad/.ai" "$tmp/bad/docker" "$tmp/fakebin"
    : > "$tmp/good/.ai/STACKS.md"; : > "$tmp/bad/.ai/STACKS.md"
    printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/good/docker/gc.sh"
    printf '#!/usr/bin/env bash\necho "gc: 1 stale tag" >&2\nexit 1\n' > "$tmp/bad/docker/gc.sh"
    chmod +x "$tmp/good/docker/gc.sh" "$tmp/bad/docker/gc.sh"

    # 假 docker：daemon 在线；df 输出由 FAKE_DF_CACHE 控制
    cat > "$tmp/fakebin/docker" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
    info) exit 0 ;;
    images) exit 0 ;;
    system) printf 'Images|1GB\nContainers|0B\nLocal Volumes|0B\nBuild Cache|%s\n' "${FAKE_DF_CACHE:-1GB}" ;;
    *) exit 0 ;;
esac
EOF
    chmod +x "$tmp/fakebin/docker"

    # 负控①：项目 gc.sh 报告脏 → 门禁必须非 0
    if PATH="$tmp/fakebin:$PATH" AI_DIR="$AI" AI_PROJECT="$tmp/bad" bash "$0" >/dev/null 2>&1; then
        echo "self-test: ✗ negative control (dirty gc.sh) passed" >&2; fail=1
    else
        echo "  ✓ 负控：dirty gc.sh 被拒（非 0）"
    fi
    # 正控①：项目 gc.sh 干净 → 必须 0 且最后一行是契约串
    out="$(PATH="$tmp/fakebin:$PATH" AI_DIR="$AI" AI_PROJECT="$tmp/good" bash "$0" 2>&1)"; rc=$?
    if [ "$rc" -ne 0 ] || [ "$(printf '%s\n' "$out" | tail -1)" != "docker-hygiene: OK" ]; then
        echo "self-test: ✗ positive control (clean gc.sh) rc=$rc" >&2; fail=1
    else
        echo "  ✓ 正控：clean gc.sh 通过且输出契约串"
    fi
    # 负控②：无项目 gc.sh，走全局底线，构建缓存 99GB → 必须非 0
    mkdir -p "$tmp/nogc/.ai"; : > "$tmp/nogc/.ai/STACKS.md"
    if PATH="$tmp/fakebin:$PATH" FAKE_DF_CACHE=99GB AI_DIR="$AI" AI_PROJECT="$tmp/nogc" bash "$0" >/dev/null 2>&1; then
        echo "self-test: ✗ negative control (99GB cache) passed" >&2; fail=1
    else
        echo "  ✓ 负控：99GB 构建缓存被拒（非 0）"
    fi
    # 正控②：同一分支 1GB 缓存 → 必须 0
    if ! PATH="$tmp/fakebin:$PATH" FAKE_DF_CACHE=1GB AI_DIR="$AI" AI_PROJECT="$tmp/nogc" bash "$0" >/dev/null 2>&1; then
        echo "self-test: ✗ positive control (1GB cache) failed" >&2; fail=1
    else
        echo "  ✓ 正控：1GB 构建缓存通过"
    fi

    [ "$fail" -eq 0 ] || { echo "docker-hygiene: FAIL"; exit 1; }
    echo "docker-hygiene: OK"
    exit 0
fi

fail=0
echo "── docker 磁盘卫生 ──"

detect_proj() {
    local root cur a
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) root="$AI_PROJECT";; *) root="$PWD/$AI_PROJECT";; esac
        [ -f "$root/.ai/STACKS.md" ] || return 2
        printf %s "$root"; return 0
    fi
    cur="$(cd "$PWD" 2>/dev/null && pwd -P)" || return 1
    while :; do
        a="$cur/.ai"
        if [ -f "$a/STACKS.md" ] && [ "$(cd "$a" 2>/dev/null && pwd -P)" != "$(cd "$AI" 2>/dev/null && pwd -P)" ]; then
            printf %s "$cur"; return 0
        fi
        [ "$cur" = "/" ] && break
        cur="$(dirname "$cur")"
    done
    return 1
}
PROJ="$(detect_proj)"; drc=$?
[ "$drc" -eq 2 ] && { echo "  ✗ AI_PROJECT 无效（缺 .ai/STACKS.md）" >&2; exit 1; }

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1; then
    echo "  · docker 不可用（无命令或 daemon 未运行）；本机不适用，跳过"
    echo "docker-hygiene: OK"
    exit 0
fi

if [ -n "$PROJ" ] && [ -x "$PROJ/docker/gc.sh" ]; then
    echo "  · 项目侧：$PROJ（委托 docker/gc.sh --check）"
    if out="$(bash "$PROJ/docker/gc.sh" --check 2>&1)"; then
        echo "  ✓ 项目 docker/gc.sh --check 通过"
    else
        printf '%s\n' "$out" | sed 's/^/  ✗ /'
        fail=1
    fi
else
    echo "  · 项目侧：${PROJ:-未检测到}（无 docker/gc.sh，走全局底线：悬空>50 或构建缓存>40GB）"
    dangling="$(docker images -f dangling=true -q 2>/dev/null | sort -u | wc -l | tr -d ' ')"
    cache_gb="$(docker system df --format '{{.Type}}|{{.Size}}' 2>/dev/null |
        awk -F'|' '$1=="Build Cache" {
            v=$2+0
            if ($2 ~ /kB$/) v/=1048576
            else if ($2 ~ /MB$/) v/=1024
            else if ($2 ~ /GB$/) ;
            else v/=1073741824
            printf "%.1f", v
        }')"
    cache_gb="${cache_gb:-0}"
    if [ "$dangling" -gt 50 ]; then
        echo "  ✗ 悬空镜像 $dangling 个（>50）—— docker image prune -f"
        fail=1
    fi
    if awk -v c="$cache_gb" 'BEGIN { exit !(c > 40) }'; then
        echo "  ✗ 构建缓存 ${cache_gb}GB（>40GB）—— docker builder prune -f --keep-storage 8GB"
        fail=1
    fi
    [ "$fail" -eq 0 ] && echo "  ✓ 悬空 $dangling 个，构建缓存 ${cache_gb}GB"
fi

[ "$fail" -eq 0 ] || { echo "docker-hygiene: FAIL"; exit 1; }
echo "docker-hygiene: OK"
