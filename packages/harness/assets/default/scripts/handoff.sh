#!/usr/bin/env bash
# handoff.sh — 进度锚的读写入口（把 D2/D3 从"靠记忆执行"变成"调一条命令"）
#
# 背景（2026-10-30 实测事故）：
#   锚 `active-task.md` 停在 7 天前、`← 下一步` 标记行为 0，而换会话/换模型后
#   仍按启动协议去读它 ⇒ 必然接错活。协议本身没错（SCHEMA §四 有格式、
#   handoff.md 有 D2/D3），缺的是**可执行的入口**：
#     · 写（D2）触发点选了"会话收尾"，而真实结束方式是压缩/重启/崩溃；
#     · 读（D3）要求"启动协议读到锚"，但启动协议里没有读锚这一步。
#   本工具把两端各给一条命令：`--touch` 写、`--recover` 读。
#
# 用法：
#   handoff.sh --recover            # 输出 D3 固定四段 + 现算各 change 的 tasks N/M
#   handoff.sh --touch "<一句话>"    # 刷新 updated + 中断栈的（唯一）进行中条目
#   handoff.sh --self-test          # 自检（全部在 mktemp 内，自清理）
#
# 明确不做（避免比问题更糟）：
#   `--touch` **不自动改写**「权威进度」正文里的 N/M —— 那里常常写着
#   "记 0/28（清单失真，实况 ✅10/🟡5/❌13）" 这类**带解释的数字**，机械替换会把语义改坏。
#   它只打印现算值，由人决定要不要改。
#
# 退出码：0 成功 / 1 有问题（锚缺失、格式不可写）/ 2 用法错误
set -uo pipefail
AI="${AI_HOME:-$HOME/.ai}"

