"""TOOL 规则：禁止用 shell 手术（`sed -i` / `perl -i` / 内联脚本写盘）改**本仓**文件。

## 为什么这条规则先做 MVP
它是本机唯一「真实违规次数多 + 可机械判定 + 能在动手前拦住」的组合：
项目事后审计门禁（`scripts/check-agent-discipline.sh`）统计到 131 次历史违规，
而事后审计只能在文件已被改坏之后报警。

## 口径必须与事后审计一致（否则两条判据会互相打脸）
收窄条件逐条对应项目门禁的 `surgical_file_edits`，四条都是实测逼出来的：
  1) 只按**命令字**判定 —— 在整串上正则会把 `grep -n 'sed -i' docs/x.md`（在描述）判成违规；
  2) 只认**真实存在**的文件参数 —— `sed -i 's/a/b/' f` 里 `s/a/b/` 也是非选项参数；
  3) 只认目标落在 **root 内** —— 实测命中大量发生在 `/tmp` 的临时脚本上，那不归本仓纪律管；
  4) 内联脚本另需命令里出现**本仓相对路径词根** —— 否则所有往 /tmp 写分析产物的脚本都会被拦。
"""

import os
import re
import shlex

NAME = "TOOL"

# 本仓相对路径词根：内联脚本的目标无法从命令字推断，只能靠这些词根判「是不是在改本仓」
REPO_HINTS = ("src/", "test/", "scripts/", "docs/", "openspec/", ".ai/", "cmake/", "dist/")
_WRITE_APIS = re.compile(
    r"(?:\.write_text\s*\(|\.write_bytes\s*\(|open\s*\([^)]*,\s*['\"][wax]|"
    r"writeFile|appendFile|json\.dump\s*\(|shutil\.(?:copy|move)|"
    r"os\.(?:remove|unlink|rename|replace))", re.I)
WRAPPERS = {"sudo", "env", "command", "builtin", "exec", "time", "nohup",
            "nice", "timeout", "stdbuf", "ionice"}


def _inside(path, root):
    """目标是否落在 root 内（realpath 比较，避免 `..` 与符号链接绕过）。"""
    try:
        return os.path.commonpath([os.path.realpath(path),
                                   os.path.realpath(root)]) == os.path.realpath(root)
    except (ValueError, OSError):
        return False


def _segments(cmd):
    """按 shell 控制符切段。任一段违规，整条命令就算违规。"""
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


def count(cmd, root):
    """返回「用 shell 手术改本仓文件」的形态计数（0 = 合规）。"""
    cwd = root
    n = 0
    for seg in _segments(cmd):
        i = 0
        # 跳过 `VAR=x` 前缀与 sudo/env/timeout 之类的包装器
        while i < len(seg) and ("=" in seg[i]) and (not seg[i].startswith("-")):
            i += 1
        while (i < len(seg)) and (os.path.basename(seg[i]) in WRAPPERS):
            i += 1
        if i >= len(seg):
            continue
        prog = os.path.basename(seg[i])
        args = seg[i + 1:]

        if prog == "cd":
            tgt = next((a for a in args if not a.startswith("-")), None)
            if tgt:
                cwd = tgt if os.path.isabs(tgt) else os.path.join(cwd, tgt)
            continue

        if (prog in ("sed", "perl")) and any(
                (a == "-i") or a.startswith("-i") or (a == "--in-place") for a in args):
            # 只认**真实存在**的文件参数（`s/a/b/` 不是文件）
            files = [a for a in args
                     if (not a.startswith("-"))
                     and os.path.exists(a if os.path.isabs(a) else os.path.join(cwd, a))]
            if any(_inside(a if os.path.isabs(a) else os.path.join(cwd, a), root) for a in files):
                n += 1
        elif prog.startswith("python") or (prog in ("node", "nodejs")):
            # 内联脚本：显式 -c、带 heredoc（`<<'PY'`），或**没有**非选项参数（从 stdin 读代码）
            inline = (any(a == "-c" for a in args) or ("<<" in seg)
                      or (not [a for a in args if not a.startswith("-")]))
            if inline and _WRITE_APIS.search(cmd) and _inside(cwd, root) \
                    and any(h in cmd for h in REPO_HINTS):
                n += 1
    return n


def check(ev):
    """事件入口。返回 finding(dict) 或 None（放行）。

    ⚠ 契约里的工具类别是 `shell`（不是某个 harness 的具体 id）。opencode V2 叫 `shell`，
    V1 叫 `bash`，adapter 负责把两者归一化成 `shell` 再送进来（2026-11-17 实测：
    按 `bash` 判定导致插件加载成功却**一次都没拦到**）。
    """
    if (ev.get("tool") or "").lower() != "shell":
        return None
    cmd = (ev.get("input") or {}).get("command") or ""
    if not cmd.strip():
        return None
    root = ev.get("root") or ev.get("cwd") or os.getcwd()
    n = count(cmd, root)
    if not n:
        return None
    return {
        "verdict": "deny",
        "rule": NAME,
        "message": ("%d 处用 shell 手术改本仓文件（sed -i / perl -i / 内联脚本写盘）"
                    "⇒ 已存在文件 MUST 用 edit/write 工具；要跑脚本请把脚本落到 /tmp 再执行" % n),
    }
