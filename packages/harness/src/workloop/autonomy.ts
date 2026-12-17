import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema, type Semaphore } from "effect"
import { memoryLayout } from "../memory.js"
import { CodedError } from "./errors.js"
import type { Task } from "./model.js"
import type { AddTaskInput, WorkloopStore } from "./store.js"

const AUTONOMY_SCHEMA_VERSION = 1
const AUTONOMY_KEYS = new Set([
  "schema_version",
  "status",
  "task_code_prefix",
  "self_improve",
  "focus_cycle",
  "focus_cooldown_ms",
  "daily_task_limit",
  "check_command",
  "check_timeout_ms",
  "check_interval_ms",
  "no_candidate_limit",
  "worker_agent",
  "worker_model",
  "human_stop",
])
const AUTONOMY_REQUIRED = [
  "schema_version",
  "status",
  "task_code_prefix",
  "self_improve",
  "focus_cycle",
  "focus_cooldown_ms",
  "daily_task_limit",
  "check_command",
  "check_timeout_ms",
  "check_interval_ms",
  "no_candidate_limit",
  "human_stop",
]
const DEFAULT_HUMAN_STOP = ["destructive", "push", "contract", "money", "compliance"]
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_CHECK_OUTPUT = 256 * 1024
const AUTO_ORIGIN_PREFIX = "workloop:"

export type AutonomyStatus = "draft" | "active" | "paused"

export interface AutonomyConfig {
  readonly schemaVersion: number
  readonly status: AutonomyStatus
  readonly taskCodePrefix: string
  readonly selfImprove: boolean
  readonly focusCycle: readonly string[]
  readonly focusCooldownMs: number
  readonly dailyTaskLimit: number
  readonly checkCommand: string
  readonly checkTimeoutMs: number
  readonly checkIntervalMs: number
  readonly noCandidateLimit: number
  readonly workerAgent?: string
  readonly workerModel?: string
  readonly humanStop: readonly string[]
}

function unquote(text: string, line: number): string {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) {
    throw new CodedError("E_AUTONOMY_CONFIG", `L${line}: 字符串必须用双引号`, 2)
  }
  return text
    .slice(1, -1)
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
}

function parseStringArray(text: string, line: number): string[] {
  const trimmed = text.trim()
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new CodedError("E_AUTONOMY_CONFIG", `L${line}: 需要字符串数组`, 2)
  }
  const body = trimmed.slice(1, -1).trim()
  if (body === "") return []
  const out: string[] = []
  let current = ""
  let quoted = false
  let escaped = false
  for (const ch of body) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === "\\" && quoted) {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (ch === "," && !quoted) {
      const item = current.trim()
      if (item !== "") out.push(unquote(item, line))
      current = ""
      continue
    }
    current += ch
  }
  if (quoted) throw new CodedError("E_AUTONOMY_CONFIG", `L${line}: 字符串未闭合`, 2)
  const tail = current.trim()
  if (tail !== "") out.push(unquote(tail, line))
  return out
}

function parseScalar(text: string, line: number): number | string | string[] | boolean {
  const trimmed = text.trim()
  if (trimmed.startsWith("[")) return parseStringArray(trimmed, line)
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
  return unquote(trimmed, line)
}

/**
 * Parse the native autonomy anchor (`loop-project.toml`) with strict keys and no
 * silent defaults. The anchor is project parameter data only; runtime state stays
 * in OpenCode KV storage.
 */
