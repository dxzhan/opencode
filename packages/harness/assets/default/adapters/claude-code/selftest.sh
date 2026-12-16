#!/usr/bin/env bash
# Claude Code adapter 自检（不需要 claude 会话、不需要模型、不写用户 settings）
#
# 证什么：① 正控 deny（TOOL/DESTRUCTIVE）② 反向 allow 不阻断
#         ③ 边界：非 shell 工具不惊动 ④ 降级：网关缺失 ⇒ exit 0 + stderr（非阻断）
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/hook.sh"
REPO="${REPO_ROOT:-$PWD}"
pass=0; fail=0

ck() { # <说明> <期望含> <期望不含> <事件 JSON> [环境前缀]
    local label="$1" want="$2" ban="$3" ev="$4"
    local out rc
    out="$(printf '%s' "$ev" | bash "$HOOK" 2>&1)"; rc=$?
    local ok=1 why=""
    [ "$rc" -eq 0 ] || { ok=0; why="rc=$rc"; }
    if [ -n "$want" ] && ! printf '%s' "$out" | grep -qF -- "$want"; then ok=0; why="$why 缺:$want"; fi
    if [ -n "$ban" ] && printf '%s' "$out" | grep -qF -- "$ban"; then ok=0; why="$why 多:$ban"; fi
    if [ "$ok" = 1 ]; then pass=$((pass+1)); echo "  ✓ $label"
    else fail=$((fail+1)); echo "  ✗ $label（$why）"; printf '%s\n' "$out" | head -3 | sed 's/^/      /'; fi
}

echo "claude-code adapter 自检（repo: $REPO）"
ck "正控：sed -i 本仓 ⇒ permissionDecision=deny" \
   '"permissionDecision": "deny"' "" \
   '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"sed -i '"'"'s/a/b/'"'"' AGENTS.md"},"cwd":"'"$REPO"'","session_id":"selftest"}'

ck "正控：git clean -fd ⇒ DESTRUCTIVE deny" \
   'ai-rules/DESTRUCTIVE' "" \
   '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git clean -fd"},"cwd":"'"$REPO"'","session_id":"selftest"}'

ck "反向：git status ⇒ 无输出、不阻断" \
   "" '"deny"' \
   '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"git status --short"},"cwd":"'"$REPO"'","session_id":"selftest"}'

ck "边界：非 shell 工具（Read）不惊动" \
   "" '"deny"' \
   '{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"AGENTS.md"},"cwd":"'"$REPO"'","session_id":"selftest"}'

ck "边界：PowerShell 也算 shell（映射成 shell）" \
   'ai-rules/DESTRUCTIVE' "" \
   '{"hook_event_name":"PreToolUse","tool_name":"PowerShell","tool_input":{"command":"git reset --hard"},"cwd":"'"$REPO"'","session_id":"selftest"}'

# ④ 降级：网关缺失 ⇒ exit 0 + stderr，不阻断
out="$(printf '%s' '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"sed -i x AGENTS.md"}}' \
      | AI_RULE_BRIDGE=/nonexistent/bridge.py bash "$HOOK" 2>&1)"; rc=$?
if [ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "网关缺失"; then
    pass=$((pass+1)); echo "  ✓ 降级：网关缺失 ⇒ exit 0 + 可见告警（非阻断）"
else
    fail=$((fail+1)); echo "  ✗ 降级：网关缺失处理不对（rc=$rc）"; printf '%s\n' "$out" | sed 's/^/      /'
fi

echo "claude-code adapter 自检：$pass 通过 / $fail 失败"
[ "$fail" -eq 0 ]
