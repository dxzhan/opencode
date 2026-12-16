#!/usr/bin/env bash
# 门禁：代码内跟进标记（TODO(optimize|followup|design)）的格式、编号可解析、完工后已清理
# 判据来源：core-rules §四「门禁强度由反向样本证明」+ memory/feedback/code-followup-comments.md
# 事实来源：2026-10-27 会话——「已裁决的妥协」不留标记会被下个会话当 bug 去改；
#           已完工条目（P121/P134）若注释仍写「待裁决」，等于让注释开始说谎。
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-followup-comments.sh｜无参数｜0=通过 1=有问题｜followup-comments: OK
AI="${AI_DIR:-$HOME/.ai}"
fail=0

echo "── 代码内跟进标记 ──"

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
PROJ="$(detect_proj)"; drc=$?
[ "$drc" -eq 2 ] && exit 1
if [ -n "$PROJ" ]; then echo "  · 项目根：$PROJ"
else echo "  · 项目侧：未检测到项目根（仅扫 $AI；在项目根运行或 export AI_PROJECT=<项目根>）"; fi

python3 - "$AI" "$PROJ" <<'PY'
import os, re, sys, pathlib

AI = pathlib.Path(sys.argv[1])
PROJ = pathlib.Path(sys.argv[2]) if sys.argv[2] else None

# 扫描根：harness 自身 +（可选）项目 + 夹具目录。
# 为什么固定夹具名：反向样本的重放只快照 $AI（见 check-adversarial.sh），
# 注入必须落在 $AI 内才能被还原；与 check-waste-prevention.sh 的 .waste-fixture 同构。
ROOTS = [AI]
if PROJ:
    ROOTS.append(PROJ)
ROOTS += sorted(p for p in AI.glob(".followup-fixture*") if p.is_dir())

SRC_EXT = {".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".js", ".mjs", ".cjs",
           ".ts", ".tsx", ".py", ".sh", ".bash", ".rs", ".go", ".java", ".kt", ".qml"}
SKIP_DIRS = {"node_modules", ".git", "build", "downloads", ".ai", ".claude",
             "__pycache__", "qbee-nox-cache", "dist", "out"}
# 标记只认「注释里」的形态：前面必须是注释引导符，避免误判字符串字面量
MARK = re.compile(r"(?://|#|/\*|\*)\s*TODO\((optimize|followup|design)\):")
ID = re.compile(r"\bP(\d+(?:\.\d+)?)\b")

def is_comment_marker(line, match_start):
    return True  # MARK 已要求注释引导符

ANCHOR = re.compile(r"代码锚:\s*([^\s|，,]+)")

def registry_ids(root):
    """返回 (活跃编号集合, 已完工编号集合, {编号: 代码锚路径})。项目/夹具用同一套布局。

    代码锚约定：登记行备注里写 `代码锚: <相对路径>` ⇒ 该文件必须存在，且其中必须有
    指向这个编号的 TODO 标记（反向保鲜：登记说代码里有锚，标记就必须还在）。
    只锚到文件级、不锚行号 —— 行号会被无关编辑推移，锚一次就腐坏。
    """
    base = root / ".ai" / "agents"
    active, done, anchors = set(), set(), {}
    pend = base / "pending-improvements.md"
    if pend.is_file():
        for line in pend.read_text(encoding="utf-8", errors="replace").splitlines():
            if not line.startswith("| P"):
                continue
            pid = line.split("|")[1].strip()
            active.add(pid)
            m = ANCHOR.search(line)
            if m:
                anchors[pid] = m.group(1)
    fin = base / "improvements-done.md"
    if fin.is_file():
        for line in fin.read_text(encoding="utf-8", errors="replace").splitlines():
            if line.startswith("| P"):
                done.add(line.split("|")[1].strip())
    return active, done, anchors

# 每个扫描根各自解析登记表：跨根解析会让夹具里的编号意外「存在」
REG = {str(r): registry_ids(r) for r in ROOTS}
have_registry = any(a or d for a, d, _ in REG.values())

