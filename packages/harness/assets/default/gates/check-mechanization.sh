#!/usr/bin/env bash
# 门禁：约束的载体审计（可机械判定 ⇏ 只写提示词）
#
# ── 它防什么 ────────────────────────────────────────────────────
# 一条约束只写在 SKILL.md / AGENTS.md / 提示词里时，是否执行**取决于模型自律**。
# 而"提了要求 ≠ 会执行"（2026-09-30 的 L0/L1 实例）——能机械判定的约束却只留
# 文字，等于把确定性交给运气。
#
# 本门禁把这件事变成可判定的：**每张行为卡片 MUST 声明它的「固化载体」**——
#   ① 可机械判定 → 指向脚本/门禁（MUST 存在且可执行），由脚本保证每次都跑；
#   ② 不可机械判定（品味/取舍/风格） → 明确写 `prompt-only（理由：…）`，
#      理由 MUST 非空 —— 裸写标记不构成判断，只把红灯换成静音。
#
# ── 判据 ────────────────────────────────────────────────────────
#   A 非基线卡片（`gates/mechanization.baseline` 之外）MUST 有
#     `- **固化载体**：…` 行
#   B 载体指向脚本时：路径 MUST 存在且可执行（防「声称固化了但脚本被删/改名」）
#   C 载体写 prompt-only 时：MUST 带非空 `理由：`（≥6 个字符）
#   D 基线内卡片也被审计——只要它**已经写了**载体行就参与校验（防漂移）
#
# ── 为什么用基线 ─────────────────────────────────────────────────
# 存量 38 张卡片是自由文本，逐条补载体需要逐条**判断**（不是机械改名）。
# 一次性给全部卡片填 `prompt-only` 是"未经判断的填值"（core-rules §一）。
# 故采用「基线 + 增量强制」同口径（某项目侧同类门禁亦如此）：**基线外必须合规**，存量登记、不回判。
# 新卡片一律受约束 ⇒ 规则向前生效。
#
# ── 退出码 ──────────────────────────────────────────────────────
#   0 通过 / 1 有违规 / 2 判据不可得（目录或基线缺失、基线不可解析）
#
# ── 用法 ────────────────────────────────────────────────────────
#   bash check-mechanization.sh                  # 判定
#   bash check-mechanization.sh --self-test      # 4 条夹具（正控 1 + 反向 3）
#   bash check-mechanization.sh --write-baseline # 把当前「无载体行」的卡片登记为基线
#   bash check-mechanization.sh --help           # 本说明（doc-lint ⑪ 自证调用）
#
# 环境变量（仅供 --self-test 用夹具覆盖；正常执行不设）：
#   MECH_FEEDBACK / MECH_BASELINE

set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-mechanization.sh｜无参数｜0=通过 1=有问题｜check-mechanization: OK
AI="${AI_DIR:-$HOME/.ai}"
FEEDBACK="${MECH_FEEDBACK:-$AI/memory/feedback}"
BASELINE="${MECH_BASELINE:-$AI/gates/mechanization.baseline}"
MARK='^- \*\*固化载体\*\*：'
MIN_REASON=6

usage() { sed -n '2,38p' "${BASH_SOURCE[0]}"; }

