#!/usr/bin/env bash
# talk-log.sh — 项目内的「用户原话记录」维护器（记录 / 归档 / 判定）
#
# ── 数据在哪（各项目自己的）───────────────────────────────────────
#   <项目>/.ai/memory/talk/talk.md                  最新在上（时间戳倒序）
#   <项目>/.ai/memory/talk/archive/talk-<周一>.md    一周一个文件，文件名 = 该周周一日期
# 机制（本脚本 + skill + 门禁）在全局，数据不跨项目共享。
#
# ── 为什么这样切 ────────────────────────────────────────────────
# 「用户说过什么」是**逐项目的证据**（换项目就换上下文），而"怎么记、怎么归档、
# 怎么判定期"是**跨项目相同的机制**。故机制上浮到 ~/.ai，数据留在各项目 `.ai/`。
#
# ── 子命令 ──────────────────────────────────────────────────────
#   add [--quiet] ["<一句话>"]  从 stdin 或参数读原话，加时间戳后**插到最上面**
#                        --quiet：只输出一行（`talk-log: +`/`=`），批量补录时省 token
#   archive              把早于 N 天（默认 7）的条目按「所在周的周一」归档后移出 talk.md
#   check                判定：格式 / 倒序 / 是否有该归档的旧条目 / 归档文件名与内容周一致
#   list                 打印当前 talk.md 的条目时间与首行（排障用）
#   --self-test          夹具自检（正向 1 + 反向 3），不改动真实数据
#   --help               本说明
#
# 环境变量：TALK_ROOT（默认：按项目根解析）——仅供 --self-test 与迁移脚本覆盖。
# 退出码：0 通过 / 1 有问题 / 2 判据不可得（根不存在、格式不可解析）
# 约定：成功时最后一行固定为 `talk-log: OK`（门禁契约同口径）

set -uo pipefail
DAYS="${TALK_ARCHIVE_DAYS:-7}"

usage() { sed -n '2,26p' "${BASH_SOURCE[0]}"; }

# 项目根解析（与 gates/CONTRACT.md 的「项目根解析」同序）
detect_proj() {
    local root cur a
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) root="$AI_PROJECT" ;; *) root="$PWD/$AI_PROJECT" ;; esac
        [ -f "$root/.ai/STACKS.md" ] || { echo "✗ AI_PROJECT 无效（缺 .ai/STACKS.md）：$root" >&2; return 2; }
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

