/**
 * 原生自主补货 / 自我迭代引擎（完全 TypeScript，替代旧 ~/.ai/scripts/loop-tick.py）。
 *
 * 审计导览（读代码先看这里）：
 * - 参数锚点：优先读全局项目记忆 `.../harness/loop-project.toml`，只读回退 `<项目>/.ai/loop-project.toml`；
 *   `parseAutonomyConfig` 做严格键校验（缺必填/未知键/重复键/human_stop 删默认项/数值越界直接报
 *   `E_AUTONOMY_CONFIG`），不静默取默认值。新增键必须同步 AUTONOMY_KEYS/AUTONOMY_REQUIRED/模板/测试。
 * - 运行态：`AutonomyState` / `WorkloopHeartbeat` 都存入 harness.db 的 harness_state，按项目目录前缀隔离；
 *   旧 KV/旧 Python 表不再读写。状态变更必须先过 lock.withPermit 的本地串行，再由 plugin 的 loop lease
 *   做跨进程 fencing（旧实例假死恢复后不能覆盖新实例状态）。
 * - 状态机关键分支：
 *   1) status != active / 已 suspended ⇒ 只返回状态，不跑 check 不建任务；
 *   2) 池中已有 pending/running ⇒ busy，不调模型/不调 check；
 *   3) 池空且 check 到期 ⇒ runShellCheck（超时杀进程组返回 124）→ 失败解析成 WL-GATE-*-<N>（去重/回归递增序号）；
 *   4) check 通过且 self_improve ⇒ nextSelfDraft 按 focus_cycle 轮转 WL-SELF-*（冷却/每日上限）；
 *   5) 无候选分级升级：noCandidateTicks 达到 limit-1 进 SAFE 模式（暂停 self，只留门禁修复）并 warning，
 *      达到 limit 自动 suspended 并 error；配置指纹变化或 reset 清除 SAFE/挂起。SAFE/suspended 状态
 *      是机械状态，不靠模型提示词自觉停。
 * - 候选四要素：自动 draft 必须带 `candidate={evidence,acceptance,impact,fingerprint}`，交给 store.add
 *   二次机械校验；fingerprint/origin 共同用于去重，避免同因任务刷屏。
 * - 长耗时 check：runner 支持 onProgress 回调，plugin 用以续租与刷新心跳（phase=autonomy_check）；
 *   未回调时 10s 周期由 runner 自身触发；若事件循环被同步操作阻塞则不会误续命（租约可过期被接管）。
 * - 已知边界/坑点：
 *   * runShellCheck 使用 detached 进程组 + SIGTERM/SIGKILL，Windows fallback 仅杀直接子进程；
 *   * parseAutonomyConfig 只支持单层 TOML 子集（无分段/无行内表/字符串数组），故意保持严格；
 *   * daily_task_limit 是项目锚点护栏（可项目裁决），不是协议硬编码总预算；
 *   * SAFE 模式只禁用自我迭代（focus 改进），门禁修复（BUG）仍允许；
 *   * 待完善点：候选准入四要素目前要求机械存在，但影响面/收益估算仍是文本，没有独立评分模型。
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema, type Semaphore } from "effect"
import { projectHarnessRoot } from "../project-paths.js"
import { CodedError } from "./errors.js"
import { isAutoTaskOrigin, type Task } from "./model.js"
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
  "round_deadline_ms",
  "max_parallel_tasks",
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
  "round_deadline_ms",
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
  /** 单轮 worker 硬上限（毫秒）：认领/续作时写入 leaseExpiresAt，默认语义对齐 unattended-loop 的 45m。 */
  readonly roundDeadlineMs: number
  /** 项目内并行预算：默认 1（项目串行）；>1 时仍由 ownership 冲突机械拒绝重叠写。 */
  readonly maxParallelTasks: number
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
 * 严格解析原生自主锚点 `loop-project.toml`。
 *
 * 设计边界（审计注意）：
 * - 只支持原生严格 TOML 子集：`key = value` 单行、字符串必须双引号、字符串数组、整数、布尔；不支持分段。
 * - 缺必填项/未知键/重复键/非法枚举/数值越界/删除默认 human_stop 一律抛 `E_AUTONOMY_CONFIG`；
 *   不在这里给业务默认值（如 check_command、focus_cycle），避免“配置写错被静默默认值掩盖”。
 * - 锚点只放项目参数，不放运行态；运行态在 harness.db。
 * - 坑点：新增参数必须同时更新 AUTONOMY_KEYS、AUTONOMY_REQUIRED、AutonomyConfig、默认模板与测试，
 *   否则旧锚点/新代码或新锚点/旧代码会显式报错（这是有意的 fail-closed 行为）。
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
    roundDeadlineMs: numberValue("round_deadline_ms", 1),
    maxParallelTasks: (() => {
      if (!values.has("max_parallel_tasks")) return 1
      const value = numberValue("max_parallel_tasks", 1)
      if (!Number.isInteger(value) || value > 16) {
        throw new CodedError("E_AUTONOMY_CONFIG", "max_parallel_tasks 必须是 1..16 的整数", 2)
      }
      return value
    })(),
    ...(workerAgent === undefined ? {} : { workerAgent: (workerAgent as string).trim() }),
    ...(workerModel === undefined ? {} : { workerModel: (workerModel as string).trim() }),
    humanStop,
  }
}

