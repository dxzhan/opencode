#!/usr/bin/env bash
# card-new.sh — 建一张行为卡片，并**强制当场回答"能不能脚本化"**
#
# ── 为什么需要它 ────────────────────────────────────────────────
# 提炼经验时的默认动作是"写一张卡片"，于是卡片越写越多、能被脚本固化的那部分
# 仍然靠模型自律。本工具把提炼的**第一问**前移成创建时的硬校验：
# 建卡 MUST 给「固化载体」——要么指向一个真实可执行的脚本/门禁，要么显式声明
# `prompt-only（理由：…）`。给不出来就建不了卡。
#
# 与 `~/.ai/gates/check-mechanization.sh` 的关系：
#   门禁是**事后**判（新卡片必须声明载体）；本工具是**当场**问（建卡时就填）。
#   判据口径同源（载体存在且可执行 / prompt-only 带非空理由），只是时机不同。
#
# ── 用法 ──────────────────────────────────────────────────────
#   card-new.sh <slug> "<形态：一句话说清这是什么坑>" \
#       --carrier <脚本路径>            # 已能机械判定的
#     或 --prompt-only "<理由>"          # 确实不可机械判定的（≥6 字）
#   card-new.sh --self-test
#
# 环境变量：AI_DIR（默认 ~/.ai）——仅供自检覆盖。
# 退出码：0 建卡成功 / 1 参数或载体不合格 / 2 判据不可得（已存在、目录缺失）
# 成功最后一行 `card-new: OK`

set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
DIR="$AI/memory/feedback"

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}"; }

create_card() { # <slug> <form> <mode> <value>
python3 - "$AI" "$1" "$2" "$3" "$4" <<'PY'
import sys, os, re, pathlib

ai, slug, form, mode, value = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
d = ai / "memory" / "feedback"

if mode not in ("carrier", "prompt-only"):
    print("✗ MUST 指定 --carrier <脚本> 或 --prompt-only \"<理由>\"", file=sys.stderr)
    print("  提炼的第一问是「这条能不能脚本化」；给不出答案就建不了卡。", file=sys.stderr)
    sys.exit(1)
if not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,60}", slug):
    print(f"✗ slug 不合法：{slug!r}（小写字母/数字/连字符，3~61 字符）", file=sys.stderr)
    sys.exit(1)
if not form.strip():
    print("✗ 形态不能为空（一句话说清这是什么坑）", file=sys.stderr)
    sys.exit(1)
if not d.is_dir():
    print(f"✗ 判据不可得：{d} 不存在", file=sys.stderr)
    sys.exit(2)

if mode == "carrier":
    path = pathlib.Path(os.path.expanduser(value.strip()))
    if not path.is_file():
        print(f"✗ 载体不存在：{path}（声称固化了，但文件没有）", file=sys.stderr)
        sys.exit(1)
    if not os.access(path, os.X_OK):
        print(f"✗ 载体不可执行：{path}（无法被调用 = 等于没固化）", file=sys.stderr)
        sys.exit(1)
    carrier = f"`{value.strip()}`"
else:
    reason = value.strip()
    if len(reason) < 6:
        print("✗ prompt-only 的理由太短：裸标记不构成判断，只是把红灯换成静音", file=sys.stderr)
        sys.exit(1)
    carrier = f"prompt-only（理由：{reason}）"

target = d / f"{slug}.md"
if target.exists():
    print(f"✗ 已存在：{target}（改它请直接编辑，避免两份同义卡片）", file=sys.stderr)
    sys.exit(2)

target.write_text(f'''# {slug}

- **固化载体**：{carrier}
- **形态**：{form.strip()}
- **判据缺失**：
- **后果**：
- **scope**: 全局

## 判据

（这条约束什么时候该被触发、怎么判"违反了"）

## 反面清单

| 做法 | 为什么不行 |
|---|---|
|  |  |

## 关联

- 机械化边界：`~/.ai/harness/topics/mechanization-boundary.md`
- 载体审计：`~/.ai/gates/check-mechanization.sh`
''', encoding="utf-8")
print(f"  + 已建卡：memory/feedback/{slug}.md（载体：{carrier[:40]}）")
print("  · 剩下的三段（判据缺失 / 后果 / 判据 / 反面清单）MUST 由你补齐——内容不代写")
print("card-new: OK")
PY
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-card-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        mkdir -p "$TMP/memory/feedback"
        fail=0
        say() { printf '  %s %s\n' "$1" "$2"; }
        C() { AI_DIR="$TMP" bash "${BASH_SOURCE[0]}" "$@" >/dev/null 2>&1; }

        C demo-ok "某个坑" --carrier "${BASH_SOURCE[0]}" && [ -f "$TMP/memory/feedback/demo-ok.md" ] \
            && say ✓ "正向·带可执行载体建卡成功" || { say ✗ "正向·建卡失败"; fail=1; }
        grep -q '^\- \*\*固化载体\*\*：`' "$TMP/memory/feedback/demo-ok.md" \
            && say ✓ "正向·载体行写成反引号路径" || { say ✗ "正向·载体行缺失"; fail=1; }
        C demo-po "某个坑" --prompt-only "属于措辞取舍，无法机械判定" && [ -f "$TMP/memory/feedback/demo-po.md" ] \
            && say ✓ "正向·prompt-only（带理由）建卡成功" || { say ✗ "正向·prompt-only 建卡失败"; fail=1; }

        C demo-none "某个坑" && { say ✗ "反向·不回答能否脚本化却建成了卡"; fail=1; } || say ✓ "反向·缺载体声明按预期被拒"
        C demo-bad "某个坑" --carrier "/nonexistent/x.sh" && { say ✗ "反向·不存在的载体未被拒"; fail=1; } || say ✓ "反向·载体不存在按预期被拒"
        C demo-short "某个坑" --prompt-only "不行" && { say ✗ "反向·理由过短未被拒"; fail=1; } || say ✓ "反向·prompt-only 理由过短按预期被拒"
        C demo-ok "某个坑" --carrier "${BASH_SOURCE[0]}" && { say ✗ "反向·同名卡片未被拒"; fail=1; } || say ✓ "反向·同名卡片按预期被拒"

        if [ "$fail" -eq 0 ]; then echo "card-new: OK（自检 7 条全部按预期）"; exit 0; fi
        echo "card-new: FAIL（自检未通过）"; exit 1 ;;
esac

[ "$#" -ge 2 ] || { usage >&2; exit 2; }
SLUG="$1"; FORM="$2"; shift 2
MODE=""; VALUE=""
while [ "$#" -gt 0 ]; do
    case "$1" in
        --carrier)     MODE="carrier";     VALUE="${2:-}"; shift 2 ;;
        --prompt-only) MODE="prompt-only"; VALUE="${2:-}"; shift 2 ;;
        *) echo "✗ 未知参数：$1" >&2; exit 2 ;;
    esac
done

create_card "$SLUG" "$FORM" "$MODE" "$VALUE"