export function parseAutonomyConfig(src: string): AutonomyConfig {
  const values = new Map<string, number | string | string[] | boolean>()
  src.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim()
    const lineNo = index + 1
    if (line === "" || line.startsWith("#")) return
    if (line.startsWith("[")) {
      throw new CodedError("E_AUTONOMY_CONFIG", `L${lineNo}: 不支持分段配置`, 2)
    }
    const eq = line.indexOf("=")
    if (eq < 0) throw new CodedError("E_AUTONOMY_CONFIG", `L${lineNo}: 缺 =`, 2)
    const key = line.slice(0, eq).trim()
    if (!AUTONOMY_KEYS.has(key)) {
      throw new CodedError("E_AUTONOMY_CONFIG", `L${lineNo}: 未知键 ${key}`, 2)
    }
    if (values.has(key)) {
      throw new CodedError("E_AUTONOMY_CONFIG", `L${lineNo}: 重复键 ${key}`, 2)
    }
    values.set(key, parseScalar(line.slice(eq + 1), lineNo))
  })

  const missing = AUTONOMY_REQUIRED.filter((key) => !values.has(key))
  if (missing.length > 0) {
    throw new CodedError("E_AUTONOMY_CONFIG", `缺必填项：${missing.join(", ")}`, 2)
  }

  const numberValue = (key: string, min = 0): number => {
    const value = values.get(key)
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
      throw new CodedError("E_AUTONOMY_CONFIG", `${key} 必须是 >= ${min} 的数字`, 2)
    }
    return value
  }
  const stringValue = (key: string): string => {
    const value = values.get(key)
    if (typeof value !== "string" || value.trim() === "") {
      throw new CodedError("E_AUTONOMY_CONFIG", `${key} 必须是非空字符串`, 2)
    }
    return value
  }
  const booleanValue = (key: string): boolean => {
    const value = values.get(key)
    if (typeof value !== "boolean") {
      throw new CodedError("E_AUTONOMY_CONFIG", `${key} 必须是 true/false`, 2)
    }
    return value
  }
  const arrayValue = (key: string): string[] => {
    const value = values.get(key)
    if (!Array.isArray(value)) {
      throw new CodedError("E_AUTONOMY_CONFIG", `${key} 必须是字符串数组`, 2)
    }
    return value
  }

  const schemaVersion = numberValue("schema_version", 1)
  if (schemaVersion !== AUTONOMY_SCHEMA_VERSION) {
    throw new CodedError(
      "E_AUTONOMY_CONFIG",
      `schema_version=${schemaVersion} 代码支持 ${AUTONOMY_SCHEMA_VERSION}`,
      2,
    )
  }
  const status = stringValue("status")
  if (status !== "draft" && status !== "active" && status !== "paused") {
    throw new CodedError("E_AUTONOMY_CONFIG", `status 只能是 draft/active/paused，当前 ${status}`, 2)
  }
  const taskCodePrefix = stringValue("task_code_prefix").trim()
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(taskCodePrefix)) {
    throw new CodedError("E_AUTONOMY_CONFIG", `task_code_prefix 非法：${taskCodePrefix}`, 2)
  }
  const selfImprove = booleanValue("self_improve")
  const focusCycle = arrayValue("focus_cycle").map((item) => item.trim())
  if (selfImprove && focusCycle.length === 0) {
    throw new CodedError("E_AUTONOMY_CONFIG", "self_improve=true 时 focus_cycle 不能为空", 2)
  }
  if (focusCycle.some((item) => !/^[a-z0-9][a-z0-9-]*$/i.test(item))) {
    throw new CodedError("E_AUTONOMY_CONFIG", "focus_cycle 条目只能包含字母数字和连字符", 2)
  }
  const humanStop = arrayValue("human_stop").map((item) => item.trim())
  const missingStops = DEFAULT_HUMAN_STOP.filter((item) => !humanStop.includes(item))
  if (missingStops.length > 0) {
    throw new CodedError("E_AUTONOMY_CONFIG", `human_stop 不得删除默认项：${missingStops.join(", ")}`, 2)
  }
  const checkCommand = stringValue("check_command").trim()
  const workerAgent = values.get("worker_agent")
  const workerModel = values.get("worker_model")
  if (workerAgent !== undefined && (typeof workerAgent !== "string" || workerAgent.trim() === "")) {
    throw new CodedError("E_AUTONOMY_CONFIG", "worker_agent 必须是非空字符串", 2)
  }
  if (workerModel !== undefined && (typeof workerModel !== "string" || workerModel.trim() === "")) {
    throw new CodedError("E_AUTONOMY_CONFIG", "worker_model 必须是非空字符串", 2)
  }

  return {
    schemaVersion,
    status,
    taskCodePrefix,
    selfImprove,
    focusCycle,
    focusCooldownMs: numberValue("focus_cooldown_ms"),
    dailyTaskLimit: numberValue("daily_task_limit", 1),
    checkCommand,
    checkTimeoutMs: numberValue("check_timeout_ms", 1),
    checkIntervalMs: numberValue("check_interval_ms"),
    noCandidateLimit: numberValue("no_candidate_limit", 1),
    ...(workerAgent === undefined ? {} : { workerAgent: (workerAgent as string).trim() }),
    ...(workerModel === undefined ? {} : { workerModel: (workerModel as string).trim() }),
    humanStop,
  }
}

