#!/usr/bin/env bash
# 门禁：文档保鲜体系（登记 → 核实 → 同步 → 判定）
#
# ── 它防什么 ────────────────────────────────────────────────────
# 文档会过期，但**读起来仍像在生效**（陈旧的正确文本比缺失更危险）。
# 而"记得更新文档"是纯提示词约束 → 执行率取决于当次注意力。
# 本门禁把整个**文档生命周期**（新建 / 修改 / 删除 / 继续使用）变成可判定：
#
#   A 登记有效性：登记表每行路径 MUST 存在（`undelivered` 例外，显式声明不存在）
#   B 登记完整性：受管集合（目录规则，脚本内单源）⊆ 登记表
#                 ⇒ **新建**文档未登记 = 红；**删除**后未迁出登记 = 红
#   C 修改已核实：内容哈希 MUST 与登记一致（`ledger` 豁免）
#                 ⇒ **修改**文档却没重新核实/同步 = 红。用哈希而非 mtime：
#                   mtime 在裸 checkout / CI 上等于检出时间，会被判成"全都改过"（假红）
#   D 事实型标记：`living` / `env-state` 的正文 MUST 带核实时间，且与登记表一致
#   E 超期提醒：核实时间距今 > MAXDAYS 天 ⇒ 提醒（不失败；核实 ≠ 改字符串）
#   F skill 契约：每个 `skills/*/SKILL.md` MUST 声明 `- **文档产出**：…`
#                 （`none` 或 `via doc-freshness`）—— 其他 skill 产出文档必须走本体系
#
# ── 单一事实源 ───────────────────────────────────────────────────
# 全局：`~/.ai/doc-registry.tsv`    项目：`<项目>/docs/doc-registry.tsv`（**入仓**，CI 也能判）
# 受管目录规则与默认类别只在**本脚本**里（`MANAGED_*` / `DEFAULT_CLASS`），
# 文档与 skill 只写"怎么用"，MUST NOT 复写规则（复写即漂移）。
#
# ── 退出码 ──────────────────────────────────────────────────────
#   0 通过 / 1 有违规 / 2 判据不可得（登记表缺失或不可解析）
#
# ── 用法 ────────────────────────────────────────────────────────
#   bash check-freshness.sh              # 判定
#   bash check-freshness.sh --sync       # 把「新建/已改/已删」同步进登记表（留痕打印）
#   bash check-freshness.sh --self-test  # 5 条夹具（正控 1 + 反向 4）
#   bash check-freshness.sh --help       # 本说明（doc-lint ⑪ 自证调用）

set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-freshness.sh｜无参数｜0=通过 1=有问题｜freshness: OK
AI="${AI_DIR:-$HOME/.ai}"
MAXDAYS=90

usage() { sed -n '2,36p' "${BASH_SOURCE[0]}"; }

# 项目根解析 = CONTRACT.md §项目根解析（AI_PROJECT → cwd 上溯 .ai/STACKS.md → 无则项目侧跳过并披露）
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

