#!/usr/bin/env bash
# subagent 派发兜底看门狗（L1 机械判据）
#
# 为什么存在：subagent 后台派发可能长时间无回执（实测 `Timed out waiting for
# response headers` 两连失败，期间会话停住、人只能被动等）。「等回执」必须
# 有可机械判定的超时与落盘证据，MUST NOT 只写在提示词里（core-rules §零）。
#
# 用法：
#   ~/.ai/scripts/subagent-watchdog.sh --dir <evidence-dir> --role <角色名> \
#       --timeout-min <N> [--interval-sec <S>] [--expect <回执文件>] \
#       [--max-attempts N]
#   --expect 用于「同角色重试」：角色名/超时标记可换（critic-retry），
#   但回执文件仍是 <role>.md，否则重试成功也会被误判 TIMEOUT（2026-11-26 实测）。
#   --max-attempts 启用**自动重新拉起**：超时时若 `<dir>/<role>.attempt` < N，
#   写 `<dir>/<role>.RELAUNCH`（含 sessionID 与下次 attempt）并退出 4，
#   由宿主按 checkpoint 用同一 sessionID 续作；达到上限才写 TIMEOUT 退出 2。
#   ~/.ai/scripts/subagent-watchdog.sh --self-test
#
# 退出码（封闭输出集）：
#   0 = 角色原文已落盘（`<dir>/<role>.md` 存在）—— 回执到达，可继续裁决
#   2 = 超时且重新拉起步数用尽：写 `<dir>/<role>.TIMEOUT` —— 记未覆盖、停止等待
#   3 = 派发失败：写 `<dir>/<role>.FAILED` 已由落盘方标记 —— 同上
#   4 = 超时但可重新拉起：写 `<dir>/<role>.RELAUNCH` —— 宿主 MUST 按 checkpoint 续作
#   1 = 参数错误
#
# 心跳：每轮打印 `[hb]`，间隔 ≤60s，满足长任务可核验心跳判据。

set -uo pipefail

DIR=''
ROLE=''
EXPECT=''
TIMEOUT_MIN=5
INTERVAL=15
MAX_ATTEMPTS=0   # 0 = 只探测，不自动拉起（向后兼容）

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dir) DIR="$2"; shift 2 ;;
        --role) ROLE="$2"; shift 2 ;;
        --expect) EXPECT="$2"; shift 2 ;;
        --timeout-min) TIMEOUT_MIN="$2"; shift 2 ;;
        --interval-sec) INTERVAL="$2"; shift 2 ;;
        --max-attempts) MAX_ATTEMPTS="$2"; shift 2 ;;
        --self-test)
            TMPDIR_W=$(mktemp -d /tmp/opencode/subagent-watchdog.XXXXXX)
            trap 'rm -rf "$TMPDIR_W"' EXIT
            # 正控：回执已落盘 ⇒ 0
            touch "$TMPDIR_W/role.md"
            "$0" --dir "$TMPDIR_W" --role role --timeout-min 1 --interval-sec 1 >/dev/null
            rc_ok=$?
            # 重试正控：角色名换成 role-retry，但回执文件仍是 role.md ⇒ 0
            "$0" --dir "$TMPDIR_W" --role role-retry --expect "$TMPDIR_W/role.md" \
                --timeout-min 1 --interval-sec 1 >/dev/null
            rc_expect=$?
            # 失败标记 ⇒ 3
            rm -f "$TMPDIR_W/role.md"
            : > "$TMPDIR_W/role.FAILED"
            "$0" --dir "$TMPDIR_W" --role role --timeout-min 1 --interval-sec 1 >/dev/null
            rc_failed=$?
            # 反向样本：无回执 + 1s 超时 ⇒ 2 且 TIMEOUT 文件落盘
            rm -f "$TMPDIR_W/role.FAILED" "$TMPDIR_W/role.TIMEOUT"
            "$0" --dir "$TMPDIR_W" --role role --timeout-min 0.02 --interval-sec 1 >/dev/null
            rc_timeout=$?
            [[ -f "$TMPDIR_W/role.TIMEOUT" ]] && has_marker=1 || has_marker=0
            # 自动拉起：attempt 未达上限 ⇒ 4 且写 RELAUNCH（不写 TIMEOUT）
            rm -f "$TMPDIR_W/role.TIMEOUT" "$TMPDIR_W/role.RELAUNCH"
            echo 0 > "$TMPDIR_W/role.attempt"
            echo 'ses_test' > "$TMPDIR_W/role.session"
            "$0" --dir "$TMPDIR_W" --role role --timeout-min 0.02 --interval-sec 1 \
                --max-attempts 1 >/dev/null
            rc_relaunch=$?
            [[ -f "$TMPDIR_W/role.RELAUNCH" ]] && has_relaunch=1 || has_relaunch=0
            # 拉起上限用尽 ⇒ 2 且写 TIMEOUT
            rm -f "$TMPDIR_W/role.TIMEOUT" "$TMPDIR_W/role.RELAUNCH"
            echo 1 > "$TMPDIR_W/role.attempt"
            "$0" --dir "$TMPDIR_W" --role role --timeout-min 0.02 --interval-sec 1 \
                --max-attempts 1 >/dev/null
            rc_exhausted=$?
            [[ -f "$TMPDIR_W/role.TIMEOUT" ]] && has_exhausted=1 || has_exhausted=0
            printf 'self-test: ok=%s expect=%s failed=%s timeout=%s marker=%s relaunch=%s/%s exhausted=%s/%s\n' \
                "$rc_ok" "$rc_expect" "$rc_failed" "$rc_timeout" "$has_marker" \
                "$rc_relaunch" "$has_relaunch" "$rc_exhausted" "$has_exhausted"
            if [[ $rc_ok -eq 0 && $rc_expect -eq 0 && $rc_failed -eq 3 \
                  && $rc_timeout -eq 2 && $has_marker -eq 1 \
                  && $rc_relaunch -eq 4 && $has_relaunch -eq 1 \
                  && $rc_exhausted -eq 2 && $has_exhausted -eq 1 ]]; then
                echo 'subagent-watchdog self-test: OK'
                exit 0
            fi
            echo 'subagent-watchdog self-test: FAIL' >&2
            exit 1
            ;;
        *) echo "unknown arg: $1" >&2; exit 1 ;;
    esac
