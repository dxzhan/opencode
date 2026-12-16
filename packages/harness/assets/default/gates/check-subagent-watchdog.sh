#!/usr/bin/env bash
# 门禁：subagent 超时看门狗存在、可机械判定、且已接进 review-panel 流程。
# 范围声明：只校验「工具存在 + 自检正反样本通过 + 接线证据」，
#         不证明每次派发都真的启动了看门狗（那是执行层，由 dispatch-log 留痕）。
set -uo pipefail

WATCHDOG="$HOME/.ai/scripts/subagent-watchdog.sh"
CHECKPOINT="$HOME/.ai/scripts/subagent-checkpoint.sh"
SKILL="$HOME/.ai/skills/review-panel/SKILL.md"
CARD="$HOME/.ai/memory/feedback/subagent-dispatch-watchdog.md"
fail=0

if [[ ! -x "$WATCHDOG" ]]; then
    echo "✗ 看门狗脚本缺失或不可执行：$WATCHDOG"
    exit 1
fi

if [[ ! -x "$CHECKPOINT" ]]; then
    echo "✗ 检查点脚本缺失或不可执行：$CHECKPOINT（无法断点续作）"
    exit 1
fi

out=$(bash "$WATCHDOG" --self-test 2>&1)
rc=$?
echo "$out"
if [[ $rc -ne 0 ]]; then
    echo "✗ 看门狗自检失败（正控/反向样本未全过）"
    fail=1
fi

if ! grep -qF 'subagent-watchdog.sh' "$SKILL" 2>/dev/null; then
    echo "✗ review-panel SKILL.md 未引用看门狗脚本（只写提示词 = 没接线）"
    fail=1
fi

if [[ ! -f "$CARD" ]]; then
    echo "✗ 行为卡片缺失：$CARD"
    fail=1
fi

echo "subagent-watchdog wiring: $([ $fail -eq 0 ] && echo OK || echo FAIL)"
exit "$fail"
