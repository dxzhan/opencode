#!/usr/bin/env bash
# 门禁：动手前自检清单的条目必须是「需要 …」需求句式，不得是「已 …」完成态
#
# ── 它防什么 ────────────────────────────────────────────────────
# 完成态陈述句（「已完整阅读目标文件全文」）会被模型读成「已经做过的记录」，
# 于是清单被跳过、退化成自我宣告 —— 与「动手前自检」的目的正好相反
# （2026-11-17 用户提出并上浮到全局）。需求句式（「需要完整阅读…」）读起来才是待办。
#
# ── 判据（作用域 == 契约）──────────────────────────────────────
#   对象：`~/.ai/harness/execution-brief.md`「## 五、动手前自检清单」段的每个 `- [ ]` 条目。
#   形态：MUST 以「需要」开头；「已 …」完成态一律拒（不以「需要」开头即拒）。
#   ⚠ 本门禁**只判清单文本形态**，不判清单是否被执行 —— 后者不可机械证明：
#     旧 L1 动手锁判据只查「4 句话是否出现在助手文本里」，8 个会话 2646 次缺失、
#     存模板即可永久通过，已于 2026-11-17 删除（core-rules §2 / §5）。
#
# ── 用法 ────────────────────────────────────────────────────────
#   bash check-checklist-tense.sh            # 判定
#   bash check-checklist-tense.sh --self-test
#   环境变量（仅供 --self-test 覆盖夹具）：BRIEF_FILE
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-checklist-tense.sh｜无参数｜0=通过 1=有问题｜checklist-tense: OK
NAME="checklist-tense"
AI="${AI_DIR:-$HOME/.ai}"
BRIEF="${BRIEF_FILE:-$AI/harness/execution-brief.md}"

usage() { sed -n '2,23p' "${BASH_SOURCE[0]}"; }

fail=0

# audit <清单文件>：提取「## 五、动手前自检清单」段的 `- [ ]` 条目并逐条判形态。
# 返回码：0=合规；1=有违规；2=判据不可得（文件缺失 / 无清单段 / 无条目）。
audit() {
    local f="$1" items n bad
    [ -f "$f" ] || { echo "  ✗ 清单文件缺失：$f"; return 2; }
    items="$(awk '
        /^## 五、动手前自检清单/ { f = 1; next }
        f && /^## / { f = 0 }
        f && /^[[:space:]]*- \[ \]/ { sub(/^[[:space:]]*- \[ \][[:space:]]*/, ""); print }
    ' "$f")"
    [ -n "$items" ] || { echo "  ✗ 未找到「动手前自检清单」段的 `- [ ]` 条目：$f"; return 2; }
    n="$(printf '%s\n' "$items" | wc -l)"
    bad="$(printf '%s\n' "$items" | awk 'NF && $0 !~ /^需要/ { print "    " $0 }')"
    echo "  · 清单条目 $n 条"
    if [ -n "$bad" ]; then
        echo "  ✗ 以下条目不是「需要 …」需求句式（完成态会被模型读成已做过 ⇒ 清单被跳过）："
        printf '%s\n' "$bad"
        return 1
    fi
    return 0
}

if [ "${1:-}" = "--self-test" ]; then
    SB="$(mktemp -d "${TMPDIR:-/tmp}/qbt-tense-selftest.XXXXXX")" || { echo "✗ 建沙箱失败"; exit 1; }
    trap 'rm -rf "$SB"' EXIT
    pass=0; failed=0
    ck() { # <期望返回码> <说明> <文件>
        local want="$1" label="$2" f="$3" out got
        out="$(audit "$f" 2>&1)"; got=$?
        if [ "$got" = "$want" ]; then
            pass=$((pass + 1)); echo "  ✓ $label"
        else
            failed=$((failed + 1)); echo "  ✗ $label（rc=$got 期望=$want）"
            printf '%s\n' "$out" | sed 's/^/      /'
        fi
    }
    echo "清单形态自检（沙箱：$SB）"

    # ① 正控：真清单必须绿（否则后面的红不构成信号）
    ck 0 "正控：真清单条目均为需求句式" "$BRIEF"

    # ② 反向：把一条改成「已 …」完成态 ⇒ 必须红
    python3 - "$BRIEF" "$SB/perfective.md" <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
t = open(src, encoding="utf-8").read()
assert "- [ ] 需要完整阅读" in t
open(dst, "w", encoding="utf-8").write(t.replace("- [ ] 需要完整阅读", "- [ ] 已完整阅读", 1))
PY
    ck 1 "反向①：一条改成「已 …」完成态 ⇒ 红" "$SB/perfective.md"

    # ③ 反向：改成陈述句但既非「需要」也非「已」⇒ 也红（判据认形态，不认字面）
    python3 - "$BRIEF" "$SB/declarative.md" <<'PY'
import sys
src, dst = sys.argv[1], sys.argv[2]
t = open(src, encoding="utf-8").read()
assert "- [ ] 需要检查与变更相关" in t
open(dst, "w", encoding="utf-8").write(t.replace("- [ ] 需要检查与变更相关", "- [ ] 检查与变更相关", 1))
PY
    ck 1 "反向②：去掉「需要」的陈述句 ⇒ 红" "$SB/declarative.md"

    # ④ 判据不可得：删掉清单段 ⇒ rc=2，MUST NOT 报绿
    python3 - "$BRIEF" "$SB/nosection.md" <<'PY'
import sys, re
src, dst = sys.argv[1], sys.argv[2]
t = open(src, encoding="utf-8").read()
i = t.index("## 五、动手前自检清单")
open(dst, "w", encoding="utf-8").write(t[:i])
PY
    ck 2 "判据不可得：清单段被删 ⇒ 非绿（rc=2）" "$SB/nosection.md"

    echo "清单形态自检：$pass 通过 / $failed 失败"
    [ "$failed" -eq 0 ] && exit 0 || exit 1
fi

[ -n "${1:-}" ] && { usage; exit 2; }

echo "── 动手前自检清单形态 ──"
out="$(audit "$BRIEF")"; rc=$?
printf '%s\n' "$out"
if [ "$rc" -eq 2 ]; then
    echo "  ❌ 判据不可得（文件缺失或无清单段）"
    exit 1
fi
if [ "$rc" -ne 0 ]; then
    echo "  ❌ 清单形态不合规"
    exit 1
fi
echo "  ✅ 清单条目均为「需要 …」需求句式"
echo "$NAME: OK"
exit 0