/**
 * Autonomy anchor resolution: global project memory first, then legacy project
 * `.ai` as a read-only overlay. New configuration is only ever written globally.
 */
export function autonomyConfigPath(projectRoot: string, dataDirectory?: string): string {
  if (dataDirectory) {
    const global = join(memoryLayout(dataDirectory, projectRoot).projectHarness, "loop-project.toml")
    if (existsSync(global)) return global
  }
  return join(resolve(projectRoot), ".ai", "loop-project.toml")
}

export function loadAutonomyConfig(projectRoot: string, dataDirectory?: string): AutonomyConfig | undefined {
  const path = autonomyConfigPath(projectRoot, dataDirectory)
  if (!existsSync(path)) return undefined
  return parseAutonomyConfig(readFileSync(path, "utf8"))
}

const AutonomyStateSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  noCandidateTicks: Schema.Finite,
  configFingerprint: Schema.optionalKey(Schema.String),
  lastCheckAt: Schema.optionalKey(Schema.Finite),
  lastCheckExit: Schema.optionalKey(Schema.Finite),
  lastCheckFailures: Schema.optionalKey(Schema.Array(Schema.String)),
  lastAutoAt: Schema.optionalKey(Schema.Finite),
  lastAutoCode: Schema.optionalKey(Schema.String),
  lastFocus: Schema.optionalKey(Schema.String),
  suspendedAt: Schema.optionalKey(Schema.Finite),
  suspendedReason: Schema.optionalKey(Schema.String),
})
export interface AutonomyState extends Schema.Schema.Type<typeof AutonomyStateSchema> {}

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(AutonomyStateSchema))

export const initialAutonomyState = (): AutonomyState => ({ schemaVersion: 1, noCandidateTicks: 0 })

export function autonomyStateKey(directory: string): string {
  return `harness/workloop/${encodeURIComponent(directory)}/autonomy/state`
}

export function readAutonomyState(
  storage: StorageDomain,
  directory: string,
): Effect.Effect<AutonomyState> {
  return storage.get(autonomyStateKey(directory)).pipe(
    Effect.map((value) => {
      if (typeof value !== "string") return initialAutonomyState()
      const decoded = decodeState(value)
      return decoded._tag === "Some" ? decoded.value : initialAutonomyState()
    }),
  )
}

export function writeAutonomyState(
  storage: StorageDomain,
  directory: string,
  state: AutonomyState,
): Effect.Effect<void> {
  return storage.set(autonomyStateKey(directory), JSON.stringify(state))
}

export interface CheckResult {
  readonly exitCode: number
  readonly output: string
  readonly timedOut: boolean
}

export type CheckRunner = (command: string, timeoutMs: number, cwd: string) => Promise<CheckResult>

/** Native check runner replacing the legacy Python loop-tick check probe. */
export const runShellCheck: CheckRunner = (command, timeoutMs, cwd) =>
  new Promise((resolveCheck) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    })
    let output = ""
    let timedOut = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let forced: ReturnType<typeof setTimeout> | undefined
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined) {
          process.kill(-child.pid, signal)
          return
        }
      } catch {
        // Fall back to the direct child when the process group is already gone.
      }
      child.kill(signal)
    }
    const append = (chunk: Buffer) => {
      if (output.length >= MAX_CHECK_OUTPUT) return
      output += chunk.toString("utf8").slice(0, MAX_CHECK_OUTPUT - output.length)
    }
    const finish = (exitCode: number) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (forced !== undefined) clearTimeout(forced)
      resolveCheck({ exitCode: timedOut ? 124 : exitCode, output, timedOut })
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    child.on("error", (error) => {
      append(Buffer.from(`check runner error: ${error.message}`, "utf8"))
      finish(127)
    })
    child.on("close", (code) => finish(code ?? 127))
    timer = setTimeout(() => {
      timedOut = true
      killGroup("SIGTERM")
      const killTimer = setTimeout(() => killGroup("SIGKILL"), 1_000)
      killTimer.unref?.()
      forced = setTimeout(() => finish(124), 2_500)
      forced.unref?.()
    }, Math.max(1, timeoutMs))
  })

