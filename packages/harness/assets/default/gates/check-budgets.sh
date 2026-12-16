#!/usr/bin/env bash
# 门禁：文档体量预算（core-rules §十）
# 规则：超预算即失败。抬高预算 MUST 显式改本文件并附理由，不得为通过而抬高。
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-budgets.sh｜无参数｜0=通过 1=有问题｜budgets: OK
AI="${AI_DIR:-$HOME/.ai}"
fail=0

# 格式：路径 预算行数 [层说明]
BUDGETS=(
  "harness/AGENTS.md|117|启动必读入口（索引表随资产线性增长；2026-11-17 §3 加「第 0 条：机械性大于自律」+4 行、标题 +1（用户裁决：机械性作为最高规则）；2026-11-13 新增「归一化/单一源/配置优先/禁硬编码」一行 +1；2026-11-06 新增「文档维护脚本化」一行 +1；2026-09-29 由 90 抬至 110）"
  "harness/core-rules.md|352|跨栈铁律（2026-11-17 新增 §零「机械性大于自律」+17 行（用户裁决：作为最高规则）；2026-11-13 用户裁决新增 §十七「归一化与单一源/配置优先/禁硬编码」+13 行、分组表 +1 行；2026-11-06 新增 §九「脚本优先」+13 行；2026-10-30 上浮「判据时序」+6 行）"
  "harness/layering.md|90|作用域定义"
  "harness/LLM.md|140|模型契约"
  "harness/learning-routing.md|92|学习落点（2026-11-06 用户裁决：提炼第一问「能不能脚本化」对失效形态与成功实践都适用，新增 §〇 共 +20 行；原 80）"
  "harness/decision-point-pattern.md|115|判断点模板(全为模板字段,无可下推内容)"
  "harness/closure.md|85|收尾闭环（2026-10-01 R1-R6 裁决簇16：§六自进化 ~7 行 + §二两条 + §一.2 一行 + R7 clock-out；70→85 附理由）"
  "harness/context-hygiene.md|90|功能收尾 + 评审后压缩（2026-10-01 补登记 42 行；2026-10-20 新增 §五 评审压缩，50→90 附理由）"
  "harness/review-policy.md|80|改动分级判断点（R1 新建）"
  "harness/openspec-native.md|70|原生工作流与 living 双视图（R2 新建）"
  "harness/criteria-evolution.md|65|指标自进化 M 表（R5 新建）"
  "harness/handoff.md|60|中断写锚/恢复列进度判断点正文（R7 新建 2026-10-01：D2/D3 六字段两表 + 头尾 ≈55 行，预留 5）"
  "harness/execution-brief.md|90|执行前四元组与 OpenSpec 对齐（2026-10-13 新建，用户授权上浮）"
  "harness/topics/change-impact.md|90|专题卡：变更影响（2026-10-02 补登记：5 张 topics 长期无预算行=体量门禁失明，76→90）"
  "harness/topics/credential-hygiene.md|120|专题卡：凭据卫生（同日补登记，104→120）"
  "harness/topics/gate-authoring.md|85|专题卡：门禁编写（同日补登记，66→85）"
  "harness/topics/runtime-verification.md|120|专题卡：运行时验证（同日补登记，105→120）"
  "harness/topics/verify-loop.md|105|专题卡：验证循环（同日补登记，88→105）"
  "harness/topics/code-graph-first.md|100|专题卡：代码图谱优先（2026-10-20 建；评审前索引保险 + 退化披露）"
  "harness/topics/harness-enforcement.md|138|专题卡：规则落到 harness 层（2026-11-17 建；四层 adapter/bridge/core/rules 分工 + opencode/claude-code/CI 三个 adapter 实测状态 + §九 候选能力可行性表；2026-11-17 由 132 抬至 138：新增第二 harness 验证记录）"
  "harness/topics/mechanization-boundary.md|110|专题卡：机械化的边界（2026-11-06 建；用户两次裁决「脚本优先」，泛化到一切可机械化的工作）"
  "harness/topics/config-as-code.md|95|专题卡：归一化/单一源/配置优先/禁硬编码（2026-11-13 用户裁决上浮 L1，可跨栈复用；门禁 check-no-hardcode）"
  "stacks/REGISTRY.md|70|栈注册表"
  "tools/REGISTRY.md|120|工具适配"
  "README.md|220|安装说明"
)

echo "── 文档体量预算 ──"
for row in "${BUDGETS[@]}"; do
  IFS='|' read -r p budget note <<<"$row"
  f="$AI/$p"
  if [ ! -f "$f" ]; then
    printf '  ✗ %-38s 文件不存在\n' "$p"; fail=1; continue
  fi
  n=$(wc -l <"$f")
  if [ "$n" -gt "$budget" ]; then
    printf '  ✗ %-38s %4d/%d 行 超出 %d  [%s]\n' "$p" "$n" "$budget" "$((n-budget))" "$note"
    fail=1
  else
    printf '  · %-38s %4d/%d 行\n' "$p" "$n" "$budget"
  fi
done

