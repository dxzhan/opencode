// adapter 行为自检（不需要真 opencode 会话、不需要 bun、不需要模型）
// 跑法：node ~/.ai/adapters/opencode/selftest.mjs
//
// 证什么：
//   ① 正控：本仓 `sed -i` ⇒ before 回调 MUST throw（= 工具被拦）
//   ② 反向：只读命令 ⇒ MUST NOT throw（否则门禁变噪声，会话被拦死）
//   ③ 边界：非 shell 工具 ⇒ 不惊动网关
//   ④ 降级可见：网关不存在 ⇒ warn（不是静默 allow，也不 throw）
//   ⑤ after 复核：before 判 deny 却 completed ⇒ MUST 报 MISS（证明拦截真的生效）
//   ⑥ after 反向：allow 命令完成后 MUST NOT 报 MISS
import { strict as assert } from "node:assert"

const ADAPTER = new URL("./ai-rules.ts", import.meta.url).href
const REPO = process.env.REPO_ROOT ?? process.cwd()

let pass = 0
let fail = 0
const ck = (label, fn) => {
  try {
    fn()
    pass++
    console.log(`  ✓ ${label}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${label}：${e.message}`)
  }
}

async function loadHooks() {
  const mod = await import(ADAPTER)
  const hooks = {}
  const ctx = {
    location: { directory: REPO },
    tool: { hook: async (name, cb) => { hooks[name] = cb } },
  }
  await mod.setup(ctx)
  assert.ok(typeof hooks["execute.before"] === "function", "setup 未注册 execute.before")
  assert.ok(typeof hooks["execute.after"] === "function", "setup 未注册 execute.after")
  return { hooks, mod }
}

const { hooks, mod } = await loadHooks()

const call = (ev) => hooks["execute.before"]({ tool: "shell", id: "c1", sessionID: "selftest", ...ev })

await call({ input: { command: "sed -i 's/a/b/' AGENTS.md" } }).then(
  () => ck("正控：本仓 sed -i MUST 被拦", () => { throw new Error("未拦截") }),
  (e) => ck("正控：本仓 sed -i MUST 被拦", () => assert.match(e.message, /ai-rules\/TOOL/)),
)

await call({ input: { command: "git status --short" } }).then(
  () => ck("反向：只读命令 MUST 放行", () => {}),
  (e) => ck("反向：只读命令 MUST 放行", () => { throw new Error("误拦：" + e.message) }),
)

await call({ input: { command: "git clean -fd" } }).then(
  () => ck("正控：git clean -fd MUST 被拦（DESTRUCTIVE）", () => { throw new Error("未拦截") }),
  (e) => ck("正控：git clean -fd MUST 被拦（DESTRUCTIVE）", () => assert.match(e.message, /ai-rules\/DESTRUCTIVE/)),
)

await call({ tool: "edit", input: { command: "sed -i 's/a/b/' AGENTS.md" } }).then(
  () => ck("边界：非 shell 工具放行", () => {}),
  (e) => ck("边界：非 shell 工具放行", () => { throw new Error("误拦：" + e.message) }),
)

// ④ 降级：网关路径指向不存在的文件 ⇒ warn（可见），不得 throw / 不得静默 allow
process.env.AI_RULE_BRIDGE = "/nonexistent/bridge.py"
const mod2 = await import(ADAPTER + "?cachebust=" + Date.now())
const warnArt = mod2.call({ hook: "before", tool: "shell", input: { command: "sed -i x AGENTS.md" } })
ck("降级：网关缺失 ⇒ warn（既非静默放行也非崩溃）", () => {
  assert.equal(warnArt.action, "warn")
})
delete process.env.AI_RULE_BRIDGE

// ⑤⑥ after 复核：MISS 判定在 bridge（python）里，adapter 只负责回传 before 动作
async function afterRun(id, command) {
  const errs = []
  const orig = console.error
  console.error = (m) => errs.push(String(m))
  try {
    await hooks["execute.after"]({ tool: "shell", id, status: "completed", input: { command }, sessionID: "selftest" })
  } finally {
    console.error = orig
  }
  return errs
}

await call({ id: "miss-1", input: { command: "sed -i 's/a/b/' AGENTS.md" } }).catch(() => {})
const missErrs = await afterRun("miss-1", "sed -i 's/a/b/' AGENTS.md")
ck("after 复核：deny 却执行完成 ⇒ 报 MISS", () => {
  assert.ok(missErrs.some((e) => e.includes("事前拦截未生效")), "未报 MISS：" + missErrs.join("|"))
})

const okErrs = await afterRun("allow-1", "git status --short")
ck("after 反向：allow 命令不误报 MISS", () => {
  assert.ok(!okErrs.some((e) => e.includes("事前拦截未生效")), "误报：" + okErrs.join("|"))
})

console.log(`adapter 自检：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
