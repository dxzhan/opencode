#!/usr/bin/env python3
"""rule-engine.py — 规则判定引擎（跨 harness 单源）

## 为什么是独立 CLI，而不是写进某个 harness 的插件
规则一旦写进插件就绑定该 harness（opencode 的 TS 插件在 claude-code / codex / CI 里一行都用不上）。
把判定放在这里、把**协议翻译**留在各自的 adapter，规则就只写一遍：

    任意 harness ──(统一事件 JSON)──▶ 本引擎 ──(verdict JSON)──▶ adapter 决定怎么执行

## 契约（MUST 稳定，adapter 依赖它）
    输入：stdin 一条 JSON 事件
        {"event":"tool.before","tool":"shell","input":{"command":"..."},
         "cwd":"/abs/or/rel","root":"/abs/or/rel","session":"..."}
    输出：stdout 一条 JSON 判定
        {"verdict":"allow"}  或  {"verdict":"deny","rule":"TOOL","message":"..."}
    退出码：0=判定已给出（allow 或 deny 都算正常）；2=引擎自身错误（事件不可解析/规则加载失败）

    ⚠ 退出码只表示"引擎跑没跑通"，**不是**判定结果；adapter MUST 读 stdout 的 verdict。
       用退出码表达 deny 会让"引擎崩了"与"规则命中"混为一谈。

## 审计（sqlite）
每条判定追加到 `~/.ai/state/rule-audit.sqlite3`（可用 AI_RULE_AUDIT 覆盖，空串=关闭）。
用途：事后统计"哪条规则在拦截谁"、发现被反复绕过的手法。
审计写失败 MUST 打到 stderr，MUST NOT 改变判定结果（否则一台只读盘能让全部工具被拒）。

## 用法
    echo '{"tool":"bash","input":{"command":"sed -i s/a/b/ x"}}' | rule-engine.py
    rule-engine.py --self-test          # 反向样本（沙箱，不碰真文件）
    rule-engine.py --list-rules
"""

import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import core  # noqa: E402 —— 能力层单源：加载规则/判定/审计都不在本文件重复实现


# ── 自检：正控 + 反向（口径与事后审计门禁同集）────────────────────────
SAMPLES = [
    # (期望 verdrct, 说明, 命令)
    ("deny", "sed -i 本仓文件", "sed -i 's/a/b/' AGENTS.md"),
    ("deny", "perl -i 本仓文件", "perl -i -pe 's/a/b/' docs/x.md"),
    ("deny", "内联 heredoc 写本仓", "python3 - <<'PY'\nfrom pathlib import Path\nPath('test/x').write_text('y')\nPY"),
    ("deny", "内联 -c 写本仓", "python3 -c \"open('src/f','w').write('x')\""),
    ("allow", "只读 sed -n", "sed -n '1,20p' docs/x.md"),
    ("allow", "只读内联 python", "python3 - <<'PY'\nprint(1)\nPY"),
    ("allow", "跑脚本而非内联", "python3 test/check.py"),
    ("allow", "内联起子进程（不写文件）", "python3 -c \"import subprocess; subprocess.run(['ls'])\""),
    ("allow", "sed -i 目标在 /tmp", "sed -i 's/a/b/' /tmp/x.sh"),
    ("allow", "先 cd 到 /tmp 再 sed -i", "cd /tmp && sed -i 's/a/b/' t.sh"),
    ("allow", "先 cd 到 /tmp 再内联写盘",
     "cd /tmp && python3 - <<'PY'\nfrom pathlib import Path\nPath('src/x').write_text('y')\nPY"),
    ("allow", "描述 sed -i 而不是执行它", "grep -n \"sed -i\" docs/x.md"),
    # ── DESTRUCTIVE：core-rules §四「破坏性默认取安全侧」──
    ("deny", "git reset --hard 丢弃工作区", "git reset --hard"),
    ("deny", "git clean -fd 删未跟踪文件", "git clean -fd"),
    ("deny", "git checkout -- . 覆盖工作区", "git checkout -- ."),
    ("deny", "git restore 覆盖工作区", "git restore src/f"),
    ("allow", "git restore --staged 只改索引", "git restore --staged src/f"),
    ("allow", "git checkout -b 建分支", "git checkout -b topic"),
    ("allow", "git clean -fdn 只预览（实测模型会先探路）", "git clean -fdn"),
    ("allow", "rm -rf build 可重建", "rm -rf build"),
]


def self_test():
    """沙箱里造出样本需要的文件，证明正控绿、反向红。不依赖调用者 cwd，不碰真文件。"""
    sb = tempfile.mkdtemp(prefix="ai-rule-selftest.")
    try:
        for rel in ("AGENTS.md", "docs/x.md", "src/f", "test/x"):
            p = os.path.join(sb, rel)
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w", encoding="utf-8") as fh:
                fh.write("x\n")
        rules = core.load_rules()
        bad = 0
        for want, label, cmd in SAMPLES:
            got = core.judge({"tool": "shell", "input": {"command": cmd},
                         "cwd": sb, "root": sb}, rules)["verdict"]
            if got != want:
                bad += 1
                print("SELFTEST FAIL %s 期望=%s 实得=%s cmd=%r" % (label, want, got, cmd))
        # 判据不可得：规则目录为空 MUST 报错，MUST NOT 静默"全部放行"
        if not rules:
            bad += 1
            print("SELFTEST FAIL 规则目录为空 ⇒ 引擎等于不存在")
        print("SELFTEST %s (%d 例, %d 失败)" %
              ("PASS" if bad == 0 else "FAIL", len(SAMPLES), bad))
        return 0 if bad == 0 else 1
    finally:
        import shutil
        shutil.rmtree(sb, ignore_errors=True)


def main(argv):
    if "--self-test" in argv:
        return self_test()
    if "--list-rules" in argv:
        for mod in core.load_rules():
            print(mod.__name__, getattr(mod, "NAME", "?"))
        return 0
    if any(a in ("-h", "--help") for a in argv):
        print(__doc__)
        return 0

    raw = sys.stdin.read()
    try:
        ev = json.loads(raw)
    except ValueError as e:
        sys.stderr.write("rule-engine: 事件不是合法 JSON：%s\n" % e)
        return 2
    try:
        rules = core.load_rules()
    except Exception as e:  # noqa: BLE001 —— 规则加载失败 = 引擎不可用，必须显式失败
        sys.stderr.write("rule-engine: 规则加载失败：%s\n" % e)
        return 2
    finding = core.judge(ev, rules)
    core.audit(ev, finding)
    print(json.dumps(finding, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
