#!/usr/bin/env bash
# state-hash.sh — P263 canonical state_hash（sha256）。单源：handoff.sh --touch 写、check-anchor A4 重算。
#
# 输入（封闭集；R2/QA#7；不自指/不假漂移）：
#   1. canonical queue 稳定投影 {id,kind,title,status,source}，doing/todo/done 各字典序；done 不含 evidence/registered_at；
#   2. tasks N/M（实测）仅 change-sourced 项（source 解析为 openspec change），按 change-id 字典序；
#      change 解析：strip `change:`→字面 openspec/changes/<id>→openspec/changes/archive/*-<id>；
#   3. canonical ← 下一步 / NO_PENDING_TASK。
# 排除：generated_at、updated、绝对路径、历史节、closure-state、任何 review marker、queue_sync、中断栈。
#
# 用法：state-hash.sh <project-root>
# 输出：64-hex sha256（成功）；失败 rc=3 + stderr `state-hash: UNKNOWN`。
set -uo pipefail

proj="${1:-}"
[ -n "$proj" ] || { echo "state-hash: UNKNOWN 缺 project-root" >&2; exit 3; }
qscript="$proj/scripts/work-queue.sh"
snap=""
if [ -x "$qscript" ] || [ -f "$qscript" ]; then
    snap="$(bash "$qscript" snapshot --json 2>/dev/null)" || { echo "state-hash: UNKNOWN snapshot 失败" >&2; exit 3; }
fi

PROJ="$proj" SNAP="$snap" python3 - <<'PY'
import hashlib, json, os, pathlib, re, sys

proj = pathlib.Path(os.environ["PROJ"])
snap_raw = os.environ.get("SNAP", "").strip()

queue_proj = []
tasks = []
next_token = "NO_PENDING_TASK"

def changes_root():
    return proj / "openspec" / "changes"

def resolve_change(source: str):
    if not source: return None
    s = source.strip()
    if s.startswith("change:"): s = s[len("change:"):]
    if not s or s in ("-",): return None
    # 仅认形如 change-id 的安全目录名
    if not re.fullmatch(r"[A-Za-z0-9._-]+", s) or ".." in s: return None
    root = changes_root()
    direct = root / s
    if (direct / "tasks.md").is_file(): return direct
    arch = root / "archive"
    if arch.is_dir():
        # 归档命名：YYYY-MM-DD-<id> 或 <id>
        for p in sorted(arch.glob("*")):
            if p.is_dir() and (p.name == s or p.name.endswith("-" + s)) and (p / "tasks.md").is_file():
                return p
    return None

def task_counts(chdir: pathlib.Path):
    try:
        text = (chdir / "tasks.md").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    done = len(re.findall(r"^- \[x\]", text, re.M | re.I))
    total = len(re.findall(r"^- \[[ x]\]", text, re.M | re.I))
    return f"{done}/{total}"

if snap_raw:
    try:
        snap = json.loads(snap_raw)
    except json.JSONDecodeError:
        print("state-hash: UNKNOWN snapshot 非法 JSON", file=sys.stderr); sys.exit(3)
    def projstable(r, status):
        return {"id": r.get("id",""), "kind": r.get("kind",""), "title": r.get("title",""),
                "status": status, "source": r.get("source","")}
    doing = sorted([projstable(r,"doing") for r in snap.get("doing",[])], key=lambda r: r["id"])
    todo  = sorted([projstable(r,"todo")  for r in snap.get("todo",[])],  key=lambda r: r["id"])
    done  = sorted([projstable(r,"done")  for r in snap.get("done",[])],  key=lambda r: r["id"])
    queue_proj = doing + todo + done
    # next token：与 cmd_next 一致，doing 优先其次最早 todo
    nxt = None
    if snap.get("doing"): nxt = snap["doing"][0]
    elif snap.get("todo"): nxt = snap["todo"][0]
    if nxt is None:
        next_token = "NO_PENDING_TASK"
    else:
        next_token = "NEXT:" + nxt.get("id","") + "|" + nxt.get("title","")
    # tasks：change-sourced 全部项
    seen = {}
    for r in queue_proj:
        ch = resolve_change(r["source"])
        if ch is None: continue
        cid = ch.name
        c = task_counts(ch)
        if c is None:
            print(f"state-hash: UNKNOWN tasks 读取失败 {cid}", file=sys.stderr); sys.exit(3)
        seen[cid] = c
    tasks = sorted(({"change": k, "nm": v} for k, v in seen.items()), key=lambda x: x["change"])

canonical = {"queue": queue_proj, "tasks": tasks, "next": next_token}
blob = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
print(hashlib.sha256(blob).hexdigest())
PY