usage() {
    sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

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

anchor_of() { printf '%s/.ai/memory/active-task.md' "$1"; }

# 现算每个 change 的 tasks 勾选（D3 禁止"引用锚内 N/M 而不现算"）
recompute_tasks() {
    local proj="$1"
    python3 - "$proj" <<'PY'
import pathlib, re, sys
proj = pathlib.Path(sys.argv[1])
changes = sorted((proj / "openspec" / "changes").glob("*/tasks.md"))
if not changes:
    print("  （无 openspec/changes/*/tasks.md）")
    sys.exit(0)
for f in changes:
    text = f.read_text(encoding="utf-8", errors="replace")
    done = len(re.findall(r"^- \[x\]", text, re.M))
    total = len(re.findall(r"^- \[[ x]\]", text, re.M))
    print(f"  {f.parent.name:42s} {done}/{total}")
PY
}

# P263：项目队列能力探测（capability，不硬编码"所有项目都有 work-queue"）
queue_capable() { # $1=proj
    local q="$1/scripts/work-queue.sh"
    [ -f "$q" ] || return 1
    bash "$q" snapshot --json >/dev/null 2>&1
}

# 从锚提取生成块字段
gen_block() { sed -n '/^## 权威进度/,/^## /p' "$1" | sed '1d' | sed '$d'; }

cmd_recover() {
    local proj anchor
    proj="$(detect_proj)" || true
    if [ -z "${proj:-}" ]; then
        echo "NO_SNAPSHOT：未检测到项目根（在项目根运行或 export AI_PROJECT=<项目根>）"
        echo "handoff: UNKNOWN"; return 3
    fi
    anchor="$(anchor_of "$proj")"
    if [ ! -f "$anchor" ]; then
        echo "NO_SNAPSHOT：锚不存在（$anchor）——按 D3 判据缺失分支，列活跃 change 的未勾项作顶替："
        recompute_tasks "$proj"
        echo "handoff: UNKNOWN"; return 3
    fi

    local block sync="none" legacy=0 strict=0
    block="$(gen_block "$anchor")"
    if queue_capable "$proj"; then
        if printf '%s' "$block" | grep -q 'generated-by: handoff.sh'; then strict=1; else legacy=1; fi
    else
        legacy=1   # 无队列能力：legacy，不一律 UNKNOWN
    fi
    sync="$(printf '%s' "$block" | grep -m1 '^- queue_sync:' | awk '{print $3}' || true)"
    [ -n "$sync" ] || sync="none"

    if [ "$sync" = "disabled" ]; then
        echo "【已完成】"; echo "【进行中】"; echo "【下一步】"; echo "【打断期间】"
        echo "  · queue_sync=disabled：队列同步已禁用（灾难回滚），MUST NOT 宣称一致"
        echo "handoff: UNKNOWN"; return 3
    fi

    # 严格模式（队列能力 + 生成块）：哈希不符 rc≠0，禁止自愈
    if [ "$strict" = 1 ]; then
        local recorded recomputed
        recorded="$(printf '%s' "$block" | grep -m1 '^- state_hash:' | awk '{print $3}' || true)"
        recomputed="$("$AI/scripts/state-hash.sh" "$proj" 2>/dev/null || echo UNKNOWN)"
        if [ -z "$recorded" ] || [ "$recorded" != "$recomputed" ] || [ "$recomputed" = "UNKNOWN" ]; then
            echo "【已完成】"; echo "【进行中】"; echo "【下一步】"; echo "【打断期间】"
            echo "  · state_hash 不符（recorded=${recorded:-?} recomputed=$recomputed）：先对账再显式 handoff.sh --touch，禁止自愈"
            echo "handoff: UNKNOWN"; return 3
        fi
    elif [ "$legacy" = 1 ]; then
        echo "RECOVER: LEGACY（无队列能力或缺生成块；legacy 读取，MUST 对账；非假绿）" 
    fi

    echo "【已完成】"
    grep '^- \[x\]' "$anchor" | tail -3 | cut -c1-180 | sed 's/^/  /' || true
    echo "【进行中】"
    { printf '%s\n' "$block" | grep '^- doing:' | sed 's/^- doing: /  /'; grep '状态: 进行中' "$anchor" | cut -c1-200 | sed 's/^/  /'; } | head -4 || echo "  （无）"
    echo "【下一步】"
    local next
    if printf '%s' "$block" | grep -q 'generated-by: handoff.sh'; then
        next="$(printf '%s' "$block" | grep -m1 '← 下一步\|NO_PENDING_TASK' || true)"
    else
        next="$(grep -m1 '← 下一步' "$anchor" || true)"
    fi
    if [ -n "$next" ]; then
        if printf '%s' "$next" | grep -qE '^- (\[ \] )?NO_PENDING_TASK'; then
            echo "  NO_PENDING_TASK（显式声明无在途工作）"
        else
            printf '  %s\n' "${next:0:300}"
        fi
    elif printf '%s' "$block" | grep -qE '^- (\[ \] )?NO_PENDING_TASK' || grep -qE '^- (\[ \] )?NO_PENDING_TASK' "$anchor"; then
        echo "  NO_PENDING_TASK（显式声明无在途工作）"
    else
        echo "  ✗ 既没有「← 下一步」也没有 NO_PENDING_TASK（不可判定，按安全侧先对账）"
    fi
    echo "【打断期间】（锚 updated: $(grep -m1 '^updated:' "$anchor" | sed 's/^updated: //')）"
    sed -n '/^## 中断栈/,/^## /p' "$anchor" | grep '^- ' | head -3 | cut -c1-180 | sed 's/^/  /' || echo "  （无）"
    echo "【现算 tasks 进度】（MUST 以此为准，不引用锚内数字）"
    recompute_tasks "$proj"
    if [ "$legacy" = 1 ] && [ "$strict" = 0 ]; then
        echo "handoff: LEGACY（非严格；建议先对账再 --touch 迁移到生成块）"
    fi
    return 0
}

cmd_touch() {
    local note="" no_queue_sync=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --no-queue-sync) no_queue_sync=1;;
            --*) echo "未知参数：$1" >&2; return 2;;
            *) note="$1";;
        esac; shift
    done
    [ -n "$note" ] || { echo "用法：handoff.sh --touch \"<一句话：本轮做到哪>\" [--no-queue-sync]" >&2; return 2; }
    local proj anchor
    proj="$(detect_proj)" || true
    [ -n "${proj:-}" ] || { echo "✗ 未检测到项目根（export AI_PROJECT=<项目根>）" >&2; echo "handoff: UNKNOWN" >&2; return 3; }
    anchor="$(anchor_of "$proj")"
    [ -f "$anchor" ] || { echo "✗ 锚不存在：$anchor（先按 SCHEMA §四 建锚，本工具不建空锚）" >&2; echo "handoff: UNKNOWN" >&2; return 3; }

    # 队列能力 + queue_sync
    local capable=0 sync_mode="none" snapshot=""
    if queue_capable "$proj"; then capable=1; fi
    if [ "$no_queue_sync" = 1 ]; then sync_mode="disabled";
    elif [ "$capable" = 1 ]; then sync_mode="enabled";
    else sync_mode="none"; fi

    # state_hash：仅在 queue_sync=enabled 时从真实源重算；disabled/none 不算同步通过
    local state_hash="-" queue_line="-" doing_line="-" next_line="NO_PENDING_TASK" tasks_line="-"
    if [ "$sync_mode" = "enabled" ]; then
        state_hash="$("$AI/scripts/state-hash.sh" "$proj" 2>/dev/null)" || {
            echo "✗ state_hash 计算失败（UNKNOWN；保留原锚不改写）" >&2; echo "handoff: UNKNOWN" >&2; return 3; }
        snapshot="$(bash "$proj/scripts/work-queue.sh" snapshot --json 2>/dev/null)" || {
            echo "✗ snapshot 失败（UNKNOWN；保留原锚不改写）" >&2; echo "handoff: UNKNOWN" >&2; return 3; }
    fi

    NOTE="$note" PROJ="$proj" ANCHOR="$anchor" SYNC_MODE="$sync_mode" \
    STATE_HASH="$state_hash" QUEUE_LINE="$queue_line" DOING_LINE="$doing_line" \
    NEXT_LINE="$next_line" AI="$AI" python3 - <<'PY'
