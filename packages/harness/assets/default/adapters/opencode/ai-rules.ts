/**
 * opencode adapter（**纯协议转发**，零业务逻辑）
 *
 * ## 分工（adapter 越薄，换 harness 越便宜）
 *   adapter.ts  归一化工具类别 + spawn 网关 + 按 action 分发（本文件）
 *   bridge.py   harness 网关：阶段语义（before/after）、降级策略、动作映射
 *   core.py     能力：加载规则、判定、审计落库
 *   rules/*.py  单条规则（可机械判定、可反向测试）
 *
 * 这里 MUST NOT 出现判定逻辑：一旦写进 TS，就绑定 opencode 的运行时，
 * claude-code / codex / CI 里全部作废（`~/.ai/harness/topics/harness-enforcement.md` §一）。
 *
 * ## 挂在 `tool.execute.before` 的原因
 * v2.3.0 的 `tool.execute.before` 有 `input`（shell 的 `{command}`），确定可读；
 * 拒绝通道只有 throw（回调签名 `Promise<void>`）。
 * `permission.hook("evaluate")` 的 deny 更原生，但其 `resources` 对 shell 命令的语义
 * **尚未验证** —— 验证通过后迁移（届时本文件仍然只是翻译层）。
 *
 * ## 降级在网关里，不在这里
 * 网关崩了（缺 python / 脚本被删）⇒ 本文件返回 `warn` 并告警；
 * 要不要因此拒绝由 `AI_RULES_STRICT=1` 在 bridge 侧决定 —— 单一策略点。
 */

import type { Plugin } from "@opencode/plugin"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"

export type Action = { action: "allow" | "deny" | "warn"; rule?: string; message?: string }

const BRIDGE = process.env.AI_RULE_BRIDGE ?? join(homedir(), ".ai/engine/bridge.py")
const SHELL_TOOLS = new Set(["shell", "bash"]) // V2 叫 shell，V1 叫 bash

let warned = false

/** 调网关。网关决定 allow/deny/warn；这里只保证「网关崩了」可见。 */
export function call(ev: Record<string, unknown>): Action {
  const r = spawnSync("python3", [BRIDGE], {
    input: JSON.stringify(ev),
    encoding: "utf8",
    timeout: 5000,
  })
  if (r.status !== 0 || !r.stdout) {
    if (!warned) {
      warned = true
      console.error(`[ai-rules] 网关不可用：${String(r.stderr || r.error || "无输出").trim()}`)
    }
    return { action: "warn", message: "规则网关不可用，本次未判定" }
  }
  try {
    return JSON.parse(r.stdout) as Action
  } catch {
    if (!warned) {
      warned = true
      console.error("[ai-rules] 网关输出不是合法 JSON，本次未判定")
    }
    return { action: "warn", message: "规则网关输出非法，本次未判定" }
  }
}

const isShell = (ev: any) => SHELL_TOOLS.has(String(ev?.tool ?? "").toLowerCase())

export async function setup(context: any): Promise<void> {
  const dir = String(context?.location?.directory ?? process.cwd())
  // before 的动作按 call id 回传给 after —— 纯数据搬运，判断在 bridge。
  // 上限保护：after 未必总被调用（before 抛错时实测不触发），不能无限增长。
  const seen = new Map<string, Action>()

  // ── 为什么用 `tool.execute.before` 的 throw，而不是 `permission.evaluate` 的 deny ──
  // 2026-11-17 实测（两次，结论相反，故以**真实项目配置**下的结果为准）：
  //   · 裸实验（本机 opencode.json 无匹配规则）里 `resources=[cmd]`、设 `effect="deny"`
  //     **确实阻断**；
  //   · 但本机 `opencode.json` 有 `permission.bash."*": "allow"` ⇒ 我们设的 deny 被它
  //     覆盖，命令**照常执行**（用 `&& touch marker` 做可证伪验证：marker 真的出现了）。
  // 结论：`permission.evaluate` 不是最终裁决点，**不能**在有显式 allow 规则的配置下
  // 依赖它做硬拦截。`tool.execute.before` 的 throw 是确定通道。
  await context.tool.hook("execute.before", async (ev: any) => {
    if (!isShell(ev)) return
    const a = call({
      hook: "before", tool: "shell", input: ev?.input ?? {},
      cwd: dir, root: dir, session: ev?.sessionID,
    })
    if (seen.size > 200) seen.clear()
    seen.set(String(ev?.id ?? ""), a)
    if (a.action === "deny") {
      throw new Error(`[ai-rules/${a.rule ?? "rule"}] ${a.message ?? "被规则拒绝"}`)
    }
    if (a.action === "warn") console.error(`[ai-rules] ${a.message ?? "警告"}`)
  })

  await context.tool.hook("execute.after", async (ev: any) => {
    if (!isShell(ev)) return
    const key = String(ev?.id ?? "")
    const prev = seen.get(key)
    seen.delete(key)
    const a = call({
      hook: "after", tool: "shell", input: ev?.input ?? {},
      cwd: dir, root: dir, session: ev?.sessionID, status: ev?.status,
      before_verdict: prev ? (prev.action === "deny" ? "deny" : "allow") : undefined,
      before_rule: prev?.rule,
      before_message: prev?.message,
    })
    if (a.action === "warn") console.error(`[ai-rules] ${a.message ?? "警告"}`)
  })
}

const plugin: Plugin = { id: "ai-rules", setup }
export default plugin
