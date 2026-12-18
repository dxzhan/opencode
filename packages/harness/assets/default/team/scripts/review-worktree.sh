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

# 支持嵌套相对路径（如 docs/reviews/evidence/round-1）：逐段校验，拒绝绝对路径、
# 反斜杠、空段、点段与 ..，避免旧的 safe_name 把合法嵌套 round-dir 全部误拒。
safe_rel_path() {
  local value="${1:-}"
  value="${value%/}"
  [ -n "$value" ] || return 1
  case "$value" in
    /*|*\\*|*//*|*/.) return 1 ;;
  esac
  local -a parts=()
  IFS='/' read -r -a parts <<< "$value"
  [ "${#parts[@]}" -gt 0 ] || return 1
  local part saw=0
  for part in "${parts[@]}"; do
    [ -n "$part" ] || return 1
    safe_name "$part" || return 1
    saw=1
  done
  [ "$saw" -eq 1 ]
}

resolve_repo_root() {
  realpath "$(git rev-parse --show-toplevel 2>/dev/null)"
}

resolve_round_dir() {
  local round_dir="$1" repo_root="$2" round_abs
  if [ "${round_dir#/}" = "$round_dir" ]; then
    round_abs=$(realpath -m "$repo_root/$round_dir")
  else
    round_abs=$(realpath -m "$round_dir")
  fi
  case "$round_abs/" in
    "$repo_root"/*) ;;
    *) echo "round-dir must stay inside repository: $round_dir" >&2; return 1 ;;
  esac
  printf '%s\n' "$round_abs"
}

cmd="${1:-}"
case "$cmd" in
  create)
    [ "$#" -ge 3 ] || usage
    round_dir="${2%/}"; role="$3"; base="${4:-HEAD}"
    safe_rel_path "$round_dir" || { echo "invalid round-dir" >&2; exit 1; }
    safe_name "$role" || { echo "invalid role" >&2; exit 1; }
    repo_root=$(resolve_repo_root) || { echo "not inside a git repository" >&2; exit 1; }
    base_sha=$(git -C "$repo_root" rev-parse "${base}^{commit}") || { echo "invalid base commit: $base" >&2; exit 1; }
    round_abs=$(resolve_round_dir "$round_dir" "$repo_root") || exit 1
    [ ! -L "$round_abs" ] || { echo "round-dir must not be a symlink: $round_abs" >&2; exit 1; }
    worktrees_dir="$round_abs/worktrees"
    [ ! -L "$worktrees_dir" ] || { echo "worktrees dir must not be a symlink: $worktrees_dir" >&2; exit 1; }
    mkdir -p "$worktrees_dir"
    worktrees_real=$(realpath "$worktrees_dir")
    case "$worktrees_real/" in
      "$repo_root"/*/worktrees/) ;;
      *) echo "worktrees dir escaped repository: $worktrees_real" >&2; exit 1 ;;
    esac
    target="$worktrees_real/$role"
    case "$target" in
      "$repo_root"/*/worktrees/*) ;;
      *) echo "worktree target escaped repository round-dir: $target" >&2; exit 1 ;;
    esac
    [ ! -e "$target" ] && [ ! -L "$target" ] || { echo "worktree already exists: $target" >&2; exit 1; }
    # 创建失败不留半成品：仅在已校验受管目标内清理未注册残留并 prune。
    if ! git -C "$repo_root" worktree add --detach "$target" "$base_sha" >/dev/null; then
      git -C "$repo_root" worktree remove --force "$target" >/dev/null 2>&1 || true
      if [ -e "$target" ] && [ ! -L "$target" ]; then
        case "$target" in
          "$repo_root"/*/worktrees/*) rm -r -- "$target" 2>/dev/null || true ;;
        esac
      fi
      git -C "$repo_root" worktree prune >/dev/null 2>&1 || true
      echo "failed to create worktree: $target" >&2
      exit 1
    fi
    printf 'worktree=%s\nbase=%s\nrole=%s\nmode=readonly-detached\n' "$target" "$base_sha" "$role"
    ;;
  remove)
    [ "$#" -eq 3 ] || usage
    round_dir="${2%/}"; role="$3"
    safe_rel_path "$round_dir" || { echo "invalid round-dir" >&2; exit 1; }
    safe_name "$role" || { echo "invalid role" >&2; exit 1; }
    repo_root=$(resolve_repo_root) || { echo "not inside a git repository" >&2; exit 1; }
    round_abs=$(resolve_round_dir "$round_dir" "$repo_root") || exit 1
    [ ! -L "$round_abs" ] || { echo "round-dir must not be a symlink: $round_abs" >&2; exit 1; }
    worktrees_dir="$round_abs/worktrees"
    [ ! -L "$worktrees_dir" ] || { echo "worktrees dir must not be a symlink: $worktrees_dir" >&2; exit 1; }
    [ -d "$worktrees_dir" ] || { echo "worktrees dir missing: $worktrees_dir" >&2; exit 1; }
    worktrees_real=$(realpath "$worktrees_dir")
    target="$worktrees_real/$role"
    case "$target" in
      "$repo_root"/*/worktrees/*) ;;
      *) echo "worktree target escaped repository round-dir: $target" >&2; exit 1 ;;
    esac
    found=0
    while IFS= read -r line; do
      case "$line" in
        "worktree "*)
          listed="${line#worktree }"
          if [ "$(realpath -m "$listed")" = "$(realpath -m "$target")" ]; then
            found=1
            break
          fi
          ;;
      esac
    done <<EOF
$(git -C "$repo_root" worktree list --porcelain)
EOF
    [ "$found" -eq 1 ] || { echo "not a registered worktree: $target" >&2; exit 1; }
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