audit() {
    local fail=0 total=0 baselined=0 checked=0 line value path reason name
    local -a baseline_names=()

    if [ -f "$BASELINE" ]; then
        while IFS= read -r line; do
            [ -n "$line" ] && baseline_names+=("$line")
        done < "$BASELINE"
    fi

    echo "── 约束的载体审计（能机械判定的不许只写提示词）──"

    local f b in_baseline
    for f in "$FEEDBACK"/*.md; do
        [ -f "$f" ] || continue
        name="$(basename "$f")"
        total=$((total + 1))

        in_baseline=0
        for b in "${baseline_names[@]:-}"; do
            [ "$b" = "$name" ] && { in_baseline=1; break; }
        done

        line="$(grep -m1 -E "$MARK" "$f" || true)"

        if [ -z "$line" ]; then
            if [ "$in_baseline" -eq 1 ]; then
                baselined=$((baselined + 1))
                continue
            fi
            echo "  ✗ $name：缺少 \`- **固化载体**：…\` 行"
            echo "      ⇒ 可机械判定的：指向脚本/门禁；不可判定的：\`prompt-only（理由：…）\`"
            fail=1
            continue
        fi

        value="${line#*固化载体\*\*：}"
        value="$(printf '%s' "$value" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
        checked=$((checked + 1))

        case "$value" in
            prompt-only*)
                reason="${value#prompt-only}"
                reason="$(printf '%s' "$reason" | sed 's/^[^：]*：//; s/[[:space:]]*$//')"
                if [ "${#reason}" -lt "$MIN_REASON" ]; then
                    echo "  ✗ $name：prompt-only 缺非空理由（裸标记 = 把红灯换成静音）"
                    fail=1
                fi
                ;;
            *)
                path="$(printf '%s' "$value" | grep -oE '`[^`]+`' | head -1 | tr -d '`')"
                if [ -z "$path" ]; then
                    echo "  ✗ $name：载体行里没有反引号包裹的脚本路径"
                    fail=1
                    continue
                fi
                case "$path" in
                    "~/"*) path="${HOME}/${path#\~/}" ;;
                esac
                if [ ! -f "$path" ]; then
                    echo "  ✗ $name：载体 $path 不存在（声称固化了，但脚本没了）"
                    fail=1
                elif [ ! -x "$path" ]; then
                    echo "  ✗ $name：载体 $path 不可执行（无法被调用 = 等于没固化）"
                    fail=1
                fi
                ;;
        esac
    done

    echo "  · 卡片 $total 张：已声明载体 $checked 张 / 基线豁免 $baselined 张"
    if [ "$fail" -eq 0 ]; then
        echo "check-mechanization: OK"
        return 0
    fi
    echo "check-mechanization: FAIL"
    return 1
}

case "${1:-}" in
    --help|-h)
        usage; exit 0 ;;
    --write-baseline)
        [ -d "$FEEDBACK" ] || { echo "✗ 找不到 $FEEDBACK" >&2; exit 2; }
        : > "$BASELINE"
        for f in "$FEEDBACK"/*.md; do
            [ -f "$f" ] || continue
            grep -qE "$MARK" "$f" || basename "$f" >> "$BASELINE"
        done
        sort -o "$BASELINE" "$BASELINE"
        echo "基线已写入 $BASELINE：$(grep -c '' "$BASELINE") 张卡片（无载体行）"
        exit 0 ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-mech-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        mkdir -p "$TMP/memory/feedback"
        : > "$TMP/baseline.txt"
        self="$TMP/self.md"   # 一个「已声明且合规」的常驻卡片，避免空目录误判
        printf -- '- **固化载体**：`%s`（示例门禁）\n' "$AI/gates/check-refs.sh" > "$self"

        run_probe() { # <名称> <期望 ok|red> [卡片内容文件]
            local name="$1" expect="$2" extra="${3:-}" out rc
            out="$(MECH_FEEDBACK="$TMP/memory/feedback" MECH_BASELINE="$TMP/baseline.txt" \
                   bash "${BASH_SOURCE[0]}" 2>&1)"
            rc=$?
            if [ "$expect" = "ok" ] && [ "$rc" -eq 0 ]; then
                echo "  ✓ $name：通过"
            elif [ "$expect" = "red" ] && [ "$rc" -eq 1 ]; then
                echo "  ✓ $name：按预期判红"
            else
                echo "  ✗ $name：期望 $expect，实际 rc=$rc"
                printf '%s\n' "$out" | sed 's/^/      /'
                self_fail=1
            fi
            [ -n "$extra" ] && rm -f "$extra"
        }

        self_fail=0
        run_probe "正向·可执行载体" ok
        printf -- '- **固化载体**：prompt-only（理由：属于风格取舍，无法机械判定）\n' > "$TMP/memory/feedback/promptonly.md"
        run_probe "正向·prompt-only 带理由" ok "$TMP/memory/feedback/promptonly.md"
        printf '# 只有文字，没有载体行\n' > "$TMP/memory/feedback/nomark.md"
        run_probe "反向·缺载体行" red "$TMP/memory/feedback/nomark.md"
        printf -- '- **固化载体**：`%s/gates/does-not-exist.sh`（声称有门禁）\n' "$AI" > "$TMP/memory/feedback/badpath.md"
        run_probe "反向·载体路径不存在" red "$TMP/memory/feedback/badpath.md"
        printf -- '- **固化载体**：prompt-only\n' > "$TMP/memory/feedback/noreason.md"
        run_probe "反向·prompt-only 无理由" red "$TMP/memory/feedback/noreason.md"

        if [ "$self_fail" -eq 0 ]; then
            echo "check-mechanization: OK（自检 5 条全部按预期）"
            exit 0
        fi
        echo "check-mechanization: FAIL（自检未通过）"
        exit 1 ;;
esac

[ -d "$FEEDBACK" ] || { echo "✗ 判据不可得：找不到 $FEEDBACK" >&2; exit 2; }
[ -f "$BASELINE" ] || { echo "✗ 判据不可得：找不到基线 $BASELINE（先跑 --write-baseline）" >&2; exit 2; }

audit
