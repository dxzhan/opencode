#!/usr/bin/env bash
# 门禁：评审角色的差异化不得塌陷
# 事实来源：5 个老角色一度共用同一套「对标 Top 10」模板 = 5 个人干同一件事
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-roles.sh｜无参数｜0=通过 1=有问题｜roles: OK
A="${AGENT_DIR:-$HOME/.config/opencode/agent}"
fail=0
echo "── 评审角色差异化 ──"
TOTAL=0
for f in "$A"/{critic,architect-reviewer,qa-reviewer,senior-dev,harness-keeper,product-manager,security-reviewer}.md; do
  [ -f "$f" ] || continue
  n=$(basename "$f" .md)
  # 必须有「唯一职责」段
  if ! grep -q "你的唯一职责" "$f"; then
    echo "  ✗ $n: 缺「唯一职责」段（角色无差异化 = 干同一件事）"; fail=1; continue
  fi
  # 独占发现类型数
  c=$(sed -n '/你的唯一职责/,$p' "$f" | grep -cE '^\| \*\*[^*]+\*\*')
  if [ "$c" -lt 3 ]; then
    echo "  ✗ $n: 独占类型仅 $c 个（<3，该角色无存在价值）"; fail=1
  else
    printf '  · %-20s 独占类型 %s 个\n' "$n" "$c"
  fi
  # 必须继承共享动作
  grep -q "shared/reviewer-duty.md" "$f" || { echo "  ✗ $n: 未继承 shared/reviewer-duty.md（散落即漏）"; fail=1; }
  TOTAL=$((TOTAL+c))
done
# 去重：独占类型不得跨角色重复
dup=$(for f in "$A"/*.md; do sed -n '/你的唯一职责/,$p' "$f" 2>/dev/null | grep -oE '^\| \*\*([^*]+)\*\*' | sed 's/[| *]//g'; done | sort | uniq -d)
if [ -n "$dup" ]; then
  echo "  ✗ 独占类型跨角色重复: $(echo $dup)"; fail=1
else
  echo "  · 独占类型无跨角色重复"
fi
echo "  · 合计独占类型 $TOTAL 个"
[ "$fail" = 0 ] && echo "  ✅ 角色差异化成立" || echo "  ❌ 角色未分化"

[ "$fail" = 0 ] && echo "roles: OK"
exit $fail
