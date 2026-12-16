#!/usr/bin/env bash
# 门禁：清单不是执行 —— 归档的 change 不得留下未对账的 tasks 勾选表
#
# 判据来源：core-rules §四「清单不是执行」+ memory/feedback/checklist-is-not-execution.md
# 失效形态：`openspec archive --yes` 在 tasks.md 仍有 `- [ ]` 时照样归档成功，
#          归档记录里留下一份没人对过账的清单 → 后来者以为做完，实际没有。
#
# 契约（~/.ai/gates/CONTRACT.md）：check-checklist-execution.sh｜无参数｜0=通过 1=有问题｜checklist-execution: OK
set -uo pipefail
AI="${AI_HOME:-$HOME/.ai}"
# 规则生效日：更早归档的历史 change 不追溯（避免把历史债务变成永久红灯）
CUTOFF="${CHECKLIST_CUTOFF:-2026-10-30}"

echo "── 清单与执行对账（归档 change 的 tasks.md）──"

root=""
if [ -n "${AI_PROJECT:-}" ]; then
  case "$AI_PROJECT" in
    /*) root="$AI_PROJECT" ;;
    *)  root="$PWD/$AI_PROJECT" ;;
  esac
  [ -d "$root/.ai" ] || { echo "  ❌ AI_PROJECT 无效（该目录无 .ai/）：$root" >&2; exit 1; }
else
  d="$(pwd -P)"
  while [ "$d" != "/" ]; do
    if [ -d "$d/.ai" ] && [ "$(cd "$d/.ai" && pwd -P)" != "$(cd "$AI" && pwd -P)" ]; then
      root="$d"; break
    fi
    d="$(dirname "$d")"
  done
fi

if [ -z "$root" ]; then
  echo "  · 项目侧：未检测到含 .ai/ 的项目根（在项目根运行或 export AI_PROJECT=<项目根>）"
  echo "checklist-execution: OK"
  exit 0
fi

arch="$root/openspec/changes/archive"
if [ ! -d "$arch" ]; then
  echo "  · 无归档目录（openspec/changes/archive 不存在），跳过"
  echo "checklist-execution: OK"
  exit 0
fi

fail=0
checked=0
while IFS= read -r t; do
  [ -f "$t" ] || continue
  chg=$(basename "$(dirname "$t")")
  # 生效日：优先 .openspec.yaml 的 created，否则退回目录名日期前缀
  d=$(dirname "$t")
  created=""
  [ -f "$d/.openspec.yaml" ] && created=$(sed -n 's/^created:[[:space:]]*//p' "$d/.openspec.yaml" | head -1)
  [ -z "$created" ] && created=$(echo "$chg" | grep -oE '^[0-9]{4}-[0-9]{2}-[0-9]{2}')
  [ -z "$created" ] && continue
  if [[ "$created" < "$CUTOFF" ]]; then
    # 政策生效前创建的 change 默认按祖父条款豁免。但「静默跳过」会让检查形同虚设：
    # 谁被跳过、为什么跳过，看输出的人应当一眼看到。需要检查时在该 change 的
    # .openspec.yaml 写 `checklist_enforce: true`（历史归档仍可自愿纳入检查）。
    enforce=""
    [ -f "$d/.openspec.yaml" ] && enforce=$(sed -n 's/^checklist_enforce:[[:space:]]*//p' "$d/.openspec.yaml" | head -1)
    if [ "$enforce" != "true" ]; then
      echo "  · $chg：创建于 $created（早于 $CUTOFF），祖父豁免；如需纳入检查写 checklist_enforce: true"
      continue
    fi
    echo "  · $chg：创建于 $created，但显式声明 checklist_enforce: true ⇒ 纳入检查"
  fi

  checked=$((checked+1))
  # 未完成项：`- [ ]`
  mapfile -t open_items < <(grep -nE '^[[:space:]]*- \[ \]' "$t" || true)
  if [ "${#open_items[@]}" -eq 0 ]; then
    continue
  fi
  # 豁免：同文件内出现「未完成项」说明行
  if grep -qE '未完成项[：:]|未执行[：:]' "$t"; then
    echo "  · $chg：${#open_items[@]} 项未勾选，已有「未完成项」说明（豁免）"
    continue
  fi
  echo "  ❌ $chg：tasks.md 有 ${#open_items[@]} 项未勾选，且没有「未完成项：<条目> — <原因/去向>」说明"
  printf '       %s\n' "$(grep -nE '^[[:space:]]*- \[ \]' "$t" | head -3 | cut -c1-80)"
  fail=1
done < <(find "$arch" -maxdepth 2 -name tasks.md 2>/dev/null | sort)

echo "  · 检查 $checked 个（$CUTOFF 之后归档的）change"
[ "$fail" = 0 ] || { echo "  ❌ 存在未对账的清单"; exit 1; }
echo "  ✅ 归档 change 的清单均已对账或已标注"
echo "checklist-execution: OK"
exit 0