import datetime, os, pathlib, re, sys
p = pathlib.Path(os.environ["ANCHOR"])
proj = os.environ["PROJ"]
text = p.read_text(encoding="utf-8")
note = os.environ["NOTE"].replace("\n", " ").strip()
now = datetime.datetime.now().astimezone().replace(microsecond=0).isoformat()
sync = os.environ["SYNC_MODE"]

if not re.search(r"^updated:.*$", text, re.M):
    print("✗ 锚缺 `updated:` 行（格式不合 SCHEMA §四，拒绝写入）", file=sys.stderr); sys.exit(1)
text = re.sub(r"^updated:.*$", f"updated: {now}", text, count=1, flags=re.M)

# 中断栈：备注只进中断栈；MUST NOT 覆盖下一步/权威进度/queue_sync/state_hash
lines = text.split("\n")
in_flight = [i for i, ln in enumerate(lines) if "状态: 进行中" in ln]
entry = f"- {now} | {note} | 状态: 进行中"
if in_flight:
    lines[in_flight[0]] = entry
    for i in reversed(in_flight[1:]): del lines[i]
else:
    for i, ln in enumerate(lines):
        if ln.startswith("## 中断栈"):
            lines.insert(i + 1, entry); break
    else:
        print("✗ 锚缺 `## 中断栈` 节（格式不合 SCHEMA §四）", file=sys.stderr); sys.exit(1)
text = "\n".join(lines)

if sync != "enabled":
    # 无队列能力 legacy：仅刷新 updated + 中断栈，不生成块，披露
    if sync == "disabled":
        # 灾难回滚：写入 queue_sync=disabled（不宣称同步），不重算 state_hash
        m = re.search(r"(## 权威进度\n)(.*?)(\n## |\Z)", text, re.S)
        block_body = m.group(2) if m else ""
        if re.search(r"^- queue_sync:.*$", block_body, re.M):
            block_body = re.sub(r"^- queue_sync:.*$", "- queue_sync: disabled", block_body, flags=re.M)
        else:
            block_body = block_body + "\n- queue_sync: disabled"
        if m: text = text[:m.start(2)] + block_body + text[m.end(2):]
    p.write_text(text, encoding="utf-8")
    print(f"  · updated → {now}; queue_sync={sync}（不宣称队列同步通过）")
    sys.exit(0)

# ── 生成块 ──
proj_path = pathlib.Path(proj)
op = proj_path / "openspec" / "changes"
def tasks_nm(chdir):
    try: t = (chdir / "tasks.md").read_text(encoding="utf-8", errors="replace")
    except OSError: return None
    d = len(re.findall(r"^- \[x\]", t, re.M | re.I)); tot = len(re.findall(r"^- \[[ x]\]", t, re.M | re.I))
    return f"{d}/{tot}"