export interface CheckFailure {
  readonly name: string
  readonly detail: string
}

const CHECK_LINE = /^\s*[✗❌]\s+([A-Za-z0-9_.:/-]+)|^([A-Za-z0-9_.-]+):\s*FAIL\b/

export function parseCheckFailures(output: string): CheckFailure[] {
  const failures: CheckFailure[] = []
  const seen = new Set<string>()
  for (const raw of output.split(/\r?\n/)) {
    const match = CHECK_LINE.exec(raw)
    if (!match) continue
    const name = (match[1] ?? match[2] ?? "").replace(/:$/, "")
    if (!name || seen.has(name)) continue
    seen.add(name)
    failures.push({ name, detail: raw.trim().slice(0, 200) })
    if (failures.length >= 5) break
  }
  if (failures.length === 0) {
    const tail = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-3)
      .join(" | ")
      .slice(0, 300)
    failures.push({ name: "check", detail: tail || "check command exited non-zero" })
  }
  return failures
}

const sanitizeTag = (value: string) =>
  value.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toUpperCase().slice(0, 40) || "CHECK"

interface FocusGuidance {
  readonly label: string
  readonly objective: string
  readonly steps: readonly string[]
}

const FOCUS_GUIDANCE: Record<string, FocusGuidance> = {
  correctness: {
    label: "正确性加固",
    objective: "审查原生 workloop 的状态机、DAG、持久化、并发与恢复路径，修复真实缺陷。",
    steps: [
      "覆盖任务状态转换、DAG 环/依赖校验、租约/重试/退避、并发锁与事件结算边界。",
      "为发现的问题补回归测试，并加入反向样本证明违规输入会被拒绝。",
    ],
  },
  performance: {
    label: "性能优化",
    objective: "定位原生 workloop 的热点与无效开销，完成有证据支撑的性能优化。",
    steps: [
      "检查重复全量扫描、O(n^2) 路径、同步阻塞事件循环、子进程与日志 IO、无界缓存/内存增长。",
      "优化必须保持语义不变，补测试证明正确性；可加入基准/计数断言证明开销下降，不要无依据微调。",
    ],
  },
  security: {
    label: "安全性加固",
    objective: "对原生 workloop 做安全审计并修复真实风险，强化边界与拒绝对抗样本。",
    steps: [
      "检查路径逃逸/符号链接、shell 命令注入、审批闸门绕过、凭据或敏感信息写入日志/通知/KV、输入放大与正则/超时 DoS。",
      "至少补一条对抗性测试证明攻击输入被拒绝，修复不得弱化既有校验。",
    ],
  },
  reliability: {
    label: "可靠性改进",
    objective: "审查失败、重启、超时、部分写入与通知链路，提升原生 workloop 的可恢复性。",
    steps: [
      "覆盖 worker 崩溃/重启恢复、租约过期、失败退避、状态持久化与事件投递失败时的行为。",
      "用测试覆盖恢复路径，确保错误如实暴露而不是伪装成功。",
    ],
  },
  integration: {
    label: "集成完善",
    objective: "完善原生 workloop 与 OpenCode API/TUI/插件生命周期/记忆与文档的集成。",
    steps: [
      "检查 RPC、TUI 投影、插件启动/注销、工具权限与 README 描述是否与实现一致。",
      "补充集成测试与文档，保持官方仓库改动最小。",
    ],
  },
}

const focusGuidance = (focus: string): FocusGuidance =>
  FOCUS_GUIDANCE[focus] ?? {
    label: focus,
    objective: `围绕 ${focus} 审查并改进原生 workloop 的实现与验收证据。`,
    steps: [
      "先核对当前实现、测试与配置，明确一个可验证的改进点。",
      "完成真实改动并补充测试，禁止只写分析或放宽门禁。",
    ],
  }