# 项目根惰性解析：只有真正读写的子命令才需要它（--help / --self-test 不依赖项目）
resolve_root() {
    if [ -n "${TALK_ROOT:-}" ]; then ROOT="$TALK_ROOT"; return 0; fi
    ROOT="$(detect_proj)"; local drc=$?
    [ "$drc" -eq 2 ] && return 2
    if [ "$drc" -ne 0 ] || [ -z "$ROOT" ]; then
        echo "✗ 判据不可得：未检测到项目根（在项目内运行，或 export AI_PROJECT=<项目根>）" >&2
        return 2
    fi
    return 0
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
esac

# 判定/归档/追加的共用实现（同一段解析，避免两边规则漂移）
core() { # <mode> <root> <days> [text]
python3 - "$1" "$2" "$3" "${4:-}" <<'PY'
import os, sys, re, datetime, pathlib

mode, root, days, text = sys.argv[1], pathlib.Path(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
QUIET = os.environ.get("TALK_QUIET") == "1"
talk = root / ".ai" / "memory" / "talk" / "talk.md"
archive_dir = root / ".ai" / "memory" / "talk" / "archive"
HEADER_RE = re.compile(r'^## (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) — 用户\s*$')
PREAMBLE = """# 用户原话记录（最新在上）

> 由 `~/.ai/scripts/talk-log.sh` 维护。**MUST NOT** 手工调序：`add` 负责插到最上面，
> `archive` 负责把早于 {days} 天的条目按「所在周的周一」挪进 `archive/talk-<周一>.md`。
> 每条以 `## <YYYY-MM-DD HH:MM> — 用户` 开头，正文为用户原话（可多行，**逐字保留**）。
>
> 口径两条：① 时间戳是**记录时刻**，不是"当时说话的时刻"——本工具不伪造历史时间；
> ② 相同原话**只记一条**（`add` 自带去重，跨归档一起算），重复说不会被记成多条。

"""


def norm(content: str) -> str:
    """去重用的归一化：只抹平行尾空白与首尾空行/连续空行。

    刻意**不改字**（不折叠大小写、不删标点）：用户原话 MUST 逐字保留，
    去重只是"同一句话又说了两遍"这一种情形，不能顺手把"看起来像"的两句合并。
    """
    lines = [ln.rstrip() for ln in content.strip("\n").split("\n")]
    out = []
    for ln in lines:
        if not ln.strip() and (not out or not out[-1].strip()):
            continue
        out.append(ln)
    return "\n".join(out).strip()


def split_entries(body: str):
    """把正文切成 (preamble, [(dt, text), ...])。条目 MUST 以标题行开头。"""
    lines = body.split("\n")
    idx = [i for i, ln in enumerate(lines) if HEADER_RE.match(ln)]
    if not idx:
        return body.rstrip("\n"), []
    preamble = "\n".join(lines[:idx[0]]).rstrip("\n")
    entries = []
    for n, start in enumerate(idx):
        end = idx[n + 1] if n + 1 < len(idx) else len(lines)
        m = HEADER_RE.match(lines[start])
        dt = datetime.datetime.strptime(f"{m.group(1)} {m.group(2)}", "%Y-%m-%d %H:%M")
        content = "\n".join(lines[start + 1:end]).strip("\n")
        entries.append((dt, content.rstrip()))
    return preamble, entries


def render(preamble: str, entries) -> str:
    parts = [preamble.rstrip("\n"), ""]
    for dt, content in entries:
        parts.append(f"## {dt.strftime('%Y-%m-%d %H:%M')} — 用户")
        parts.append(content)
        parts.append("")
    return "\n".join(parts).rstrip("\n") + "\n"


def monday_of(dt: datetime.datetime) -> datetime.date:
    return (dt - datetime.timedelta(days=dt.weekday())).date()


def load(path: pathlib.Path):
    if not path.is_file():
        return None
    return split_entries(path.read_text(encoding="utf-8"))


def find_duplicate(body: str):
    """返回 (来源描述, 时间) —— 相同归一化内容在 talk.md 或任一归档里出现过。"""
    key = norm(body)
    sources = [("talk.md", talk)] if talk.is_file() else []
    if archive_dir.is_dir():
        sources += [(p.name, p) for p in sorted(archive_dir.glob("talk-*.md"))]
    for label, path in sources:
        _, entries = split_entries(path.read_text(encoding="utf-8"))
        for dt, content in entries:
            if norm(content) == key:
                return label, dt
    return None


def do_add() -> int:
    stamp = datetime.datetime.now().replace(second=0, microsecond=0)
    body = text.strip("\n")
    if not body.strip():
        print("✗ 没有内容：把用户原话通过 stdin 或参数传入", file=sys.stderr)
        return 2

    # 去重：相同原话只记一条（用户 2026-11-06 明确要求）。
    # 命中就**不新增、也不改旧条目的时间戳**——否则等于把"又说了一次"伪装成"新的一句话"。
    dup = find_duplicate(body)
    if dup:
        label, when = dup
        if QUIET:
            print("talk-log: =（已记录过，跳过）")
        else:
            print(f"  = 已在 {label}（{when:%Y-%m-%d %H:%M}）记录过相同内容，跳过（去重）")
            print("talk-log: OK")
        return 0
    if talk.is_file():
        preamble, entries = split_entries(talk.read_text(encoding="utf-8"))
    else:
        preamble, entries = PREAMBLE.format(days=days).rstrip("\n"), []
    entries.insert(0, (stamp, body))
    entries.sort(key=lambda e: e[0], reverse=True)   # 契约：时间戳倒序
    talk.parent.mkdir(parents=True, exist_ok=True)
    talk.write_text(render(preamble, entries), encoding="utf-8")
    if QUIET:
        # 批量补录时模型只需要知道「记了 / 没记」，不需要看正文与行数
        print("talk-log: +")
    else:
        print(f"  + 记录 {stamp.strftime('%Y-%m-%d %H:%M')}（{len(body.splitlines())} 行）")
        print("talk-log: OK")
    return 0


def do_archive() -> int:
    if not talk.is_file():
        print("  · 没有 talk.md，无需归档")
        print("talk-log: OK")
        return 0
    preamble, entries = split_entries(talk.read_text(encoding="utf-8"))
    cutoff = datetime.datetime.now() - datetime.timedelta(days=days)
    keep = [e for e in entries if e[0] >= cutoff]
    old = [e for e in entries if e[0] < cutoff]
    if not old:
        print(f"  · 无早于 {days} 天的条目，未归档")
        print("talk-log: OK")
        return 0

    buckets = {}
    for dt, content in old:
        buckets.setdefault(monday_of(dt), []).append((dt, content))

    archive_dir.mkdir(parents=True, exist_ok=True)
    for monday, items in sorted(buckets.items()):
        path = archive_dir / f"talk-{monday.isoformat()}.md"
        if path.is_file():
            ap, aentries = split_entries(path.read_text(encoding="utf-8"))
        else:
            ap = (f"# 用户原话归档（{monday.isoformat()} 那一周）\n\n"
                  f"> 由 `~/.ai/scripts/talk-log.sh archive` 维护；一个文件 = 一周（周一为周起始）。\n"
                  f"> 同一条消息只出现在一个归档里；MUST NOT 手工搬运（跨周条目会被判红）。").rstrip("\n")
            aentries = []
        aentries.extend(items)
        aentries.sort(key=lambda e: e[0], reverse=True)
        path.write_text(render(ap, aentries), encoding="utf-8")
        print(f"  → 归档 {len(items)} 条 → {path.relative_to(root)}")

    talk.write_text(render(preamble, sorted(keep, key=lambda e: e[0], reverse=True)), encoding="utf-8")
    print(f"  · talk.md 保留 {len(keep)} 条（cutoff {cutoff.strftime('%Y-%m-%d %H:%M')}）")
    print("talk-log: OK")
    return 0


def do_check() -> int:
    fail = 0
    if not talk.is_file():
        print("  · 未启用：本项目没有 .ai/memory/talk/talk.md（启用方式见 skill talk-log）")
        print("talk-log: OK")
        return 0
    preamble, entries = split_entries(talk.read_text(encoding="utf-8"))

    # 1) 倒序：最新在最上面
    for a, b in zip(entries, entries[1:]):
        if a[0] < b[0]:
            print(f"  ✗ 顺序错误：{a[0]:%Y-%m-%d %H:%M} 排在 {b[0]:%Y-%m-%d %H:%M} 之上（最新 MUST 在最上）")
            fail = 1
            break

    # 2) 该归档的旧条目还留在主文件
    cutoff = datetime.datetime.now() - datetime.timedelta(days=days)
    stale = [e for e in entries if e[0] < cutoff]
    if stale:
        print(f"  ✗ 有 {len(stale)} 条早于 {days} 天未归档（跑 `talk-log.sh archive`）；最早 {stale[-1][0]:%Y-%m-%d %H:%M}")
        fail = 1

    # 3) 去重：同一段原话 MUST 只出现一次（跨 talk.md 与归档一起算）
    seen = {}
    for dt, content in entries:
        seen.setdefault(norm(content), []).append(("talk.md", dt))
    if archive_dir.is_dir():
        for path in sorted(archive_dir.glob("talk-*.md")):
            _, aentries = split_entries(path.read_text(encoding="utf-8"))
            for dt, content in aentries:
                seen.setdefault(norm(content), []).append((path.name, dt))
    for key, hits in seen.items():
        if len(hits) > 1:
            first = key.split("\n")[0][:40]
            where = "、".join(f"{lab}@{dt:%Y-%m-%d}" for lab, dt in hits[:3])
            print(f"  ✗ 重复记录：同一段原话出现 {len(hits)} 次（{where}）：{first}…")
            fail = 1

    # 4) 归档：文件名 MUST 是周一，且条目 MUST 落在该周内
    if archive_dir.is_dir():
        for path in sorted(archive_dir.glob("talk-*.md")):
            m = re.fullmatch(r"talk-(\d{4}-\d{2}-\d{2})\.md", path.name)
            if not m:
                print(f"  ✗ 归档文件名不合契约：{path.name}（应为 talk-<YYYY-MM-DD>.md）")
                fail = 1
                continue
            try:
                monday = datetime.date.fromisoformat(m.group(1))
            except ValueError:
                print(f"  ✗ 归档文件名日期非法：{path.name}")
                fail = 1
                continue
            if monday.weekday() != 0:
                print(f"  ✗ 归档文件名不是周一：{path.name}（该周周一应为 "
                      f"{monday - datetime.timedelta(days=monday.weekday())}）")
                fail = 1
            _, aentries = split_entries(path.read_text(encoding="utf-8"))
            for dt, _content in aentries:
                if not (monday <= dt.date() < monday + datetime.timedelta(days=7)):
                    print(f"  ✗ {path.name} 含不属于该周的条目：{dt:%Y-%m-%d %H:%M}")
                    fail = 1
                    break

    print(f"  · talk.md {len(entries)} 条；归档目录 {len(list(archive_dir.glob('talk-*.md'))) if archive_dir.is_dir() else 0} 个文件")
    if fail:
        print("talk-log: FAIL")
        return 1
    print("talk-log: OK")
    return 0


if mode == "add":
    sys.exit(do_add())
elif mode == "archive":
    sys.exit(do_archive())
elif mode == "check":
    sys.exit(do_check())
elif mode == "list":
    if not talk.is_file():
        print("  · 没有 talk.md")
        sys.exit(0)
    _, entries = split_entries(talk.read_text(encoding="utf-8"))
    for dt, content in entries:
        first = content.split("\n")[0][:60]
        print(f"  {dt:%Y-%m-%d %H:%M}  {first}")
    sys.exit(0)
else:
    print(f"✗ 未知模式：{mode}", file=sys.stderr)
    sys.exit(2)
PY
}

case "${1:-}" in
    add)
        shift
        resolve_root || exit $?
        QUIET=0
        ARGS=()
        for a in "$@"; do
            case "$a" in
                --quiet) QUIET=1 ;;
                *) ARGS+=("$a") ;;
            esac
        done
        export TALK_QUIET="$QUIET"
        if [ "${#ARGS[@]}" -gt 0 ]; then
            core add "$ROOT" "$DAYS" "${ARGS[*]}"; exit $?
        fi
        if [ -t 0 ]; then
            echo "✗ 没有内容：用法 talk-log.sh add [--quiet] \"<原话>\"，或从 stdin 管道传入（支持多行）" >&2
            exit 2
        fi
        core add "$ROOT" "$DAYS" "$(cat)"; exit $? ;;
    archive) shift; resolve_root || exit $?; core archive "$ROOT" "$DAYS"; exit $? ;;
    check)   shift; resolve_root || exit $?; core check   "$ROOT" "$DAYS"; exit $? ;;
    list)    shift; resolve_root || exit $?; core list    "$ROOT" "$DAYS"; exit $? ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-talk-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        self_fail=0
        say() { printf '  %s %s\n' "$1" "$2"; }
        mk() { # <root>：造一个含 1 旧条目（14 天前）+ 1 新条目的 talk.md
            mkdir -p "$1/.ai/memory/talk"
            local old new
            old="$(date -d "-14 days" +%Y-%m-%d\ %H:%M)"
            new="$(date +%Y-%m-%d\ %H:%M)"
            { printf '# 用户原话记录（最新在上）\n\n> 夹具\n\n'
              printf '## %s — 用户\n新的一条\n\n' "$new"
              printf '## %s — 用户\n旧的一条\n' "$old"; } > "$1/.ai/memory/talk/talk.md"
        }
        R="$TMP/ok"; mk "$R"
        TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" archive >/dev/null 2>&1
        if TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" check >/dev/null 2>&1; then
            say ✓ "正向·归档后判定通过"; else say ✗ "正向·归档后判定未通过"; self_fail=1; fi
        # 归档文件必须只有一个、且文件名是周一、且只含旧条目
        n=$(ls "$R/.ai/memory/talk/archive" 2>/dev/null | wc -l)
        [ "$n" -eq 1 ] && say ✓ "正向·生成 1 个归档文件" || { say ✗ "正向·归档文件数=$n"; self_fail=1; }
        f="$(ls "$R/.ai/memory/talk/archive" | head -1)"
        d="${f#talk-}"; d="${d%.md}"   # 文件名去掉前缀与扩展名才是日期
        wd=$(date -d "$d" +%u 2>/dev/null || echo "?")
        [ "$wd" = "1" ] && say ✓ "正向·归档文件名是周一" || { say ✗ "正向·归档文件名非周一（$f）"; self_fail=1; }

        # 反向 1：乱序（旧的在上面）
        R="$TMP/order"; mk "$R"
        python3 - "$R" <<'PY2'
