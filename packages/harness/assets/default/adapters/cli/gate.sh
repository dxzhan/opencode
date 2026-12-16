#!/usr/bin/env bash
# 通用 CLI/CI adapter：任意 harness 只要能把工具事件写成**统一事件 JSON** 喂进来就能复用。
#
#   统一事件：{"tool":"shell","input":{"command":"..."},"cwd":"...","root":"...","session":"..."}
#   退出码：0=放行 / 2=拒绝（理由在 stderr）—— 这是多数 hook 与 CI 都能读的信号
#
# 用法：
#   echo '{"tool":"shell","input":{"command":"git clean -fd"},"root":"."}' | cli/gate.sh
#   # 或放进任意 CI 的 pre-step
set -uo pipefail
BRIDGE="${AI_RULE_BRIDGE:-$HOME/.ai/engine/bridge.py}"
if [ ! -f "$BRIDGE" ]; then
    echo "[ai-rules] 网关缺失：$BRIDGE（本次未判定，非阻断）" >&2
    exit 0
fi
exec python3 "$BRIDGE" --exit-code
