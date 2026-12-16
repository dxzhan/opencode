#!/usr/bin/env bash
# subagent 派发检查点（配合 subagent-watchdog.sh 的 --max-attempts 自动拉起）
#
# 为什么存在：subagent 可能「停下」而没有任何回执。只看门狗只能判超时，
# 不能续作；本脚本把「续作所需的最小状态」落盘：sessionID、attempt、期望回执路径。
# 看门狗超时时读这些文件，写 RELAUNCH（exit 4）；宿主据此用**同一 sessionID**
# 发续作提示，而不是重头再来。
#
# 用法：
#   ~/.ai/scripts/subagent-checkpoint.sh --dir <evidence-dir> --role <role> \
#       --session <ses_xxx> [--prompt-file <file>] [--reset]
#   ~/.ai/scripts/subagent-checkpoint.sh --dir <dir> --role <role> --show
#
# 文件约定（全部在 <dir> 下）：
#   <role>.session   subagent 会话 id（续作必须复用）
#   <role>.attempt   已经重新拉起的次数（0 = 首次派发）
#   <role>.prompt    原始/续作提示（可选；便于重入时复述）
#   <role>.md        角色回执（由角色产出，看门狗的成功判据）
#   <role>.RELAUNCH  看门狗写：可重新拉起
#   <role>.TIMEOUT   看门狗写：拉起步数用尽/未启用拉起

set -uo pipefail

DIR=''
ROLE=''
SESSION=''
PROMPT_FILE=''
RESET=0
SHOW=0

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dir) DIR="$2"; shift 2 ;;
        --role) ROLE="$2"; shift 2 ;;
        --session) SESSION="$2"; shift 2 ;;
        --prompt-file) PROMPT_FILE="$2"; shift 2 ;;
        --reset) RESET=1; shift ;;
        --show) SHOW=1; shift ;;
        *) echo "unknown arg: $1" >&2; exit 1 ;;
    esac
done

if [[ -z "$DIR" || -z "$ROLE" ]]; then
    echo "MUST give --dir and --role" >&2
    exit 1
fi

if [[ $SHOW -eq 1 ]]; then
    printf 'role=%s\n' "$ROLE"
    for f in session attempt prompt RELAUNCH TIMEOUT; do
        if [[ -f "$DIR/$ROLE.$f" ]]; then
            printf '%s: %s\n' "$f" "$(head -c 400 "$DIR/$ROLE.$f" 2>/dev/null | tr '\n' ' ')"
        else
            printf '%s: <none>\n' "$f"
        fi
    done
    exit 0
fi

if [[ -z "$SESSION" && $RESET -eq 0 ]]; then
    echo "MUST give --session (or --reset/--show)" >&2
    exit 1
fi

mkdir -p "$DIR"
[[ -n "$SESSION" ]] && printf '%s\n' "$SESSION" > "$DIR/$ROLE.session"
[[ -n "$PROMPT_FILE" && -f "$PROMPT_FILE" ]] && cp "$PROMPT_FILE" "$DIR/$ROLE.prompt"
if [[ $RESET -eq 1 ]]; then
    printf '0\n' > "$DIR/$ROLE.attempt"
    rm -f "$DIR/$ROLE.RELAUNCH" "$DIR/$ROLE.TIMEOUT"
fi
[[ ! -f "$DIR/$ROLE.attempt" ]] && printf '0\n' > "$DIR/$ROLE.attempt"

echo "checkpoint: $DIR/$ROLE.{session,attempt,prompt} ready"
