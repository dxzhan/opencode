#!/usr/bin/env bash
# 门禁：<一句话说明检查什么>
# 契约（~/.ai/gates/CONTRACT.md）：check-<name>.sh｜无参数｜0=通过 1=有问题｜check-<name>: OK
set -uo pipefail
NAME="<name>"   # ← 改成真实门禁名（kebab-case，与文件名一致）
echo "── <检查项中文名> ──"
# ... 检查逻辑；有问题则 fail=1 ...
fail=0
[ "$fail" = 0 ] || { echo "  ❌ 有问题"; exit 1; }
echo "  ✅ 通过"
echo "$NAME: OK"      # ← 契约串 MUST 是最后一行；失败路径不得抵达
exit 0
