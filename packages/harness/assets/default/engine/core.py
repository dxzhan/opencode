"""core.py — 规则引擎的能力层（唯一实现）

## 分层（谁都不许越过自己那层）
    harness 事件 ─▶ adapter.<ts>      纯协议转发（只 spawn + 分发 action，零判定）
                ─▶ bridge.py          harness 网关（事件归一化 / 阶段语义 / 降级策略）
                ─▶ core.py            **能力**：加载规则、判定、审计落库
                ─▶ rules/*.py         单条规则（可机械判定、可反向测试）

为什么能力 MUST 在 python/shell 而不在 TS：
TS 写的能力会绑定某个 harness 的运行时（opencode 的 Bun/Effect），换 claude-code 或 CI
就作废；而 python/shell 在任意 harness 里都能跑。adapter 越薄，换 harness 的成本越低。
"""

import glob
import importlib.util
import os
import sqlite3
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
RULES_DIR = os.environ.get("AI_ENGINE_RULES", os.path.join(HERE, "rules"))
AUDIT = os.environ.get(
    "AI_RULE_AUDIT", os.path.expanduser("~/.ai/state/rule-audit.sqlite3"))


def load_rules():
    """加载 rules/*.py（每个文件一个规则，须导出 NAME 与 check(ev)）。文件名排序 = 判定顺序。"""
    mods = []
    for path in sorted(glob.glob(os.path.join(RULES_DIR, "*.py"))):
        if os.path.basename(path).startswith("_"):
            continue
        name = "ai_rule_" + os.path.splitext(os.path.basename(path))[0]
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        if not hasattr(mod, "check"):
            raise RuntimeError("规则缺 check(ev)：%s" % path)
        mods.append(mod)
    return mods


def judge(ev, rules=None):
    """第一条命中的规则即 deny（fail-fast）。规则顺序 = 文件名顺序，可预测。"""
    rules = load_rules() if rules is None else rules
    for mod in rules:
        finding = mod.check(ev)
        if finding:
            finding.setdefault("verdict", "deny")
            return finding
    return {"verdict": "allow"}


def audit(ev, finding):
    """留痕。任何异常都只打 stderr —— 审计不是判定的一部分。"""
    if not AUDIT:
        return
    try:
        os.makedirs(os.path.dirname(AUDIT), exist_ok=True)
        con = sqlite3.connect(AUDIT, timeout=2)
        con.execute(
            "CREATE TABLE IF NOT EXISTS verdicts ("
            " ts TEXT NOT NULL, session TEXT, tool TEXT, command TEXT,"
            " verdict TEXT NOT NULL, rule TEXT, message TEXT, stage TEXT)")
        # 旧库是 7 列（无 stage）：CREATE TABLE IF NOT EXISTS 不会迁移 ⇒ 显式补列，
        # 否则每次审计都失败（实测：table verdicts has 7 columns but 8 values were supplied）
        cols = [r[1] for r in con.execute("PRAGMA table_info(verdicts)")]
        if "stage" not in cols:
            con.execute("ALTER TABLE verdicts ADD COLUMN stage TEXT")
        con.execute("INSERT INTO verdicts VALUES (?,?,?,?,?,?,?,?)", (
            time.strftime("%Y-%m-%dT%H:%M:%S%z"), ev.get("session"),
            ev.get("tool"), ((ev.get("input") or {}).get("command") or "")[:4000],
            finding["verdict"], finding.get("rule"), finding.get("message"),
            ev.get("event")))
        con.commit()
        con.close()
    except Exception as e:  # noqa: BLE001 —— 审计失败必须可见但不得改变判定
        sys.stderr.write("rule-engine: 审计写入失败（判定不受影响）：%s\n" % e)
