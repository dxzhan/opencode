#!/usr/bin/env bash
# event-add.sh — 追加一条当日事件到 `.ai/memory/project/daily/<今天>.jsonl`
#
# ── 为什么需要它 ────────────────────────────────────────────────
# 以前每条事件都是模型现场写 10~15 行 python heredoc：拼 uuid、取带时区的 ISO 时间戳、
# JSON 转义（引号/换行/反斜杠）。这类**固定逻辑**出错率不低（漏转义 → 文件坏掉，
# 而 jsonl 坏了会让后续所有 Read/解析失败），且每次都要花 token。
# 本脚本把"定格式、算时间、转义、首行 boot 记录"全部接过去；**事件内容仍由模型写**。
#
# ── 用法 ──────────────────────────────────────────────────────
#   event-add.sh <kind> "<summary>" ["<detail>"]
#   event-add.sh --self-test
#   event-add.sh --help
#
# kind 建议取值（不强制，便于以后聚合）：implementation / fix / lesson / experiment /
# commit / verification / refactor / decision
#
# 环境变量：EVENT_ROOT（默认按项目根解析）——仅供自检与迁移脚本覆盖。
# 退出码：0 成功 / 1 内容不合法 / 2 判据不可得
# 成功最后一行固定 `event-add: OK`

set -uo pipefail

usage() { sed -n '2,20p' "${BASH_SOURCE[0]}"; }

detect_proj() {
    local root cur
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) root="$AI_PROJECT" ;; *) root="$PWD/$AI_PROJECT" ;; esac
        [ -f "$root/.ai/STACKS.md" ] || return 2
        printf %s "$root"; return 0
    fi
    cur="$(cd "$PWD" 2>/dev/null && pwd -P)" || return 1
    while :; do
        if [ -f "$cur/.ai/STACKS.md" ]; then printf %s "$cur"; return 0; fi
        [ "$cur" = "/" ] && break
        cur="$(dirname "$cur")"
    done
    return 1
}

resolve_root() {
    if [ -n "${EVENT_ROOT:-}" ]; then ROOT="$EVENT_ROOT"; return 0; fi
    ROOT="$(detect_proj)"; local drc=$?
    [ "$drc" -eq 2 ] && { echo "✗ AI_PROJECT 无效（缺 .ai/STACKS.md）" >&2; return 2; }
    if [ "$drc" -ne 0 ] || [ -z "$ROOT" ]; then
        echo "✗ 判据不可得：未检测到项目根（在项目内运行，或 export AI_PROJECT=<项目根>）" >&2
        return 2
    fi
    return 0
}

add_event() { # <root> <kind> <summary> <detail>
python3 - "$1" "$2" "$3" "${4:-}" <<'PY'
import json, sys, pathlib, uuid, datetime

root, kind, summary, detail = pathlib.Path(sys.argv[1]), sys.argv[2].strip(), sys.argv[3].strip(), sys.argv[4].strip()
if not kind or not summary:
    print("✗ kind 与 summary 都不能为空", file=sys.stderr)
    sys.exit(1)

now = datetime.datetime.now().astimezone().replace(microsecond=0)
day = now.date().isoformat()
path = root / ".ai" / "memory" / "project" / "daily" / f"{day}.jsonl"
path.parent.mkdir(parents=True, exist_ok=True)

boot_needed = (not path.is_file()) or (path.stat().st_size == 0)
with path.open("a", encoding="utf-8") as fh:
    if boot_needed:
        # 当日文件首行固定是 boot 记录（项目启动协议要求）；由工具补齐，模型不必记这件事
        fh.write(json.dumps({"type": "boot", "uuid": uuid.uuid4().hex,
                             "timestamp": now.isoformat(), "boot_confirmed": True},
                            ensure_ascii=False) + "\n")
    record = {"type": "event", "uuid": uuid.uuid4().hex, "timestamp": now.isoformat(),
              "kind": kind, "summary": summary}
    if detail:
        record["detail"] = detail
    fh.write(json.dumps(record, ensure_ascii=False) + "\n")

print(f"  + {day} [{kind}] {summary[:40]}{'…' if len(summary) > 40 else ''}")
print("event-add: OK")
PY
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-event-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        fail=0
        say() { printf '  %s %s\n' "$1" "$2"; }

        EVENT_ROOT="$TMP" bash "${BASH_SOURCE[0]}" lesson "含\"引号\"与\\反斜杠的摘要" $'多行\n详情' >/dev/null 2>&1 \
            && say ✓ "正向·写入成功" || { say ✗ "正向·写入失败"; fail=1; }
        f="$(ls "$TMP"/.ai/memory/project/daily/*.jsonl 2>/dev/null | head -1)"
        [ -n "$f" ] && say ✓ "正向·当日文件已建立" || { say ✗ "正向·当日文件缺失"; fail=1; }
        python3 - "$f" <<'PY' && say ✓ "正向·首行是 boot 且 JSON 全部可解析" || { say ✗ "正向·JSON/boot 校验失败"; fail=1; }
import json, sys, pathlib
lines = [l for l in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").splitlines() if l.strip()]
assert lines, "空文件"
boot = json.loads(lines[0])
assert boot.get("type") == "boot" and boot.get("boot_confirmed") is True, "首行不是 boot"
events = [json.loads(l) for l in lines[1:]]
assert events and events[0]["type"] == "event", "缺 event"
assert events[0]["detail"].startswith("多行"), "多行 detail 被破坏"
assert "引号" in events[0]["summary"], "特殊字符被破坏"
PY
        EVENT_ROOT="$TMP" bash "${BASH_SOURCE[0]}" fix "第二条" >/dev/null 2>&1
        n=$(wc -l < "$f")
        [ "$n" -eq 3 ] && say ✓ "正向·第二条事件追加（boot + 2 event）" || { say ✗ "正向·追加后行数=$n（期望 3）"; fail=1; }

        EVENT_ROOT="$TMP" bash "${BASH_SOURCE[0]}" "" "" >/dev/null 2>&1 && { say ✗ "反向·空摘要未被拒"; fail=1; } || say ✓ "反向·空摘要按预期被拒"

        if [ "$fail" -eq 0 ]; then echo "event-add: OK（自检 5 条全部按预期）"; exit 0; fi
        echo "event-add: FAIL（自检未通过）"; exit 1 ;;
esac

resolve_root || exit $?
[ "$#" -ge 2 ] || { usage >&2; exit 2; }
add_event "$ROOT" "$1" "$2" "${3:-}"
