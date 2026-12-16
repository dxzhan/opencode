#!/usr/bin/env bash
# 门禁：陈旧条目（规则/卡片引用的路径已不存在）
# 判据来源：core-rules §八 引用完整性 —— 与 check-refs 同缺陷类 MUST 同强度：零容忍
#   （原阈值 10% 来自外部未验证来源 self-improvement-methodology；实测当前 103 引用 0 陈旧，
#    10% = 允许 10 处腐烂照样绿的配额，与 refs 的零容忍自相矛盾）
# 失效形态：规则引用已删除的代码/工具 → 规则静默失效，但读起来仍然像在生效
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-staleness.sh｜无参数｜0=通过 1=有问题｜staleness: OK
AI="${AI_DIR:-$HOME/.ai}"
THRESH=0   # 陈旧比例上限（%）—— 零容忍
fail=0

echo "── 陈旧条目（引用的路径不存在）──"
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

python3 - "$AI" "$THRESH" "$PROJ" <<'PY'
import sys,re,pathlib,os
AI=pathlib.Path(sys.argv[1]); thresh=int(sys.argv[2])
PROJ=pathlib.Path(sys.argv[3]) if sys.argv[3] else None

# 扫描范围：L1 全部 +（检测到项目时）项目 L3 的规则/台账
files=list(AI.glob("harness/**/*.md"))+list(AI.glob("stacks/**/*.md")) \
     +list(AI.glob("tools/*.md"))+list(AI.glob("memory/feedback/*.md")) \
     +[AI/"MEMORY.md",AI/"README.md"]
if PROJ:
    files+=list(PROJ.glob(".ai/**/*.md"))+[PROJ/"AGENTS.md"]
# 归档层与候选区是冻结/未审定内容，MUST NOT 计入
files=[f for f in files if "_archive" not in f.parts and "candidates" not in f.parts]

# 引用：反引号包裹的路径
REF=re.compile(r'`((?:~|<项目>|<stack>)/?[\w.<>/*-]*[\w.*-])`')
total=0; stale=0; rows=[]; unk=0

for f in files:
    if not f.exists(): continue
    t=f.read_text(encoding="utf-8",errors="replace")
    for m in set(REF.findall(t)):
        r=m.strip()
        # 排除：模板占位、通配、非文件扩展、纯名字（无斜杠且无扩展名）
        if "<" in r or "*" in r: continue
        if "/" not in r and not re.search(r'\.\w+$',r): continue
        if re.match(r'^(YYYY|N)\b',r): continue
        # 无项目上下文时 <项目>/ 引用判据不可得 → 记未知（不计入 total）
        if r.startswith("<项目>") and PROJ is None: unk+=1; continue
        # 排除路径前缀记法（`~/.ai/...`、`./x/...`）—— 那是"格式示例"不是具体文件
        if r.endswith("...") or r.endswith("/...") or "..." in r: continue
        # 排除目录（结尾是已知目录名）
        if r.rstrip("/").split("/")[-1] in ("harness","stacks","topics","gates","tools","memory","candidates","feedback","_archive"): continue
        total+=1
        cands=[]
        if r.startswith("~/"): cands=[pathlib.Path(r).expanduser()]
        elif r.startswith("<项目>"):
            rel=r.replace("<项目>/","")
            cands=[PROJ/rel, AI/rel.lstrip("./")]
        else:
            cands=[f.parent/r, AI/r.lstrip("./"), AI/r]
            if PROJ: cands+=[PROJ/r.lstrip("./"), PROJ/r]
        if any(c.exists() for c in cands): continue
        # 条目可显式声明该路径"预期不存在"（用于描述未安装工具的行为）
        # 写法：在引用行内加 <!-- not-installed --> 注释
        ctx=[L for L in t.split("\n") if ("`"+r+"`") in L]
        if ctx and all("<!-- not-installed -->" in L for L in ctx):
            continue
        stale+=1; rows.append((f, r))

pct = (stale*100//total) if total else 0
for f,r in rows[:12]:
    print(f"  ✗ {f.relative_to(AI) if str(f).startswith(str(AI)) else f}: `{r}`")
if len(rows)>12: print(f"      … 另有 {len(rows)-12} 处")
unp=f"，无项目上下文未判定 {unk}" if unk else ""
print(f"  · 引用总数 {total}，陈旧 {stale}（{pct}%，上限 {thresh}%）{unp}")
# 精确分数比较：整数截断会让 1/103 → 0% 穿透阈值（THRESH=0 时旧写法恒绿）
if stale*100 > thresh*total:
    print(f"  ✗ 存在陈旧引用（零容忍，{stale} 处）"); sys.exit(1)
print("  ✅ 无陈旧引用" if stale==0 else f"  ✅ 陈旧 {stale} 处在上限内")
PY
# python 的退出码 MUST 传出来（旧写法 exit $? 退的是 echo 的码 —— 门禁生来恒绿）
py_rc=$?
[ "$py_rc" -ne 0 ] && fail=1
[ "$fail" = 0 ] && echo "staleness: OK"
exit $fail