def resolve_change(source):
    s = source.strip()
    if s.startswith("change:"): s = s[len("change:"):]
    if not s or s == "-": return None
    if not re.fullmatch(r"[A-Za-z0-9._-]+", s) or ".." in s: return None
    if (op / s / "tasks.md").is_file(): return op / s
    arch = op / "archive"
    if arch.is_dir():
        for c in sorted(arch.glob("*")):
            if c.is_dir() and (c.name == s or c.name.endswith("-" + s)) and (c / "tasks.md").is_file(): return c
    return None

# 队列快照（重新调用，保证与 state-hash 同源）
import json, subprocess
qscript = proj_path / "scripts" / "work-queue.sh"
snap = json.loads(subprocess.run(["bash", str(qscript), "snapshot", "--json"], capture_output=True, text=True, check=True).stdout) if qscript.exists() else None
donen = snap.get("done_count", 0) if snap else 0
doing = snap.get("doing", []) if snap else []
todo = snap.get("todo", []) if snap else []
done = snap.get("done", []) if snap else []
queue_line = f"doing={len(doing)} todo={len(todo)} done={donen}"
nxt = doing[0] if doing else (todo[0] if todo else None)
# 无在途工作时的显式声明：MUST 带列表符号 `- `，否则与 check-anchor 的 A2 判据
# （`^- (\[ \] )?NO_PENDING_TASK`）不重合 ⇒ 写出的锚必然被判红（2026-12-03 实测踩两次）
NO_PENDING = "- NO_PENDING_TASK（本轮无在途工作）"
if snap is not None and not doing and not todo:
    next_line = NO_PENDING
elif nxt is not None:
    next_line = "- [ ] ← 下一步：" + nxt["id"] + " | " + nxt["title"]
else:
    next_line = NO_PENDING
doing_line = ("- doing: " + doing[0]["id"] + " | " + doing[0]["title"]) if doing else None

# tasks N/M（change-sourced，字典序）
seen = {}
if snap:
    for r in doing + todo + done:
        ch = resolve_change(r.get("source",""))
        if ch is None: continue
        nm = tasks_nm(ch)
        if nm: seen[ch.name] = nm
tasks_lines = [f"- tasks: {k} {seen[k]}" for k in sorted(seen)]

# 迁移：原权威进度正文 → 历史节；原块内手改 ← 下一步 移出
# 顺序要求：先删手改的 `← 下一步` 行，再算 `m` 的偏移。反过来（先算偏移后改文本）
# 会让切片位置错位、把块后面的内容吃掉一截（2026-12-03 实测事故：锚被截断，
# `## 条目/中断栈/恢复记录` 三节丢失）
text = re.sub(r"^- \[ \] ← 下一步.*\n", "", text, flags=re.M)
text = re.sub(r"^- ← 下一步.*\n", "", text, flags=re.M)
m = re.search(r"## 权威进度\n(.*?)(?=\n## |\Z)", text, re.S)
orig_body = m.group(1).strip() if m else ""
# 移除块内旧生成标记/旧 `← 下一步`，保留原文到历史（不删未闭项；未闭 `- [ ]` 在 `## 条目`，不在此块）
history_lines = []
for ln in orig_body.split("\n"):
    if "generated-by: handoff.sh" in ln: continue
    if ln.startswith("- generated_at:") or ln.startswith("- state_hash:") or ln.startswith("- queue_sync:") or ln.startswith("- queue:"): continue
    if ln.startswith("- doing:") or ln.startswith("- next:") or ln.startswith("- tasks:"): continue
    if "← 下一步" in ln or "NO_PENDING_TASK" in ln: continue
    history_lines.append(ln)
history_body = "\n".join(history_lines).strip()

block = ["<!-- generated-by: handoff.sh -->",
         f"- generated_at: {now}",
         f"- state_hash: {os.environ['STATE_HASH']}",
         f"- queue_sync: {sync}",
         f"- queue: {queue_line}"]
if doing_line: block.append(doing_line)
block.append(next_line)
block.extend(tasks_lines)

# 重建权威进度块（`m` 的偏移取自上面最后一次文本改动之后的 text）
if m:
    text = text[:m.start()] + "## 权威进度\n" + "\n".join(block) + text[m.end():]
else:
    text = text + "\n## 权威进度\n" + "\n".join(block) + "\n"