/**
 * 锚点解析顺序：优先全局项目记忆目录，找不到再只读回退 `<项目>/.ai/loop-project.toml`。
 * 新配置只写全局记忆目录，不污染项目树；旧项目 `.ai` 仅作为只读兼容层。
 * 坑点：global 文件存在但解析失败时不会静默回退 legacy（错误会显式暴露），避免掩盖坏配置。
 */
export function autonomyConfigPath(projectRoot: string, dataDirectory?: string): string {
  if (dataDirectory) {
    const global = join(projectHarnessRoot(dataDirectory, projectRoot), "loop-project.toml")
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
  safeMode: Schema.optionalKey(Schema.Boolean),
  suspendedAt: Schema.optionalKey(Schema.Finite),
  suspendedReason: Schema.optionalKey(Schema.String),
  /** 人工在 TUI/RPC 显式暂停自主补货；与自动 suspended/safeMode 分离，resume 时一并清除。 */
  manualPaused: Schema.optionalKey(Schema.Boolean),
  manualPausedAt: Schema.optionalKey(Schema.Finite),
  /**
   * 持久化运行态损坏/不可解码/读取失败时置 true：按安全侧暂停自动补货，不静默回初始态继续跑。
   * 保留到用户显式 resume/reset（或写回修复后的安全态），供视图/观测暴露，避免伪装“从未暂停”。
   */
  stateCorrupt: Schema.optionalKey(Schema.Boolean),
  /** 损坏恢复告警只发一次，避免每拍重复通知；resume/reset 清除。 */
  stateCorruptNotified: Schema.optionalKey(Schema.Boolean),
})
export interface AutonomyState extends Schema.Schema.Type<typeof AutonomyStateSchema> {}

/**
 * 人工暂停/恢复自主补货（TUI/RPC 显式用户动作，不修改 loop-project.toml 配置本身）。
 * 边界：pause 只写运行态 manualPaused，不改变 config.status；resume 同时清除自动挂起/SAFE 与计数，
 * 让用户显式恢复后立即重新具备补货能力；reset 仍由调用方写 initialAutonomyState()。
 */
export function pauseAutonomyState(state: AutonomyState, now = Date.now()): AutonomyState {
  return { ...state, manualPaused: true, manualPausedAt: now }
}

export function resumeAutonomyState(state: AutonomyState): AutonomyState {
  const next = { ...resetEmptyState(state) } as Record<string, unknown>
  delete next.manualPaused
  delete next.manualPausedAt
  delete next.stateCorrupt
  delete next.stateCorruptNotified
  return next as unknown as AutonomyState
}

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(AutonomyStateSchema))

export const initialAutonomyState = (): AutonomyState => ({ schemaVersion: 1, noCandidateTicks: 0 })

/**
 * 损坏运行态的安全侧表示：不伪装成 initial（否则会清掉 manualPaused/suspendedAt/safeMode 与计数，
 * 让自主补货在损坏后突然恢复运行）。保留 `stateCorrupt` 供 view/heartbeat 暴露，suspendedAt 不伪造
 * 具体时间；replenish 会按 suspended 处理并写回合法的安全态说明，直到用户显式 resume/reset。
 */
export function corruptAutonomyState(
  reason = "持久化自主运行态损坏或不可解码，已按安全侧暂停",
): AutonomyState {
  return {
    ...initialAutonomyState(),
    stateCorrupt: true,
    suspendedReason: reason,
  }
}

export function autonomyStateKey(directory: string): string {
  return `harness/workloop/${encodeURIComponent(directory)}/autonomy/state`
}