counts = {"optimize": 0, "followup": 0, "design": 0}
bad_format, bad_id, bad_done, bad_anchor = [], [], [], []
markers_by_file = {}
scanned = 0

for root in ROOTS:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            if pathlib.Path(name).suffix.lower() not in SRC_EXT:
                continue
            path = pathlib.Path(dirpath) / name
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            scanned += 1
            file_lines = text.splitlines()
            for idx, line in enumerate(file_lines):
                m = MARK.search(line)
                if not m:
                    continue
                lineno = idx + 1
                kind = m.group(1)
                counts[kind] += 1
                body = line[m.end():].strip()
                # 去掉行尾可能的块注释闭合，再判「有没有实质内容」
                body = re.sub(r"\*/\s*$", "", body).strip()
                where = f"{path}:{lineno}"
                if len(body) < 8:
                    bad_format.append((where, line.strip()))
                    continue
                # 编号可以写在标记行，也可以写在紧随的续行（多行标记是常态）。
                # 只往后看 3 行、且这些行必须仍是注释行，避免把无关代码里的编号算进来。
                window = [line]
                for nxt in file_lines[idx + 1: idx + 4]:
                    stripped = nxt.lstrip()
                    if not stripped.startswith(("//", "*", "/*", "#")):
                        break
                    window.append(nxt)
                ids = ID.findall("\n".join(window))
                pids_here = {f"P{n}" for n in ids}
                markers_by_file.setdefault(str(path), set()).update(pids_here)
                active, done, _anchors = REG[str(root)]
                if not ids:
                    # 「可管理」的前提是每条标记都能在全局台账里被找到、被排期、被关闭。
                    # 只写在代码里 = 只能靠 grep 找 ⇒ 不算可管理。
                    if active or done:
                        bad_id.append((where, f"{kind} 类标记缺少 [P<编号>] 编号（代码里的待办必须能在全局台账里管理）"))
                    continue
                for num in ids:
                    pid = f"P{num}"
                    if pid in done:
                        bad_done.append((where, pid))
                    elif pid not in active:
                        if active or done:
                            bad_id.append((where, f"[{pid}] 不在项目登记表里（活跃或已完工）"))
                        # 未检测到登记表时不判负：无法校验 MUST 如实披露，不得静默当通过
print(f"  · 扫描 {scanned} 个源文件；标记 {sum(counts.values())} 条"
      f"（optimize {counts['optimize']} / followup {counts['followup']} / design {counts['design']}）")

# 反向保鲜：登记行声明了 `代码锚: <path>` ⇒ 文件必须存在，且其中必须有指向该编号的标记。
# 这是「原来那条代码已经改完/删掉，但台账没同步」的机械判据（反向漏检只能到这里）。
for root in ROOTS:
    active, _done, anchors = REG[str(root)]
    for pid, rel in anchors.items():
        target = (root / rel)
        if not target.is_file():
            bad_anchor.append((str(root), f"[{pid}] 的代码锚指向不存在的文件：{rel}"))
            continue
        if pid not in markers_by_file.get(str(target), set()):
            bad_anchor.append((str(target), f"[{pid}] 声明了代码锚，但该文件里没有指向它的 TODO 标记（标记已删 ⇒ 请同步台账状态）"))

fail = 0
for where, line in bad_format:
    print(f"  ✗ 标记无实质内容（噪声）：{where}  «{line[:80]}»")
    fail = 1
for where, why in bad_id:
    print(f"  ✗ {why}：{where}")
    fail = 1
for where, pid in bad_done:
    print(f"  ✗ [{pid}] 已完工（见 improvements-done.md），代码里的标记未清理：{where}")
    fail = 1
for where, why in bad_anchor:
    print(f"  ✗ 代码锚失配（{why}）：{where}")
    fail = 1
if not have_registry:
    print("  · 未检测到登记表（无项目/夹具）⇒ 编号校验跳过（范围收窄已披露，非通过）")
sys.exit(1 if fail else 0)
PY
[ $? -ne 0 ] && fail=1

[ "$fail" -eq 0 ] || { echo "check-followup-comments: FAIL"; exit 1; }
echo "followup-comments: OK"