# 历史迁移（仅首次：若无 `## 历史进度（自动归档）` 且 orig_body 非空）
if history_body and "## 历史进度（自动归档）" not in text:
    hist = "\n## 历史进度（自动归档）\n" + history_body + "\n"
    # 插到 `## 条目` 之前
    idx = text.find("\n## 条目")
    if idx != -1: text = text[:idx] + hist + text[idx:]
    else:
        idx2 = text.find("\n## 中断栈")
        if idx2 != -1: text = text[:idx2] + hist + text[idx2:]
        else: text = text + hist

p_sections = ("## 权威进度", "## 条目", "## 中断栈", "## 恢复记录")
missing = [s for s in p_sections if not re.search(r"^" + re.escape(s) + r"\s*$", text, re.M)]
if missing:
    print("✗ 生成结果缺节：" + " ".join(missing) + "（拒绝写入，原锚未改；先按 SCHEMA §四 补齐四节）", file=sys.stderr)
    sys.exit(1)
if len(re.findall(r"^## 权威进度\s*$", text, re.M)) != 1:
    print("✗ 生成结果 `## 权威进度` 不是恰 1 个（拒绝写入，原锚未改）", file=sys.stderr)
    sys.exit(1)

# 原子写：先写同目录临时文件再 os.replace，避免中途失败/并发留下半截锚
# （2026-12-03 实测事故：锚正文被截断到 tasks 行，`## 条目/中断栈/恢复记录` 三节丢失）
tmp_path = p.parent / (p.name + f".tmp{os.getpid()}")
try:
    tmp_path.write_text(text, encoding="utf-8")
    os.replace(tmp_path, p)
except OSError as exc:
    try: tmp_path.unlink()
    except OSError: pass
    print(f"✗ 原子写失败：{exc}（原锚未改）", file=sys.stderr)
    sys.exit(1)
print(f"  · updated → {now}")
print(f"  · queue_sync=enabled; state_hash={os.environ['STATE_HASH'][:12]}…; queue={queue_line}")
PY
    local rc=$?
    if [ "$rc" != 0 ]; then echo "handoff: UNKNOWN" >&2; return 3; fi
    if [ "$sync_mode" = "enabled" ]; then
        echo "【现算 tasks 进度】（现算单源；生成块已同步，不再手改）"
    else
        echo "【现算 tasks 进度】（legacy 模式未生成块；建议对账后迁移）"
    fi
    recompute_tasks "$proj"
    return 0
}

