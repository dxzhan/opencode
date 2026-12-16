#!/usr/bin/env bash
# long-run.sh —— 长任务心跳包装器（规则见 ~/.ai/memory/feedback/long-task-progress.md）
#
# 作用：把「跑一条长命令」变成「跑命令 + 每 N 秒一行可核验心跳」。
#   子进程输出照常实时透传到 stdout（可重定向进日志）；
#   心跳打到 **stderr**，所以 `long-run.sh -- cmd > log 2>&1` 时心跳也在日志里，
#   既能看到进度，也让「日志 mtime 是否推进」成为可核验的存活证据（HB-2）。
#
# 用法：
#   long-run.sh [--interval N] [--progress '获取进度的命令'] -- <命令...>
#   例：long-run.sh --interval 60 --progress 'grep -c "^\\[run-all\\]" /tmp/e2e.log' -- bash test/e2e/run-all.sh
#
# 环境变量：LONG_RUN_INTERVAL 默认间隔（秒，默认 60）
# 退出码：**透传**子进程退出码（MUST NOT 吞成 0 —— 吞掉就是「不可伪装成成功」的反面）
set -uo pipefail

INTERVAL="${LONG_RUN_INTERVAL:-60}"
PROGRESS_CMD=""

while [ $# -gt 0 ]; do
    case "$1" in
        --interval)   INTERVAL="${2:?--interval 需要参数}"; shift 2 ;;
        --interval=*) INTERVAL="${1#*=}"; shift ;;
        --progress)   PROGRESS_CMD="${2:?--progress 需要参数}"; shift 2 ;;
        --progress=*) PROGRESS_CMD="${1#*=}"; shift ;;
        --)           shift; break ;;
        -h|--help)    sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *)            break ;;
    esac
done

if [ $# -eq 0 ]; then
    echo "long-run.sh: 缺少命令（用法：long-run.sh [--interval N] -- <命令...>）" >&2
    exit 2
fi
case "$INTERVAL" in
    ''|*[!0-9]*) echo "long-run.sh: --interval 必须是正整数（当前 '$INTERVAL'）" >&2; exit 2 ;;
esac
if [ "$INTERVAL" -lt 1 ]; then
    echo "long-run.sh: --interval 必须 >= 1（当前 $INTERVAL）" >&2; exit 2
fi

OUT="$(mktemp "${TMPDIR:-/tmp}/long-run.XXXXXX")" || { echo "long-run.sh: 无法创建临时文件" >&2; exit 2; }
TP=""
trap 'kill "${TP:-}" 2>/dev/null; rm -f "$OUT"' EXIT

start="$(date +%s)"
"$@" >"$OUT" 2>&1 &
child=$!

# 实时透传：--pid 让 tail 在子进程结束后自行退出（不会永久挂住）
tail -n +1 -f --pid="$child" "$OUT" 2>/dev/null &
TP=$!

hb=0
while kill -0 "$child" 2>/dev/null; do
    # 分段睡，子进程先结束时立刻醒来，不白等满一个心跳间隔
    sleep "$INTERVAL" &
    sp=$!
    while kill -0 "$sp" 2>/dev/null; do
        if ! kill -0 "$child" 2>/dev/null; then
            kill "$sp" 2>/dev/null
            break
        fi
        sleep 0.2
    done
    wait "$sp" 2>/dev/null
    kill -0 "$child" 2>/dev/null || break

    now="$(date +%s)"
    elapsed=$((now - start))
    mt="$(stat -c %Y "$OUT" 2>/dev/null || echo "$now")"
    age=$((now - mt))
    lines="$(wc -l < "$OUT" 2>/dev/null | tr -d ' ')"
    extra=""
    if [ -n "$PROGRESS_CMD" ]; then
        p="$(bash -c "$PROGRESS_CMD" 2>/dev/null | head -1)"
        [ -n "$p" ] && extra=" 进度=$p"
    fi
    printf '[hb] elapsed=%ds 子进程输出=%s 行 日志最后更新=%ds 前%s\n' \
        "$elapsed" "${lines:-0}" "$age" "$extra" >&2
    hb=$((hb + 1))
done

wait "$child"; rc=$?

# 等 tail 把最后几行刷出来（最多 5s），再收掉
i=0
while kill -0 "$TP" 2>/dev/null && [ "$i" -lt 50 ]; do
    sleep 0.1
    i=$((i + 1))
done
kill "$TP" 2>/dev/null
TP=""

elapsed=$(($(date +%s) - start))
echo "[hb] done elapsed=${elapsed}s rc=${rc} 心跳=${hb} 次" >&2
exit "$rc"
