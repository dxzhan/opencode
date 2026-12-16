#!/usr/bin/env bash
# 门禁：长任务心跳 —— 规则存在性 + 包装器**行为**自测（心跳数 / 退出码透传 / 快命令不刷屏）
# 判据来源：memory/feedback/long-task-progress.md（HB-1..HB-5）
# 事实来源：2026-10-27 全量 e2e 后台跑 20 分钟，回复只有「在跑，等它完成」⇒ 用户无法区分
#           「正常推进」与「卡死」，连续两次被用户指出。
# 为什么必须有行为自测：只检查「文件存在」抓不到「包装器把退出码吞成 0」这类失效
#   （core-rules §三「不可伪装成成功」）—— 2026-10-27 起本门禁真跑三次子进程。
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-long-task-progress.sh｜无参数｜0=通过 1=有问题｜long-task-progress: OK
AI="${AI_DIR:-$HOME/.ai}"
RULE="$AI/memory/feedback/long-task-progress.md"
TOOL="$AI/scripts/long-run.sh"
INDEX="$AI/harness/AGENTS.md"
fail=0

echo "── 长任务心跳（HB-1..HB-5）──"

# 项目根解析 = CONTRACT.md §项目根解析
detect_proj() {
    local root cur a
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) root="$AI_PROJECT";; *) root="$PWD/$AI_PROJECT";; esac
        [ -f "$root/.ai/STACKS.md" ] || { echo "  ✗ AI_PROJECT 无效（缺 .ai/STACKS.md）：$root" >&2; return 2; }
        printf %s "$root"; return 0
    fi
    cur="$(cd "$PWD" 2>/dev/null && pwd -P)" || return 1
    while :; do
        a="$cur/.ai"
        if [ -f "$a/STACKS.md" ] && [ "$(cd "$a" 2>/dev/null && pwd -P)" != "$(cd "$AI" 2>/dev/null && pwd -P)" ]; then
            printf %s "$cur"; return 0
        fi
        [ "$cur" = "/" ] && break
        cur="$(dirname "$cur")"
    done
    return 1
}
PROJ="$(detect_proj)"; drc=$?
[ "$drc" -eq 2 ] && exit 1
if [ -n "$PROJ" ]; then echo "  · 项目根：$PROJ"
else echo "  · 项目侧：未检测到项目根（在项目根运行或 export AI_PROJECT=<项目根>）"; fi

# ---- 判据 1：规则文件存在且五个编号条款齐全 ----
if [ ! -f "$RULE" ]; then
    echo "  ✗ 缺规则文件：$RULE"
    fail=1
else
    missing=""
    for id in HB-1 HB-2 HB-3 HB-4 HB-5; do
        grep -q "$id" "$RULE" || missing="$missing $id"
    done
    if [ -n "$missing" ]; then
        echo "  ✗ 规则缺编号条款：$missing（编号是门禁的锚点，删条款 MUST 连锚点一起废止）"
        fail=1
    else
        echo "  · 规则五项齐全（HB-1..HB-5）"
    fi
    # 「禁止裸等待」是这条规则的核心禁令，缺了等于只写了「要汇报」
    if grep -q 'MUST NOT' "$RULE" && grep -q '在等' "$RULE"; then
        echo "  · 裸等待禁令在册"
    else
        echo "  ✗ 规则未写明「禁止裸等待」禁令（只有要求没有禁止 = 可解释成「说了在跑就算汇报」）"
        fail=1
    fi
fi

# ---- 判据 2：入口索引可见（否则没人会读到它）----
if [ -f "$INDEX" ] && grep -q 'long-task-progress' "$INDEX"; then
    echo "  · harness 入口索引已登记"
else
    echo "  ✗ $INDEX 索引未登记 long-task-progress（规则找不到 = 等同于不存在）"
    fail=1
fi

# ---- 判据 3：包装器存在且可执行 ----
if [ -x "$TOOL" ]; then
    echo "  · 包装器可执行：$TOOL"
else
    echo "  ✗ 包装器缺失或不可执行：$TOOL"
    fail=1
fi

# ---- 判据 4：包装器行为自测（三项，缺一即失败）----
if [ -x "$TOOL" ]; then
    # 4a 长命令必须产出 >=2 行心跳
    HBFILE="$(mktemp "${TMPDIR:-/tmp}/chk-ltp-hb.XXXXXX")"
    LONG_RUN_INTERVAL=1 bash "$TOOL" -- bash -c 'for i in 1 2 3; do echo "tick$i"; sleep 1; done' \
        >/dev/null 2>"$HBFILE"
    hbn=$(grep -c '^\[hb\] elapsed=' "$HBFILE" 2>/dev/null || true)
    if [ "${hbn:-0}" -ge 2 ]; then
        echo "  · 3 秒命令触发心跳 ${hbn} 次（>=2）"
    else
        echo "  ✗ 3 秒命令只触发 ${hbn:-0} 次心跳（应为 >=2）——心跳没打出来，规则等于没有执行面"
        fail=1
    fi

    # 4b 退出码 MUST 透传（吞成 0 = 假装成功）
    bash "$TOOL" -- bash -c 'exit 7' >/dev/null 2>&1
    rc=$?
    if [ "$rc" -eq 7 ]; then
        echo "  · 退出码透传正确（子进程 7 ⇒ 包装器 7）"
    else
        echo "  ✗ 退出码被改写（子进程 7 ⇒ 包装器 $rc）——失败会被伪装成成功"
        fail=1
    fi

    # 4c 快命令 MUST NOT 刷屏（否则规则被嫌吵而弃用）
    NFILE="$(mktemp "${TMPDIR:-/tmp}/chk-ltp-noise.XXXXXX")"
    bash "$TOOL" -- bash -c 'echo quick' >/dev/null 2>"$NFILE"
    noisen=$(grep -c '^\[hb\] elapsed=' "$NFILE" 2>/dev/null || true)
    if [ "${noisen:-0}" -eq 0 ]; then
        echo "  · 快命令零心跳（未刷屏）"
    else
        echo "  ✗ 快命令也打了 ${noisen} 次心跳（<=60s 应当安静，否则变成噪声被绕过）"
        fail=1
    fi
    rm -f "$HBFILE" "$NFILE"

    # 4d 子进程 stdout 必须原样透传（心跳不得吃掉输出）
    out="$(bash "$TOOL" -- bash -c 'echo visible-line' 2>/dev/null)"
    if [ "$out" = "visible-line" ]; then
        echo "  · 子进程输出透传正常"
    else
        echo "  ✗ 子进程输出被改写（得到 '${out}'）"
        fail=1
    fi
fi

# ---- 判据 5：项目侧落地（检测到项目根才判）----
if [ -n "$PROJ" ]; then
    if [ -f "$PROJ/.ai/rule.md" ] && grep -q 'long-task-progress' "$PROJ/.ai/rule.md"; then
        echo "  · 项目 rule.md 已登记落地条款"
    else
        echo "  ✗ 项目 rule.md 未登记 long-task-progress（L3 未落地 ⇒ 本项目会话读不到）"
        fail=1
    fi
else
    echo "  · 项目侧检查跳过（未检测到项目根 —— 范围收窄已披露，非通过）"
fi

[ "$fail" -eq 0 ] || { echo "check-long-task-progress: FAIL"; exit 1; }
echo "long-task-progress: OK"