function autoTaskBrief(input: {
  readonly directory: string
  readonly code: string
  readonly kind: "self" | "check"
  readonly focus?: string
  readonly iteration?: number
  readonly humanStop: readonly string[]
  readonly checkDetail?: string
  readonly checkCommand?: string
  readonly checkExitCode?: number
}): string {
  const scopeRules = [
    "只修改 packages/harness（以及必要的最小官方接入），不要新增官方数据库 schema/migration，不要把运行态状态写进项目目录。",
    "不要通过跳过/删除/放宽测试或绕过流水线来获得完成；所有阶段必须有 pass 证据。",
  ]
  const stopRule = `遵守人机闸门（human_stop: ${input.humanStop.join("/")}）：遇到破坏性操作、推送、契约/资金/合规变更必须停下并通知，不能绕过审批。`
  if (input.kind === "check") {
    return [
      `[自主补货·门禁修复] ${input.code}`,
      "",
      `工作目录：${input.directory}`,
      `检查命令：${input.checkCommand ?? "(unknown)"}（退出码 ${input.checkExitCode ?? "unknown"}）`,
      `失败证据：${input.checkDetail ?? "(no detail)"}`,
      "",
      "目标：定位并修复该门禁失败的根本原因，补回归测试证明修复；若失败由环境或既有无关改动引起，如实报告并给出可核验证据，不要伪装成功。",
      "",
      "规则：",
      ...scopeRules.map((rule) => `- ${rule}`),
      `- ${stopRule}`,
      "- 如果发现额外后续工作，修复当前问题后可用 workloop add 创建少量带验收判据与 dependsOn 的后续任务（不要重复）。",
      "",
      "完成判据：流水线（dev/test/doc）全部 evidence=pass。请用 workloop 工具查询任务状态，最终回复列出实际命令与结果。",
    ].join("\n")
  }
  const focus = input.focus ?? "correctness"
  const guide = focusGuidance(focus)
  return [
    `[自主迭代·${guide.label}] ${input.code}`,
    "",
    `工作目录：${input.directory}`,
    `聚焦维度：${focus}（第 ${input.iteration ?? 1} 轮）`,
    `目标：${guide.objective}`,
    "",
    "必做步骤：",
    ...guide.steps.map((step, index) => `${index + 1}. ${step}`),
    `${guide.steps.length + 1}. 至少落地一项真实、可验证的改进，并补相应测试/基准；在最终回复中说明改了什么、为什么、验证命令与输出。`,
    `${guide.steps.length + 2}. 若发现超出本任务的后续改进，完成最高优先级一项后可用 workloop add 创建不超过 3 个后续任务：写明证据、验收判据、优先级与 dependsOn（依赖本任务时写 ${input.code}），不要创建重复任务。`,
    "",
    "规则：",
    ...scopeRules.map((rule) => `- ${rule}`),
    `- ${stopRule}`,
    "",
    "完成判据：流水线（dev/test/doc）全部 evidence=pass；不得自称完成。",
  ].join("\n")
}

function workerFields(config: AutonomyConfig): Pick<AddTaskInput, "agent" | "model"> {
  return {
    ...(config.workerAgent === undefined ? {} : { agent: config.workerAgent }),
    ...(config.workerModel === undefined ? {} : { model: config.workerModel }),
  }
}

function nextCode(base: string, first: boolean, sequence: number, tasks: readonly Task[]): string {
  if (first && !tasks.some((task) => task.code === base)) return base
  let next = Math.max(2, sequence)
  let code = `${base}-R${next}`
  while (tasks.some((task) => task.code === code)) {
    next += 1
    code = `${base}-R${next}`
  }
  return code
}

