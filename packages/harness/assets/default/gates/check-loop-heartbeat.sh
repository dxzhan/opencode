#!/usr/bin/env bash
# 门禁：无人值守心跳（active 项目 MUST 有近期 LOOP_TICK）
# 判据来源：~/.ai/skills/unattended-loop/SKILL.md §8「心跳连续 6 拍（30 分钟）缺失 ⇒ BLOCKED」
# 事实来源：automation 与 opencode 同生共死——进程挂了定时器也不响，
#          所以「循环还活着」不能靠提示词或 TUI，只能靠 DB 里的拍点时间。
# 契约（CONTRACT.md）：check-loop-heartbeat.sh｜无参数（--self-test 除外）｜0=通过 1=有问题｜loop-heartbeat: OK
#
# 判定范围：
#   · 候选项目 = harness.db 里 enabled=1 的项目 ∪ 当前项目（AI_PROJECT / cwd 上溯）
#   · 只判 status: active 的项目；draft 跳过并披露（draft 阶段 MUST NOT tick）
#   · active 但未注册进 harness.db ⇒ 判负（心跳无从判定，不静默跳过）
#   · 锚点缺 tick.interval / tick.heartbeat_misses ⇒ 判负（MUST NOT 取默认阈值）
# 只读：以 mode=ro 打开 harness.db，不建 WAL、不加写锁。
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
exec python3 - "$AI" "$@" <<'PY'
import importlib.util, json, os, pathlib, re, shutil, sqlite3, sys, tempfile, time
from datetime import datetime

AI = pathlib.Path(sys.argv[1])
ARGS = sys.argv[2:]
MODE = ARGS[0] if ARGS else ""

def load_tick():
    """单源：锚解析/校验/interval 解析只有 loop-tick.py 一份，门禁复用它。"""
    path = AI / "scripts" / "loop-tick.py"
    if not path.is_file():
        raise SystemExit("  ✗ 缺 ~/.ai/scripts/loop-tick.py（锚解析单源不可得）\nloop-heartbeat: FAIL")
    spec = importlib.util.spec_from_file_location("loop_tick", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

def db_path() -> pathlib.Path:
    if os.environ.get("HARNESS_DB"):
        return pathlib.Path(os.environ["HARNESS_DB"]).expanduser()
    for env in ("HARNESS_HOME", "SUPERAGENT_HOME"):
        if os.environ.get(env):
            return pathlib.Path(os.environ[env]).expanduser() / "harness.db"
    return AI / "state" / "harness.db"

def candidate_roots() -> tuple[list[pathlib.Path], list[pathlib.Path]]:
    """返回 (DB 注册的根, 补充的当前项目根)。"""
    registered: list[pathlib.Path] = []
    p = db_path()
    if p.is_file():
        try:
            conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=5)
            for root, in conn.execute("SELECT root FROM project WHERE enabled=1 ORDER BY id"):
                if root:
                    registered.append(pathlib.Path(root))
            conn.close()
        except sqlite3.Error as exc:
            print(f"  ⚠ harness.db 不可读（{exc}）——按未注册处理")
    extra: list[pathlib.Path] = []
    cand = os.environ.get("AI_PROJECT")
    root = pathlib.Path(cand).expanduser().resolve() if cand else None
    if root is None:
        cur = pathlib.Path.cwd().resolve()
        while True:
            if (cur / ".ai" / "loop-project.md").is_file():
                root = cur
                break
            if cur.parent == cur:
                break
            cur = cur.parent
    if root and root not in registered:
        extra.append(root)
    return registered, extra

def last_tick(pid: int, p: pathlib.Path) -> int | None:
    conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=5)
    try:
        row = conn.execute(
            "SELECT ts_ms FROM event_log WHERE project_id=? AND kind='LOOP_TICK' ORDER BY id DESC LIMIT 1",
            (pid,),
        ).fetchone()
        return int(row[0]) if row else None
    finally:
        conn.close()

def project_id(root: pathlib.Path, p: pathlib.Path) -> int | None:
    conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=5)
    try:
        row = conn.execute("SELECT id FROM project WHERE root=?", (str(root),)).fetchone()
        return int(row[0]) if row else None
    finally:
        conn.close()

