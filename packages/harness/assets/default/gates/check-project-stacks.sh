#!/usr/bin/env bash
# 门禁：项目必须声明 .ai/STACKS.md，且声明的每个栈在 ~/.ai/stacks/<stack>/STACK.md 存在
#
# 判据来源：~/.ai/harness/layering.md §二「项目 MUST 用 <项目>/.ai/STACKS.md 声明自己用哪些栈」
# 失效形态：项目不声明栈时，L2 技术栈层对它**完全未生效**，而没有任何门禁报错——
#          L2 白写，且无人知道。这是「声明了但没有调用方」在配置层的同型。
# （具体触发项目与日期属项目层实例，按 layering §五 不上浮，见该项目的 change evidence）
#
# 契约（~/.ai/gates/CONTRACT.md）：check-project-stacks.sh｜无参数｜0=通过 1=有问题｜project-stacks: OK
#   ⚠ 契约串 = `<kebab-name>: OK`，其中 kebab-name **不含 check- 前缀**（与 verify-loop.sh 的解析一致）
set -uo pipefail
AI="${AI_HOME:-$HOME/.ai}"

echo "── 项目栈声明（layering.md §二）──"

# 项目根解析：本项目专用契约（不能用 STACKS.md 当标记——本门禁要抓的正是它缺失）
#   1) $AI_PROJECT（显式指定，无效即失败，不静默回退）
#   2) 从 cwd 上溯，取第一个含 .ai/ 且不等于 $AI 的目录
#   3) 都没有 → 项目侧跳过并披露（范围收窄必须可见）
root=""
if [ -n "${AI_PROJECT:-}" ]; then
  case "$AI_PROJECT" in
    /*) root="$AI_PROJECT" ;;
    *)  root="$PWD/$AI_PROJECT" ;;
  esac
  if [ ! -d "$root/.ai" ]; then
    echo "  ❌ AI_PROJECT 无效（该目录无 .ai/）：$root" >&2
    exit 1
  fi
else
  d="$(pwd -P)"
  while [ "$d" != "/" ]; do
    # 判定「这个 .ai 是不是马具自身」——比比较父目录可靠：
    # 从 $HOME 或 ~/.ai 里运行时，上溯会命中 $HOME/.ai（就是 $AI），那不是项目
    if [ -d "$d/.ai" ] && [ "$(cd "$d/.ai" && pwd -P)" != "$(cd "$AI" && pwd -P)" ]; then
      root="$d"; break
    fi
    d="$(dirname "$d")"
  done
fi

if [ -z "$root" ]; then
  echo "  · 项目侧：未检测到含 .ai/ 的项目根（在项目根运行或 export AI_PROJECT=<项目根>）"
  echo "project-stacks: OK"
  exit 0
fi

fail=0
stacks_file="$root/.ai/STACKS.md"

if [ ! -f "$stacks_file" ]; then
  echo "  ❌ 缺 $stacks_file"
  echo "     判据：layering.md §二「项目 MUST 用 <项目>/.ai/STACKS.md 声明自己用哪些栈」"
  echo "     后果：L2 技术栈层对该项目完全未生效——stacks/<stack>/STACK.md 的必读条款没有任何加载凭据"
  echo "     修法：建 .ai/STACKS.md，表格列出已声明的栈（模板见 layering.md §二）"
  fail=1
else
  # 只解析「## 已声明的栈」这一节的表格第一列；「明确不声明的栈」等其它表格不算声明
  stacks=$(awk '
    /^## / { in_sec = ($0 ~ /已声明的栈/); next }
    in_sec && /^\|/ {
      line = $0
      gsub(/^\||\|$/, "", line)
      n = split(line, c, "|")
      v = c[1]
      gsub(/\*\*|`|[ \t]/, "", v)
      if (v != "" && v != "栈" && v !~ /^-+$/) print v
    }' "$stacks_file")

  if [ -z "$stacks" ]; then
    echo "  ❌ $stacks_file 中未解析到「## 已声明的栈」表格"
    echo "     判据无法生效：表格缺失 = 声明不可机读 = 与没有声明等价"
    fail=1
  else
    echo "  · 项目根：$root"
    for s in $stacks; do
      if [ ! -f "$AI/stacks/$s/STACK.md" ]; then
        echo "  ❌ 声明了不存在的栈：$s（$AI/stacks/$s/STACK.md 不存在）"
        fail=1
      fi
    done
    echo "  · 已声明栈：$(echo $stacks | tr ' ' ',')"
  fi
fi

[ "$fail" = 0 ] || { echo "  ❌ 有问题"; exit 1; }
echo "  ✅ 通过"
echo "project-stacks: OK"
exit 0
