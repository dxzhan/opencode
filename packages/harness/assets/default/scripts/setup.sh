#!/usr/bin/env bash
# setup.sh — 建立 / 校验 / 修复 harness 的多工具 symlink
#
# 幂等。默认不覆盖已存在的真实文件（会先备份）。
#   setup.sh            建立链接
#   setup.sh --check    只校验
#   setup.sh --repair   校验 + 修复断链
#   setup.sh --force    覆盖真实文件（先备份）

set -uo pipefail

AI_HOME="${AI_HOME:-$HOME/.ai}"
TARGET="$AI_HOME/harness/AGENTS.md"
MODE="${1:-install}"

# 过期临时目录清扫（W5）：只清本 harness 的 `/tmp/ai-gate-*`，超过 N 分钟未动。
# 放在入口而不是各脚本里：SIGKILL 时脚本自己的 trap 不会执行，必须有个"下一次运行"兜底。
if [ -x "$AI_HOME/scripts/sweep-tmp.sh" ]; then
  "$AI_HOME/scripts/sweep-tmp.sh" >/dev/null 2>&1 || true
fi

# 工具 -> 用户级入口路径（相对 HOME）
declare -A TOOLS=(
  [opencode]=".config/opencode/AGENTS.md"
  [claude]=".claude/CLAUDE.md"
  [codex]=".codex/AGENTS.md"
  [kimi]=".kimi-code/AGENTS.md"
  [generic]=".agents/AGENTS.md"
)

# 工具 -> 其特有目录的源（键：源目录 值：目标目录）
declare -A DIRS=(
  ["$AI_HOME/agents"]=".config/opencode/agent"
  ["$AI_HOME/skills"]=".config/opencode/skills"
)

c_reset=$'\033[0m'; c_ok=$'\033[32m'; c_warn=$'\033[33m'; c_err=$'\033[31m'; c_dim=$'\033[2m'

if [ ! -f "$TARGET" ]; then
  echo "${c_err}✗ 源文件不存在：$TARGET${c_reset}"
  echo "  harness 未安装或路径不对。先确认 ~/.ai/harness/AGENTS.md 存在。"
  exit 1
fi

ts() { date +%Y%m%d-%H%M%S; }
report() { printf "  %b%s%b  %s\n" "$2" "$1" "$c_reset" "$3"; }

link_status() {
  local link="$1"
  if [ -L "$link" ]; then
    if [ "$(readlink -f "$link")" = "$(readlink -f "$TARGET")" ]; then
      echo "OK"
    else
      echo "WRONG"
    fi
  elif [ -e "$link" ]; then
    echo "REAL"
  else
    echo "MISSING"
  fi
}

install_link() {
  local tool="$1" link="$2" st
  st=$(link_status "$link")
  case "$st" in
    OK) report "$tool" "$c_dim" "已正确链接" ;;
    WRONG)
      if [ "$MODE" = "--repair" ] || [ "$MODE" = "--force" ]; then
        rm -f "$link" && ln -s "$TARGET" "$link" && report "$tool" "$c_warn" "已重指向（覆盖旧链接）"
      else
        report "$tool" "$c_warn" "指向别处：$(readlink "$link")  [用 --repair 修正]"
      fi ;;
    REAL)
      local bak="${link}.bak-$(ts)"
      cp -p "$link" "$bak"
      rm -f "$link" && ln -s "$TARGET" "$link"
      report "$tool" "$c_warn" "已备份原文件到 $(basename "$bak") 并建立链接" ;;
    MISSING)
      mkdir -p "$(dirname "$link")"
      ln -s "$TARGET" "$link"
      report "$tool" "$c_ok" "已建立" ;;
  esac
}

echo "harness 源：$TARGET"
echo

echo "① 入口文件（AGENTS.md）"
if [ "$MODE" = "--check" ]; then
  for tool in "${!TOOLS[@]}"; do
    link="$HOME/${TOOLS[$tool]}"
    case "$(link_status "$link")" in
      OK)       report "$tool" "$c_ok"  "OK" ;;
      WRONG)    report "$tool" "$c_warn" "指向别处" ;;
      REAL)     report "$tool" "$c_warn" "是真实文件，未链接" ;;
      MISSING)  report "$tool" "$c_dim" "未建立" ;;
    esac
  done