export function planCheckDrafts(
  config: AutonomyConfig,
  tasks: readonly Task[],
  result: CheckResult,
  input: { readonly directory: string; readonly now: number },
): AddTaskInput[] {
  if (result.exitCode === 0 && !result.timedOut) return []
  const failures = result.timedOut
    ? [{ name: "check-timeout", detail: `检查命令超过 ${config.checkTimeoutMs}ms 超时` }]
    : parseCheckFailures(result.output)
  const drafts: AddTaskInput[] = []
  const known = [...tasks]
  for (const failure of failures) {
    const origin = `workloop:check:${failure.name}`
    const existing = known.filter((task) => task.origin === origin)
    if (existing.some((task) => task.status !== "done" && task.status !== "cancelled")) continue
    const base = `${config.taskCodePrefix}-GATE-${sanitizeTag(failure.name)}`
    const code = nextCode(base, existing.length === 0, existing.length + 1, known)
    const regression = existing.some((task) => task.status === "done")
    const draft: AddTaskInput = {
      code,
      title: `${regression ? "门禁回归修复" : "修复门禁失败"}：${failure.name}`,
      brief: autoTaskBrief({
        directory: input.directory,
        code,
        kind: "check",
        humanStop: config.humanStop,
        checkCommand: config.checkCommand,
        checkExitCode: result.exitCode,
        checkDetail: failure.detail,
      }),
      origin,
      priority: 95,
      dependsOn: [],
      maxAttempts: 2,
      ...workerFields(config),
    }
    drafts.push(draft)
    known.push({
      id: `planned-${code}`,
      code,
      title: draft.title ?? code,
      brief: draft.brief,
      origin: draft.origin,
      directory: input.directory,
      status: "pending",
      priority: draft.priority ?? 50,
      dependsOn: draft.dependsOn ?? [],
      attempts: 0,
      maxAttempts: draft.maxAttempts ?? 2,
      createdAt: input.now,
      updatedAt: input.now,
    })
  }
  return drafts
}

export type SelfDraftDecision =
  | { readonly kind: "task"; readonly focus: string; readonly draft: AddTaskInput }
  | { readonly kind: "disabled" }
  | { readonly kind: "cooldown"; readonly nextAt: number }
  | { readonly kind: "rate_limited"; readonly count: number }

export function nextSelfDraft(
  config: AutonomyConfig,
  tasks: readonly Task[],
  input: { readonly directory: string; readonly now: number },
): SelfDraftDecision {
  if (!config.selfImprove || config.focusCycle.length === 0) return { kind: "disabled" }
  const recentAuto = tasks.filter(
    (task) =>
      task.origin?.startsWith(AUTO_ORIGIN_PREFIX) === true &&
      task.createdAt > input.now - DAY_MS,
  )
  if (recentAuto.length >= config.dailyTaskLimit) {
    return { kind: "rate_limited", count: recentAuto.length }
  }
  const stats = config.focusCycle.map((focus, index) => {
    const own = tasks.filter((task) => task.origin === `workloop:self:${focus}`)
    const lastAt = own.reduce<number | undefined>(
      (max, task) => (max === undefined || task.createdAt > max ? task.createdAt : max),
      undefined,
    )
    return { focus, index, count: own.length, lastAt }
  })
  const eligible = stats.filter(
    (item) =>
      config.focusCooldownMs <= 0 ||
      item.lastAt === undefined ||
      input.now - item.lastAt >= config.focusCooldownMs,
  )
  if (eligible.length === 0) {
    const nextAt = Math.min(...stats.map((item) => (item.lastAt ?? input.now) + config.focusCooldownMs))
    return { kind: "cooldown", nextAt }
  }
  eligible.sort(
    (a, b) =>
      a.count - b.count ||
      (a.lastAt ?? 0) - (b.lastAt ?? 0) ||
      a.index - b.index,
  )
  const chosen = eligible[0]!
  const guide = focusGuidance(chosen.focus)
  const iteration = chosen.count + 1
  const base = `${config.taskCodePrefix}-SELF-${sanitizeTag(chosen.focus)}`
  const code = nextCode(base, iteration === 1, iteration, tasks)
  const draft: AddTaskInput = {
    code,
    title: `自主迭代：${guide.label}`,
    brief: autoTaskBrief({
      directory: input.directory,
      code,
      kind: "self",
      focus: chosen.focus,
      iteration,
      humanStop: config.humanStop,
    }),
    origin: `workloop:self:${chosen.focus}`,
    priority: 75,
    dependsOn: [],
    maxAttempts: 2,
    ...workerFields(config),
  }
  return { kind: "task", focus: chosen.focus, draft }
}

export interface AutonomyNotice {
  readonly level: "info" | "success" | "warning" | "error"
  readonly kind: string
  readonly title: string
  readonly body: string
  readonly taskCode?: string
}

