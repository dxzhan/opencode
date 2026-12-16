"""bridge.py — harness 网关（adapter 的唯一后端）

adapter 只做协议转发，**所有判定与阶段语义都在这里**。这样换 harness 时
adapter 一行判定都不用改，也就不会出现"某个 harness 的插件把规则实现了一遍"。

## 契约（adapter 依赖，MUST 稳定）
    stdin : 一条事件 JSON
        {"hook":"before|after", "event":"tool.before|tool.after",
         "tool":"shell", "input":{"command":"..."}, "cwd":"...", "root":"...",
         "session":"...", "status":"completed|error",        # after 才用
         "before_verdict":"allow|deny", "before_rule":"...",  # after 才用（adapter 回传）
         "before_message":"..."}
    stdout: 一条动作 JSON
        {"action":"allow"}
        {"action":"deny",  "rule":"...", "message":"..."}   # adapter MUST 阻断
        {"action":"warn",  "message":"..."}                 # adapter MUST 只告警
    退出码：0=动作已给出；2=输入不可解析（adapter 应视为 warn，不得静默）

## after 为什么只 warn 不 deny
命令一旦执行完就无法回滚，after 抛错只会把正常结果污染成 error（误导模型）。
after 的价值是**证明 before 真的生效**：before 判 deny 却收到 completed ⇒ 记 MISS。

## 降级
规则加载失败 ⇒ allow + warn（可见）。`AI_RULES_STRICT=1` ⇒ deny（宁可停摆不许假绿）。
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import core  # noqa: E402 —— 同目录模块，路径先注入再导入


def degrade(reason):
    """引擎不可用时的动作。STRICT 时拒绝，否则放行但必须可见。"""
    if os.environ.get("AI_RULES_STRICT") == "1":
        return {"action": "deny", "rule": "ENGINE",
                "message": "规则引擎不可用（AI_RULES_STRICT=1）：%s" % reason}
    return {"action": "warn", "message": "规则引擎不可用，本次未判定：%s" % reason}


def after_action(ev, rules):
    """after 复核：只回答「before 是否真的拦住了」。"""
    completed = ev.get("status") == "completed"
    before = (ev.get("before_verdict") or "").lower()
    if before:
        finding = {"verdict": before, "rule": ev.get("before_rule"),
                   "message": ev.get("before_message")}
    else:
        # before 没留下记录（插件热重载 / hook 未触发）⇒ 补判一次
        finding = core.judge(ev, rules)
    if completed and finding["verdict"] == "deny":
        return {"action": "warn", "rule": "MISS",
                "message": ("事前拦截未生效，命令已执行：%s（%s）"
                            % ((ev.get("input") or {}).get("command") or "")[:200],
                            finding.get("message") or finding.get("rule") or "")}, finding
    return {"action": "allow"}, finding


def _merge_norm(ev, harness):
    """把各 harness 的事件归一化成统一事件（键：tool/input/cwd/root/session）。"""
    if harness == "claude-code":
        tool = str(ev.get("tool_name") or "").lower()
        tool = "shell" if tool in ("bash", "powershell") else tool
        inp = ev.get("tool_input")
        cwd = ev.get("cwd") or os.getcwd()
        return {"tool": tool, "input": inp if isinstance(inp, dict) else {},
                "cwd": cwd, "root": cwd, "session": ev.get("session_id")}
    return ev


def _emit(action, harness, exit_code=False):
    """按 harness 契约输出。统一格式（CI/人工）默认打印动作 JSON。"""
    if harness == "claude-code":
        # Claude Code：exit 0 + hookSpecificOutput 的 deny 才算阻断（官方 hooks 契约）
        if action["action"] == "deny":
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": "[ai-rules/%s] %s" % (
                    action.get("rule") or "rule", action.get("message") or "被规则拒绝"),
            }}, ensure_ascii=False))
        elif action["action"] == "warn":
            sys.stderr.write("[ai-rules] %s\n" % (action.get("message") or "警告"))
        return 0
    print(json.dumps(action, ensure_ascii=False))
    # --exit-code：给 CLI/CI adapter 用（exit 2 = 拒绝，与多数 hook 契约一致）
    return 2 if (exit_code and action["action"] == "deny") else 0


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__)
        return 0
    harness = ""
    if "--harness" in argv:
        i = argv.index("--harness")
        harness = argv[i + 1] if i + 1 < len(argv) else ""
    exit_code = "--exit-code" in argv

    raw = sys.stdin.read()
    try:
        raw_ev = json.loads(raw)
    except ValueError as e:
        sys.stderr.write("bridge: 事件不是合法 JSON：%s\n" % e)
        return 2

    ev = _merge_norm(raw_ev, harness)
    hook = str(raw_ev.get("hook") or raw_ev.get("hook_event_name") or "").lower()
    hook = {"pretooluse": "before", "posttooluse": "after"}.get(hook, hook)
    if hook not in ("before", "after"):
        hook = "after" if raw_ev.get("event") == "tool.after" else "before"
    ev["hook"] = hook
    ev.setdefault("event", "tool." + hook)

    try:
        rules = core.load_rules()
    except Exception as e:  # noqa: BLE001 —— 规则加载失败 = 引擎不可用，必须可见
        action = degrade(str(e))
        core.audit(ev, {"verdict": action["action"], "rule": action.get("rule"),
                        "message": action.get("message")})
        print(json.dumps(action, ensure_ascii=False))
        return 0

    if hook == "after":
        action, finding = after_action(ev, rules)
    else:
        finding = core.judge(ev, rules)
        action = ({"action": "deny", "rule": finding.get("rule"),
                   "message": finding.get("message")}
                  if finding["verdict"] == "deny" else {"action": "allow"})

    core.audit(ev, finding)
    return _emit(action, harness, exit_code)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
