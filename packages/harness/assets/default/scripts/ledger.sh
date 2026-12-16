#!/usr/bin/env bash
# ledger.sh — 待改进台账的行操作（按 ID 定位，不要求模型通读 120KB 台账）
#
# ── 为什么需要它 ────────────────────────────────────────────────
# `.ai/agents/pending-improvements.md` 只有 147 行，但**每行是一整段带证据的散文**，
# 文件 120KB（约 3 万 token）。"改一条状态"这种固定逻辑，让模型通读再整行重写，
# 既贵又容易把别的条目改坏（一次 edit 的 oldString 要包含整行）。
# 本脚本把"按 ID 定位 + 只改那一格"变成固定逻辑；**内容仍由模型写**（散文不可代笔）。
#
# ── 子命令 ──────────────────────────────────────────────────────
#   get <ID>                 打印该行原文（找不到 ⇒ exit 1，不猜）
#   status <ID> "<新状态>"    只替换「状态」列
#   append "<整行>"           追加一条（校验 7 列 + ID 不重复）
#   move <ID>                整行从活跃台账迁到 improvements-done.md（完工即迁出）
#   count                    打印两份台账的行数（廉价体检）
#   --self-test              夹具自检（正向 5 + 反向 3）
#
# 环境变量：LEDGER_ROOT（默认按项目根解析）——仅供自检/迁移脚本覆盖。
# 退出码：0 成功 / 1 目标不存在或违反契约 / 2 判据不可得
# 成功最后一行固定 `ledger: OK`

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
    if [ -n "${LEDGER_ROOT:-}" ]; then ROOT="$LEDGER_ROOT"; return 0; fi
    ROOT="$(detect_proj)"; local drc=$?
    [ "$drc" -eq 2 ] && { echo "✗ AI_PROJECT 无效（缺 .ai/STACKS.md）" >&2; return 2; }
    if [ "$drc" -ne 0 ] || [ -z "$ROOT" ]; then
        echo "✗ 判据不可得：未检测到项目根（在项目内运行，或 export AI_PROJECT=<项目根>）" >&2
        return 2
    fi
    return 0
}

