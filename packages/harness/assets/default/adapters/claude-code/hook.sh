#!/usr/bin/env bash
# Claude Code adapter（PreToolUse / PostToolUse）：**只做转发**
#
# 能力全在 python：~/.ai/engine/bridge.py（阶段语义/降级）+ core.py（判定/审计）+ rules/
# 本文件只负责：找不到网关时**不阻断**（否则 Claude 的每次工具调用都会报错）。
#
# 安装（不自动改用户的 settings.json）：
#   把同目录 settings-snippet.json 的 `hooks` 合并进 ~/.claude/settings.json
#
# 契约（Claude Code 官方 hooks 文档，2026 版）：
#   stdin  {"tool_name":"Bash","tool_input":{"command":"..."},"cwd":"...","session_id":"..."}
#   stdout {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",
#                               "permissionDecisionReason":"..."}}  ⇒ 阻断
#   exit 0 + 无输出 ⇒ 无决定（走正常权限流程）
set -uo pipefail
BRIDGE="${AI_RULE_BRIDGE:-$HOME/.ai/engine/bridge.py}"
if [ ! -f "$BRIDGE" ]; then
    echo "[ai-rules] 网关缺失：$BRIDGE（本次未判定，非阻断）" >&2
    exit 0
fi
exec python3 "$BRIDGE" --harness claude-code
