#!/usr/bin/env bash
# 门禁：用户原话记录的完整性（倒序 / 按周归档 / 去重）
#
# 判据来源：~/.ai/skills/talk-log/SKILL.md 的三条硬口径。
# 实际判定交给 `~/.ai/scripts/talk-log.sh check`（工具与门禁同一段代码 ⇒ 不会两边漂移）。
#
# 判据：
#   A talk.md 条目时间戳 MUST 倒序（最新在上）
#   B MUST NOT 有早于 7 天仍未归档的条目
#   C 归档文件名 MUST 是该周周一，条目的日期 MUST 落在该周内
#   D 相同原话 MUST 只出现一次（跨 talk.md 与归档一起算）
#
# 范围：本项目未建立 talk.md 时**通过并披露**（未启用 ≠ 违规）；
#       判定不了（项目根找不到 / 脚本缺失）⇒ exit 2，不冒充通过。
#
# 契约（~/.ai/gates/CONTRACT.md）：check-talk-log.sh｜无参数｜0=通过 1=有问题｜check-talk-log: OK
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
TOOL="$AI/scripts/talk-log.sh"

echo "── 用户原话记录 ──"

if [ ! -x "$TOOL" ]; then
    echo "  ✗ 判据不可得：找不到可执行的 $TOOL" >&2
    echo "check-talk-log: ERROR" >&2
    exit 2
fi

out="$(bash "$TOOL" check 2>&1)"; rc=$?
printf '%s\n' "$out" | sed 's/^/  /'

case "$rc" in
    0) echo "check-talk-log: OK"; exit 0 ;;
    1) echo "check-talk-log: FAIL"; exit 1 ;;
    *) echo "check-talk-log: ERROR（判据不可得）" >&2; exit 2 ;;
esac
