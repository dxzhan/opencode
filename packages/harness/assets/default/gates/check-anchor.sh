#!/usr/bin/env bash
# 门禁：项目层进度锚的活性与格式（active-task.md）
#
# 判据来源：`~/.ai/SCHEMA.md` §四（格式与生命周期）+ `~/.ai/harness/handoff.md` D2/D3
#
# 失效形态（2026-10-30 实测，真实事故）：
#   锚停在 7 天前、`← 下一步` 标记行为 **0**、内容主题是上一轮已归档的 change
#   ⇒ 换会话/换模型后按启动协议读到它，必然接错活。
#   三个环节同时断：写（D2 触发点选在"会话收尾"，而真实结束方式是压缩/重启/崩溃）、
#   读（启动协议里没有"读锚"这一步，D3 的触发条件在系统里不存在）、
#   守（`check-freshness.sh` 的受管目录不含本文件——它是台账，不是设计文档）。
#   本门禁补的是**守**：让"锚失效"从"无人知道"变成"可判定的红"。
#
# 判据（4 条 + 1 条显式豁免）：
#   A1 `^## 权威进度` 恰 1 行 —— 覆盖式写入，不允许追加成两块
#   A2 `← 下一步` 恰 1 行 —— **无在途工作时**允许 0 行，但文件 MUST 显式写 `NO_PENDING_TASK`
#      （否则"忘了写下一步"与"确实没有下一步"不可区分 = 留后门）
#   A3 `状态: 进行中` ≤ 1 —— 中断栈只允许一个进行中（D2 不变式）
#   A4 `updated:` 距今 ≤ ANCHOR_MAX_DAYS（默认 7）天；声明 `NO_PENDING_TASK` 时跳过并披露
#      （锚空闲是合法状态，但不能既不写下一步又把 updated 冻在两周前还不声明）
#
# 契约（`CONTRACT.md`）：check-anchor.sh｜无参数（配置走 ANCHOR_MAX_DAYS / AI_PROJECT）｜
#   0=通过 1=有问题｜末行 `anchor: OK`
set -uo pipefail
AI="${AI_HOME:-$HOME/.ai}"
MAX_DAYS="${ANCHOR_MAX_DAYS:-7}"

# ── 项目根解析（CONTRACT.md §项目根解析：AI_PROJECT → cwd 上溯 → 跳过并披露）──
detect_proj() {
    local cur a
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) printf %s "$AI_PROJECT" ;; *) printf %s "$PWD/$AI_PROJECT" ;; esac
        return 0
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

