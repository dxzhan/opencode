#!/usr/bin/env python3
"""loop-tick —— 无人值守循环的确定性一拍（无模型调用）。

合同：~/.ai/skills/unattended-loop/SKILL.md §4/§5/§8
项目参数：<项目>/.ai/loop-project.md（本脚本只读，不写）

用途：每 5 分钟由 automation 以 shell 动作调用一次。做四件事：
  1. 校验参数锚（缺项/未激活/根不符 → 拒跑，不取默认值）
  2. 记账：写 LOOP_TICK 事件；距上一拍超过 3×interval 记 LOOP_GAP
  3. 算本项目池（复用插件 tick --pipeline 入队，不复制就绪逻辑）
  4. 池空 → 机械补货（DB error 事件 / 项目 check 失败项）；仍空 → E_NO_CANDIDATES 事故

退出码（机械判据，automation 与门禁只看它）：
  0 池非空（已入队或已补货成功）
  1 空池事故 E_NO_CANDIDATES（已扫来源，0 合格候选）
  2 判据不可得（锚缺失/解析失败/未注册/DB 或 CLI 不可用）——MUST NOT 当成通过
  3 未激活（status!=active 或 activation_blockers 非空）

用法：
  loop-tick.py [--project PATH] [--json] [--dry-run]
  loop-tick.py --self-test          # 六条样本（含五条反向）
"""
from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

EXIT_OK, EXIT_EMPTY, EXIT_UNKNOWN, EXIT_INACTIVE = 0, 1, 2, 3
HOME = Path.home()
AI = Path(os.environ.get("AI_DIR", str(HOME / ".ai")))
REQUIRED = [
    "schema_version", "status", "project_slug", "root",
    "executor.kind", "ledger.backend", "task_code_prefix",
    "tick.interval", "tick.round_deadline", "tick.feature_quota_every",
    "tick.max_same_cause_failures",
    "tick.heartbeat_misses",
    "commands.check", "commands.test_full",
    "log_sources", "gates.human_stop",
]
# 事件 kind 受 CHECK(kind GLOB '[A-Z]*') 与 scope 封闭集约束
SCOPE = "sched"


class Fail(Exception):
    def __init__(self, code: str, msg: str, rc: int = EXIT_UNKNOWN):
        super().__init__(f"{code}: {msg}")
        self.code, self.msg, self.rc = code, msg, rc


def now_ms() -> int:
    return int(time.time() * 1000)


def iso() -> str:
    return datetime.now().astimezone().replace(microsecond=0).isoformat()


def resolve_project(explicit: str | None) -> Path:
    cand = explicit or os.environ.get("AI_PROJECT")
    if cand:
        p = Path(cand).expanduser().resolve()
    else:
        p = Path.cwd().resolve()
        while True:
            if (p / ".ai" / "STACKS.md").is_file() and p.resolve() != AI.resolve():
                break
            if p.parent == p:
                raise Fail("E_PROJECT_UNRESOLVED", "从 cwd 上溯未找到含 .ai/STACKS.md 的项目根")
            p = p.parent
    if not (p / ".ai" / "STACKS.md").is_file():
        raise Fail("E_PROJECT_UNRESOLVED", f"{p} 缺 .ai/STACKS.md（项目根判定失败）")
    return p


def load_anchor(root: Path) -> dict:
    path = root / ".ai" / "loop-project.md"
    if not path.is_file():
        raise Fail("E_ANCHOR_MISSING", f"缺 {path}（复制 ~/.ai/skills/unattended-loop/templates/loop-project.md）")
    text = path.read_text(encoding="utf-8")
    m = re.search(r"```ya?ml\n(.*?)```", text, re.S)
    if not m:
        raise Fail("E_ANCHOR_MISSING", f"{path} 无 ```yaml 参数块")
    try:
        import yaml  # noqa: PLC0415
    except ImportError as exc:  # 判据不可得，不猜
        raise Fail("E_DEPS_MISSING", f"python 缺 PyYAML（{exc}）") from exc
    data = yaml.safe_load(m.group(1))
    if not isinstance(data, dict):
        raise Fail("E_ANCHOR_INVALID", f"{path} 参数块不是映射")
    return data


