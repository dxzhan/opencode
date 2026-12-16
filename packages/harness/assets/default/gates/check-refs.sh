#!/usr/bin/env bash
# 门禁：跨层交叉引用可解析
# 事实来源：本会话手工跑了 4 次，每次现写脚本（最大 token 浪费点）
# 判据：core-rules §四 引用格式 + §八 引用完整性
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-refs.sh｜无参数｜0=通过 1=有问题｜refs: OK
AI="${AI_DIR:-$HOME/.ai}"
fail=0
echo "── 交叉引用可解析 ──"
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
import sys,re,pathlib
AI=pathlib.Path(sys.argv[1])
PROJ=pathlib.Path(sys.argv[2]) if sys.argv[2] else None
ROOTS=[AI]+([PROJ] if PROJ else [])
REF=re.compile(r'`((?:\.\./|\./|~/|<项目>)?[\w.<>\-]*(?:/[\w.<>*-]+)*\.(?:md|sh|json|jsonl|py|ts|js|yml|yaml|txt))`')
# 泛指文件名（非具体路径）
GENERIC={"SKILL.md","AGENTS.md","MEMORY.md","CLAUDE.md","STACK.md","STACKS.md","MECHANICS.md",
         "README.md","decisions.md","core-rules.md","agents.md","REGISTRY.md","RULE.md"}
files=[]
for r in ROOTS:
    files+=list(r.glob("harness/**/*.md"))+list(r.glob("stacks/**/*.md"))+list(r.glob("tools/*.md"))
    files+=list(r.glob("memory/feedback/*.md"))+list(r.glob("gates/*.sh"))+list(r.glob("evidence/*.md"))
    files+=[r/"MEMORY.md", r/"README.md", r/"AGENTS.md", r/"SCHEMA.md"]
    files+=list(r.glob(".ai/**/*.md"))+list(r.glob(".ai/**/*.jsonl"))
files=sorted({f for f in files if f.exists() and "_archive" not in f.parts and "candidates" not in f.parts})

def resolve(base,r):
    # 顺序要紧：通配/模板必须在路径解析之前判掉。
    # 原实现把 ~/ 放在前面 → "~/.ai/stacks/<stack>/STACK.md" 走"文件不存在"路径，产生假阳
    # 2026-10-01：`<项目>` 分支 MUST 先于 "<" 判断 —— 它自身含 "<"，后置即死代码（模板吞掉真解析）
    if r.startswith("<项目>"):
        rest=r.replace("<项目>/","",1)
        if "<" in rest or "*" in rest: return "TPL"  # 嵌套占位（如 evidence/<轮>/x.txt）
        if PROJ is None: return "UNK"
        c=PROJ/rest
        return c if c.exists() else None
    if "<" in r or "*" in r: return "TPL"
    if r.startswith("~/"):
        c=pathlib.Path(r).expanduser(); return c if c.exists() else None
    # 引述外部项目的文件作为证据来源（非本 harness 的一部分）
    if r.startswith(".") and "/" in r: return "EXT" # .github/... .vscode/... .cursor/...
    if r in (".instructions.md",): return "GEN"
    if r in ("build.sh","common.sh","CODING_GUIDELINES.md","AGENTS.override.md",
             "instructions.md","review-history.md","review-evolution.jsonl",
             "pending-improvements.md","unknowns.md","failure-modes.md",
             "decision-point-pattern.md","carriers.md","rule.md","testing.md",
             "decisions.md","setup.sh","config.yaml"): return "GEN"
    if re.search(r'^[\w.-]+\.md$',r) and r in GENERIC: return "GEN"
    # 同层裸名约定（core-rules §四）：先在同目录找，再在同层（父/子目录）
    cands=[base/r, base/r.lstrip("./")]
    # 同层：父目录/子目录里同名文件也算"同层"（如 feedback/x.md 引用 agents/failure-modes.md）
    cands+=list(base.glob(r)) if "/" not in r else []
    cands+=[AI/r.lstrip("./"), AI/r]
    if PROJ:
        cands+=[PROJ/r.lstrip("./"), PROJ/r]
        # 项目内：.ai/ 下任意位置（.ai/agents/* 与 .ai/* 互引时用 agents/ 前缀）
        for anchor in (PROJ/".ai", PROJ):
            cands.append(anchor/r)
            if "/" in r: cands.append(anchor/".ai"/r)
    for c in cands:
        try:
            if c.exists(): return c.resolve()
        except Exception: pass
    return None