def run() -> int:
    tick = load_tick()
    p = db_path()
    registered, extra = candidate_roots()
    roots = registered + extra
    active, skipped, problems = [], [], []

    for root in roots:
        anchor = root / ".ai" / "loop-project.md"
        if not anchor.is_file():
            skipped.append((root, "无锚点"))
            continue
        try:
            data = tick.load_anchor(root)
        except Exception as exc:  # Fail 或 YAML 错误
            problems.append(f"{root}\t锚点不可解析：{getattr(exc, 'msg', exc)}")
            continue
        status = str(data.get("status", ""))
        if status != "active":
            blockers = [b for b in (data.get("activation_blockers") or []) if str(b).strip()]
            skipped.append((root, f"status={status}，阻断 {len(blockers)} 项"))
            continue
        try:
            tick.validate(data, root)
        except Exception as exc:
            problems.append(f"{root}\t{getattr(exc, 'code', 'E_ANCHOR_INVALID')}: {getattr(exc, 'msg', exc)}")
            continue
        blockers = [b for b in (data.get("activation_blockers") or []) if str(b).strip()]
        if blockers:
            problems.append(f"{root}\tstatus=active 但 activation_blockers 非空（{len(blockers)} 项）：锚点自相矛盾，拒判新鲜度")
            continue
        try:
            interval = tick.parse_interval(data["tick"]["interval"])
        except Exception as exc:
            problems.append(f"{root}\t{getattr(exc, 'code', 'E_ANCHOR_INVALID')}: {getattr(exc, 'msg', exc)}")
            continue
        misses = data["tick"].get("heartbeat_misses")
        if misses in (None, ""):
            problems.append(f"{root}\ttick.heartbeat_misses 未声明（MUST NOT 取默认阈值）")
            continue
        try:
            misses = int(misses)
        except (TypeError, ValueError):
            problems.append(f"{root}\ttick.heartbeat_misses 非整数：{misses!r}")
            continue
        if not p.is_file():
            problems.append(f"{root}\tactive 但 {p} 不存在，心跳无从判定")
            continue
        pid = project_id(root, p)
        if pid is None:
            problems.append(f"{root}\tactive 但未注册进 harness.db（先 project register）")
            continue
        ts = last_tick(pid, p)
        threshold = misses * interval
        gap = None if ts is None else int((time.time() * 1000 - ts) / 1000)
        active.append((root, gap, threshold))
        if ts is None:
            problems.append(f"{root}\tactive 但从未有过 LOOP_TICK（阈值 {threshold // 60} 分钟）")
        elif gap > threshold:
            problems.append(
                f"{root}\t最近一拍 {gap // 60} 分钟前 > 阈值 {threshold // 60} 分钟（{misses} 拍）⇒ BLOCKED"
            )

    print("── 无人值守心跳 ──")
    print(f"  · 候选 {len(roots)} 个（DB 注册 {len(registered)} / 补充 {len(extra)}）；active {len(active)} / 跳过 {len(skipped)}")
    for root, gap, threshold in active:
        state = "从未拍过" if gap is None else f"最近一拍 {gap // 60} 分钟前"
        print(f"  · {root.name}  {state}（阈值 {threshold // 60} 分钟）")
    for root, why in skipped:
        print(f"  · {root.name} 跳过：{why}")
    if not active and not problems:
        print("  · 无 active 项目：判定不适用（draft 阶段 MUST NOT tick）")
    for msg in problems:
        print(f"  ✗ {msg}")
    if problems:
        print("loop-heartbeat: FAIL")
        return 1
    print("loop-heartbeat: OK")
    return 0