# 覆盖检查：harness/*.md 与 harness/topics/*.md 每个 MUST 有预算行（漏登记即体量门禁失明）
for f in "$AI"/harness/*.md "$AI"/harness/topics/*.md; do
  [ -f "$f" ] || continue
  p="${f#$AI/}"
  if ! grep -qF "$p|" <<<"${BUDGETS[*]}"; then
    printf '  ✗ %-38s 无预算行（BUDGETS 漏登记，体量门禁对它失明）\n' "$p"
    fail=1
  fi
done

# 栈文件与卡片：逐文件上限
over=0
# 栈文件：STACK.md 为索引+不变量（60）；MECHANICS.md 为机制细则（200）
for f in "$AI"/stacks/*/STACK.md; do
  [ -f "$f" ] || continue
  n=$(wc -l <"$f")
  cap=60
  case "$(basename "$(dirname "$f")")" in
    java) cap=75 ;;   # 2026-09-29 评估：5 主题各 9-14 行，无冗余可压
  esac
  if [ "$n" -gt "$cap" ]; then printf '  ✗ %-38s %4d/%d 行 超出 %d\n' "${f#$AI/}" "$n" "$cap" "$((n-cap))"; over=1; fi
done
for f in "$AI"/stacks/*/REF.md; do
  [ -f "$f" ] || continue
  n=$(wc -l <"$f")
  if [ "$n" -gt 200 ]; then printf '  ✗ %-38s %4d/200 行 超出 %d\n' "${f#$AI/}" "$n" "$((n-200))"; over=1; fi
done
for f in "$AI"/stacks/*/MECHANICS.md; do
  [ -f "$f" ] || continue
  n=$(wc -l <"$f")
  if [ "$n" -gt 200 ]; then printf '  ✗ %-38s %4d/200 行 超出 %d\n' "${f#$AI/}" "$n" "$((n-200))"; over=1; fi
done
for f in "$AI"/memory/feedback/*.md; do
  [ -f "$f" ] || continue
  n=$(wc -l <"$f")
  if [ "$n" -gt 60 ]; then printf '  ✗ %-38s %4d/60 行 超出 %d\n' "${f#$AI/}" "$n" "$((n-60))"; over=1; fi
done
[ "$over" = 1 ] && fail=1

# 栈内容准入：每个非空栈 MUST 声明样本量（REGISTRY §三）
for f in "$AI"/stacks/*/STACK.md; do
  [ -f "$f" ] || continue
  s=$(basename "$(dirname "$f")")
  if ! grep -qE '(样本量|未达准入标准|空壳)' "$f"; then
    printf '  ✗ %-38s 无样本量声明（REGISTRY §三）\n' "stacks/$s"; over=1
  fi
  if grep -vE '^\s*(>|```|#)' "$f" | grep -qE '(线程安全|性能更好|最佳实践|推荐使用|是最优|显然更)'; then
    printf '  ✗ %-38s 含无判据的断言\n' "stacks/$s"; over=1
  fi
done

# 栈文件不得携带具体项目名上下文（样本量用数字表达即可）
for f in "$AI"/stacks/*/STACK.md; do
  [ -f "$f" ] || continue
  s=$(basename "$(dirname "$f")")
  # 用通用形态判定（绝对路径 / 常见工作区前缀），不再枚举具体项目名——
  # 枚举法既漏（新项目名不在名单里）又自身污染 L1（判据文件里写满项目名）
  if grep -qiE '样本量[^|]*(/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+|workspace/)' "$f"; then
    printf '  ✗ %-38s 样本量声明含具体项目路径\n' "stacks/$s"; over=1
  fi
done

# 结构性残留：重复标题 / 章节编号不连续（failure-modes G-01,G-04）
for f in "$AI"/harness/*.md "$AI"/harness/topics/*.md "$AI"/stacks/*/STACK.md; do
  [ -f "$f" ] || continue
  rel="${f#$AI/}"
  # 跳过代码块内的标题（示例代码块里的 ## 是内容，不是章节）
  # 判据：章节序号不得重复（`## 三、` 与 `## 三、Git` 是同一节，uniq -d 抓不到）
  d=$(awk '/^```/{f=!f; next} !f && /^## [一二三四五六七八九十]+、/{print}' "$f" \
      | sed -E 's/^## ([一二三四五六七八九十]+)、.*/\1/' | sort | uniq -d)
  if [ -n "$d" ]; then
    printf '  ✗ %-38s 章节序号重复: %s\n' "$rel" "$(echo "$d" | tr '\n' ' ')"; over=1
  fi
  # core-rules 编号 MUST 连续
  if [ "$rel" = "harness/core-rules.md" ]; then
    nums=$(grep -oE '^## [一二三四五六七八九十]+、' "$f" | grep -oE '[一二三四五六七八九十]+' | head -20)
    prev=0
    for n in $nums; do
      v=$(python3 -c "print({'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10}.get('$n',0))" 2>/dev/null)
      [ "$v" = 0 ] && continue
      if [ "$v" -ne $((prev+1)) ]; then
        printf '  ✗ %-38s 章节编号不连续: 期望%s 实际%s\n' "$rel" $((prev+1)) "$v"; over=1; break
      fi
      prev=$v
    done
  fi
done

# 禁止占位式预算（不可判定的表述，core-rules §十）
fake=$(grep -rn --include='*.md' -E '(尽量精简|保持简洁|精简为主|尽可能短)' "$AI/harness" "$AI/stacks" 2>/dev/null | grep -v 'MUST NOT' || true)
if [ -n "$fake" ]; then
  echo "  ✗ 出现不可判定的体量表述："; echo "$fake" | sed 's/^/      /'; fail=1
fi

# over 是后半段检查的失败标志，MUST 先并入 fail 再打印（失败时 MUST NOT 出现 OK 串）
[ "$over" = 1 ] && fail=1
[ "$fail" = 0 ] && echo "  ✅ 全部在预算内" || echo "  ❌ 预算门禁未通过"
[ "$fail" = 0 ] && echo "budgets: OK"

exit $fail