# ── 判据主体：$1 = 锚文件路径；返回 0 通过 / 1 有问题 / 3 UNKNOWN ──
check_anchor() {
    local anchor="$1" fail=0 a1 a3 no_pending
    local proj="${PROJ:-}"

    if [ ! -f "$anchor" ]; then
        echo "  ✗ 缺锚：$anchor（项目层进度锚不可删，见 SCHEMA §四）"
        return 1
    fi

    # ── A1 ──
    a1="$(grep -c '^## 权威进度' "$anchor" || true)"
    if [ "$a1" = "1" ]; then echo "  · A1 权威进度块 1 个"; else echo "  ✗ A1 权威进度块 ${a1} 个（MUST 恰 1）"; fail=1; fi

    # 生成块提取
    local block; block="$(sed -n '/^## 权威进度/,/^## /p' "$anchor" | sed '1d' | sed '$d')"
    local generated=0; printf '%s' "$block" | grep -q 'generated-by: handoff.sh' && generated=1 || true
    local sync; sync="$(printf '%s' "$block" | grep -m1 '^- queue_sync:' | awk '{print $3}' || true)"; [ -n "$sync" ] || sync="none"

    # queue_sync=disabled → UNKNOWN rc3，不宣称通过
    if [ "$sync" = "disabled" ]; then
        echo "  · queue_sync=disabled（队列同步已禁用）"
        echo "  ✗ A2/A4 UNKNOWN：queue_sync=disabled"
        return 3
    fi

    # 队列能力 + 快照
    local qscript="$proj/scripts/work-queue.sh" capable=0 snap=""
    if [ -n "$proj" ] && [ -f "$qscript" ]; then
        if snap="$(bash "$qscript" snapshot --json 2>/dev/null)" && [ -n "$snap" ]; then capable=1;
        else
            echo "  · 队列脚本存在但 snapshot 失败/非法（UNKNOWN，不降级 legacy）"
            echo "  ✗ A2/A4 UNKNOWN：queue snapshot 不可用"; return 3; fi
    fi

    # ── A2 ──
    no_pending="$(printf '%s' "$block" | grep -cE '^- (\[ \] )?NO_PENDING_TASK' || true)"
    local no_pending_all; no_pending_all="$(grep -cE '^- (\[ \] )?NO_PENDING_TASK' "$anchor" || true)"
    if [ "$capable" = 1 ] && [ "$generated" = 1 ]; then
        # canonical `← 下一步` 在生成块内唯一；与 snapshot/`cmd_next` 一致；空队列→NO_PENDING_TASK
        local a2in a2out
        a2in="$(printf '%s' "$block" | grep -c '← 下一步' || true)"
        a2out="$(sed -n '/^## 权威进度/,/^## /p' "$anchor" | grep '← 下一步' | wc -l || true)"
        local want_next have_doing have_todo
        read -r have_doing have_todo < <(SNAP="$snap" python3 - <<'PY'
import json,os
s=json.loads(os.environ["SNAP"]); print(len(s.get("doing",[])), len(s.get("todo",[])))
PY
)
        if [ "$a2out" != "$a2in" ]; then
            echo "  ✗ A2 canonical ← 下一步 在生成块外出现或重复（块内 $a2in 块外/全文 $a2out）"; fail=1
        fi
        if [ "$have_doing" = "0" ] && [ "$have_todo" = "0" ]; then
            if [ "$no_pending" -ge 1 ] && [ "$a2in" = "0" ]; then echo "  · A2 空队列 + NO_PENDING_TASK 合法";
            else echo "  ✗ A2 空队列但无 NO_PENDING_TASK 或仍有下一步"; fail=1; fi
        else
            if [ "$a2in" = "1" ] && [ "$no_pending" = "0" ]; then echo "  · A2 下一步标记 1 行（与队列一致）";
            elif [ "$no_pending" -ge 1 ]; then echo "  ✗ A2 非空队列但写了 NO_PENDING_TASK（doing+NO_PENDING 互斥）"; fail=1;
            else echo "  ✗ A2 非空队列缺 canonical ← 下一步 或重复（块内 $a2in）"; fail=1; fi
            # id/title 与 cmd_next 一致
            local mismatch
            mismatch="$(SNAP="$snap" BLK="$block" python3 - <<'PY'
import json,os,re
s=json.loads(os.environ["SNAP"]); blk=os.environ["BLK"]
nxt = s["doing"][0] if s.get("doing") else (s["todo"][0] if s.get("todo") else None)
m = re.search(r"← 下一步[：:]\s*(\S+)\s*[|｜]\s*(.*)", blk)
if nxt is None: print("x"); raise SystemExit
if not m: print("no-marker"); raise SystemExit
if m.group(1)!=nxt["id"] or m.group(2).strip()!=nxt["title"].strip(): print("mismatch:"+m.group(1)+" vs "+nxt["id"])
PY
)"
            if [ -n "$mismatch" ]; then echo "  ✗ A2 ← 下一步 与队列不一致（$mismatch）"; fail=1; fi
        fi
    else
        # legacy（无队列能力或缺生成块）
        local a2; a2="$(grep -c '← 下一步' "$anchor" || true)"
        if [ "$a2" = "1" ]; then echo "  · A2 下一步标记 1 行（legacy）";
        elif [ "$a2" = "0" ] && [ "$no_pending_all" -ge 1 ]; then echo "  · A2 下一步 0 行（NO_PENDING_TASK，legacy）";
        else echo "  ✗ A2 下一步标记 ${a2} 行（legacy）"; fail=1; fi
    fi

    # ── A3 ──
    a3="$(grep -c '状态: 进行中' "$anchor" || true)"
    if [ "$a3" -le 1 ]; then echo "  · A3 进行中 ${a3} 条"; else echo "  ✗ A3 进行中 ${a3} 条（MUST ≤1）"; fail=1; fi

    # ── A4 ──
    if [ "$capable" = 1 ] && [ "$generated" = 1 ]; then
        # canonical state_hash 重算比对；`updated`/`generated_at` 不作新鲜度证据；不自愈
        local recorded recomputed
        recorded="$(printf '%s' "$block" | grep -m1 '^- state_hash:' | awk '{print $3}' || true)"
        recomputed="$("$AI/scripts/state-hash.sh" "$proj" 2>/dev/null || echo UNKNOWN)"
        if [ -z "$recorded" ]; then echo "  ✗ A4 缺 state_hash"; fail=1;
        elif [ "$recomputed" = "UNKNOWN" ]; then echo "  ✗ A4 state_hash 重算失败 UNKNOWN"; return 3;
        elif [ "$recorded" != "$recomputed" ]; then echo "  ✗ A4 state_hash 不符（recorded=${recorded:0:12}… recomputed=${recomputed:0:12}…）"; fail=1;
        else echo "  · A4 state_hash canonical 一致"; fi
    else
        # legacy A4（无队列能力）：updated 天数
        local upd_line no_pending_l; upd_line="$(grep -m1 '^updated:' "$anchor" || true)"
        no_pending_l="$no_pending_all"
        if [ -z "$upd_line" ]; then echo "  ✗ A4 缺 updated: 行"; fail=1;
        elif [ "$no_pending_l" -ge 1 ]; then echo "  · A4 新鲜度跳过（NO_PENDING_TASK，legacy）";
        else
            local verdict
            verdict="$(UPD="${upd_line#updated:}" MAXD="$MAX_DAYS" python3 - <<'PY'
import datetime, os, sys
raw=os.environ.get("UPD","").strip(); maxd=int(os.environ.get("MAXD","7"))
try: ts=datetime.datetime.fromisoformat(raw)
except ValueError: print("PARSE_FAIL"); sys.exit(0)
if ts.tzinfo is None: ts=ts.astimezone()
age=(datetime.datetime.now().astimezone()-ts).days
print(f"{age} {'OVER' if age>maxd else 'OK'}")
PY
)"
            case "$verdict" in
                *OVER) echo "  ✗ A4 updated 过期（legacy）"; fail=1;;
                *" OK") echo "  · A4 updated ≤${MAX_DAYS}天（legacy）";;
                *) echo "  ✗ A4 updated 无法解析（legacy）"; fail=1;;
            esac
        fi
    fi

    return "$fail"
}

