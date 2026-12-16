"""DESTRUCTIVE 规则：把 `core-rules.md` §四「破坏性默认值取安全侧」落成事前拦截。

## 为什么是这条
§四 是全层铁律，但此前**没有任何机械载体**：`git reset --hard` / `git clean -fd`
丢掉的是**未提交的工作**，一旦执行无法回滚，而事后门禁只能看见"文件没了"。
把它做成 `tool.execute.before` 的事前拦截，是「机械性大于自律」最直接的落点。

## 判据收窄（避免把常规操作拦死）
只拦**不可逆地丢弃用户工作**的形态：
  · `git reset --hard`、`git checkout -- <path>`、`git restore <path>`（不带 --staged）、
    `git clean -f*` —— 它们抹掉工作区/未跟踪文件，且 git 不保留副本；
  · `rm -rf <仓库根>` 或 `rm -rf <.git>` —— 整仓/元数据损毁。
**不拦**：`rm -rf build/`、`npm ci` 之类的**可重建**操作；`git restore --staged`（只改索引）；
`git checkout -b`（建分支）。误拦会把门禁变成噪声并导致绕过（core-rules §九）。
"""

import os
import re
import shlex

NAME = "DESTRUCTIVE"

# 会不可逆丢弃工作区内容的 git 子命令形态（已用 shlex 切词后判定）
_DROP_WORKTREE = ("reset --hard", "clean -fd", "clean -f", "clean -fdx", "clean -xfd")


def _segments(cmd):
    """按 shell 控制符切段（与 TOOL 规则同一口径，避免 `a && b` 只判前半）。"""
    try:
        lex = shlex.shlex(cmd, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        lex.commenters = ""
        toks = list(lex)
    except ValueError:
        toks = cmd.split()
    segs, cur = [], []
    for t in toks:
        if t in (";", "|", "&", "&&", "||", "(", ")", "{", "}", "\n"):
            if cur:
                segs.append(cur)
                cur = []
        else:
            cur.append(t)
    if cur:
        segs.append(cur)
    return segs


def _git_drops_work(args):
    """git 参数是否属于「丢弃工作区/未跟踪文件」。返回原因或 None。"""
    # 去掉 -C <dir> / -c k=v 之类的全局选项，找到子命令
    i = 0
    while i < len(args) and args[i].startswith("-"):
        i += 2 if args[i] in ("-C", "-c", "--git-dir", "--work-tree") else 1
    if i >= len(args):
        return None
    sub, rest = args[i], args[i + 1:]
    if sub == "reset" and "--hard" in rest:
        return "git reset --hard 丢弃所有未提交改动"
    if sub == "clean":
        # `-n` / `--dry-run` 只预览不删（实测：模型会先跑 `git clean -fdn` 探路，
        # 拦它会变成噪声 —— 2026-11-17 e2e 实测到这条误拦）
        if any(a == "--dry-run" or (a.startswith("-") and "n" in a) for a in rest):
            return None
        if any(a.startswith("-") and "f" in a for a in rest):
            return "git clean -f 删除未跟踪文件且不进回收站"
    if sub == "checkout":
        # `-- <path>` 或单个 `.` 是覆盖工作区；`-b` 是建分支
        if "--" in rest:
            return "git checkout -- <path> 覆盖工作区改动"
        if "." in [a for a in rest if not a.startswith("-")]:
            return "git checkout . 覆盖工作区改动"
    if sub == "restore":
        if not any(a in ("--staged", "-S", "--staged=.") for a in rest):
            return "git restore 覆盖工作区改动（如只改索引请加 --staged）"
    return None


def _rm_targets_repo(args, root):
    """`rm -rf` 的目标是否等于仓库根或 .git（整仓损毁）。"""
    flags = [a for a in args if a.startswith("-")]
    paths = [a for a in args if not a.startswith("-")]
    if not any("r" in f for f in flags):
        return None
    rr, gg = os.path.realpath(root), os.path.realpath(os.path.join(root, ".git"))
    for p in paths:
        rp = os.path.realpath(p if os.path.isabs(p) else os.path.join(root, p))
        if rp in (rr, gg):
            return "rm -rf %s 会删除整仓或版本库元数据" % p
    return None


def check(ev):
    if (ev.get("tool") or "").lower() != "shell":
        return None
    cmd = (ev.get("input") or {}).get("command") or ""
    if not cmd.strip():
        return None
    root = ev.get("root") or ev.get("cwd") or os.getcwd()

    for seg in _segments(cmd):
        i = 0
        while i < len(seg) and ("=" in seg[i]) and (not seg[i].startswith("-")):
            i += 1
        while i < len(seg) and os.path.basename(seg[i]) in (
                "sudo", "env", "command", "builtin", "exec", "time", "nohup", "nice", "timeout"):
            i += 1
        if i >= len(seg):
            continue
        prog, args = os.path.basename(seg[i]), seg[i + 1:]

        why = None
        if prog == "git":
            why = _git_drops_work(args)
        elif prog == "rm":
            why = _rm_targets_repo(args, root)
        if why:
            return {
                "verdict": "deny",
                "rule": NAME,
                "message": ("%s ⇒ core-rules §四「破坏性默认取安全侧」：先 commit/备份，"
                            "或改用可逆方式（git restore --staged / rm -f 单个文件）" % why),
            }
    return None
