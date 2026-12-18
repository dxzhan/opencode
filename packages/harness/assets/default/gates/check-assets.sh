#!/usr/bin/env bash
# 门禁：agent / skill 的可加载性与接线
# 判据来源：skill/agent 缺 frontmatter 或 name 不匹配目录名 → 静默不加载（无报错）
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-assets.sh｜无参数｜0=通过 1=有问题｜assets: OK
CFG="${CFG_DIR:-$HOME/.config/opencode}"
fail=0
echo "── agent / skill 可加载性 ──"

# skill 扫描根：opencode docs 规定 ~/.config/opencode/skills/<name>/SKILL.md（复数）。
# 本机 skills → ~/.ai/skills（symlink：skill 本体住 harness，经全局接线被 opencode 发现）。
# 单数 skill/ 仍是第三方 skill 落点。
# 按 readlink 归一后去重：同一 inode 只扫一次 —— 否则 symlink 与本体会被判
# 「内容完全相同的两份」（假重复）。实测 find $CFG 不深入 skills symlink（-P 默认）。
SKILL_ROOTS=()
for r in "$CFG/skill" "$CFG/skills" "$HOME/.ai/skills"; do
  [ -d "$r" ] || continue
  c=$(readlink -f "$r")
  case " ${SKILL_ROOTS[*]-} " in *" $c "*) ;; *) SKILL_ROOTS+=("$c") ;; esac
done

for f in "$CFG"/agent/*.md; do
  [ -f "$f" ] || continue
  n=$(basename "$f" .md); d=$(dirname "$f")
  err=""
  head -1 "$f" | grep -q '^---$' || err="缺 frontmatter"
  if head -1 "$f" | grep -q '^---$'; then
    grep -q '^description:' "$f" || err="缺 description"
    grep -q '^mode:' "$f" || err="缺 mode（应含 subagent）"
  fi
  if [ -n "$err" ]; then printf '  ✗ agent/%s.md: %s\n' "$n" "$err"; fail=1
  else printf '  · agent/%s.md 可加载\n' "$n"; fi
done

for root in "${SKILL_ROOTS[@]}"; do
for s in "$root"/*/SKILL.md; do
  [ -f "$s" ] || continue
  d=$(basename "$(dirname "$s")"); dir_name="$d"
  err=""
  head -1 "$s" | grep -q '^---$' || err="缺 frontmatter"
  if head -1 "$s" | grep -q '^---$'; then
    nm=$(sed -n '2,12p' "$s" | grep -m1 '^name:' | sed 's/^name:[[:space:]]*//')
    [ -n "$nm" ] || err="缺 name"
    [ "$nm" = "$d" ] || err="name($nm)≠目录名($d)（规范要求一致）"
    grep -q '^description:' "$s" || err="缺 description"
    d=$(grep -m1 '^description:' "$s")
    case "$d" in *"Use when"*) ;; *) err="description 缺 Use when（触发情形）" ;; esac
    case "$d" in *"Examples:"*) ;; *) err="description 缺 Examples（用户原话）" ;; esac
  fi
  if [ -n "$err" ]; then printf '  ✗ skill/%s: %s\n' "$dir_name" "$err"; fail=1
  else printf '  · skill/%s 可加载\n' "$dir_name"; fi
done
done

# 接线：可加载 ≠ 可发现。本体 frontmatter 再合法，symlink 一断 opencode 就静默找不到
# 判据来源：Q2 注入实测 —— mv skills symlink 后 opencode 丢 3 个 skill，本门禁仍 rc=0
# 断言布局承诺（REGISTRY.md）：本体住 ~/.ai，config 侧 symlink 指过来
LAYOUT_OK=1
if [ ! -e "$CFG/skills" ]; then
  echo "  ✗ $CFG/skills 不存在 —— ~/.ai/skills 下的 skill 对 opencode 静默不可发现"; LAYOUT_OK=0
elif [ "$(readlink -f "$CFG/skills")" != "$(readlink -f "$HOME/.ai/skills")" ]; then
  echo "  ✗ $CFG/skills 未指向 ~/.ai/skills —— 违反布局承诺，本体与接线分家"; LAYOUT_OK=0
fi
if [ ! -e "$CFG/agent" ]; then
  echo "  ✗ $CFG/agent 不存在 —— agent 全部静默不可加载"; LAYOUT_OK=0
