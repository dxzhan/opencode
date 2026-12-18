#!/usr/bin/env bash
# 门禁：指令摘要与原文不得漂移
# 判据：摘要是"指针不是副本"（core-rules §四）—— 但摘要漏了动作就等于动作不存在
set -uo pipefail
# 契约（~/.ai/gates/CONTRACT.md）：check-brief-drift.sh｜无参数｜0=通过 1=有问题｜brief-drift: OK
S="${SHARED_DIR:-$HOME/.ai/shared}"
if [ ! -f "$S/reviewer-duty.md" ] && [ -d "$HOME/.config/opencode/shared" ]; then S="$HOME/.config/opencode/shared"; fi
fail=0
echo "── 共享动作摘要一致性 ──"
D="$S/reviewer-duty.md"; B="$S/reviewer-brief.md"
[ -f "$D" ] && [ -f "$B" ] || { echo "  ✗ 缺 reviewer-duty.md 或 reviewer-brief.md"; exit 1; }
python3 - "$D" "$B" <<'PY'
import sys,re,pathlib
duty,brief=(pathlib.Path(p).read_text(encoding="utf-8") for p in sys.argv[1:3])
# 原文的动作编号
dn=[int(m) for m in re.findall(r'^## 共享动作 (\d+)', duty, re.M)]
# 摘要里的动作编号
bn=[int(m) for m in re.findall(r'^(\d+)\. \*\*', brief, re.M)]
print(f"  · 原文动作 {len(dn)} 条: {dn}")
print(f"  · 摘要动作 {len(bn)} 条: {bn}")
if dn!=bn:
    miss=set(dn)-set(bn); extra=set(bn)-set(dn)
    print(f"  ✗ 编号不一致，漏={sorted(miss) or '无'} 多={sorted(extra) or '无'}"); sys.exit(1)
# 主题是否带过来（防止摘要只剩编号没有内容）
# 容忍同义：抽取原文标题里的**所有** 2 字词，命中任一即算覆盖
for m in re.finditer(r'^## 共享动作 \d+：(.+)$', duty, re.M):
    title=m.group(1)
    words=set(re.findall(r'[\u4e00-\u9fff]{2}', title))
    if not words: continue
    if not (words & set(re.findall(r'[\u4e00-\u9fff]{2}', brief))):
        print(f"  ✗ 摘要未覆盖动作主题: {title}"); sys.exit(1)
print("  ✅ 摘要与原文动作集一致")
PY
[ $? -ne 0 ] && fail=1
# 摘要必须声明"以原文为准"（防止它被当成副本当真）
grep -q "以 .reviewer-duty.md. 原文为准\|以 .*reviewer-duty.md.* 为准" "$B" || { echo "  ✗ 摘要缺「以原文为准」声明（会被误当副本）"; fail=1; }
grep -q "不是副本" "$B" || { echo "  ✗ 摘要缺「不是副本」声明"; fail=1; }
[ "$fail" = 0 ] && echo "  ✅ 摘要可信" || echo "  ❌ 摘要漂移"
[ "$fail" = 0 ] && echo "brief-drift: OK"
exit $fail