done

if [[ -z "$DIR" || -z "$ROLE" ]]; then
    echo "MUST give --dir and --role (or --self-test)" >&2
    exit 1
fi

# 防止心跳间隔违反长任务判据
if [[ "$INTERVAL" -gt 60 ]]; then INTERVAL=60; fi

EXPECTED="${EXPECT:-$DIR/$ROLE.md}"
FAILED="$DIR/$ROLE.FAILED"
MARKER="$DIR/$ROLE.TIMEOUT"

# bc 不一定存在；用 awk 做浮点超时换算（分钟 → 秒）
DELAY=$(awk -v m="$TIMEOUT_MIN" 'BEGIN { printf "%.0f", m * 60 }')
if [[ "$DELAY" -lt 1 ]]; then DELAY=1; fi

START=$(date +%s)
DEADLINE=$((START + DELAY))

while :; do
    if [[ -f "$EXPECTED" ]]; then
        echo "WATCHDOG OK: $EXPECTED"
        exit 0
    fi
    if [[ -f "$FAILED" ]]; then
        echo "WATCHDOG FAILED: $FAILED"
        exit 3
    fi
    NOW=$(date +%s)
    if [[ "$NOW" -ge "$DEADLINE" ]]; then
        attempts=0
        [[ -f "$DIR/$ROLE.attempt" ]] && attempts=$(cat "$DIR/$ROLE.attempt" 2>/dev/null || echo 0)
        session=''
        [[ -f "$DIR/$ROLE.session" ]] && session=$(cat "$DIR/$ROLE.session" 2>/dev/null || true)
        if [[ "$MAX_ATTEMPTS" -gt 0 && "$attempts" -lt "$MAX_ATTEMPTS" ]]; then
            next=$((attempts + 1))
            echo "$next" > "$DIR/$ROLE.attempt"
            printf 'RELAUNCH at %s; role=%s; attempt=%s/%s; session=%s; 处理=宿主 MUST 用同一 sessionID 续作（断点续作），不得重头再来\n' \
                "$(date -Is)" "$ROLE" "$next" "$MAX_ATTEMPTS" "$session" > "$DIR/$ROLE.RELAUNCH"
            echo "WATCHDOG RELAUNCH: $DIR/$ROLE.RELAUNCH (attempt $next/$MAX_ATTEMPTS, session=$session)"
            exit 4
        fi
        printf 'TIMEOUT at %s after %ss (%s min); role=%s; attempts=%s/%s; 处理=记未覆盖并停止等待，不重试循环\n' \
            "$(date -Is)" "$DELAY" "$TIMEOUT_MIN" "$ROLE" "$attempts" "$MAX_ATTEMPTS" > "$MARKER"
        echo "WATCHDOG TIMEOUT: $MARKER"
        exit 2
    fi
    echo "[hb] waiting=$ROLE elapsed=$((NOW - START))s deadline=${DELAY}s"
    sleep "$INTERVAL"
done
