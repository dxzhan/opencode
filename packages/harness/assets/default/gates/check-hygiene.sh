#!/usr/bin/env bash
# 门禁：harness 结构健康度
# 判据来源：self-improvement-methodology 的可机械判定子集
# 只纳入「能用 wc/ls/grep 判定」的项；判不了的（首次成功率、晋升率）见下方说明，MUST NOT 伪造
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-hygiene.sh｜无参数｜0=通过 1=有问题｜hygiene: OK
AI="${AI_DIR:-$HOME/.ai}"
warn=0; fail=0

echo "── 结构健康度 ──"

# 1. 唯一性：同名文件不得在不同层各有一份（两个 MEMORY.md 各自漂移）
dup=$(find "$AI" -name "MEMORY.md" -not -path "$AI/_archive/*" 2>/dev/null | wc -l)
if [ "$dup" -gt 1 ]; then
  echo "  ✗ MEMORY.md 有 $dup 份（同一角色 MUST 唯一，否则各自漂移）"; fail=1
else
  printf '  · MEMORY.md 唯一（%s 份）\n' "$dup"
fi

# 2. MEMORY.md 体量：过小=没在用，过大=该分层
mn=$(wc -l < "$AI/MEMORY.md")
if [ "$mn" -gt 200 ]; then echo "  ✗ MEMORY.md $mn 行 > 200（超限 MUST 分层）"; fail=1
elif [ "$mn" -lt 30 ]; then echo "  · MEMORY.md $mn 行 < 30（偏小，可能没在维护）"
else printf '  · MEMORY.md %s 行（参考 30-200）\n' "$mn"; fi


# 4. 铁律节数：<10 太弱，>20 扫不动（working memory 上限）
ir=$(grep -cE '^## [一二三四五六七八九十]+、' "$AI/harness/core-rules.md")
if [ "$ir" -gt 20 ]; then echo "  ✗ 铁律 $ir 节 > 20（超扫读上限，MUST 归并或下推）"; fail=1
else printf '  · L1 铁律 %s 节（上限 20）\n' "$ir"; fi



# 7. 门禁孤儿 + 接线
dangling=0
for g in "$AI"/gates/*.sh; do
  [ -f "$g" ] || continue
  n=$(basename "$g")
  c=$(grep -rlF "$n" "$AI/scripts" "$AI/tools" "$AI/harness" "$AI/README.md" 2>/dev/null | grep -v "/scripts/setup.sh$" | wc -l)
  [ "$c" -eq 0 ] && { echo "  ✗ 门禁 $n 无外部接线证据（只写不接入=不存在）"; warn=1; fail=1; }
done
[ "$warn" = 0 ] && echo "  · 所有门禁均有外部接线证据"


# 8.5 契约覆盖：每条「提前 exit 0」的路径 MUST 也输出契约串
# 理由：早退路径漏契约串 → 聚合器判 SILENT → verify-loop 每次红（真卡死 loop）
# 这不是理论：本次接入契约时 check-review-evolution 的早退路径就漏了，插错缩进还弄坏语法
silent_exit=0
for g in "$AI"/gates/check-*.sh; do
  [ -f "$g" ] || continue
  n=$(basename "$g" .sh)
  n_expect="${n#check-}: OK"
  # 只做静态检查：契约串 MUST 出现在【非注释行】里。
  # 刻意不执行门禁 —— 执行所有门禁会导致 verify-loop 的成本爆炸
  # （hygiene 跑 10 个门禁 + adversarial 重放 15 样本，而 loop 每轮都跑 hygiene）
  actual=$(grep -vE '^\s*#' "$g" | grep -cF "$n_expect" || true)
  if [ "$actual" = "0" ]; then
    printf '  ✗ %-26s 契约串 "%s" 未出现在任何非注释行（门禁不会输出它）\n' "$n" "$n_expect"
    silent_exit=1
  fi
done
# 契约缺失是结构性缺陷（非提醒）→ MUST 影响退出码
[ "$silent_exit" = 0 ] && { echo "  · 所有门禁的契约串都在非注释行（grep -v ^# 判定）"; } || fail=1

# 9. 晋升账本：外部来源占比（外部来源本机未验证，比例过高说明未审定的经验在膨胀）
if [ -f "$AI/memory/promotions.jsonl" ]; then
  python3 - "$AI/memory/promotions.jsonl" <<'PY2'
import json,sys,pathlib
ls=[l for l in pathlib.Path(sys.argv[1]).read_text().split("\n") if l.strip()]
try: objs=[json.loads(l) for l in ls]
except Exception as e: print(f"  ✗ 晋升账本 JSON 解析失败: {e}"); sys.exit(1)
n=len(objs); ext=sum(1 for o in objs if o.get("external"))
pct=ext*100//n if n else 0
print(f"  · 晋升 {n} 条（本地实证 {n-ext} / 外部来源 {ext} = {pct}%）")
if pct>40: print("  ⚠ 外部来源占比偏高：未审定的经验在膨胀，MUST 复核是否该退回 candidates/")
PY2
else
  echo "  · 晋升率：不可判定（无 memory/promotions.jsonl 账本）"
fi

[ "$fail" = 0 ] && echo "  ✅ 结构健康" || echo "  ❌ 存在结构问题"
[ "$fail" = 0 ] && echo "hygiene: OK"
# warn 是提醒级，但接线缺失已在上方直接置 fail；此处仅保留 warn 用于展示
exit $fail
