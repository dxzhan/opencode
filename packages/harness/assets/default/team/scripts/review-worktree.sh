#!/usr/bin/env bash
# Team 隔离 worktree helper（评审者只读 detached / worker 独立 branch；不含破坏性默认操作）。
# 用法：
#   bash ~/.ai/team/scripts/review-worktree.sh create <round-dir> <role> [base-commit]
#   bash ~/.ai/team/scripts/review-worktree.sh remove <round-dir> <role>
#   bash ~/.ai/team/scripts/review-worktree.sh list
#   bash ~/.ai/team/scripts/review-worktree.sh prune
# 规则：
# - <role>/<round> 只允许字母数字 . _ -，禁止路径穿越；
# - base commit 省略时取当前 HEAD 并打印冻结 sha；
# - worktree 固定创建在 <round-dir>/worktrees/<role>，独立 HEAD/工作树，默认 detached（评审只读）；
# - remove 只移除明确指定的 worktree（先检查路径属于 git worktree list），不强制递归删除；
# - 成功/失败/中断后由 lead 显式清理；本脚本自身不在 create 失败时留下半成品。
set -euo pipefail

usage() {
  sed -n '2,10p' "$0" >&2
  exit 2
}

safe_name() {
  case "${1:-}" in
    ""|*[!A-Za-z0-9._-]*|.*|*..*) return 1 ;;
    *) return 0 ;;
  esac
}

cmd="${1:-}"
case "$cmd" in
  create)
    [ "$#" -ge 3 ] || usage
    round_dir="${2%/}"; role="$3"; base="${4:-HEAD}"
    safe_name "$round_dir" || { echo "invalid round-dir" >&2; exit 1; }
    safe_name "$role" || { echo "invalid role" >&2; exit 1; }
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "not inside a git repository" >&2; exit 1; }
    base_sha=$(git -C "$repo_root" rev-parse "${base}^{commit}") || { echo "invalid base commit: $base" >&2; exit 1; }
    round_abs=$(realpath -m "$round_dir")
    target="$round_abs/worktrees/$role"
    [ ! -e "$target" ] || { echo "worktree already exists: $target" >&2; exit 1; }
    mkdir -p "$(dirname "$target")"
    git -C "$repo_root" worktree add --detach "$target" "$base_sha" >/dev/null
    printf 'worktree=%s\nbase=%s\nrole=%s\n' "$target" "$base_sha" "$role"
    ;;
  remove)
    [ "$#" -eq 3 ] || usage
    round_dir="${2%/}"; role="$3"
    safe_name "$round_dir" || { echo "invalid round-dir" >&2; exit 1; }
    safe_name "$role" || { echo "invalid role" >&2; exit 1; }
    repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "not inside a git repository" >&2; exit 1; }
    target=$(realpath -m "$round_dir/worktrees/$role")
    known=$(git -C "$repo_root" worktree list --porcelain | awk '/^worktree /{print $2}')
    printf '%s\n' "$known" | grep -Fxq "$target" || { echo "not a registered worktree: $target" >&2; exit 1; }
    git -C "$repo_root" worktree remove "$target"
    printf 'removed=%s\n' "$target"
    ;;
  list)
    git worktree list
    ;;
  prune)
    git worktree prune
    echo "pruned"
    ;;
  *)
    usage
    ;;
esac