export function readAutonomyState(
  storage: StorageDomain,
  directory: string,
): Effect.Effect<AutonomyState> {
  return storage.get(autonomyStateKey(directory)).pipe(
    Effect.map((value) => {
      if (value === undefined) return initialAutonomyState()
      if (typeof value !== "string")
        return corruptAutonomyState("持久化自主运行态不是合法 JSON 字符串，已按安全侧暂停")
      const decoded = decodeState(value)
      return decoded._tag === "Some"
        ? decoded.value
        : corruptAutonomyState("持久化自主运行态无法通过 schema 校验，已按安全侧暂停")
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

/**
 * 心跳 schema：给外部只读门禁判存活，也给重入审计提供 owner/epoch/phase。
 * 边界：`tick` 只由 tick 主循环递增；长 check 脉冲只刷新 at/phase/owner/epoch，不伪造 tick 进度，
 * 避免把“卡在 check 里”伪装成持续完成多拍。解码失败返回 undefined（报告显示不可得，不猜）。
 */
const HeartbeatSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  at: Schema.Finite,
  tick: Schema.Finite,
  ready: Schema.Finite,
  pending: Schema.Finite,
  running: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
  cancelled: Schema.Finite,
  skipped: Schema.optionalKey(Schema.Finite),
  verdict: Schema.String,
  // owner/epoch 用于重入 fencing：只有持有 harness_lease 的实例才能写心跳，旧实例恢复后写入会被拒绝。
  owner: Schema.optionalKey(Schema.String),
  epoch: Schema.optionalKey(Schema.Finite),
  // phase 区分常规 tick、长耗时 check 心跳等阶段，便于外部只读门禁与审计判断循环卡在哪一步。
  phase: Schema.optionalKey(Schema.String),
  lastCheckAt: Schema.optionalKey(Schema.Finite),
  lastCheckExit: Schema.optionalKey(Schema.Finite),
  suspendedAt: Schema.optionalKey(Schema.Finite),
  suspendedReason: Schema.optionalKey(Schema.String),
  /** 持久化自主运行态损坏时的安全暂停标记；让 view/heartbeat 对外可区分损坏挂起与自动挂起。 */
  stateCorrupt: Schema.optionalKey(Schema.Boolean),
})
export interface WorkloopHeartbeat extends Schema.Schema.Type<typeof HeartbeatSchema> {}

const decodeHeartbeat = Schema.decodeUnknownOption(Schema.fromJsonString(HeartbeatSchema))
const decodeHeartbeatObject = Schema.decodeUnknownOption(HeartbeatSchema)

export const initialHeartbeat = (now: number): WorkloopHeartbeat => ({
  schemaVersion: 1,
  at: now,
  tick: 0,
  ready: 0,
  pending: 0,
  running: 0,
  done: 0,
  blocked: 0,
  cancelled: 0,
  verdict: "tick",
})

export function heartbeatKey(directory: string): string {
  return `harness/workloop/${encodeURIComponent(directory)}/autonomy/heartbeat`
}

export function readHeartbeat(
  storage: StorageDomain,
  directory: string,
): Effect.Effect<WorkloopHeartbeat | undefined> {
  return storage.get(heartbeatKey(directory)).pipe(
    Effect.map((value) => {
      if (value === undefined) return undefined
      // 新记录直接以 JSON 对象存入 harness_state.value；兼容早期写入的 JSON 字符串。
      const decoded = typeof value === "string" ? decodeHeartbeat(value) : decodeHeartbeatObject(value)
      return decoded._tag === "Some" ? decoded.value : undefined
    }),
  )
}

export function writeHeartbeat(
  storage: StorageDomain,
  directory: string,
  heartbeat: WorkloopHeartbeat,
): Effect.Effect<void> {
  return storage.set(heartbeatKey(directory), heartbeat as unknown as Schema.Json)
}

export interface CheckResult {
  readonly exitCode: number
  readonly output: string
  readonly timedOut: boolean
}

/**
 * check 命令执行器契约。
 * 第 4 个参数 onProgress 供长耗时检查周期性上报存活（续租 + 心跳），不是业务输出；
 * 测试替身可忽略它；原生 runShellCheck 会在子进程存活期间定期触发。
 */
export type CheckRunner = (
  command: string,
  timeoutMs: number,
  cwd: string,
  onProgress?: () => void,
) => Promise<CheckResult>

/**
 * 原生 check runner，替代旧 Python loop-tick 的检查探针。
 * 边界/坑点：
 * - 超时先 SIGTERM 进程组，1s 后 SIGKILL，2.5s 兜底 resolve，保证不会无限挂住 tick；
 * - 输出上限 MAX_CHECK_OUTPUT，防止异常命令刷爆内存/DB/brief；
 * - 进度回调失败绝不影响退出码；脚本/命令失败输出由 parseCheckFailures 归一化。
 */
export const runShellCheck: CheckRunner = (command, timeoutMs, cwd, onProgress) =>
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
    let progress: ReturnType<typeof setInterval> | undefined
    const killGroup = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined) {
          process.kill(-child.pid, signal)
          return
        }
      } catch {
        // 进程组已不存在时退回只杀直接子进程（Windows 无负 pid 语义也走这里）。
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
      if (progress !== undefined) clearInterval(progress)
      resolveCheck({ exitCode: timedOut ? 124 : exitCode, output, timedOut })
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    child.on("error", (error) => {
      append(Buffer.from(`check runner error: ${error.message}`, "utf8"))
      finish(127)
    })
    child.on("close", (code) => finish(code ?? 127))
    if (onProgress !== undefined) {
      try {
        onProgress()
      } catch {
        // 进度回调只是存活上报；失败不能改变检查本身的结论。
      }
      // 10s 心跳间隔故意小于租约 TTL，长检查期间不会因事件循环正常等待被误判为假死。
      progress = setInterval(() => {
        try {
          onProgress()
        } catch {
          // 同上：存活上报失败不影响命令退出码。
        }
      }, 10_000)
      progress.unref?.()
    }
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

/**
 * 把 check 输出解析成最多 5 条失败项（供补货成 WL-GATE-*）。
 * 边界：无结构化失败行时回退成单条 `check` + 末尾 3 行摘要，不伪造具体门禁名；
 * 同一失败名去重；单条 detail 截断到 200 字符，避免任务 brief 膨胀。
 */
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
  refactor: {
    label: "重构清理",
    objective: "审查产品实现的结构、重复逻辑、耦合与可维护性，落地行为等价且可验证的重构。",
    steps: [
      "梳理重复实现、过深分支、职责混杂与难以测试的边界，优先重构高风险或后续迭代会持续碰到的部分。",
      "保持对外协议/行为不变，补足重构前后的回归测试并证明可维护性/复杂度切实改善，不做纯改名式空转。",
    ],
  },
  performance: {
    label: "性能优化",
    objective: "定位原生 workloop 的热点与无效开销，完成有证据支撑的性能优化。",
    steps: [
      "检查重复全量扫描、O(n^2) 路径、同步阻塞事件循环、子进程与日志 IO、无界缓存/内存增长。",
      "先建立可复现 before 基线，再实施优化并证明 after 正向（默认 0% 劣化）；优化必须保持语义不变，补测试证明正确性，不要无依据微调。",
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
    `${guide.steps.length + 1}. 至少落地一项真实、可验证的重构/性能/安全/可靠性等改进，并补相应测试/基准；实施后先跑受影响测试集，通过后再跑全量相关检查，在最终回复中说明改了什么、为什么、验证命令与输出。`,
    `${guide.steps.length + 2}. 若发现超出本任务的后续问题或改进点，完成最高优先级一项后可用 workloop add 创建不超过 3 个后续任务：写明证据、验收判据、优先级与 dependsOn（依赖本任务时写 ${input.code}），不要创建重复任务，形成持续补货循环。`,
    `${guide.steps.length + 3}. 如果检查后确认当前维度确实没有值得做且可验证的改进，不要为凑任务做无意义改动；在最终回复中如实说明已检查且无需改动，保持工作树干净。`,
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

/** 从任务 code 末尾解析数字后缀（历史 `-R2` 等非纯数字结尾返回 0，避免误读旧轮次）。 */
function trailingSequence(code: string): number {
  const match = /-(\d+)$/.exec(code)
  if (!match) return 0
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

/**
 * 下一个项目级任务序号：取“任务总数”和“已存在的最大数字后缀”的较大值 + 1。
 * 目的：新任务 code 统一以 `-<序号>` 结尾，序号随任务池单调递增，从编号即可看出项目累计任务数。
 * 历史任务 code（无后缀/旧 `-R<n>`）仍计入 tasks.length，因此新序号承接历史任务数；
 * 取 max 同时防止任务裁剪后序号回退；若计算出的 code 已被手工占用则继续递增，避免覆盖。
 */
export function nextTaskSequence(tasks: readonly Task[]): number {
  const maxSuffix = tasks.reduce((max, task) => Math.max(max, trailingSequence(task.code)), 0)
  return Math.max(tasks.length, maxSuffix) + 1
}

/**
 * 生成自动补货任务 code：`<base>-<项目级序号>`。
 * 旧版本首轮无后缀、回归 `-R2/-R3...`；新版本统一使用全局递增数字后缀，便于从编号直接读出任务总数。
 */
function nextCode(base: string, tasks: readonly Task[]): string {
  let sequence = nextTaskSequence(tasks)
  let code = `${base}-${sequence}`
  while (tasks.some((task) => task.code === code)) {
    sequence += 1
    code = `${base}-${sequence}`
  }
  return code
}

/**
 * 根据 check 结果规划门禁修复任务（纯函数，便于测试）。
 * 去重边界：按 `origin=workloop:check:<failure>` 找到同因任务；只要存在非终态（非 done/cancelled/skipped）
 * 就不新建；若历史已完成则生成带递增项目级数字后缀的回归任务（如 `...-<N>`），避免覆盖旧证据。候选四要素一并生成并交给
 * store.add 做二次机械校验。
 */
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
    if (existing.some((task) => task.status !== "done" && task.status !== "cancelled" && task.status !== "skipped")) continue
    const base = `${config.taskCodePrefix}-GATE-${sanitizeTag(failure.name)}`
    const code = nextCode(base, known)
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
      candidate: {
        evidence: `check:${failure.name}:exit=${result.exitCode}${result.timedOut ? ":timeout" : ""}`,
        acceptance: `修复 ${failure.name} 后 check_command 返回 0，且流水线 dev/test/doc 证据全部 pass`,
        impact: `恢复门禁 ${failure.name} 为绿，阻断缺陷继续流入后续任务`,
        fingerprint: `check:${failure.name}`,
      },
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
      ...(draft.candidate === undefined ? {} : { candidate: draft.candidate }),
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
  | { readonly kind: "safe_mode" }
  | { readonly kind: "cooldown"; readonly nextAt: number }
  | { readonly kind: "rate_limited"; readonly count: number; readonly nextAt: number }

/**
 * 选择下一项自我迭代 focus（纯函数）。
 * 轮转：按该 focus 历史任务数最少 -> 最近未出现优先；受 focusCooldownMs 与 dailyTaskLimit 约束。
 * SAFE 模式下直接返回 safe_mode（不生成自我迭代，只允许门禁修复由 check 路径产生）；
 * 每日上限按最近 24h 的 workloop:* 自动任务计数。坑点：这里的 code 后缀迭代号按同源码数量推导，
 * 依赖 store 唯一约束兜底，不并发创建（replenish 外层 lock 串行 + loop lease）。
 */
export function nextSelfDraft(
  config: AutonomyConfig,
  tasks: readonly Task[],
  input: { readonly directory: string; readonly now: number; readonly safeMode?: boolean },
): SelfDraftDecision {
  if (!config.selfImprove || config.focusCycle.length === 0) return { kind: "disabled" }
  if (input.safeMode === true) return { kind: "safe_mode" }
  const recentAuto = tasks.filter(
    (task) =>
      task.origin?.startsWith(AUTO_ORIGIN_PREFIX) === true &&
      task.createdAt > input.now - DAY_MS,
  )
  if (recentAuto.length >= config.dailyTaskLimit) {
    const oldest = recentAuto.reduce((min, task) => Math.min(min, task.createdAt), input.now)
    return { kind: "rate_limited", count: recentAuto.length, nextAt: oldest + DAY_MS }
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
  const code = nextCode(base, tasks)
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
    candidate: {
      evidence: `self:${chosen.focus}:iteration=${iteration}`,
      acceptance: `围绕 ${chosen.focus} 落地至少一项真实改进，并让流水线 dev/test/doc 证据全部 pass`,
      impact: `提升原生 workloop 的 ${chosen.focus} 维度（${guide.objective}）`,
      fingerprint: `self:${chosen.focus}:${iteration}`,
    },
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
    | "safe_mode"
    | "created_check"
    | "created_self"
    | "cooldown"
    | "rate_limited"
    | "no_candidates"
    | "fenced"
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
  /** 长耗时 check 期间由 runner 周期调用，用于租约续期与心跳，避免正常长检查被误判假死。 */
  readonly onCheckProgress?: () => void
  /** 跨进程 loop lease fence：返回 false 表示本实例已被接管，必须放弃读写自主状态/新建任务。 */
  readonly fence?: () => boolean
}

const configFingerprint = (config: AutonomyConfig) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex")

function clearSuspension(state: AutonomyState): AutonomyState {
  const copy: Record<string, unknown> = { ...state }
  delete copy.suspendedAt
  delete copy.suspendedReason
  delete copy.safeMode
  return copy as unknown as AutonomyState
}

function escalateNoCandidate(
  state: AutonomyState,
  config: AutonomyConfig,
  now: number,
  reason: string,
): { readonly state: AutonomyState; readonly notices: readonly AutonomyNotice[] } {
  const ticks = state.noCandidateTicks + 1
  const next: AutonomyState = { ...state, noCandidateTicks: ticks }
  if (ticks >= config.noCandidateLimit) {
    const suspended: AutonomyState = {
      ...next,
      safeMode: true,
      suspendedAt: now,
      suspendedReason: `连续 ${ticks} 拍无候选（${reason}）`,
    }
    return {
      state: suspended,
      notices: [
        {
          level: "error",
          kind: "workloop.autonomy_suspended",
          title: "Workloop autonomy suspended",
          body: suspended.suspendedReason ?? "no candidates",
        },
      ],
    }
  }
  const safeAt = Math.max(1, config.noCandidateLimit - 1)
  if (ticks >= safeAt && state.safeMode !== true) {
    const safe: AutonomyState = { ...next, safeMode: true }
    return {
      state: safe,
      notices: [
        {
          level: "warning",
          kind: "workloop.autonomy_safe_mode",
          title: "Workloop autonomy entered SAFE mode",
          body: `连续 ${ticks} 拍无候选（${reason}），进入 SAFE 模式：暂停自我迭代补货，只保留门禁修复；连续 ${config.noCandidateLimit} 拍无候选将暂停。`,
        },
      ],
    }
  }
  return { state: next, notices: [] }
}

function resetEmptyState(state: AutonomyState): AutonomyState {
  return { ...clearSuspension(state), noCandidateTicks: 0 }
}

/**
 * 新用户需求唤醒自动挂起：自动补货因无候选挂起后，用户新增/重试了非自动任务（用户任务）
 * 视为新的明确指示；等用户任务完成后应自动重新进入自动补货，而不是要求手工 resume。
 * 边界：只清自动 suspended/SAFE/计数；manualPaused 与 stateCorrupt 仍由人工透明处理，不被自动清除。
 */
function wakeFromUserTask(state: AutonomyState, tasks: readonly Task[]): AutonomyState {
  if (state.suspendedAt === undefined || state.stateCorrupt === true) return state
  const suspendedAt = state.suspendedAt
  const hasNewUserTask = tasks.some(
    (task) => !isAutoTaskOrigin(task.origin) && Math.max(task.createdAt, task.updatedAt) > suspendedAt,
  )
  return hasNewUserTask ? resetEmptyState(state) : state
}

function normalizeState(
  state: AutonomyState,
  config: AutonomyConfig,
): { state: AutonomyState; changed: boolean } {
  const fingerprint = configFingerprint(config)
  if (state.configFingerprint === fingerprint) return { state, changed: false }
  // 损坏态的安全暂停不能被配置指纹变化自动清除（clearSuspension 会清掉 suspendedReason/safeMode）；
  // 只补指纹使其可落盘为合法记录，恢复必须由用户显式 resume/reset 触发。
  if (state.stateCorrupt === true) {
    return {
      state: { ...state, configFingerprint: fingerprint, noCandidateTicks: 0 },
      changed: true,
    }
  }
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

/**
 * 一拍自主补货（池空时调用）。执行分两段锁：
 * 1) 第一段短锁内读配置/状态、检查是否 busy/suspended、决定是否需要跑 check；
 * 2) check 子进程在锁外执行（避免阻塞其他操作），onCheckProgress 负责租约/心跳脉冲；
 * 3) 第二段锁内重读配置/状态并创建任务，写状态与通知。
 * 坑点：第二段重读配置是因为长 check 期间用户可能修改/暂停锚点或重置状态；任何写回都以第二段
 * 最新状态为准。返回的 created 只是本拍新建任务，不保证 worker 已完成；完成仍由 pipeline 证据决定。
 */
export function replenishAutonomy(options: ReplenishOptions): Effect.Effect<ReplenishResult, CodedError> {
  const clock = options.clock ?? Date.now
  const runner = options.runCheck ?? runShellCheck
  const { storage, store, directory, dataDirectory, lock } = options
  const fenced = () => options.fence !== undefined && !options.fence()
  const fencedResult = (created: readonly Task[] = []): ReplenishResult => ({
    status: "fenced",
    created,
    state: initialAutonomyState(),
    notices: [],
  })

  /**
   * 损坏运行态处理（两段锁共用）：安全侧 suspended、不跑 check/不建任务；首次发现写回合法的安全态
   * 并返回一次性告警，之后保持 suspended 直到用户显式 resume/reset，避免配置变更或进程重启自动解除。
   */
  const handleCorrupt = (normalized: { readonly state: AutonomyState; readonly changed: boolean }) =>
    Effect.gen(function* () {
      const state = normalized.state
      if (state.stateCorrupt !== true) return undefined
      const firstNotice = state.stateCorruptNotified !== true
      const next: AutonomyState = firstNotice ? { ...state, stateCorruptNotified: true } : state
      if (normalized.changed || firstNotice) {
        if (fenced()) return fencedResult()
        yield* writeAutonomyState(storage, directory, next)
      }
      const result: ReplenishResult = {
        status: "suspended",
        created: [],
        state: next,
        notices: firstNotice
          ? [
              {
                level: "warning",
                kind: "workloop.autonomy_state_corrupt",
                title: "Workloop autonomy state corrupt; safe-paused",
                body: `自主运行态损坏/不可读，已按安全侧暂停自动补货（${state.suspendedReason ?? "corrupt state"}）；执行 autonomy resume/reset 可显式恢复。`,
              },
            ]
          : [],
      }
      return result
    })

  const commit = (input: {
    readonly config: AutonomyConfig
    readonly normalized: { readonly state: AutonomyState; readonly changed: boolean }
    readonly tasks: Task[]
    readonly check: CheckResult | undefined
    readonly now: number
  }) =>
    Effect.gen(function* () {
      const { config, normalized, tasks, check, now } = input
      // 第二段锁内仍可能在读配置/任务期间被新实例接管：进入任何写入前再校验一次 fence，
      // 被接管则绝不建任务/覆盖自主状态（不能只在锁入口检查一次）。
      if (fenced()) return fencedResult()
      let state = normalized.state
      const notices: AutonomyNotice[] = []
      const checkFailed = check !== undefined && (check.timedOut || check.exitCode !== 0)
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
          if (fenced()) return fencedResult(created)
          const task = yield* store.add(draft)
          tasks.push(task)
          created.push(task)
        }
        if (created.length > 0) {
          state = resetEmptyState(state)
          if (fenced()) return fencedResult(created)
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
      if (!checkFailed) {
        const decision = nextSelfDraft(config, tasks, {
          directory,
          now,
          safeMode: state.safeMode === true,
        })
        if (decision.kind === "task") {
          if (fenced()) return fencedResult()
          const task = yield* store.add(decision.draft)
          state = {
            ...resetEmptyState(state),
            lastAutoAt: now,
            lastAutoCode: task.code,
            lastFocus: decision.focus,
          }
          if (fenced()) return fencedResult([task])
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
          if (normalized.changed || check !== undefined) {
            if (fenced()) return fencedResult()
            yield* writeAutonomyState(storage, directory, state)
          }
          return emptyResult("cooldown", state)
        }
        if (decision.kind === "rate_limited") {
          // 每日自动任务上限是预算护栏，不是永久停机：保持 enabled/waiting 状态，窗口自然滚动后自动继续补货；
          // 不进入 suspended/SAFE（避免“昨天达到上限，今天仍永久挂起”把自动补货卡死）。
          const steady = state.noCandidateTicks === 0 ? state : { ...state, noCandidateTicks: 0 }
          if (fenced()) return fencedResult()
          if (normalized.changed || check !== undefined || steady !== state) {
            yield* writeAutonomyState(storage, directory, steady)
          }
          return emptyResult("rate_limited", steady)
        }
      }
      const reason = checkFailed
        ? "check 失败但未产出新候选"
        : state.safeMode === true
          ? "SAFE 模式暂停自我迭代补货"
          : "check 通过且 self_improve 未产出或未启用"
      const escalated = escalateNoCandidate(state, config, now, reason)
      if (fenced()) return fencedResult()
      yield* writeAutonomyState(storage, directory, escalated.state)
      const status =
        escalated.state.suspendedAt !== undefined
          ? ("suspended" as const)
          : escalated.state.safeMode === true
            ? ("safe_mode" as const)
            : ("no_candidates" as const)
      return { status, created: [], state: escalated.state, notices: escalated.notices }
    })

  return Effect.gen(function* () {
    const initial = yield* lock.withPermit(
      Effect.gen(function* () {
        if (fenced()) return { kind: "return" as const, result: emptyResult("fenced", initialAutonomyState()) }
        const config = yield* loadConfigSafe(directory, dataDirectory)
        if (!config) return { kind: "return" as const, result: emptyResult("not_configured", initialAutonomyState()) }
        const now = clock()
        const rawState = yield* readAutonomyState(storage, directory)
        const normalized = normalizeState(rawState, config)
        const corrupt = yield* handleCorrupt(normalized)
        if (corrupt !== undefined) return { kind: "return" as const, result: corrupt }
        if (config.status !== "active") {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return { kind: "return" as const, result: emptyResult(config.status, normalized.state) }
        }
        // 人工暂停优先于自动补货：不跑 check、不建任务，直到用户 resume 或 reset。
        if (normalized.state.manualPaused === true) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return { kind: "return" as const, result: emptyResult("paused", normalized.state) }
        }
        const tasks = yield* store.list()
        // 新用户需求（挂起后新增/重试的非自动任务）自动唤醒自动挂起；等用户任务全部完成后自动补货。
        const woken = wakeFromUserTask(normalized.state, tasks)
        if (woken !== normalized.state) {
          normalized.state = woken
          normalized.changed = true
        }
        if (normalized.state.suspendedAt !== undefined) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return { kind: "return" as const, result: emptyResult("suspended", normalized.state) }
        }
        if (tasks.some((task) => task.status === "pending" || task.status === "running")) {
          const reset =
            normalized.state.noCandidateTicks === 0 && normalized.state.safeMode !== true
              ? normalized.state
              : resetEmptyState(normalized.state)
          if (normalized.changed || reset !== normalized.state) {
            yield* writeAutonomyState(storage, directory, reset)
          }
          return { kind: "return" as const, result: emptyResult("busy", reset) }
        }
        // check 未到期时不存在锁外异步窗口：直接在同一段锁内规划/写入，避免第二次全量 store.list 与状态重读。
        if (!checkDue(config, normalized.state, now)) {
          const result = yield* commit({ config, normalized, tasks, check: undefined, now })
          return { kind: "return" as const, result }
        }
        return { kind: "go" as const, config, due: true }
      }),
    )
    if (initial.kind === "return") return initial.result

    let check: CheckResult | undefined
    if (initial.due) {
      check = yield* Effect.promise(() =>
        runner(initial.config.checkCommand, initial.config.checkTimeoutMs, directory, options.onCheckProgress).catch(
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
        if (fenced()) return emptyResult("fenced", initialAutonomyState())
        const config = yield* loadConfigSafe(directory, dataDirectory)
        if (!config) return emptyResult("not_configured", initialAutonomyState())
        const now = clock()
        const rawState = yield* readAutonomyState(storage, directory)
        const normalized = normalizeState(rawState, config)
        const corrupt = yield* handleCorrupt(normalized)
        if (corrupt !== undefined) return corrupt
        const state = normalized.state
        if (config.status !== "active") {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, state)
          return emptyResult(config.status, state)
        }
        if (state.manualPaused === true) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, state)
          return emptyResult("paused", state)
        }
        const tasks = yield* store.list()
        const woken = wakeFromUserTask(state, tasks)
        if (woken !== state) {
          normalized.state = woken
          normalized.changed = true
        }
        if (normalized.state.suspendedAt !== undefined) {
          if (normalized.changed) yield* writeAutonomyState(storage, directory, normalized.state)
          return emptyResult("suspended", normalized.state)
        }
        if (tasks.some((task) => task.status === "pending" || task.status === "running")) {
          const reset =
            normalized.state.noCandidateTicks === 0 && normalized.state.safeMode !== true
              ? normalized.state
              : resetEmptyState(normalized.state)
          if (normalized.changed || reset !== normalized.state)
            yield* writeAutonomyState(storage, directory, reset)
          return emptyResult("busy", reset)
        }
        return yield* commit({ config, normalized, tasks, check, now })
      }),
    )
  })
}