bad=0; n=0; tpl=0; gen=0; ok=0; undel=0; unk=0; frozen=0; xpr=0
for f in files:
    try: t=f.read_text(encoding="utf-8",errors="replace")
    except Exception: continue
    for r in sorted(set(REF.findall(t))):
        if "YYYY" in r: continue
        n+=1
        # 豁免：须同时满足 (a) 同行声明 (b) 命中受限枚举
        # 判据来源：项目侧 DSN 检查脚本的契约（自由文本豁免等于没有豁免）；实例出处留在项目层
        ctx=[L for L in t.split("\n") if ("`"+r+"`") in L]
        declared = ctx and all(("<!-- undelivered -->" in L or "<!-- not-installed -->" in L) for L in ctx)
        # 受限枚举（2026-10-02 收窄条件、放宽范围）：
        #   仍不允许豁免任何 ~/.ai/ 或 <项目>/.ai/ 下的路径（那些 MUST 存在）——
        #   判据是**引用侧**的前缀，不再叠加「哪些 md 文件有权声明」的名单：
        #   此前 docs/ 豁免额外要求 f.name ∈ {AGENTS,rule,MEMORY}，导致
        #   unknowns.md 明写「该文件本项目不存在、且 MUST NOT 由本项目建文件消除」
        #   之后仍被判悬空 —— 那不是漏洞，是名单把正确的披露挡在门外。
        #   同行 `<!-- undelivered -->` 仍然强制，故仍非自由文本豁免。
        allow = (r.startswith("~/.cursor/") or r.startswith("~/.codex/") or r.startswith("~/.gemini/")
                 or r.startswith("~/.config/zed/") or r.startswith("~/.pi/")
                 or r.startswith("docs/"))
        if declared and allow:
            undel+=1; continue
        if declared and not allow:
            print(f"  ✗ {f.name}: `{r}` 声明了豁免但不在允许清单内"
                  f"（豁免只对未安装工具与未交付 docs/ 有效）")
            bad+=1; continue
        v=resolve(f.parent,r)
        if v=="TPL": tpl+=1
        elif v=="GEN": gen+=1  # 泛指/外部引述
        elif v=="UNK": unk+=1  # <项目>/ 引用但无项目上下文：判据不可得 → 记未知（范围收窄已披露）
        elif v: ok+=1
        else:
            # ① 冻结的记忆日志：.ai/memory/ 下的 .jsonl 是 append-only 当日事件日志，
            #    core-rules §十四「被标记为历史 MUST NOT 再编辑」使其中已写下的路径
            #    不可回改。判它悬空会逼出「刚清完又新增一条修正 event」的自相矛盾
            #    （实测为此追加过 6 次修正）。计数单列、不阻断，结论仍可见。
            # 同口径扩到「按日会话记录」（.ai/memory/sessions/*.md）：它与当日 jsonl 同属
            # **历史记录**，写的是「当时跑了什么命令」。把里面的路径改成今天的搬迁结果，
            # 等于伪造记录；不改则必然悬空。两者都只计数、不阻断，信号仍可见。
            _is_memory_log = (".ai" in f.parts and "memory" in f.parts
                              and (f.suffix == ".jsonl" or "sessions" in f.parts))
            if _is_memory_log:
                frozen+=1; continue
            # ② 全局侧 L1 卡片对某个项目 docs/ 的引用 = 跨项目主张。
            #    要求每个项目都长出同一份 docs/ 是无意义的；只放 docs/ 前缀，
            #    <项目>/.ai/ 与 ~/.ai/ 仍走正常解析（那些 MUST 存在）。
            try:
                f.relative_to(AI)
                under_ai = True
            except ValueError:
                under_ai = False
            if under_ai and r.startswith("<项目>/docs/"):
                xpr+=1; continue
            bad+=1
            try: rel=f.relative_to(AI)
            except Exception: rel=f
            print(f"  ✗ {rel} -> `{r}`")
extra=""
if frozen: extra+=f" / 冻结日志不判定 {frozen}"
if xpr: extra+=f" / 跨项目主张不判定 {xpr}"
unp=f" / 无项目上下文未判定 {unk}" if unk else ""
print(f"  · 引用 {n} 条：可解析 {ok} / 模板 {tpl} / 泛指 {gen} / 已声明不存在 {undel}{unp}{extra} / 悬空 {bad}")
sys.exit(1 if bad else 0)
PY
[ $? -ne 0 ] && fail=1
[ "$fail" = 0 ] && echo "  ✅ 引用全部可解析" || echo "  ❌ 存在悬空引用"
[ "$fail" = 0 ] && echo "refs: OK"
exit $fail