self_test() {
    local tmp rc=0
    tmp="$(mktemp -d /tmp/ai-gate-XXXXXX)"; trap 'rm -rf "${tmp:-}"' EXIT
    mkdir -p "$tmp/.ai/memory" "$tmp/openspec/changes/demo"
    : > "$tmp/.ai/STACKS.md"
    printf -- '- [x] a\n- [ ] b\n- [ ] c\n' > "$tmp/openspec/changes/demo/tasks.md"
    local anchor="$tmp/.ai/memory/active-task.md"
    write_anchor() {
        {
            echo "# active-task"
            echo "updated: 2026-01-01T00:00:00+08:00"
            echo "## 权威进度"
            echo "- x"
            echo "## 条目"
            echo "- [x] 已做的一件事"
            echo "- [ ] 待办 ← 下一步"
            echo "## 中断栈"
            echo "- 2026-01-01T00:00:00+08:00 | 旧条目 | 状态: 进行中"
            echo "## 恢复记录"
        } > "$anchor"
    }

    # ── touch：刷新 updated + 就地改写唯一进行中 ──
    write_anchor
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" --touch "做到一半" > "$tmp/out" 2>&1
    if [ $? -eq 0 ] \
        && ! grep -q '^updated: 2026-01-01T00:00:00' "$anchor" \
        && [ "$(grep -c '状态: 进行中' "$anchor")" = "1" ] \
        && grep -q '做到一半' "$anchor"; then
        echo "  ✓ touch 刷新 updated 并改写唯一进行中"
    else
        echo "  ✗ touch 未按预期刷新"; sed 's/^/      /' "$tmp/out"; rc=1
    fi

    # ── touch 幂等：连续两次不得产生第二条进行中 ──
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" --touch "再进一步" > /dev/null 2>&1
    if [ "$(grep -c '状态: 进行中' "$anchor")" = "1" ] && grep -q '再进一步' "$anchor"; then
        echo "  ✓ touch 连续调用不产生第二个进行中"
    else
        echo "  ✗ touch 连续调用产生了重复进行中"; rc=1
    fi

    # ── touch 在无进行中时插入一条 ──
    write_anchor; grep -v '状态: 进行中' "$anchor" > "$anchor.tmp" && mv "$anchor.tmp" "$anchor"
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" --touch "新开始" > /dev/null 2>&1
    if [ "$(grep -c '状态: 进行中' "$anchor")" = "1" ]; then
        echo "  ✓ touch 在无进行中时插入一条"
    else
        echo "  ✗ touch 未能插入进行中"; rc=1
    fi

    # ── recover：四段齐全 + 现算 N/M ──
    write_anchor
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" --recover > "$tmp/rec" 2>&1
    local missing=""
    for label in '【已完成】' '【进行中】' '【下一步】' '【打断期间】'; do
        grep -q "$label" "$tmp/rec" || missing="$missing $label"
    done
    if [ -z "$missing" ] && grep -q 'demo .*1/3' "$tmp/rec"; then
        echo "  ✓ recover 输出四段 + 现算 1/3"
    else
        echo "  ✗ recover 缺段或未现算：${missing:-N/M 不对}"; sed 's/^/      /' "$tmp/rec"; rc=1
    fi

    # ── recover：无锚 → NO_SNAPSHOT 且给出顶替列表 ──
    rm -f "$anchor"
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" --recover > "$tmp/rec2" 2>&1
    local rc2=$?
    if [ "$rc2" -ne 0 ] && grep -q 'NO_SNAPSHOT' "$tmp/rec2" && grep -q 'demo' "$tmp/rec2"; then
        echo "  ✓ 无锚时 NO_SNAPSHOT + 列活跃 change 顶替"
    else
        echo "  ✗ 无锚分支不符合 D3（期望非 0 + NO_SNAPSHOT + 顶替列表）"; sed 's/^/      /' "$tmp/rec2"; rc=1
    fi

    # ── P263 严格模式：最小假队列 + 生成块 + 幂等 + recover + queue_sync + 备注隔离 ──
    local st="$tmp/strict"; mkdir -p "$st/.ai/memory" "$st/scripts"; : > "$st/.ai/STACKS.md"
    printf '%s' '{"doing":[{"id":"W1","kind":"chore","title":"甲","source":"-"}],"todo":[],"done":[],"done_count":0}' > "$st/snap.json"
    cat > "$st/scripts/work-queue.sh" <<'QSH'
#!/bin/sh
if [ "$1" = snapshot ] && [ "$2" = --json ]; then cat "$(dirname "$0")/../snap.json"; exit 0; fi
exit 1
QSH
    chmod +x "$st/scripts/work-queue.sh"
    { echo "# active-task"; echo "updated: 2026-01-01T00:00:00+08:00"; echo "## 权威进度"; echo "- x"; echo "## 条目"; echo "- [ ] 保留未闭";
      echo "## 中断栈"; echo "## 恢复记录"; } > "$st/.ai/memory/active-task.md"
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --touch "严格测试" >/dev/null 2>&1
    local s1=$?
    local h1 h2
    h1="$(grep -m1 '^- state_hash:' "$st/.ai/memory/active-task.md" | awk '{print $3}')"
    # 重复 touch：generated_at 变化但 state_hash 不变（不因时间戳假漂移）+ 备注只进中断栈 + 未闭项保留 + 块内唯一 ←下一步
    sleep 1 2>/dev/null || true
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --touch "备注X 不得覆盖下一步" >/dev/null 2>&1
    h2="$(grep -m1 '^- state_hash:' "$st/.ai/memory/active-task.md" | awk '{print $3}')"
    if [ "$s1" = 0 ] && [ -n "$h1" ] && [ "$h1" = "$h2" ] \
        && [ "$(grep -c 'generated-by: handoff.sh' "$st/.ai/memory/active-task.md")" = "1" ] \
        && [ "$(grep -c '← 下一步' "$st/.ai/memory/active-task.md")" = "1" ] \
        && grep -q 'queue_sync: enabled' "$st/.ai/memory/active-task.md" \
        && grep -q '保留未闭' "$st/.ai/memory/active-task.md" \
        && grep -q '## 历史进度（自动归档）' "$st/.ai/memory/active-task.md" \
        && grep -q '^- x$' "$st/.ai/memory/active-task.md" \
        && grep -q '备注X 不得覆盖下一步' "$st/.ai/memory/active-task.md"; then
        echo "  ✓ P263 生成块+state_hash 幂等+备注隔离+未闭保留+历史节不被吃"
    else echo "  ✗ P263 生成块/幂等失败 h1=$h1 h2=$h2"; rc=1; fi
    # recover 严格 rc0 + 四段 + 来自生成块
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --recover > "$tmp/srec" 2>&1; local srec=$?
    if [ "$srec" = 0 ] && grep -q '【下一步】' "$tmp/srec" && grep -q '← 下一步' "$tmp/srec"; then
        echo "  ✓ P263 recover 严格 + 四段 + 来自生成块"
    else echo "  ✗ P263 recover 严格失败 rc=$srec"; sed 's/^/      /' "$tmp/srec"; rc=1; fi
    # queue_sync=disabled → UNKNOWN rc3
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --touch "回滚" --no-queue-sync >/dev/null 2>&1
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --recover > "$tmp/srec2" 2>&1; local srec2=$?
    if [ "$srec2" = 3 ] && grep -q 'handoff: UNKNOWN' "$tmp/srec2"; then
        echo "  ✓ P263 queue_sync=disabled → UNKNOWN rc3"
    else echo "  ✗ P263 queue_sync=disabled 未 UNKNOWN rc=$srec2"; sed 's/^/      /' "$tmp/srec2"; rc=1; fi

    # 空队列 → 生成块 MUST 写「- NO_PENDING_TASK」（带列表符号），且必须过 check-anchor A2
    printf '%s' '{"doing":[],"todo":[],"done":[],"done_count":0}' > "$st/snap.json"
    AI_PROJECT="$st" bash "${BASH_SOURCE[0]}" --touch "空队列" > "$tmp/e.out" 2>&1
    local e1=$? arc=0
    AI_PROJECT="$st" bash "$AI/gates/check-anchor.sh" > "$tmp/anchk" 2>&1 || arc=$?
    if [ "$e1" = 0 ] && grep -qE '^- NO_PENDING_TASK' "$st/.ai/memory/active-task.md" \
        && ! grep -qE '^NO_PENDING_TASK' "$st/.ai/memory/active-task.md" \
        && [ "$arc" = 0 ]; then
        echo "  ✓ 空队列 → '- NO_PENDING_TASK'，且 check-anchor 通过"
    else
        echo "  ✗ 空队列声明与 check-anchor 判据不重合（touch=$e1 anchor=$arc）"; sed 's/^/      /' "$tmp/e.out" "$tmp/anchk"; rc=1
    fi

    # 半截锚（只剩权威进度）→ MUST 拒绝写入且原文件不变（2026-12-03 截断事故的反向样本）
    local tr="$tmp/trunc"; mkdir -p "$tr/.ai/memory" "$tr/scripts"; : > "$tr/.ai/STACKS.md"
    printf '%s' '{"doing":[],"todo":[],"done":[],"done_count":0}' > "$tr/snap.json"
    cp "$st/scripts/work-queue.sh" "$tr/scripts/work-queue.sh"
    printf -- '# active-task\nupdated: 2026-01-01T00:00:00+08:00\n## 权威进度\n- 半截\n' > "$tr/.ai/memory/active-task.md"
    local before after trc=0
    before="$(cat "$tr/.ai/memory/active-task.md")"
    AI_PROJECT="$tr" bash "${BASH_SOURCE[0]}" --touch "不应写入" > "$tmp/tr.out" 2>&1 || trc=$?
    after="$(cat "$tr/.ai/memory/active-task.md")"
    if [ "$trc" != 0 ] && [ "$before" = "$after" ] && grep -qE '缺 `## 中断栈`|缺节' "$tmp/tr.out" \
        && [ -z "$(ls "$tr/.ai/memory" | grep '\.tmp' || true)" ]; then
        echo "  ✓ 半截锚被拒写（原文件不变、无 tmp 残留）"
    else
        echo "  ✗ 半截锚未被拒写（rc=$trc）"; sed 's/^/      /' "$tmp/tr.out"; rc=1
    fi

    return "$rc"
}

case "${1:-}" in
    --recover)   cmd_recover ;;
    --touch)     shift; cmd_touch "$@" ;;
    --self-test) echo "── handoff 自检 ──"; self_test; exit $? ;;
    --help|-h|"") usage; [ -z "${1:-}" ] && exit 2 || exit 0 ;;
    *) echo "未知参数：$1（--help 查看用法）" >&2; exit 2 ;;
esac