def dig(data: dict, dotted: str):
    cur = data
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def validate(data: dict, root: Path) -> None:
    missing = [k for k in REQUIRED if dig(data, k) in (None, "", [])]
    if missing:
        raise Fail("E_ANCHOR_MISSING", f"锚点缺必填项：{', '.join(missing)}（MUST NOT 取默认值）")
    declared = Path(str(data["root"])).expanduser().resolve()
    if declared != root:
        raise Fail("E_ANCHOR_ROOT_MISMATCH", f"锚点 root={declared} 与实际项目根 {root} 不一致")


def parse_interval(s: str) -> int:
    m = re.fullmatch(r"\s*(\d+)\s*([smh])\s*", str(s))
    if not m:
        raise Fail("E_ANCHOR_INVALID", f"tick.interval 无法解析：{s!r}（只支持 Ns/Nm/Nh）")
    n, unit = int(m.group(1)), m.group(2)
    return n * {"s": 1, "m": 60, "h": 3600}[unit]


def db_path() -> Path:
    env = os.environ.get("HARNESS_DB") or os.environ.get("SUPERAGENT_HOME") or os.environ.get("HARNESS_HOME")
    if os.environ.get("HARNESS_DB"):
        return Path(os.environ["HARNESS_DB"]).expanduser()
    if env:
        return Path(env).expanduser() / "harness.db"
    return AI / "state" / "harness.db"


def cli_path(root: Path) -> list[str]:
    env = os.environ.get("SUPERAGENT_CLI")
    if env:
        return [*shlex.split(env)] if " " in env else ["node", env]
    cand = root / ".opencode" / "plugins" / "superagent" / "dist" / "cli.js"
    if cand.is_file():
        return ["node", str(cand)]
    raise Fail("E_CLI_MISSING", f"找不到 superagent CLI（{cand}）；用 SUPERAGENT_CLI 指定，MUST NOT 猜")