core() { # <mode> <root> [id] [text]
python3 - "$1" "$2" "${3:-}" "${4:-}" <<'PY'
import sys, re, pathlib

mode, root, arg1, arg2 = sys.argv[1], pathlib.Path(sys.argv[2]), sys.argv[3], sys.argv[4]
active = root / ".ai" / "agents" / "pending-improvements.md"
done = root / ".ai" / "agents" / "improvements-done.md"
ID_RE = re.compile(r'^\s*\|\s*(P\d+)\s*\|')


def cells(line: str):
    """按**未转义**的竖线切单元格；`\\|` 属于内容，不切。"""
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|"):
        body = body[:-1]
    out, buf, i = [], [], 0
    while i < len(body):
        ch = body[i]
        if ch == "\\" and i + 1 < len(body) and body[i + 1] == "|":
            buf.append("|"); i += 2; continue
        if ch == "|":
            out.append("".join(buf).strip()); buf = []; i += 1; continue
        buf.append(ch); i += 1
    out.append("".join(buf).strip())
    return out


def join(cs) -> str:
    return "| " + " | ".join(c.replace("|", "\\|") for c in cs) + " |"


def locate(path: pathlib.Path, pid: str):
    if not path.is_file():
        return None, None
    lines = path.read_text(encoding="utf-8").split("\n")
    for i, line in enumerate(lines):
        m = ID_RE.match(line)
        if m and m.group(1) == pid:
            return lines, i
    return lines, None


def do_get():
    lines, idx = locate(active, arg1)
    if idx is None:
        lines, idx = locate(done, arg1)
        where = "improvements-done.md"
    else:
        where = "pending-improvements.md"
    if idx is None:
        print(f"✗ 台账里没有 {arg1}（本工具不猜、不模糊匹配）", file=sys.stderr)
        return 1
    print(f"# {where}:{idx + 1}")
    print(lines[idx])
    print("ledger: OK")
    return 0


def do_status():
    lines, idx = locate(active, arg1)
    if idx is None:
        print(f"✗ 活跃台账里没有 {arg1}", file=sys.stderr)
        return 1
    cs = cells(lines[idx])
    if len(cs) < 3:
        print(f"✗ {arg1} 的行不是 7 列格式（实际 {len(cs)} 列），拒绝改", file=sys.stderr)
        return 1
    old = cs[2]
    cs[2] = arg2.strip()
    lines[idx] = join(cs)
    active.write_text("\n".join(lines), encoding="utf-8")
    print(f"  ~ {arg1} 状态：{old} → {cs[2]}")
    print("ledger: OK")
    return 0


def do_append():
    line = arg1.strip()
    if not line.startswith("|"):
        print("✗ 传入的不是表格行（MUST 以 `|` 开头）", file=sys.stderr)
        return 1
    cs = cells(line)
    if len(cs) != 7:
        print(f"✗ 列数不符：{len(cs)} 列（契约 7 列：ID/条目/状态/风险/human_gate/linked_changes/备注）", file=sys.stderr)
        return 1
    pid = cs[0]
    if not re.fullmatch(r"P\d+", pid):
        print(f"✗ ID 不合法：{pid!r}（MUST 形如 P187）", file=sys.stderr)
        return 1
    for path, label in ((active, "活跃台账"), (done, "档案")):
        _, idx = locate(path, pid)
        if idx is not None:
            print(f"✗ {pid} 已存在于{label}（ID 唯一；改状态用 `status`）", file=sys.stderr)
            return 1
    if not active.is_file():
        print(f"✗ 活跃台账不存在：{active}", file=sys.stderr)
        return 2
    text = active.read_text(encoding="utf-8")
    lines = text.split("\n")
    last_row = max((i for i, ln in enumerate(lines) if ID_RE.match(ln)), default=None)
    if last_row is None:
        print("✗ 找不到任何表格行，无法确定插入位置（拒绝猜测）", file=sys.stderr)
        return 1
    lines.insert(last_row + 1, join(cs))
    active.write_text("\n".join(lines), encoding="utf-8")
    print(f"  + {pid} 已登记（第 {last_row + 2} 行）")
    print("ledger: OK")
    return 0


def do_move():
    lines, idx = locate(active, arg1)
    if idx is None:
        print(f"✗ 活跃台账里没有 {arg1}", file=sys.stderr)
        return 1
    # 安全栏杆：行后面紧跟的**非空、非表格**行视为「多行附录」。
    # 只搬一行会把附录留在活跃台账里（悬空证据）；工具 MUST 拒绝而不是静默丢内容。
    j = idx + 1
    while j < len(lines) and lines[j].strip() == "":
        j += 1
    if j < len(lines) and not lines[j].lstrip().startswith("|"):
        print(f"✗ {arg1} 行后有多行附录（第 {j + 1} 行起）。先把附录并进「备注」列，再搬。", file=sys.stderr)
        return 1
    row = lines[idx]

    # 先验目的地再动源文件：2026-11-13 实测，顺序反过来时「档案没有表格行」
    # 会让条目已被从活跃档删除却没写进档案 —— 静默丢条目。
    if not done.is_file():
        print(f"✗ 档案不存在：{done}；活跃档未改动", file=sys.stderr)
        return 2
    dlines = done.read_text(encoding="utf-8").split("\n")
    last_row = max((i for i, ln in enumerate(dlines) if ID_RE.match(ln)), default=None)
    if last_row is None:
        print("✗ 档案里找不到表格行，无法确定插入位置（拒绝猜测）；活跃档未改动", file=sys.stderr)
        return 1

    del lines[idx]
    active.write_text("\n".join(lines), encoding="utf-8")
    dlines.insert(last_row + 1, row)
    done.write_text("\n".join(dlines), encoding="utf-8")
    print(f"  → {arg1} 已迁出：活跃 → 档案（第 {last_row + 2} 行）")
    print("ledger: OK")
    return 0


def do_count():
    for path in (active, done):
        n = sum(1 for ln in path.read_text(encoding="utf-8").split("\n") if ID_RE.match(ln)) if path.is_file() else 0
        print(f"  · {path.name}: {n} 条")
    print("ledger: OK")
    return 0


handlers = {"get": do_get, "status": do_status, "append": do_append, "move": do_move, "count": do_count}
sys.exit(handlers[mode]())
PY
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-ledger-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        mkdir -p "$TMP/fix/.ai/agents"
        cat > "$TMP/fix/.ai/agents/pending-improvements.md" <<'EOF'
# 待改进（夹具）

| ID | 条目 | 状态 | 风险 | human_gate | linked_changes | 备注 |
|----|------|------|------|-----------|----------------|------|
| P1 | 一件旧事 | ✅ 已完工 | 中 | false | — | 证据 |
| P2 | 一件新事 | ⏳ 待立项 | 高 | false | `c1` | 证据 `|` 带竖线 |
EOF
        cat > "$TMP/fix/.ai/agents/improvements-done.md" <<'EOF'
# 档案（夹具）

| ID | 条目 | 状态 | 风险 | human_gate | linked_changes | 备注 |
|----|------|------|------|-----------|----------------|------|
| P0 | 更早的事 | ✅ 已完工 | 低 | false | — | 证据 |
EOF
        fail=0
        say() { printf '  %s %s\n' "$1" "$2"; }
        L() { LEDGER_ROOT="$TMP/fix" bash "${BASH_SOURCE[0]}" "$@"; }

        L get P2 >/dev/null 2>&1 && say ✓ "正向·get 命中" || { say ✗ "正向·get 未命中"; fail=1; }
        out="$(L status P2 '🔄 进行中' 2>&1)"
        grep -q '🔄 进行中' "$TMP/fix/.ai/agents/pending-improvements.md" && say ✓ "正向·status 只改状态列" \
            || { say ✗ "正向·status 未生效"; fail=1; }
        # 带 `|` 的备注不能被切坏
        grep -q '带竖线' "$TMP/fix/.ai/agents/pending-improvements.md" && say ✓ "正向·含 \\| 的备注未被切坏" \
            || { say ✗ "正向·备注被切坏"; fail=1; }
        L append '| P3 | 第三件 | 📋 待做 | 低 | false | — | 证据 |' >/dev/null 2>&1 \
            && say ✓ "正向·append 成功" || { say ✗ "正向·append 失败"; fail=1; }
        L move P1 >/dev/null 2>&1 && grep -q '^| P1 ' "$TMP/fix/.ai/agents/improvements-done.md" \
            && say ✓ "正向·move 迁入档案" || { say ✗ "正向·move 失败"; fail=1; }
        ! grep -q '^| P1 ' "$TMP/fix/.ai/agents/pending-improvements.md" && say ✓ "正向·move 从活跃移除" \
            || { say ✗ "正向·move 未从活跃移除"; fail=1; }

        L append '| P3 | 重复 ID | 📋 待做 | 低 | false | — | x |' >/dev/null 2>&1 && { say ✗ "反向·重复 ID 未被拒"; fail=1; } || say ✓ "反向·重复 ID 按预期被拒"
        L append '| P9 | 只有两列 | x |' >/dev/null 2>&1 && { say ✗ "反向·列数不符未被拒"; fail=1; } || say ✓ "反向·列数不符按预期被拒"
        L get P404 >/dev/null 2>&1 && { say ✗ "反向·不存在的 ID 未被拒"; fail=1; } || say ✓ "反向·不存在的 ID 按预期 exit 1"

        if [ "$fail" -eq 0 ]; then echo "ledger: OK（自检 8 条全部按预期）"; exit 0; fi
        echo "ledger: FAIL（自检未通过）"; exit 1 ;;
esac

resolve_root || exit $?

case "${1:-}" in
    get)    [ "$#" -ge 2 ] || { usage >&2; exit 2; }; core get    "$ROOT" "$2"; exit $? ;;
    status) [ "$#" -ge 3 ] || { usage >&2; exit 2; }; core status "$ROOT" "$2" "$3"; exit $? ;;
    append) [ "$#" -ge 2 ] || { usage >&2; exit 2; }; core append "$ROOT" "$2"; exit $? ;;
    move)   [ "$#" -ge 2 ] || { usage >&2; exit 2; }; core move   "$ROOT" "$2"; exit $? ;;
    count)  shift; core count "$ROOT"; exit $? ;;
esac

usage >&2
exit 2