import sys, pathlib, re
p = pathlib.Path(sys.argv[1]) / ".ai/memory/talk/talk.md"
lines = p.read_text(encoding="utf-8").split("\n")
idx = [i for i,l in enumerate(lines) if l.startswith("## ")]
a, b = idx[0], idx[1]
head = lines[:a]
ea = lines[a:b]
eb = lines[b:]
p.write_text("\n".join(head + eb + ea), encoding="utf-8")
PY2
        if TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" check >/dev/null 2>&1; then say ✗ "反向·乱序未被发现"; self_fail=1; else say ✓ "反向·乱序按预期判红"; fi

        # 反向 2：旧条目未归档
        R="$TMP/stale"; mk "$R"
        if TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" check >/dev/null 2>&1; then say ✗ "反向·旧条目未归档未被发现"; self_fail=1; else say ✓ "反向·旧条目未归档按预期判红"; fi

        # 反向 3：重复内容（同一句话记了两遍）MUST 被判红
        R="$TMP/dup"; mk "$R"
        head="$(sed -n '1,6p' "$R/.ai/memory/talk/talk.md")"
        printf '%s\n## 2026-01-01 00:00 — 用户\n新的一条\n' "$head" > "$R/.ai/memory/talk/talk.md"
        if TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" check >/dev/null 2>&1; then say ✗ "反向·重复内容未被发现"; self_fail=1; else say ✓ "反向·重复内容按预期判红"; fi

        # 正向·去重：同一句话 add 两次，只应有 1 条
        R="$TMP/idem"; mk "$R"
        TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" add "同一句话" >/dev/null 2>&1
        TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" add "同一句话" >/dev/null 2>&1
        c=$(grep -c '^## .* — 用户$' "$R/.ai/memory/talk/talk.md")
        [ "$c" -eq 3 ] && say ✓ "正向·重复 add 只记 1 条（原有 2 + 新增 1）" \
            || { say ✗ "正向·重复 add 后条目数=$c（期望 3）"; self_fail=1; }

        # 反向 3：归档文件名不是周一
        R="$TMP/badname"; mk "$R"
        TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" archive >/dev/null 2>&1
        f="$(ls "$R/.ai/memory/talk/archive" | head -1)"
        mv "$R/.ai/memory/talk/archive/$f" "$R/.ai/memory/talk/archive/talk-2026-11-05.md" 2>/dev/null
        if TALK_ROOT="$R" bash "${BASH_SOURCE[0]}" check >/dev/null 2>&1; then say ✗ "反向·非周一文件名未被发现"; self_fail=1; else say ✓ "反向·非周一文件名按预期判红"; fi

        if [ "$self_fail" -eq 0 ]; then echo "talk-log: OK（自检 8 条全部按预期）"; exit 0; fi
        echo "talk-log: FAIL（自检未通过）"; exit 1 ;;
esac

usage >&2
exit 2