else
  for tool in "${!TOOLS[@]}"; do
    install_link "$tool" "$HOME/${TOOLS[$tool]}"
  done
fi

echo
echo "② 特有目录（subagent / skill）"
for src in "${!DIRS[@]}"; do
  dst="$HOME/${DIRS[$src]}"
  if [ ! -d "$src" ]; then
    report "$(basename "$src")" "$c_dim" "源目录不存在，跳过"
  elif [ "$MODE" = "--check" ]; then
    if [ -L "$dst" ] && [ "$(readlink -f "$dst")" = "$(readlink -f "$src")" ]; then
      report "$dst" "$c_ok" "OK"
    else
      report "$dst" "$c_warn" "未链接或指向别处"
    fi
  else
    if [ -L "$dst" ]; then
      if [ "$(readlink -f "$dst")" != "$(readlink -f "$src")" ]; then
        rm -f "$dst"; mkdir -p "$(dirname "$dst")"; ln -s "$src" "$dst"
        report "$dst" "$c_warn" "已重指向"
      else
        report "$dst" "$c_dim" "已正确链接"
      fi
    elif [ -e "$dst" ]; then
      report "$dst" "$c_warn" "已存在真实目录，未改动（需手动确认）"
    else
      mkdir -p "$(dirname "$dst")"; ln -s "$src" "$dst"
      report "$dst" "$c_ok" "已建立"
    fi
  fi
done

echo
echo "③ harness 结构自检"
for f in harness/AGENTS.md harness/layering.md harness/core-rules.md \
         harness/LLM.md harness/decision-point-pattern.md \
         harness/learning-routing.md harness/closure.md \
         stacks/REGISTRY.md tools/REGISTRY.md MEMORY.md; do
  if [ -f "$AI_HOME/$f" ]; then
    report "$f" "$c_ok" "存在"
  else
    report "$f" "$c_warn" "缺失"
  fi
done

echo
echo "③ harness 门禁（不属于 symlink，但同属接入完整性）"
gate_fail=0
for g2 in "$HOME"/.ai/gates/*.sh; do
  [ -f "$g2" ] || continue
  if [ "$MODE" = "--repair" ] || [ "$MODE" = "--force" ]; then
    if bash "$g2"; then report "$(basename "$g2")" "$c_ok" "通过"; else report "$(basename "$g2")" "$c_err" "未通过"; gate_fail=1; fi
  else
    # 接线证据：门禁被字面点名，或被 gates/ 目录通配执行（通用接线）
    # 证据源排除本文件（否则检测器把自己当接线证据，自证）
    # 证据源覆盖 scripts/（动作脚本已集中到此）与 tools/（适配文档仍在）两处，
    # 否则把脚本搬进 scripts/ 会让「门禁被接线」的证据凭空消失 ⇒ 全部误报未接线。
    n=$(grep -rlF "$(basename "$g2")" "$HOME/.ai/scripts" "$HOME/.ai/tools" "$HOME/.ai/harness" 2>/dev/null | grep -v "/scripts/setup.sh$" | wc -l)
    gd=$(grep -rlF '.ai/gates' "$HOME/.ai/scripts" "$HOME/.ai/tools" "$HOME/.ai/harness" 2>/dev/null | grep -v "/scripts/setup.sh$" | wc -l)
    if [ "$n" -eq 0 ] && [ "$gd" -eq 0 ]; then
      report "$(basename "$g2")" "$c_err" "无外部接线证据：仅本文件引用（可能自证）"; gate_fail=1
    elif [ "$n" -eq 0 ]; then
      report "$(basename "$g2")" "$c_ok" "有外部接线证据（gates/ 通配，$gd 处）"
    else
      report "$(basename "$g2")" "$c_ok" "有外部接线证据（$n 处字面调用）"
    fi
  fi
done
if [ "$gate_fail" = 1 ]; then
  echo "  ⚠ 存在未接线或未通过的门禁 —— 见 ~/.ai/memory/feedback/gate-must-be-wired.md"
fi

echo
echo "完成。校验：setup.sh --check --repair （会实际执行门禁）"

# 退出码必须如实反映门禁结果，否则 --repair 无法用于 CI（core-rules §二）
[ "$gate_fail" = 1 ] && exit 1
exit 0
