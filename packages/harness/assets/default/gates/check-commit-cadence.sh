#!/usr/bin/env bash
# 门禁：原子提交节奏（一能力一批）—— 并发度 + 单提交规模
# 判据来源：memory/feedback/atomic-commit-cadence.md +
#           core-rules §三「操作不可逆 MUST 有回滚路径」（提交是最小回滚单元）
# 事实来源：2026-10-27 三能力攒一批 → 4 个共享文件被迫 hunk 拆（脆弱、可能拆出不可编译中间态）
# 留痕豁免：提交信息写 `Atomic-Commit-Exempt: <非空理由>`
# 提交前判定：`COMMIT_CADENCE_MESSAGE_FILE=<信息文件> bash check-commit-cadence.sh`
#   （由项目侧 `.githooks/commit-msg` 调用；判据 2 改量暂存区）
#   · 判据 2（单提交文件数）：确实不可拆时用
#   · 判据 1（并发 change 数）：剩余任务被**外部依赖**阻塞时用
# 两处豁免都要求**非空理由**：裸写标记不构成留痕，只把红灯换成静音。
# 豁免不隐藏信号 —— 被豁免的条目仍逐条列出，只是不再判失败。
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-commit-cadence.sh｜无参数｜0=通过 1=有问题｜commit-cadence: OK
AI="${AI_DIR:-$HOME/.ai}"
MAX_FILES="${COMMIT_CADENCE_MAX_FILES:-12}"   # 非生成物文件数上限（阈值理由见规则 §二.5）
# 「正在推进」的时间窗口：只看最近 N 小时内改动过 tasks.md 的 change。
# 为什么需要窗口：项目里长期挂着若干半完成的 change（历史遗留，各自停在某处），
# 它们不是「本次并行推进」，按存量判定会恒红 ⇒ 门禁退化成噪声 ⇒ 被绕过。
# 判据的作用域必须是「本次工作」，不是「仓库存量」。
ACTIVE_HOURS="${COMMIT_CADENCE_ACTIVE_HOURS:-24}"
fail=0

echo "── 原子提交节奏（一能力一批）──"

# 项目根解析 = CONTRACT.md §项目根解析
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
else echo "  · 项目侧：未检测到项目根（在项目根运行或 export AI_PROJECT=<项目根>）"; fi

python3 - "$AI" "$PROJ" "$MAX_FILES" "$ACTIVE_HOURS" <<'PY'
import hashlib, json, os, re, subprocess, sys, time, pathlib

AI = pathlib.Path(sys.argv[1])
PROJ = pathlib.Path(sys.argv[2]) if sys.argv[2] else None
MAX_FILES = int(sys.argv[3])
ACTIVE_SECONDS = int(float(sys.argv[4]) * 3600)

# 扫描根：项目 + 夹具目录（重放只快照 $AI，注入必须落在 $AI 内才能自动还原）
ROOTS = []
if PROJ:
    ROOTS.append(PROJ)
ROOTS += sorted(p for p in AI.glob(".commit-fixture*") if p.is_dir())

# 生成物目录：批量同步产物，不参与「原子性」计数（与规则 §二.5 同一口径）
GENERATED = ("src/lang/", "src/webui/www/translations/")
EXEMPT_MARK = "Atomic-Commit-Exempt:"

fail = 0
reported = False


def has_exemption(message):
    """从提交信息里解析留痕豁免，返回 (bool, reason)。

    必须带**非空理由**：裸写一个 `Atomic-Commit-Exempt:` 不构成留痕，
    只是把红灯换成静音 —— 与「不可伪装成成功」同形。
    """
    for line in message.splitlines():
        i = line.find(EXEMPT_MARK)
        if i < 0:
            continue
        reason = line[i + len(EXEMPT_MARK):].strip()
        if reason:
            return True, reason
    return False, ""