# 判定/同步的唯一实现（判定与同步共用同一段扫描，避免两边规则漂移）
judge() { # <mode: judge|sync> <ai> <proj> <maxdays>
python3 - "$1" "$2" "$3" "$4" <<'PY'
import hashlib, re, sys, datetime, pathlib

mode, ai, proj, maxdays = sys.argv[1], pathlib.Path(sys.argv[2]), sys.argv[3], int(sys.argv[4])
PROJ = pathlib.Path(proj) if proj else None
today = datetime.date.today()

# ── 受管目录规则（单一事实源）──────────────────────────────────────
MANAGED_GLOBAL = [
    "harness/*.md", "harness/**/*.md",
    "skills/*/SKILL.md", "skills/*/templates/*.md",
    "shared/*.md", "team/**/*.md", "specialties/**/*.md",
    "stacks/*.md", "stacks/**/*.md",
    "tools/*.md",
    "MEMORY.md", "README.md", "SCHEMA.md",
    "memory/*.md", "memory/feedback/*.md",
]
MANAGED_PROJECT = [
    "AGENTS.md",              # 项目入口即需求/纪律载体，改过必须重新核实（2026-11-13 用户裁决）
    "docs/*.md", "docs/**/*.md",
    ".ai/agents/*.md",
    ".ai/loop-project.md",    # 无人值守参数锚（缺项拒跑；漂移必须有哈希判据）
    "openspec/changes/*/design.md",
    "openspec/changes/*/specs/**/spec.md",
    "openspec/specs/*/spec.md",
]
# 冻结/追加型：不参与受管（归档与按日记录不改写）
EXCLUDE_PARTS = {"archive", "bak", "_archive", "sessions", "daily", "dist", "qbee-nox-cache"}

# 默认类别（按路径判定；登记表里可覆写）
def default_class(rel: str) -> str:
    # 事实型（要核实时间）只给「随环境变化」的几份；规则/机制文档是交付型——
    # 它们不会因为"时间过去"而变假，只会在被改动后需要重新核实（判据 C 管这个）。
    if rel in ("MEMORY.md", "memory/llm-fleet.md"):
        return "living"
    if rel == "tools/LOADER-BEHAVIOR.md":
        return "env-state"
    if rel.startswith("docs/"):
        return "usage"
    if rel.startswith(".ai/agents/"):
        return "ledger"
    if rel.startswith("openspec/"):
        return "design"
    return "rule"

FACT_CLASSES = {"living", "env-state"}
NO_HASH_CLASSES = {"ledger", "undelivered"}
MARK = re.compile(r'(last_verified|最后核实|核实于)[^\d\n]{0,6}?(\d{4}-\d{2}-\d{2})', re.I)


def digest(p: pathlib.Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()[:16]


def managed_files(root: pathlib.Path, patterns: list[str]) -> list[str]:
    out = set()
    for pat in patterns:
        for p in root.glob(pat):
            if not p.is_file():
                continue
            rel = p.relative_to(root)
            if EXCLUDE_PARTS & set(rel.parts):
                continue
            out.add(rel.as_posix())
    return sorted(out)


def load(registry: pathlib.Path):
    rows = {}
    if not registry.is_file():
        return rows
    for line in registry.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        parts = line.split("\t")
        if len(parts) < 4:
            continue
        rows[parts[0]] = {"class": parts[1], "verified_at": parts[2], "hash": parts[3]}
    return rows


def dump(registry: pathlib.Path, rows) -> None:
    lines = ["# 文档登记表（文档保鲜体系单一事实源；由 check-freshness.sh --sync 维护）",
             "# path<TAB>class<TAB>verified_at<TAB>content_hash",
             "# class: living|env-state（事实型：正文须带核实时间） / rule|design|usage（交付型：改了须同步）",
             "#        ledger（追加型：只要求登记） / undelivered（显式声明不存在）"]
    for path in sorted(rows):
        r = rows[path]
        lines.append("\t".join([path, r["class"], r["verified_at"], r["hash"]]))
    registry.write_text("\n".join(lines) + "\n", encoding="utf-8")


def sync_root(root: pathlib.Path, registry: pathlib.Path, patterns) -> int:
    rows = load(registry)
    files = managed_files(root, patterns)
    added, updated, removed = [], [], []
    for rel in files:
        h = digest(root / rel)
        if rel not in rows:
            rows[rel] = {"class": default_class(rel), "verified_at": today.isoformat(), "hash": h}
            added.append(rel)
        elif rows[rel]["class"] not in NO_HASH_CLASSES and rows[rel]["hash"] != h:
            rows[rel]["verified_at"] = today.isoformat()
            rows[rel]["hash"] = h
            updated.append(rel)
    for rel in list(rows):
        if not (root / rel).exists() and rows[rel]["class"] != "undelivered":
            removed.append(rel)
            del rows[rel]
    dump(registry, rows)
    tag = str(registry)
    for rel in added:
        print(f"  + 登记 {tag}::{rel}")
    for rel in updated:
        print(f"  ~ 重新核实 {tag}::{rel}")
    for rel in removed:
        print(f"  - 迁出 {tag}::{rel}")
    if not (added or updated or removed):
        print(f"  · {tag}：无变化")
    return 0


def judge_root(root: pathlib.Path, registry: pathlib.Path, patterns, label: str) -> int:
    if not registry.is_file():
        # harness 根不存在 = 本机没装这套马具（CI / 裸环境）⇒ 先决缺失，交 3 让聚合器记 SKIPPED。
        # 根存在但登记表缺 = 真实违规（装了却没用起来）⇒ 1，并给可执行的下一条命令。
        if label == "" and not root.is_dir():
            print(f"  — 先决缺失：{root} 不存在（本机未安装 harness）⇒ 全局侧跳过，非通过")
            return 3
        print(f"  ✗ {label}缺登记表：{registry}（先跑 `--sync` 登记）")
        return 1
    rows = load(registry)
    if not rows:
        print(f"  ✗ {label}登记表为空：{registry}（跑 `--sync` 登记）")
        return 1

    fail = 0
    files = managed_files(root, patterns)
    managed = set(files)

    # A 登记有效性
    for rel in sorted(rows):
        if rows[rel]["class"] == "undelivered":
            continue
        if not (root / rel).exists():
            print(f"  ✗ {label}{rel}：已登记但文件不存在（删除/改名后 MUST 跑 --sync 迁出）")
            fail = 1

    # B 登记完整性
    for rel in files:
        if rel not in rows:
            print(f"  ✗ {label}{rel}：受管文档未登记（新建 MUST 登记；跑 --sync）")
            fail = 1

    # C 修改已核实 + D 事实型标记
    stale = []
    for rel in files:
        rec = rows.get(rel)
        if not rec:
            continue
        if rec["class"] in NO_HASH_CLASSES:
            continue
        if rec["hash"] != digest(root / rel):
            print(f"  ✗ {label}{rel}：内容改过但未重新核实（登记 {rec['verified_at']}）；核实后跑 --sync")
            fail = 1
        if rec["class"] in FACT_CLASSES:
            text = (root / rel).read_text(encoding="utf-8", errors="replace")
            m = MARK.search(text)
            if not m:
                print(f"  ✗ {label}{rel}：{rec['class']} 类文档缺核实时间标记（last_verified / 最后核实 / 核实于）")
                fail = 1
            elif m.group(2) != rec["verified_at"]:
                print(f"  ✗ {label}{rel}：正文核实时间 {m.group(2)} ≠ 登记 {rec['verified_at']}（两处 MUST 一致）")
                fail = 1
        # E 超期提醒
        try:
            age = (today - datetime.date.fromisoformat(rec["verified_at"])).days
            if age > maxdays:
                stale.append(f"{rel}({age} 天)")
        except ValueError:
            print(f"  ✗ {label}{rel}：登记表核实时间不是 YYYY-MM-DD：{rec['verified_at']}")
            fail = 1

    # F skill 契约：产出文档的 skill MUST 走本体系
    if label == "":
        for skill in sorted((root / "skills").glob("*/SKILL.md")):
            text = skill.read_text(encoding="utf-8", errors="replace")
            m = re.search(r'^- \*\*文档产出\*\*：(.+)$', text, re.M)
            if not m:
                print(f"  ✗ skills/{skill.parent.name}/SKILL.md：缺 `- **文档产出**：` 声明（none 或 via doc-freshness）")
                fail = 1
            elif ("doc-freshness" not in m.group(1)) and (m.group(1).strip() != "none"):
                print(f"  ✗ skills/{skill.parent.name}/SKILL.md：文档产出声明非法（只能是 none 或含 doc-freshness）")
                fail = 1

    print(f"  · {label}受管 {len(files)} 份 / 登记 {len(rows)} 行")
    if stale:
        print(f"  ⚠ 超期未核实（>{maxdays} 天，提醒不失败）：" + "、".join(stale[:8])
              + ("…" if len(stale) > 8 else ""))
    return fail


rc = 0
if mode == "sync":
    rc |= sync_root(ai, ai / "doc-registry.tsv", MANAGED_GLOBAL)
    if PROJ:
        rc |= sync_root(PROJ, PROJ / "docs" / "doc-registry.tsv", MANAGED_PROJECT)
else:
    print("── 文档保鲜（登记 / 核实 / 同步）──")
    if PROJ:
        print(f"  · 项目根：{PROJ}")
    else:
        print("  · 项目侧：未检测到项目根（仅扫 ~/.ai；在项目根运行或 export AI_PROJECT=<项目根>）")
    global_rc = judge_root(ai, ai / "doc-registry.tsv", MANAGED_GLOBAL, "")
    proj_rc = judge_root(PROJ, PROJ / "docs" / "doc-registry.tsv", MANAGED_PROJECT, "项目·") if PROJ else 0
    # rc 聚合：
    #   · 任一侧判红 ⇒ 1（真违规不能被另一侧的"跳过"掩盖）
    #   · 只有**两侧都没能判定** ⇒ 3（先决缺失，聚合器记 SKIPPED 并披露）
    #   · 一侧跳过、另一侧通过 ⇒ 0，但上面的范围披露行已经把"少判了一半"说清楚
    #     （与 check-refs 的「项目侧未检测到 ⇒ 跳过并披露」同口径：范围收窄可见，不冒充全绿）
    if global_rc == 1 or proj_rc == 1:
        sys.exit(1)
    if global_rc == 3 and proj_rc == 3:
        sys.exit(3)
    if global_rc == 3 and not PROJ:
        sys.exit(3)
    sys.exit(0)
PY
}

case "${1:-}" in
    --help|-h) usage; exit 0 ;;
    --sync)
        PROJ="$(detect_proj)"; drc=$?
        [ "$drc" -eq 2 ] && exit 1
        judge sync "$AI" "$PROJ" "$MAXDAYS"; rc=$?
        echo "同步完成（rc=$rc）——上面逐条列出被登记/重新核实/迁出的文档"
        exit "$rc" ;;
    --self-test)
        TMP="$(mktemp -d "${TMPDIR:-/tmp}/ai-fresh-selftest.XXXXXX")" || exit 2
        trap 'rm -rf "$TMP"' EXIT
        self_fail=0
        probe() { # <名称> <期望: ok|red> <#6;root>
            local name="$1" expect="$2" root="$3" out rc
            out="$(judge judge "$root" "" 90 2>&1)"; rc=$?
            if { [ "$expect" = ok ] && [ "$rc" -eq 0 ]; } || { [ "$expect" = red ] && [ "$rc" -eq 1 ]; }; then
                echo "  ✓ $name：$( [ "$expect" = ok ] && echo 通过 || echo 按预期判红 )"
            else
                echo "  ✗ $name：期望 $expect，实际 rc=$rc"
                printf '%s\n' "$out" | sed 's/^/      /'
                self_fail=1
            fi
        }
        mk() { # <root>：造一个「合规」的全局根（1 living + 1 skill + 1 rule）
            mkdir -p "$1/harness" "$1/skills/demo" "$1/memory/feedback"
            printf '# 门禁\n\n> 最后核实：2026-11-06\n' > "$1/harness/x.md"
            printf -- '---\nname: demo\n---\n\n# demo\n\n- **文档产出**：none\n' > "$1/skills/demo/SKILL.md"
            printf '# 卡片\n' > "$1/memory/feedback/a.md"
            judge sync "$1" "" 90 >/dev/null
        }

        R="$TMP/ok";     mk "$R";                       probe "正向·登记齐全且已核实" ok "$R"
        R="$TMP/new";    mk "$R"; printf '# 新文档\n' > "$R/harness/new.md"
        probe "反向·新建未登记" red "$R"
        R="$TMP/gone";   mk "$R"; rm -f "$R/harness/x.md"
        probe "反向·删除后未迁出登记" red "$R"
        R="$TMP/edited"; mk "$R"; printf '# 门禁\n\n> 最后核实：2026-11-06\n\n改了内容\n' > "$R/harness/x.md"
        probe "反向·改内容未重新核实" red "$R"
        # living 只给「随环境变化」的少数文件（MEMORY.md / memory/llm-fleet.md）——
        # 夹具 MUST 用其中一条，用 harness/*.md 会因默认类别是 rule 而恒绿（假样本）
        R="$TMP/nomark"; mk "$R"; printf '# 索引（没有核实时间）\n' > "$R/MEMORY.md"; judge sync "$R" "" 90 >/dev/null
        probe "反向·living 缺核实时间标记" red "$R"

        if [ "$self_fail" -eq 0 ]; then
            echo "freshness: OK（自检 5 条全部按预期）"
            exit 0
        fi
        echo "freshness: FAIL（自检未通过）"
        exit 1 ;;
esac

PROJ="$(detect_proj)"; drc=$?
[ "$drc" -eq 2 ] && exit 1

judge judge "$AI" "$PROJ" "$MAXDAYS"
rc=$?
if [ "$rc" -eq 0 ]; then
    echo "freshness: OK"
    exit 0
fi
if [ "$rc" -eq 3 ]; then
    # 先决缺失（本机未装 harness）⇒ 交 3，聚合器记 SKIPPED 并披露「非通过」
    echo "freshness: SKIP（先决缺失）"
    exit 3
fi
echo "freshness: FAIL"
exit 1