def self_test() -> int:
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="loop-hb-"))
    old = dict(os.environ)
    cwd = os.getcwd()
    cases: list[bool] = []
    try:
        os.chdir(tmp)  # 隔离：否则 cwd 上溯会把真实项目当候选，污染自检
        os.environ["HARNESS_DB"] = str(tmp / "harness.db")
        os.environ.pop("AI_PROJECT", None)
        def mk(tag: str) -> pathlib.Path:
            root = tmp / tag
            (root / ".ai").mkdir(parents=True)
            return root
        def write_anchor(root: pathlib.Path, status: str, interval: str = "5m", misses: str | None = "6"):
            body = ["```yaml", "schema_version: 1", f"status: {status}", "project_slug: " + root.name,
                    f"root: {root}", "executor: {kind: superagent-driver, worker: none}",
                    "ledger: {backend: harness.db, view: .ai/ledger.md}", "task_code_prefix: P",
                    f"tick: {{interval: {interval}, round_deadline: 45m, feature_quota_every: 5, max_same_cause_failures: 3"
                    + (f", heartbeat_misses: {misses}" if misses else "") + "}",
                    "commands: {check: 'true', test_full: 'true', doc_gate: none, index_refresh: none, smoke: none}",
                    "log_sources: [{name: event_log, kind: db, query: harness.db:event_log}]",
                    "gates: {human_stop: [destructive]}", "activation_blockers: []", "```", ""]
            (root / ".ai" / "loop-project.md").write_text("\n".join(body), encoding="utf-8")
            (root / ".ai" / "STACKS.md").write_text("## 已声明的栈\n", encoding="utf-8")

        db = pathlib.Path(os.environ["HARNESS_DB"])
        conn = sqlite3.connect(str(db))
        conn.executescript("""
            CREATE TABLE project(id INTEGER PRIMARY KEY, slug TEXT, root TEXT, enabled INTEGER DEFAULT 1);
            CREATE TABLE event_log(id INTEGER PRIMARY KEY, ts_ms INTEGER, project_id INTEGER, kind TEXT, severity TEXT);
        """)
        conn.commit()

        def register(root: pathlib.Path, pid: int):
            conn.execute("INSERT INTO project(id,slug,root,enabled) VALUES(?,?,?,1)", (pid, root.name, str(root)))
            conn.commit()

        def beat(pid: int, age_s: int):
            conn.execute("INSERT INTO event_log(ts_ms,project_id,kind,severity) VALUES(?,?,'LOOP_TICK','info')",
                         (int(time.time() * 1000) - age_s * 1000, pid))
            conn.commit()

        def case(name, expect, fn):
            try:
                rc = fn()
            except SystemExit as exc:
                rc = int(exc.code)
            ok = rc == expect
            cases.append(ok)
            print(f"  {'✓' if ok else '✗'} {name}：rc={rc}(期望 {expect})")

        # A 无 active 项目 → 通过（draft 不判定）
        a = mk("a")
        write_anchor(a, "draft")
        register(a, 1)
        case("正向·draft 跳过不判", 0, run)

        # B active 但未注册
        b = mk("b")
        write_anchor(b, "active")
        os.environ["AI_PROJECT"] = str(b)
        conn.execute("DELETE FROM project"); conn.commit()
        case("反向·active 未注册", 1, run)

        # C active 无任何拍点
        register(b, 2)
        case("反向·从未拍过", 1, run)

        # D 拍点陈旧（40 分钟 > 30 分钟）
        beat(2, 40 * 60)
        case("反向·心跳陈旧", 1, run)

        # E 拍点新鲜（2 分钟）→ 通过
        beat(2, 120)
        case("正向·心跳新鲜", 0, run)

        # F active 但锚点没声明 heartbeat_misses → 判负，不取默认值
        c = mk("c")
        write_anchor(c, "active", misses=None)
        register(c, 3)
        os.environ["AI_PROJECT"] = str(c)
        case("反向·阈值未声明", 1, run)
    finally:
        conn.close()
        os.chdir(cwd)
        os.environ.clear()
        os.environ.update(old)
        shutil.rmtree(tmp, ignore_errors=True)
    if all(cases):
        print(f"loop-heartbeat: OK（自检 {len(cases)} 条全部按预期）")
        return 0
    print("loop-heartbeat: FAIL（自检未按预期）")
    return 1

sys.exit(self_test() if MODE == "--self-test" else run())
PY
