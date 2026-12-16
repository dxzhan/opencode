#!/usr/bin/env bash
# sweep-tmp.sh — 清理本 harness 自己创建的临时目录
#
# 只删 **`/tmp/ai-gate-*`** 前缀的目录，且仅当超过 120 分钟未修改。
# 为什么需要它：`mktemp -d` + `trap` 只能覆盖正常/异常退出，进程被 SIGKILL
# 或 shell 超时强杀时 trap 不执行，目录会永久残留（waste-prevention W5）。
# 前缀是清理安全的前提 —— 没有前缀就无法把「自己创建的」与「别人的」区分开。
#
# 阈值刻意写死：判据要的是「一个明确的 N」，可配置会让「到底多久算陈旧」变成运行时才知。
# 改阈值 = 改下一行的 120，并同步改本注释。
set -uo pipefail

BASE="${TMPDIR:-/tmp}"
find "$BASE" -maxdepth 1 -type d -name 'ai-gate-*' -mmin +120 -print -exec rm -rf {} + 2>/dev/null || true
exit 0