# ── 自检：正控 1 + 反向 4 + 豁免 1（全部在 mktemp 内，自清理）──
self_test() {
    local tmp rc=0
    tmp="$(mktemp -d /tmp/ai-gate-XXXXXX)"; trap 'rm -rf "${tmp:-}"' EXIT
    mkdir -p "$tmp/.ai/memory"
    : > "$tmp/.ai/STACKS.md"
    local anchor="$tmp/.ai/memory/active-task.md"

    write_anchor() { # $1=updated $2=权威进度块数 $3=下一步行数 $4=进行中条数 $5=是否写 NO_PENDING_TASK
        {
            echo "# active-task"
            echo "updated: $1"
            local i
            for ((i = 0; i < $2; i++)); do echo "## 权威进度"; echo "- 行"; done
            echo "## 条目"
            for ((i = 0; i < $3; i++)); do echo "- [ ] 待办 ${i} ← 下一步"; done
            [ "${5:-0}" = "1" ] && echo "- NO_PENDING_TASK（本轮无在途工作）"
            echo "## 中断栈"
            for ((i = 0; i < $4; i++)); do echo "- t${i} | 内容 | 状态: 进行中"; done
            echo "## 恢复记录"
        } > "$anchor"
    }

    run_case() { # $1=描述 $2=期望 rc
        AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" > "$tmp/out" 2>&1
        local got=$?
        if [ "$got" = "$2" ]; then
            echo "  ✓ $1"
        else
            echo "  ✗ $1（期望 rc=$2 实际 rc=$got）"
            sed 's/^/      /' "$tmp/out"
            rc=1
        fi
    }

    local now past
    now="$(date -Iseconds)"
    past="$(date -d '-8 days' -Iseconds)"

    write_anchor "$now" 1 1 1 0; run_case "正控：合规锚通过" 0
    write_anchor "$now" 2 1 1 0; run_case "A1 反向：两个权威进度块判红" 1
    write_anchor "$now" 1 0 1 0; run_case "A2 反向：0 个下一步且未声明豁免判红" 1
    write_anchor "$now" 1 2 1 0; run_case "A2 反向：两个下一步判红" 1
    write_anchor "$now" 1 1 2 0; run_case "A3 反向：两个进行中判红" 1
    write_anchor "$past" 1 1 1 0; run_case "A4 反向：updated 8 天前判红" 1
    write_anchor "$past" 1 0 0 1; run_case "豁免：声明 NO_PENDING_TASK 时过期与 0 下一步均放行" 0
    write_anchor "$past" 1 0 0 0
    echo "- [ ] NO_PENDING_TASK（勾选表形态的声明）" >> "$anchor"
    run_case "豁免：勾选表形态（- [ ] NO_PENDING_TASK）也算声明" 0
    write_anchor "$past" 1 0 0 0
    echo "- 说明文字里提到 NO_PENDING_TASK 一词（非独立条目）" >> "$anchor"
    run_case "A2/A4 反向：正文提及 NO_PENDING_TASK 不算声明" 1

    # ── P263 严格模式：最小假队列 + 生成块 + canonical state_hash + 反向样本归因 ──
    local st="$tmp/strict"; mkdir -p "$st/.ai/memory" "$st/scripts"; : > "$st/.ai/STACKS.md"
    printf '%s' '{"doing":[{"id":"W1","kind":"chore","title":"甲","source":"-"}],"todo":[],"done":[],"done_count":0}' > "$st/snap.json"
    cat > "$st/scripts/work-queue.sh" <<'QSH'
#!/bin/sh
if [ "$1" = snapshot ] && [ "$2" = --json ]; then cat "$(dirname "$0")/../snap.json"; exit 0; fi
exit 1
QSH
    chmod +x "$st/scripts/work-queue.sh"
    local sa="$st/.ai/memory/active-task.md"
    local recorded; recorded="$("$AI/scripts/state-hash.sh" "$st" 2>/dev/null)"
    local nowiso; nowiso="$(date -Iseconds)"
    write_strict_anchor() { # $1=recorded $2=sync $3=next_line $4=no_pending $5=updated
        {
            echo "# active-task"; echo "updated: ${5:-$nowiso}"
            echo "## 权威进度"; echo "<!-- generated-by: handoff.sh -->"
            echo "- generated_at: $nowiso"; echo "- state_hash: $1"; echo "- queue_sync: ${2:-enabled}"
            echo "- queue: doing=1 todo=0 done=0"; echo "- doing: W1 | 甲"
            if [ "${4:-0}" = "1" ]; then echo "- NO_PENDING_TASK"; else echo "$3"; fi
            echo "## 条目"; echo "## 中断栈"; echo "## 恢复记录"
        } > "$sa"
    }
    run_strict() { # $1=描述 $2=期望rc $3=期望命中(可选)
        AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" > "$tmp/sout" 2>&1; local got=$?
        if [ "$got" = "$2" ] && { [ -z "${3:-}" ] || grep -qF -- "$3" "$tmp/sout"; }; then
            echo "  ✓ $1"
        else echo "  ✗ $1（期望 rc=$2 实际 rc=$got；命中 ${3:-无}）"; sed 's/^/      /' "$tmp/sout"; rc=1; fi
    }
    local NL='- [ ] ← 下一步：W1 | 甲'
    write_strict_anchor "$recorded" enabled "$NL" 0; run_strict "P263正控：严格生成块+假队列+state_hash 一致" 0 "anchor: OK"
    write_strict_anchor "$recorded" enabled "- NO_PENDING_TASK" 0; run_strict "A2反向:doing+NO_PENDING_TASK" 1 "NO_PENDING"
    write_strict_anchor "$recorded" enabled "" 1; run_strict "A2反向:非空队列写 NO_PENDING_TASK" 1 "NO_PENDING"
    write_strict_anchor "$recorded" enabled "$NL
- [ ] ← 下一步：W1 | 甲" 0; run_strict "A2反向:重复 ← 下一步" 1 "← 下一步"
    write_strict_anchor "deadbeef" enabled "$NL" 0; run_strict "A4反向:state_hash 不符" 1 "state_hash"
    write_strict_anchor "$recorded" enabled "$NL" 0 "2020-01-01T00:00:00+08:00"
    run_strict "A4:仅改 updated 不影响 A4（state_hash 不变）" 0 "anchor: OK"
    write_strict_anchor "$recorded" disabled "$NL" 0; run_strict "UNKNOWN:queue_sync=disabled" 3 "anchor: UNKNOWN"
    # 改队列但不重算 recorded → A4 红
    printf '%s' '{"doing":[],"todo":[],"done":[],"done_count":0}' > "$st/snap.json"
    write_strict_anchor "$recorded" enabled "- NO_PENDING_TASK" 0
    run_strict "A4反向:队列变更但哈希未变" 1 "state_hash"
    # queue snapshot 失败 → UNKNOWN
    printf 'not json' > "$st/snap.json"
    write_strict_anchor "$recorded" enabled "$NL" 0; run_strict "UNKNOWN:snapshot 非法" 3 "UNKNOWN"

    return "$rc"
}

if [ "${1:-}" = "--self-test" ]; then
    echo "── 进度锚门禁自检 ──"
    self_test; exit $?
fi

echo "── 项目层进度锚（active-task.md）──"
PROJ="$(detect_proj)" || true
if [ -z "${PROJ:-}" ]; then
    # 不把范围收窄编码成绿；UNKNOWN rc=3
    echo "  · 项目侧：未检测到含 .ai/STACKS.md 的项目根（在项目根运行或 export AI_PROJECT=<项目根>）"
    echo "anchor: UNKNOWN"
    exit 3
fi
echo "  · 项目根：$PROJ"
check_anchor "$PROJ/.ai/memory/active-task.md"; _rc=$?
case "$_rc" in
    0) echo "  ✅ 通过"; echo "anchor: OK"; exit 0 ;;
    3) echo "  ❌ anchor: UNKNOWN"; echo "anchor: UNKNOWN"; exit 3 ;;
    *) echo "  ❌ 锚失效：修法见 ~/.ai/harness/handoff.md（--touch 刷新 / --recover 恢复四段）"; echo "anchor: FAIL"; exit 1 ;;
esac
