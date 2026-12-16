#!/usr/bin/env bash
# 编程 loop 的执行器：跑全部判据 + 做反向搜索提示 + 给证据摘要
# 判据来源：~/.ai/harness/topics/verify-loop.md
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
round="${1:-1}"; MAX=3
echo "══ verify-loop 第 $round/$MAX 轮 ══"
echo
echo "▸ 阶段 1：全部门禁"
rc=0
for g in "$AI"/gates/check-*.sh; do
  [ -f "$g" ] || continue
  n=$(basename "$g" .sh); expect="${n#check-}: OK"
  out=$(bash "$g" 2>&1); code=$?
  if [ $code -ne 0 ]; then
    printf "  ❌ %-28s FAIL\n" "$n"; rc=1
    echo "$out" | sed 's/^/       /' | tail -6
  elif [ "$(echo "$out" | tail -1)" = "$expect" ]; then
    printf "  ✅ %-28s PASS\n" "$n"
  else
    # 退出 0 但无契约串 → 门禁静默通过（没真跑 / 被 || true 吞 / 提前 return）
    printf "  ⚠ %-28s SILENT（退出 0 但末行非契约串 → 门禁未真正执行）\n" "$n"; rc=1
  fi
done
# 模板不是门禁，跳过（显式说明，避免"被通配执行"）
[ -f "$AI/gates/_template.sh" ] && echo "  · _template.sh 为模板，不参与执行"
echo
if [ "$rc" != 0 ]; then
  echo "▸ 判据未全绿 → 回到实现阶段。MUST NOT 汇报完成。"
  exit 1
fi
echo "▸ 阶段 2：反向搜索（四问，MUST 逐条回答后才算 loop 结束）"
cat <<'Q'
  Q1 同类问题：这次犯的错，别处有别的实例吗？          → 给 grep 命令与结果
  Q2 反例：这个判据能被什么输入骗过？                  → 注入违规，报告是否被拒
  Q3 过强：判据会不会误伤正常情况？                    → 用真实数据测误报
  Q4 谁会用：下一轮真的会执行吗？                      → 查接线证据
Q
echo
echo "▸ 阶段 3：证据（本轮原始输出已在上方，MUST NOT 以摘要替代）"
echo "  · 命令: setup.sh --repair（等价于逐个跑 gates/*.sh）"
echo "  · 结论: 判据全绿"
echo "  · ⚠ 全绿 ≠ 完成。Q1-Q4 未逐条回答前，MUST NOT 宣布 loop 结束。"
echo
if [ "$round" -ge "$MAX" ]; then
  echo "▸ 已达轮次上限 $MAX —— MUST 声明剩余未解决问题，不得当作完成。"
else
  echo "▸ 反向搜索有新发现 → 修完后跑：verify-loop.sh $((round+1))"
fi
