#!/usr/bin/env bash
# 门禁：多专家评审的元产出必须机器可判定
# 判据来源：review-panel skill「教训提炼与进化」第七节
# 无 finding 不算通过 —— MUST 显式写「无门禁缺口」，缺失与"确实没有"必须可区分
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-review-evolution.sh｜无参数｜0=通过 1=有问题｜review-evolution: OK
AI="${AI_DIR:-$HOME/.ai}"
# 项目根清单属**本机数据**，放 state/ 而非 gates/（gates/ 是跨项目通用的规范区）
ROOTS_FILE="${REVIEW_ROOTS_FILE:-$AI/state/review-roots.txt}"
fail=0
checked=0

echo "── 评审元产出可判定性 ──"

if [ ! -f "$ROOTS_FILE" ]; then
  echo "  · 未配置 $ROOTS_FILE（无评审记录的项目，跳过）"
  echo "  ✅ 无待校验的评审记录"
  echo "review-evolution: OK"
  exit 0
fi

KINDS='gate-missing gate-unwired criteria-missing criteria-unusable discipline-missing'

while IFS= read -r root; do
  case "$root" in ""|\#*) continue ;; esac
  root="${root/#\~/$HOME}"
  [ -d "$root" ] || { echo "  ✗ 根目录不存在: $root"; fail=1; continue; }
  while IFS= read -r hist; do
    [ -z "$hist" ] && continue
    checked=$((checked+1))
    dir=$(dirname "$hist")
    jsonl="$dir/review-evolution.jsonl"
    echo "  · 检查 $(basename "$dir")/review-evolution.jsonl"
    if [ ! -f "$jsonl" ]; then
      echo "      ✗ 有 review-history.md 但无 review-evolution.jsonl（缺失≠没问题）"; fail=1; continue
    fi
    python3 - "$jsonl" "$KINDS" <<'PY'
import json,sys,os,pathlib
p=sys.argv[1]; kinds=set(sys.argv[2].split())
req=["date","finding","kind","evidence","action","landing","recurrence","adversarial"]
errs=[]; n=0
for i,line in enumerate(open(p,encoding="utf-8"),1):
    line=line.strip()
    if not line: continue
    n+=1
    try: o=json.loads(line)
    except Exception as e: errs.append(f"L{i} ✗ JSON 解析失败: {e}"); continue
    miss=[k for k in req if k not in o]
    if miss: errs.append(f"L{i} ✗ 缺字段 {miss}"); continue
    if o["kind"] not in kinds: errs.append(f"L{i} ✗ kind 非法: {o['kind']}")
    if not isinstance(o["recurrence"],int): errs.append(f"L{i} ✗ recurrence 非整数")
    l=str(o["landing"]); rec=o["recurrence"]; adv=o["adversarial"]
    # L1 / stacks 落点必须 recurrence>=2
    if ("harness/core-rules" in l or "stacks/" in l) and rec<2:
        errs.append(f"L{i} ✗ 落点为 L1/栈层但 recurrence={rec}（须 >=2）")
    # gates 落点必须配反向样本
    if "gates/" in l and adv is not True:
        errs.append(f"L{i} ✗ 落点为 gates/ 但 adversarial≠true（只写不接入=不存在）")
    # 落点为文件路径时文件必须存在
    if l.startswith("~/"):
        if not pathlib.Path(os.path.expanduser(l)).exists():
            errs.append(f"L{i} ✗ 落点文件不存在: {l}")
    elif not l.startswith("不上浮") and not l.startswith("无"):
        errs.append(f"L{i} ✗ landing 既非路径也非「不上浮:理由」: {l[:40]}")
    # 证据要求：gate 落点须配反向样本；其余落点须有复现次数
    # 「无门禁缺口」这类零证据行是合法的（skill 明确要求显式写出来区分"没有"与"缺失"）
    is_noop = l.startswith("不上浮")
    if "gates/" in l:
        if adv is not True:
            errs.append(f"L{i} ✗ 落点为 gates/ 但 adversarial≠true（只写不接入=不存在）")
    elif not is_noop and rec==0:
        errs.append(f"L{i} ✗ 落点为规则/判据但 recurrence=0（无复现证据）")
if n==0: errs.append("✗ 空文件：必须显式写「无门禁缺口」行")
for e in errs: print(f"      {e}")
print(f"      {'✗' if errs else '✓'} {n} 行")
sys.exit(1 if errs else 0)
PY
    [ $? -ne 0 ] && fail=1
  done < <(find "$root" -name 'review-history.md' -not -path '*/node_modules/*' 2>/dev/null)
done < "$ROOTS_FILE"

[ "$checked" = 0 ] && echo "  · 未发现任何 review-history.md"
[ "$fail" = 0 ] && echo "  ✅ 评审元产出均可判定" || echo "  ❌ 存在不可判定的评审元产出"
[ "$fail" = 0 ] && echo "review-evolution: OK"
exit $fail