for root in ROOTS:
    changes = root / "openspec" / "changes"
    if not changes.is_dir():
        print(f"  · {root}：无 openspec/changes ⇒ 并发度检查跳过（范围收窄已披露，非通过）")
        continue
    reported = True

    # 每个 root 的 git 读取器。判据 1 也要读 HEAD 的提交信息（留痕豁免），
    # 所以不能等到判据 2 再定义。非 git 仓库时全部返回空串。
    def git(*args, _root=root):
        return subprocess.run(["git", "-C", str(_root), *args],
                              capture_output=True, text=True).stdout

    has_head = bool((root / ".git").exists() and git("rev-parse", "--verify", "HEAD").strip())

    # 提交前判定模式：`COMMIT_CADENCE_MESSAGE_FILE` 指向待写入的提交信息（由 commit-msg 钩子传入）。
    #
    # 为什么需要它：本门禁读的是 HEAD 的提交信息，而 `pre-commit` 跑在**提交存在之前**——
    # 那时 HEAD 还是上一个提交（它带豁免）⇒ 一路绿灯；等提交落盘再跑聚合器才发现红，
    # 只能 `--amend`（改哈希，连带修锚与台账里的引用）。2026-11-06 实测踩了两次。
    # 用环境变量而非参数：CONTRACT 要求「无参数、配置走环境变量」，且它不能被用来绕过——
    # 指向一份没有豁免的草稿照样判红。
    draft_file = os.environ.get("COMMIT_CADENCE_MESSAGE_FILE", "").strip()
    draft_mode = bool(draft_file)
    if draft_mode:
        try:
            head_msg = pathlib.Path(draft_file).read_text(encoding="utf-8", errors="replace")
        except OSError:
            print(f"  ✗ 判据不可得：读不到提交信息草稿 {draft_file}")
            sys.exit(1)
    else:
        head_msg = git("log", "-1", "--format=%B") if has_head else ""
    exempt, exempt_reason = has_exemption(head_msg)

    # ---- 判据 1：同时「最近有内容变化且已开始实施但未完成」的 change 数 ≤ 1 ----
    # ⚠ 为什么不能只看 mtime（2026-10-27 实测）：编号规范迁移脚本重写了 tasks.md
    #   （只替换 `P-121`→`P121`，勾选状态一个没变），mtime 全部刷新 ⇒ 三个历史 change
    #   被误判成「正在推进」，门禁直接假红。判据要量的是「有人在改勾选」，不是「文件被写过」。
    # 做法：按内容 sha256 建基线（$AI/state/commit-cadence.json）；只有哈希变化才算活动。
    #   首次见到某 change（无基线）时 **不判定**，只登记基线并披露 —— 没有基线就没有证据。
    STATE = AI / "state" / "commit-cadence.json"
    try:
        state = json.loads(STATE.read_text(encoding="utf-8")) if STATE.is_file() else {}
    except (OSError, ValueError):
        state = {}
    baseline_new = []
    in_progress = []
    now = time.time()
    for d in sorted(changes.iterdir()):
        if not d.is_dir() or d.name == "archive":
            continue
        tasks = d / "tasks.md"
        if not tasks.is_file():
            continue
        text = tasks.read_text(encoding="utf-8", errors="replace")
        digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
        key = str(tasks.resolve())
        rec = state.get(key)
        if (rec is None) or (rec.get("hash") != digest):
            if rec is None:
                baseline_new.append(d.name)
                state[key] = {"hash": digest, "lastChange": 0}   # 0 = 基线未知，不判定
            else:
                state[key] = {"hash": digest, "lastChange": now}
                rec = state[key]
        last_change = state[key].get("lastChange", 0)
        if last_change <= 0:
            continue
        if (now - last_change) > ACTIVE_SECONDS:
            continue
        done = len(re.findall(r"^[ \t]*-[ \t]*\[[xX]\][ \t]", text, re.M))
        todo = len(re.findall(r"^[ \t]*-[ \t]*\[[ \t]\][ \t]", text, re.M))
        if done > 0 and todo > 0:
            in_progress.append(f"{d.name}({done}/{done + todo}, {(now - last_change) / 3600:.1f}h 前勾选有变化)")
    if baseline_new:
        print(f"  · 首次建立基线（本轮不判并发度，仅登记）：{', '.join(baseline_new)}")
    try:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps(state, ensure_ascii=False, indent=0), encoding="utf-8")
    except OSError as exc:
        print(f"  ⚠ 无法写基线文件（{exc}）⇒ 下轮仍视为首次，判据不可得")
    if len(in_progress) > 1:
        if exempt:
            # 为什么允许豁免：tasks.md 位于 gitignore 的 openspec/ 下，**永远进不了提交**
            # ⇒ 勾选 churn 不可能造成「同一提交混了两个能力的源码」，它量的对象不是它
            # 声称要防的后果（core-rules §五）。当某个 change 的剩余任务被外部依赖
            # （评审额度 / 上游回复 / 用户裁决）阻塞时，硬红会退化成
            # 「把未完成事项藏起来」的反向激励 —— 那比红灯更糟。
            # 豁免不隐藏信号：条目照常全部列出。
            print(f"  · 最近 {sys.argv[4]}h 内勾选有变化且未完成的 change 有 {len(in_progress)} 个"
                  f"（豁免已留痕：{exempt_reason}）")
            for item in in_progress:
                print(f"      - {item}")
        else:
            print(f"  ✗ 最近勾选有变化且未完成的 change 有 {len(in_progress)} 个：")
            for item in in_progress:
                print(f"      - {item}")
            print("    ⇒ 一能力一批：先把已完成的能力归档提交，再推进下一个（交叉文件改动无法原子提交）")
            print(f"    ⇒ 若其中某个 change 的剩余任务被外部依赖阻塞，请在提交信息写 "
                  f"`{EXEMPT_MARK} <理由>`（留痕式豁免）")
            fail = 1
    else:
        print(f"  · 最近 {sys.argv[4]}h 内勾选有变化且未完成的 change：{in_progress[0] if in_progress else '0 个'}")

    # ---- 判据 2：HEAD 提交的非生成物文件数 ≤ MAX_FILES（或显式留痕豁免）----
    if not (root / ".git").exists():
        print("  · 非 git 仓库（或 .git 不可见）⇒ 提交规模检查跳过（范围收窄已披露，非通过）")
        continue
    if not has_head and not draft_mode:
        print("  · 仓库尚无 HEAD 提交 ⇒ 提交规模检查跳过（范围收窄已披露，非通过）")
        continue
    if draft_mode:
        # 草稿模式：量「即将提交的内容」，而不是 HEAD
        names = [n for n in git("diff", "--cached", "--name-only").splitlines() if n.strip()]
    else:
        names = [n for n in git("show", "--pretty=format:", "--name-only", "HEAD").splitlines() if n.strip()]
    counted = [n for n in names if not n.startswith(GENERATED)]
    head_subject = (head_msg.splitlines()[0].strip() if draft_mode and head_msg.strip()
                    else git("log", "-1", "--format=%s").strip())
    if len(counted) > MAX_FILES and not exempt:
        print(f"  ✗ {'暂存区' if draft_mode else 'HEAD 提交'} {head_subject!r} 有 {len(counted)} 个非生成物文件（上限 {MAX_FILES}）")
        print(f"    ⇒ 拆成原子提交；确实不可拆请在提交信息写 `{EXEMPT_MARK} <理由>`（留痕式豁免）")
        fail = 1
    else:
        note = f"（豁免已留痕：{exempt_reason}）" if exempt and len(counted) > MAX_FILES else ""
        print(f"  · {'暂存区' if draft_mode else 'HEAD 提交'}非生成物文件 {len(counted)} 个 ≤ {MAX_FILES}{note}")

if not reported:
    print("  · 未检测到任何 openspec/changes ⇒ 两项判据均跳过（范围收窄已披露，非通过）")

sys.exit(1 if fail else 0)
PY
[ $? -ne 0 ] && fail=1

[ "$fail" -eq 0 ] || { echo "check-commit-cadence: FAIL"; exit 1; }
echo "commit-cadence: OK"