export interface ReplenishResult {
  readonly status:
    | "not_configured"
    | AutonomyStatus
    | "busy"
    | "suspended"
    | "created_check"
    | "created_self"
    | "cooldown"
    | "rate_limited"
    | "no_candidates"
  readonly created: readonly Task[]
  readonly state: AutonomyState
  readonly notices: readonly AutonomyNotice[]
}

export interface ReplenishOptions {
  readonly storage: StorageDomain
  readonly store: WorkloopStore
  readonly directory: string
  readonly dataDirectory: string
  readonly lock: Semaphore.Semaphore
  readonly clock?: () => number
  readonly runCheck?: CheckRunner
}

const configFingerprint = (config: AutonomyConfig) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex")

function clearSuspension(state: AutonomyState): AutonomyState {
  const copy: Record<string, unknown> = { ...state }
  delete copy.suspendedAt
  delete copy.suspendedReason
  return copy as unknown as AutonomyState
}

function normalizeState(
  state: AutonomyState,
  config: AutonomyConfig,
): { state: AutonomyState; changed: boolean } {
  const fingerprint = configFingerprint(config)
  if (state.configFingerprint === fingerprint) return { state, changed: false }
  const base = clearSuspension(state)
  return {
    state: {
      ...base,
      configFingerprint: fingerprint,
      noCandidateTicks: 0,
    },
    changed: true,
  }
}

function checkDue(config: AutonomyConfig, state: AutonomyState, now: number): boolean {
  if (config.checkCommand === "none") return false
  if (state.lastCheckAt === undefined) return true
  return now - state.lastCheckAt >= config.checkIntervalMs
}

function emptyResult(status: ReplenishResult["status"], state: AutonomyState): ReplenishResult {
  return { status, created: [], state, notices: [] }
}

const loadConfigSafe = (directory: string, dataDirectory: string) =>
  Effect.try({
    try: () => loadAutonomyConfig(directory, dataDirectory),
    catch: (error) =>
      error instanceof CodedError
        ? error
        : new CodedError("E_AUTONOMY_CONFIG", error instanceof Error ? error.message : String(error), 2),
  })