def connect(path: Path):
    import sqlite3  # noqa: PLC0415

    if not path.is_file():
        raise Fail("E_DB_MISSING", f"{path} 不存在（先跑 superagent db init）")
    conn = sqlite3.connect(str(path), timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    return conn


def project_row(conn, root: Path) -> sqlite3.Row:
    row = conn.execute("SELECT id, slug FROM project WHERE root=?", (str(root),)).fetchone()
    if row is None:
        raise Fail(
            "E_PROJECT_UNREGISTERED",
            f"{root} 未注册进 {conn.execute('PRAGMA database_list').fetchone()['file']}；"
            f"先跑 superagent project register --slug=<s> --root={root}",
        )
    return row


def emit_event(conn, pid: int, kind: str, severity: str, payload: dict, ref: str = "", subject: tuple | None = None) -> int:
    st, sid = subject or (None, None)
    cur = conn.execute(
        "INSERT INTO event_log(ts_ms,project_id,scope,kind,severity,subject_type,subject_id,payload,ref)"
        " VALUES(?,?,?,?,?,?,?,?,?)",
        (now_ms(), pid, SCOPE, kind, severity, st, sid, json.dumps(payload, ensure_ascii=False), ref),
    )
    return int(cur.lastrowid)


def pool_state(conn, pid: int) -> dict:
    live = conn.execute(
        "SELECT count(*) c FROM sched_run WHERE project_id=? AND status IN ('queued','leased','running')", (pid,)
    ).fetchone()["c"]
    backlog = conn.execute(
        "SELECT count(*) c FROM todo WHERE project_id=? AND status IN ('pending','ready','needs_human')", (pid,)
    ).fetchone()["c"]
    waiting = conn.execute(
        """SELECT count(*) c FROM todo t WHERE t.project_id=? AND t.status IN ('pending','ready','needs_human')
             AND EXISTS (SELECT 1 FROM todo_edge e JOIN todo f ON f.id=e.from_todo
                          WHERE e.to_todo=t.id AND f.status NOT IN ('done','cancelled'))""",
        (pid,),
    ).fetchone()["c"]
    return {"live": live, "backlog": backlog, "waiting": waiting}


CHECK_LINE = re.compile(r"^\s*[✗❌]\s+([A-Za-z0-9_.:/-]+)|^([A-Za-z0-9_.-]+):\s*FAIL\b")


def scan_check(root: Path, cmd: str) -> list[dict]:
    if str(cmd).strip() in ("none", ""):
        return []
    argv = ["bash", "-lc", cmd] if not cmd.startswith(("bash ", "sh ")) else shlex.split(cmd)
    try:
        p = subprocess.run(argv, cwd=str(root), capture_output=True, text=True, timeout=900)
    except (subprocess.TimeoutExpired, OSError) as exc:
        raise Fail("E_CHECK_UNAVAILABLE", f"项目 check 命令无法执行：{exc}") from exc
    if p.returncode == 0:
        return []
    names: list[str] = []
    raw: list[str] = []
    for line in (p.stdout + p.stderr).splitlines():
        m = CHECK_LINE.match(line)
        if m:
            name = (m.group(1) or m.group(2) or "").rstrip(":")
            if name and name not in names:
                names.append(name)
                raw.append(line.strip()[:200])
    if not names:
        names = ["check"]
        raw = [l.strip()[:200] for l in (p.stdout + p.stderr).splitlines() if l.strip()][-3:]
    elif len(names) > 1 and "check" in names:
        # 聚合行 `check: FAIL` 与具体门禁是同一失败，留着只会造重复节点
        names.remove("check")
    ev = "；".join(raw)
    return [
        {
            "code_suffix": "GATE-" + re.sub(r"[^A-Za-z0-9]+", "-", n).strip("-").upper(),
            "text": f"项目 check 失败项：{n}（证据：`{cmd}` 退出码 {p.returncode}；原文：{ev}）；"
                    f"判据：该门禁独立跑 rc=0；收益：恢复门禁绿；指纹：check:{n}；depends_on: []（补货未猜边）",
            "ref": f"check:{n}",
        }
        for n in names
    ]


def scan_events(conn, pid: int, prefix: str) -> list[dict]:
    # 排除本循环自己写的事件（LOOP_*），否则「空池事故」会被下一拍当成待办，形成自我循环
    rows = conn.execute(
        "SELECT id,kind,ref FROM event_log WHERE project_id=? AND severity='error'"
        " AND kind NOT LIKE 'LOOP\\_%' ESCAPE '\\'"
        " AND (subject_type IS NULL OR subject_type<>'todo') ORDER BY id DESC LIMIT 50",
        (pid,),
    ).fetchall()
    out = []
    for r in rows:
        out.append(
            {
                "code_suffix": f"EVT-{r['id']}",
                "text": f"运行期错误事件 #{r['id']}（kind={r['kind']}，ref={r['ref'] or '-'}）；"
                        f"判据：该 kind 不再出现在 event_log 的 error 行；收益：消除已知故障；"
                        f"指纹：event:{r['id']}；depends_on: []（补货未猜边）",
                "ref": f"event:{r['id']}",
            }
        )
    return out


def ledger_unsliced(root: Path, rel: str) -> int:
    path = (root / rel) if not Path(rel).is_absolute() else Path(rel)
    if not path.is_file():
        return 0
    n = 0
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("|") and re.match(r"^\|\s*[A-Z]+[0-9]+\s*\|", line):
            n += 1
    return n


def tick(project: str | None, dry: bool, as_json: bool) -> tuple[int, dict]:
    root = resolve_project(project)
    data = load_anchor(root)
    validate(data, root)
    interval = parse_interval(data["tick"]["interval"])
    prefix = str(data["task_code_prefix"]).rstrip("-")
    blockers = [b for b in (data.get("activation_blockers") or []) if str(b).strip()]

    if str(data["status"]).strip() != "active":
        raise Fail("E_NOT_ACTIVE", f"status={data['status']}；阻断项：{blockers or '（空，但状态未激活）'}", EXIT_INACTIVE)
    if blockers:
        raise Fail("E_ANCHOR_INCONSISTENT", f"status=active 但 activation_blockers 非空：{blockers}", EXIT_INACTIVE)

    conn = connect(db_path())
    row = project_row(conn, root)
    pid, slug = int(row["id"]), str(row["slug"])

    last = conn.execute(
        "SELECT ts_ms FROM event_log WHERE project_id=? AND kind='LOOP_TICK' ORDER BY id DESC LIMIT 1", (pid,)
    ).fetchone()
    gap_s = None if last is None else int((now_ms() - int(last["ts_ms"])) / 1000)
    gap_warn = gap_s is not None and gap_s > 3 * interval

    state = pool_state(conn, pid)
    created: list[str] = []
    skipped: list[str] = []
    sources = {}
    verdict = "pool"

    if not (state["live"] or state["backlog"]):
        # 池空 → 机械补货。先让插件把该入队的入队（复用其就绪逻辑），再看是否真空。
        if not dry:
            cli = cli_path(root)
            # 就绪计算是全局的（§6.5 按 enabled 项目逐个算），不接受 --project；本项目只读自己的队列
            p = subprocess.run([*cli, "tick", "--pipeline", "--json"],
                               capture_output=True, text=True, timeout=600)
            if p.returncode != 0:
                raise Fail("E_TICK_UNAVAILABLE", f"superagent tick --pipeline 失败：{p.stdout.strip() or p.stderr.strip()}")
            state = pool_state(conn, pid)

    if not (state["live"] or state["backlog"]):
        sources["event_error"] = len(scan_events(conn, pid, prefix))
        cands = scan_events(conn, pid, prefix) + scan_check(root, str(data["commands"]["check"]))
        sources["check_fail"] = len(cands) - sources["event_error"]
        ledger_rel = str(dig(data, "ledger.view") or "")
        sources["ledger_unsliced"] = ledger_unsliced(root, ledger_rel) if ledger_rel else 0
        sources["log_files"] = sum(
            1 for s in (data.get("log_sources") or []) if isinstance(s, dict) and s.get("kind") == "file"
        )

        cli = cli_path(root) if cands else None
        for c in cands:
            code = f"{prefix}-{c['code_suffix']}"
            exists = conn.execute("SELECT status FROM todo WHERE project_id=? AND code=?", (pid, code)).fetchone()
            if exists:
                if exists["status"] == "done":
                    if not dry:
                        emit_event(conn, pid, "LOOP_REGRESSION", "error",
                                   {"code": code, "ref": c["ref"]}, ref=c["ref"])
                skipped.append(f"{code}({exists['status']})")
                continue
            if dry:
                created.append(code + "(dry)")
                continue
            p = subprocess.run([*cli, "todo", "add", "--code", code, "--text", c["text"],
                                "--project", str(root)], capture_output=True, text=True, timeout=120)
            if p.returncode != 0:
                raise Fail("E_REPLENISH_FAILED", f"创建 {code} 失败：{p.stdout.strip() or p.stderr.strip()}")
            created.append(code)

        if not dry:
            emit_event(conn, pid, "LOOP_REPLENISH", "info",
                       {"created": created, "skipped": skipped, "sources": sources})
        state = pool_state(conn, pid) if not dry else state
    if not (state["live"] or state["backlog"]):
        verdict = "empty"
        # 空池同样是「还活着」的证据：先写拍点，再报事故，否则心跳门禁会把「活着但没活」误判成「死了」
        if not dry:
            if gap_warn:
                emit_event(conn, pid, "LOOP_GAP", "warn", {"gap_s": gap_s, "interval_s": interval})
            emit_event(conn, pid, "LOOP_TICK", "info",
                       {"live": state["live"], "backlog": state["backlog"], "waiting": state["waiting"],
                        "created": created, "verdict": verdict})
            # 同一事故不重复刷屏：1 小时内已有 LOOP_NO_CANDIDATES 就不再写（退出码仍为 1，信号不消失）
            last = conn.execute(
                "SELECT ts_ms FROM event_log WHERE project_id=? AND kind='LOOP_NO_CANDIDATES'"
                " ORDER BY id DESC LIMIT 1", (pid,)
            ).fetchone()
            if last is None or (now_ms() - int(last["ts_ms"])) > 3_600_000:
                emit_event(conn, pid, "LOOP_NO_CANDIDATES", "error",
                           {"sources": sources, "skipped": skipped, "ledger_unsliced": sources["ledger_unsliced"]})
            raise Fail(
                "E_NO_CANDIDATES",
                f"补货 0 合格候选（已扫：DB error 事件 {sources['event_error']} 条 / check 失败项 {sources['check_fail']} 个 / "
                f"台账未切分 {sources['ledger_unsliced']} 条 / 文件日志 {sources['log_files']} 个）；"
                "空池是事故：需模型轮切分台账或人工指定切片",
                EXIT_EMPTY,
            )
    else:
        verdict = "replenished" if created else "pool"

    if not dry:
        if gap_warn:
            emit_event(conn, pid, "LOOP_GAP", "warn", {"gap_s": gap_s, "interval_s": interval})
        emit_event(conn, pid, "LOOP_TICK", "info",
                   {"live": state["live"], "backlog": state["backlog"], "waiting": state["waiting"],
                    "created": created, "verdict": verdict})
    result = {
        "ok": True, "project": slug, "root": str(root), "status": "active",
        "live": state["live"], "backlog": state["backlog"], "waiting": state["waiting"],
        "created": created, "skipped": skipped, "sources": sources,
        "gap_s": gap_s, "gap_warn": gap_warn, "verdict": verdict, "dry_run": dry,
    }
    return EXIT_OK, result


def self_test() -> int:
    """六条样本：1 正向 + 5 反向。全部在 mktemp 内，结束即清理。"""
    cli = os.environ.get("SUPERAGENT_CLI")
    if not cli:
        cand = resolve_project(None) / ".opencode" / "plugins" / "superagent" / "dist" / "cli.js"
        if cand.is_file():
            cli = str(cand)
    if not cli:
        print("✗ 判据不可得：self-test 需要 SUPERAGENT_CLI（或在本项目内运行）")
        return EXIT_UNKNOWN
    tmp = Path(tempfile.mkdtemp(prefix="loop-tick-"))
    old_env = dict(os.environ)
    try:
        db = tmp / "harness.db"
        os.environ["HARNESS_DB"] = str(db)
        os.environ["SUPERAGENT_CLI"] = cli
        proj = tmp / "proj"
        (proj / ".ai").mkdir(parents=True)
        (proj / ".git").mkdir()
        (proj / ".ai" / "STACKS.md").write_text("## 已声明的栈\n", encoding="utf-8")
        subprocess.run(["node", cli, "db", "init", "--global", "--json"], capture_output=True, check=True)
        anchor = proj / ".ai" / "loop-project.md"
        ledger = proj / ".ai" / "ledger.md"
        ledger.write_text("| ID | 条目 |\n|---|---|\n| P1 | 未切片条目 |\n", encoding="utf-8")

        def write_anchor(status="active", blockers="[]", check_cmd="true", drop=None, root=str(proj)):
            body = f"""```yaml
schema_version: 1
status: {status}
project_slug: demo
root: {root}
executor: {{kind: superagent-driver, worker: none}}
ledger: {{backend: harness.db, view: .ai/ledger.md}}
task_code_prefix: P
tick: {{interval: 5m, round_deadline: 45m, feature_quota_every: 5, max_same_cause_failures: 3, heartbeat_misses: 6}}
commands: {{check: '{check_cmd}', test_full: 'true', doc_gate: none, index_refresh: none, smoke: none}}
log_sources: [{{name: event_log, kind: db, query: harness.db:event_log}}]
gates: {{human_stop: [destructive]}}
activation_blockers: {blockers}
```
"""
            if drop:
                body = "\n".join(l for l in body.splitlines() if drop not in l)
            anchor.write_text(body, encoding="utf-8")

        cases = []

        def run_case(name, fn, want_rc, want_code=None):
            try:
                rc = fn()
                got = None
            except Fail as f:
                rc, got = f.rc, f.code
            ok = rc == want_rc and (want_code is None or got == want_code)
            cases.append(ok)
            print(f"  {'✓' if ok else '✗'} {name}：rc={rc}(期望 {want_rc}) code={got or '-'}")

        def bare():
            return tick(str(proj), False, False)[0]

        anchor.unlink(missing_ok=True)
        run_case("反向·锚缺失", bare, EXIT_UNKNOWN, "E_ANCHOR_MISSING")

        write_anchor(drop="tick:")
        run_case("反向·缺必填项", bare, EXIT_UNKNOWN, "E_ANCHOR_MISSING")

        write_anchor(status="draft", blockers="['tick 脚本未交付']")
        run_case("反向·未激活", bare, EXIT_INACTIVE, "E_NOT_ACTIVE")

        write_anchor()
        run_case("反向·项目未注册", bare, EXIT_UNKNOWN, "E_PROJECT_UNREGISTERED")

        subprocess.run(["node", cli, "project", "register", "--slug", "demo", "--root", str(proj), "--json"],
                       capture_output=True, check=True)
        run_case("反向·空池无候选", bare, EXIT_EMPTY, "E_NO_CANDIDATES")

        import sqlite3

        c = sqlite3.connect(str(db))
        c.execute("INSERT INTO event_log(ts_ms,project_id,scope,kind,severity,payload,ref)"
                  " VALUES(?,1,'sched','RUN_FAIL','error','{}','test')", (now_ms(),))
        c.commit()
        c.close()
        rc, res = tick(str(proj), False, False)
        first = res["created"]
        rc2, res2 = tick(str(proj), False, False)
        ok = rc == EXIT_OK and len(first) == 1 and rc2 == EXIT_OK and res2["backlog"] >= 1 and not res2["created"]
        cases.append(ok)
        print(f"  {'✓' if ok else '✗'} 正向·错误事件补货且去重：created={first} 二次 created={res2['created']} backlog={res2['backlog']}")
    finally:
        os.environ.clear()
        os.environ.update(old_env)
        shutil.rmtree(tmp, ignore_errors=True)
    if all(cases):
        print(f"loop-tick: OK（自检 {len(cases)} 条全部按预期）")
        return EXIT_OK
    print("loop-tick: FAIL（自检未按预期）")
    return 1


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        return self_test()
    project = None
    if "--project" in argv:
        project = argv[argv.index("--project") + 1]
    dry = "--dry-run" in argv
    as_json = "--json" in argv
    if "--help" in argv or "-h" in argv:
        print(__doc__)
        return EXIT_OK
    try:
        rc, res = tick(project, dry, as_json)
    except Fail as f:
        if as_json:
            print(json.dumps({"ok": False, "code": f.code, "message": f.msg, "ts": iso()}, ensure_ascii=False))
        else:
            print(f"loop-tick {iso()} {f.code}: {f.msg}", file=sys.stderr)
        return f.rc
    if as_json:
        print(json.dumps(res, ensure_ascii=False))
    else:
        print(
            f"loop-tick {iso()} project={res['project']} live={res['live']} backlog={res['backlog']} "
            f"waiting={res['waiting']} created={len(res['created'])} verdict={res['verdict']}"
            + ("  ⚠ 心跳间隔超标" if res["gap_warn"] else "")
        )
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