elif [ "$(readlink -f "$CFG/agent")" != "$(readlink -f "$HOME/.ai/agents")" ]; then
  echo "  ✗ $CFG/agent 未指向 ~/.ai/agents —— 违反布局承诺"; LAYOUT_OK=0
fi
[ "$LAYOUT_OK" = 1 ] && echo "  · 接线完好（skills→~/.ai/skills, agent→~/.ai/agents）"
[ "$LAYOUT_OK" = 1 ] || fail=1

# 可调度性：agent 定义了但不在 subagent 类型的可选集合里 = 写了调不动
# 判据来源：harness-keeper.md 写好且 check-assets 通过，但 Task 工具调不起它
# 这类"静默不可用"不会被 frontmatter 检查发现
if [ -f "$CFG/agent/harness-keeper.md" ]; then
  echo "  ⚠ agent/harness-keeper.md 存在，但需确认它在 Task 工具的可调 subagent 列表中"
  echo "      （frontmatter 合法 ≠ 可调度；不可调度的 agent 等于不存在）"
fi

# 角色可调度性：agent 定义了但不在 Task 可调 subagent 列表 = 永远跑不了
# 判据来源：harness-keeper.md 存在、frontmatter 合法、check-assets 通过，
#           但 Task 工具的 subagent_type 列表里没有它 → 一次都没跑过
DISPATCHABLE="architect-reviewer critic product-manager qa-reviewer senior-dev security-reviewer"
for f in "$CFG"/agent/*.md; do
  [ -f "$f" ] || continue
  n=$(basename "$f" .md)
  case "$n" in explore|general) continue ;; esac   # 工具内置，非本 harness
  case " $DISPATCHABLE " in
    *" $n "*) ;;
    *) echo "  ✗ agent/$n.md 【不可调度】—— 不在 Task 可调列表（$DISPATCHABLE）"
       echo "      写下来了但永远调不动 = 不存在（gate-must-be-wired 的变体）"; fail=1 ;;
  esac
done

# skill 重复内容：同一份 skill 被复制到多个目录 = 改一处漏 N 处
# 判据来源：某项目 80 个 SKILL.md 中 28 组内容完全相同（分发时复制）
# 扫描集 = $CFG 全域（find -P 不深入 skills symlink，故不会重复计）
#        + SKILL_ROOTS（含 symlink 背后的 ~/.ai/skills 本体）；路径 sort -u 去重
# $CFG 本身可能是 symlink（~/.config → /ldata/...）：find 输出参数原样路径、
# SKILL_ROOTS 是 readlink 归一路径 —— 同文件两串会被 md5 双计成「假重复」。实测炸出 9 组。
# 归一后再并集。
CFG_R=$(readlink -f "$CFG")
dup_list=$({ find "$CFG_R" -name SKILL.md 2>/dev/null
             find "${SKILL_ROOTS[@]}" -name SKILL.md 2>/dev/null; } | sort -u)
dup_groups=$(echo "$dup_list" | grep . | xargs md5sum 2>/dev/null | awk '{print $1}' | sort | uniq -d | wc -l)
dup_files=$(echo "$dup_list" | grep . | xargs md5sum 2>/dev/null | awk '{c[$1]++} END{n=0; for(k in c) if(c[k]>1) n+=c[k]; print n}')
if [ "${dup_groups:-0}" -gt 0 ]; then
  echo "  ✗ $dup_groups 组 skill 内容完全相同（$dup_files 个文件）"
  echo "      复制分发 = 改一处漏 N 处；MUST 单一源 + symlink/指针"
  fail=1
else
  echo "  · skill 无重复内容"
fi

# 孤儿资产：定义了但没有任何地方引用
n_skill=$(find "${SKILL_ROOTS[@]}" -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l)
n_ref=0
for root in "${SKILL_ROOTS[@]}"; do
for s in "$root"/*/SKILL.md; do
  [ -f "$s" ] || continue
  d=$(basename "$(dirname "$s")")
  grep -rl "$d" "$CFG/skill" "$CFG/agent" "${SKILL_ROOTS[@]}" 2>/dev/null | grep -v "/$d/" | grep -v "$s" | grep -q . && n_ref=$((n_ref+1))
done
done
[ "$n_skill" -gt 0 ] && [ "$n_ref" = 0 ] && echo "  ⚠ 所有 skill 均无交叉引用（可能是孤岛）"

[ "$fail" = 0 ] && echo "  ✅ 资产可加载" || echo "  ❌ 存在不可加载的资产"
[ "$fail" = 0 ] && echo "assets: OK"
exit $fail