export function replenishAutonomy(options: ReplenishOptions): Effect.Effect<ReplenishResult, CodedError> {
  const clock = options.clock ?? Date.now
  const runner = options.runCheck ?? runShellCheck
  const { storage, store, directory, dataDirectory, lock } = options

  return Effect.gen(function* () {
    const initial = yield* lock.withPermit(
      Effect.gen(function* () {
        const config = yield* loadConfigSafe(directory, dataDirectory)
        if (!config) return { kind: "return" as const, result: emptyResult("not_configured", initialAutonomyState()) }
        const now = clock()
        const rawState = yield* readAutonomyState(storage, directory)
        const normalized = normalizeState(rawState, config)
        if (config.status !== "active") {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return { kind: "return" as const, result: emptyResult(config.status, normalized.state) }
        }
        if (normalized.state.suspendedAt !== undefined) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return { kind: "return" as const, result: emptyResult("suspended", normalized.state) }
        }
        const tasks = yield* store.list()
        if (tasks.some((task) => task.status === "pending" || task.status === "running")) {
          const reset = normalized.state.noCandidateTicks === 0 ? normalized.state : { ...normalized.state, noCandidateTicks: 0 }
          if (normalized.changed || reset !== normalized.state) {
            yield* writeAutonomyState(storage, directory, reset)
          }
          return { kind: "return" as const, result: emptyResult("busy", reset) }
        }
        return {
          kind: "go" as const,
          config,
          due: checkDue(config, normalized.state, now),
        }
      }),
    )
    if (initial.kind === "return") return initial.result

    let check: CheckResult | undefined
    if (initial.due) {
      check = yield* Effect.promise(() =>
        runner(initial.config.checkCommand, initial.config.checkTimeoutMs, directory).catch(
          (error: unknown): CheckResult => ({
            exitCode: 127,
            output: `check runner error: ${error instanceof Error ? error.message : String(error)}`,
            timedOut: false,
          }),
        ),
      )
    }

    return yield* lock.withPermit(
      Effect.gen(function* () {
        const config = yield* loadConfigSafe(directory, dataDirectory)
        if (!config) return emptyResult("not_configured", initialAutonomyState())
        const now = clock()
        const rawState = yield* readAutonomyState(storage, directory)
        const normalized = normalizeState(rawState, config)
        let state = normalized.state
        if (config.status !== "active") {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, state)
          return emptyResult(config.status, state)
        }
        if (state.suspendedAt !== undefined) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, state)
          return emptyResult("suspended", state)
        }
        const tasks = yield* store.list()
        if (tasks.some((task) => task.status === "pending" || task.status === "running")) {
          const reset = state.noCandidateTicks === 0 ? state : { ...state, noCandidateTicks: 0 }
          if (normalized.changed || reset !== state) yield* writeAutonomyState(storage, directory, reset)
          return emptyResult("busy", reset)
        }
        const notices: AutonomyNotice[] = []
        if (check !== undefined) {
          const failures = check.timedOut
            ? ["check-timeout"]
            : check.exitCode === 0
              ? []
              : parseCheckFailures(check.output).map((failure) => failure.name)
          state = {
            ...state,
            lastCheckAt: now,
            lastCheckExit: check.exitCode,
            lastCheckFailures: failures,
          }
          const drafts = planCheckDrafts(config, tasks, check, { directory, now })
          const created: Task[] = []
          for (const draft of drafts) {
            const task = yield* store.add(draft)
            tasks.push(task)
            created.push(task)
          }
          if (created.length > 0) {
            state = { ...state, noCandidateTicks: 0 }
            yield* writeAutonomyState(storage, directory, state)
            for (const task of created) {
              notices.push({
                level: "info",
                kind: "workloop.auto_task",
                title: `Workloop auto task: ${task.code}`,
                body: `${task.code} (${task.title}) 由门禁检查失败自动补货：${task.origin ?? "check"}`,
                taskCode: task.code,
              })
            }
            return { status: "created_check" as const, created, state, notices }
          }
        }
        const decision = nextSelfDraft(config, tasks, { directory, now })
        if (decision.kind === "task") {
          const task = yield* store.add(decision.draft)
          state = {
            ...state,
            lastAutoAt: now,
            lastAutoCode: task.code,
            lastFocus: decision.focus,
            noCandidateTicks: 0,
          }
          yield* writeAutonomyState(storage, directory, state)
          const notice: AutonomyNotice = {
            level: "info",
            kind: "workloop.auto_task",
            title: `Workloop auto task: ${task.code}`,
            body: `${task.code} (${task.title}) 由自主迭代聚焦 ${decision.focus} 自动补货。`,
            taskCode: task.code,
          }
          return { status: "created_self" as const, created: [task], state, notices: [notice] }
        }
        if (decision.kind === "cooldown") {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, state)
          return emptyResult("cooldown", state)
        }
        if (decision.kind === "rate_limited") {
          state = { ...state, noCandidateTicks: state.noCandidateTicks + 1 }
          if (state.noCandidateTicks >= config.noCandidateLimit) {
            state = {
              ...state,
              suspendedAt: now,
              suspendedReason: `达到每日自动任务上限 ${config.dailyTaskLimit}，连续 ${state.noCandidateTicks} 拍无候选`,
            }
            yield* writeAutonomyState(storage, directory, state)
            notices.push({
              level: "error",
              kind: "workloop.autonomy_suspended",
              title: "Workloop autonomy suspended",
              body: state.suspendedReason ?? "rate limited",
            })
            return { status: "suspended" as const, created: [], state, notices }
          }
          yield* writeAutonomyState(storage, directory, state)
          return emptyResult("rate_limited", state)
        }
        const ticks = state.noCandidateTicks + 1
        state = { ...state, noCandidateTicks: ticks }
        if (ticks >= config.noCandidateLimit) {
          state = {
            ...state,
            suspendedAt: now,
            suspendedReason: `连续 ${ticks} 拍无候选（check 通过且 self_improve 未产出或未启用）`,
          }
          yield* writeAutonomyState(storage, directory, state)
          notices.push({
            level: "error",
            kind: "workloop.autonomy_suspended",
            title: "Workloop autonomy suspended",
            body: state.suspendedReason ?? "no candidates",
          })
          return { status: "suspended" as const, created: [], state, notices }
        }
        yield* writeAutonomyState(storage, directory, state)
        return emptyResult("no_candidates", state)
      }),
    )
  })
}
