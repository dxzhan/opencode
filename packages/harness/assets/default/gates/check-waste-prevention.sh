#!/usr/bin/env bash
# 门禁：浪费的三条来源（重复准备 / 污染后重跑 / 无边界输出）
# 判据来源：core-rules §3「判据先于结论」+ §2「门禁被调用才算防护」+
#           memory/feedback/waste-prevention.md（W1/W2/W4/W5）
# 事实来源：某次构建类项目的会话实测——每次构建重装 201 个包、变异后台恢复源码（实例出处留项目层）
#           不重建测试目标导致判据假红、会话容器与临时目录残留。
# 契约（~/.ai/gates/CONTRACT.md）：check-waste-prevention.sh｜无参数｜0=通过 1=有问题｜check-waste-prevention: OK
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
fail=0

echo "── 浪费预防 ──"

# ---- 全局：规则文件必须存在（否则「有门禁但没规则」） ----
if [ ! -f "$AI/memory/feedback/waste-prevention.md" ]; then
    echo "  ✗ 缺少规则文件：$AI/memory/feedback/waste-prevention.md"
    fail=1
else
    echo "  ✓ 规则文件存在（memory/feedback/waste-prevention.md）"
fi

# ---- 项目根解析（CONTRACT.md §项目根解析） ----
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
# 测试缝合点：AI_WASTE_SCAN_DIR 显式指定扫描目录（反向样本用；不是参数，契约允许环境变量）
[ -n "${AI_WASTE_SCAN_DIR:-}" ] && PROJ="$AI_WASTE_SCAN_DIR"
if [ -z "$PROJ" ]; then
    # 没有项目时回退扫 harness 自身（不含 gates/ 与 memory/）：
    # 既让全局的构建脚本也受约束，也给反向样本一个可注入的落点（否则该门禁
    # 在 harness 目录里永远只能绿 ⇒ 无法证明有鉴别力）。范围收窄 MUST 显式披露。
    echo "  · 项目侧：未检测到项目（只扫 harness 自身，范围已收窄）"
else
    echo "  · 项目侧：$PROJ"
fi

# 收集待扫脚本：**始终**扫 harness 自身（排除 gates/ 与 memory/），有项目时再并上项目。
# 为什么始终扫 harness：① 全局的构建/工具脚本同样会犯「重复准备」；
# ② 反向样本要能在任意 cwd 下重放出红（只用项目作用域时，从无项目的目录重放会恒绿）。
SCAN_DIRS=("$AI")
[ -n "${PROJ:-}" ] && SCAN_DIRS+=("$PROJ")
FILES=()
for d in "${SCAN_DIRS[@]}"; do
    while IFS= read -r f; do FILES+=("$f"); done < <(find "$d" -maxdepth 3 -type f \( -name '*.sh' -o -name 'Dockerfile*' \) \
        -not -path '*/.git/*' -not -path '*/build/*' -not -path '*/node_modules/*' \
        -not -path '*/qbee-*/src/*' -not -path '*/downloads/*' \
        -not -path "$AI/gates/*" -not -path "$AI/memory/*" 2>/dev/null)
done
echo "  · 扫描 ${#FILES[@]} 个脚本（harness${PROJ:+ + 项目}）"

# ---- W1：环境准备必须有跳过守卫 ----
w1_bad=0
for f in "${FILES[@]:-}"; do
    [ -n "$f" ] || continue
    grep -qF 'container-setup.sh' "$f" 2>/dev/null || continue
    # 入口处必须能跳过准备（工具链已在镜像里）
    if ! grep -qE 'command -v [A-Za-z0-9_-]+' "$f" 2>/dev/null; then
        echo "  ✗ W1 $f：引用容器初始化脚本但没有跳过守卫（每次运行都会重复准备）"
        w1_bad=1; fail=1
    fi
done
[ "$w1_bad" -eq 0 ] && echo "  ✓ W1 环境准备有一次化守卫"

# ---- W2：变异/探针工具恢复源码后必须重建被测目标 ----
w2_bad=0
for f in "${FILES[@]:-}"; do
    [ -n "$f" ] || continue
    case "$f" in *mutation*|*mutant*) ;; *) continue;; esac
    grep -qE 'build\.sh' "$f" 2>/dev/null || continue
    if ! grep -qE 'build\.sh[^|]*\ball\b|run-test' "$f" 2>/dev/null; then
        echo "  ✗ W2 $f：恢复源码后只重建主程序、没重建测试目标（后续判据会跑旧二进制）"
        w2_bad=1; fail=1
    fi
done
[ "$w2_bad" -eq 0 ] && echo "  ✓ W2 变异/探针恢复后会重建被测目标"

# ---- W4：一次性容器必须 --rm；持久会话必须有 trap + 陈旧清扫 ----
w4_bad=0
for f in "${FILES[@]:-}"; do
    [ -n "$f" ] || continue
    # 文件级判定：忽略注释行（文档/警示里提到 docker run 不算使用）
    grep -vE '^[[:space:]]*#' "$f" 2>/dev/null | grep -q 'docker run' || continue
    grep -q -- '--rm' "$f" 2>/dev/null && continue
    # 非 --rm：只有在有 trap 与按名前缀清扫时才算合法（持久会话）
    if ! grep -qE 'trap .*EXIT' "$f" 2>/dev/null || ! grep -qE 'filter .*name=' "$f" 2>/dev/null; then
        echo "  ✗ W4 $f：docker run 未带 --rm，且缺少 trap/陈旧清扫 ⇒ 容器会残留（每个约 GB 级可写层）"
        w4_bad=1; fail=1
    fi
done
[ "$w4_bad" -eq 0 ] && echo "  ✓ W4 一次性容器自清、持久会话有清扫"

# ---- W5：创建临时目录的测试/构建库必须有陈旧清扫 ----
if grep -rqE 'mktemp -d' "${FILES[@]:-}" 2>/dev/null; then
    if grep -rqE '\-mmin \+[0-9]+' "${FILES[@]:-}" 2>/dev/null; then
        echo "  ✓ W5 临时目录有陈旧清扫"
    else
        echo "  ✗ W5 存在 mktemp -d 但全项目没有「超过 N 小时自动清」的清扫 ⇒ kill/超时后残留"
        fail=1
    fi
else
    echo "  · W5 未发现 mktemp -d（跳过）"
fi

[ "$fail" -eq 0 ] || { echo "waste-prevention: FAIL"; exit 1; }
echo "waste-prevention: OK"
