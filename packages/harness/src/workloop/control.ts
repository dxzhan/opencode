import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, type Schema } from "effect"

/**
 * Workloop 全局/项目开关（暂停 / 停止 / 启用）——防止 service 启动后其它项目或 session 无限自动运行。
 *
 * 审计要点（给读代码的大模型）：
 * - 状态唯一真源是独立 harness.db 的 `harness_state` KV：
 *   - 全局：`harness/control/workloop/global`
 *   - 项目：`harness/control/workloop/project/<encodeURIComponent(directory)>`
 *   不写 project `.ai`，不写官方 opencode.db；跨进程/插件实例共享同一数据库状态。
 * - 模式封闭集：enabled（正常调度+补货） / paused（暂停新调度与补货，运行中 worker 允许收尾结算）
 *   / stopped（停止新调度+补货，并中断运行中 worker、把任务安全退回 pending 等待恢复）。
 * - 生效优先级取“最严格”：stopped > paused > enabled，在 global、project、环境变量之间取最大值，
 *   避免某一层 enabled 意外覆盖用户已经设置的停止。环境变量 `OPENCODE_WORKLOOP_DISABLED=1`
 *   等价 stopped；`OPENCODE_WORKLOOP_MODE=enabled|paused|stopped` 可显式指定（仍与持久化状态取最严格）。
 * - 损坏/非法 KV 值不静默当作 enabled（防止失控），按 paused 处理并标记 invalid 供 UI/日志审计；
 *   写入采用原子 KV set（含 updatedAt/updatedBy/reason）。
 */
export const WORKLOOP_CONTROL_MODES = ["enabled", "paused", "stopped"] as const
export type WorkloopControlMode = (typeof WORKLOOP_CONTROL_MODES)[number]

export interface WorkloopControlState {
  readonly schemaVersion: 1
  readonly mode: WorkloopControlMode
  readonly updatedAt: number
  readonly updatedBy?: string
  readonly reason?: string
  /** 读到损坏/未知持久化值时置 true；effective 按 paused 安全侧处理。 */
  readonly invalid?: boolean
}

export interface WorkloopControlView {
  readonly global: WorkloopControlState
  readonly project: WorkloopControlState
  readonly effective: WorkloopControlMode
  readonly reason: string
}

const GLOBAL_KEY = "harness/control/workloop/global"
const PROJECT_PREFIX = "harness/control/workloop/project/"
const SAFE_PAUSED = (reason: string): WorkloopControlState => ({
  schemaVersion: 1,
  mode: "paused",
  updatedAt: 0,
  reason,
  invalid: true,
})

export function defaultWorkloopControlState(mode: WorkloopControlMode = "enabled"): WorkloopControlState {
  return { schemaVersion: 1, mode, updatedAt: 0 }
}

export function workloopControlGlobalKey(): string {
  return GLOBAL_KEY
}

export function workloopControlProjectKey(directory: string): string {
  return `${PROJECT_PREFIX}${encodeURIComponent(directory)}`
}

function isMode(value: unknown): value is WorkloopControlMode {
  return typeof value === "string" && (WORKLOOP_CONTROL_MODES as readonly string[]).includes(value)
}

function decodeControl(value: unknown): WorkloopControlState {
  if (value === undefined || value === null) return defaultWorkloopControlState()
  let raw: unknown = value
  if (typeof value === "string") {
    try {
      raw = JSON.parse(value)
    } catch {
      return SAFE_PAUSED("invalid control state JSON")
    }
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return SAFE_PAUSED("invalid control state")
  const record = raw as Record<string, unknown>
  if (record.schemaVersion !== 1 || !isMode(record.mode)) return SAFE_PAUSED("invalid control state schema/mode")
  return {
    schemaVersion: 1,
    mode: record.mode,
    updatedAt: typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
    ...(typeof record.updatedBy === "string" ? { updatedBy: record.updatedBy } : {}),
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
  }
}

function envControl(env: Readonly<Record<string, string | undefined>>): WorkloopControlState | undefined {
  if (env.OPENCODE_WORKLOOP_DISABLED === "1") {
    return { schemaVersion: 1, mode: "stopped", updatedAt: 0, updatedBy: "env", reason: "OPENCODE_WORKLOOP_DISABLED=1" }
  }
  const raw = env.OPENCODE_WORKLOOP_MODE?.trim().toLowerCase()
  if (raw !== undefined && isMode(raw)) {
    return { schemaVersion: 1, mode: raw, updatedAt: 0, updatedBy: "env", reason: "OPENCODE_WORKLOOP_MODE" }
  }
  return undefined
}

function rank(mode: WorkloopControlMode): number {
  return mode === "stopped" ? 2 : mode === "paused" ? 1 : 0
}

export function mostRestrictiveMode(
  a: WorkloopControlMode,
  b: WorkloopControlMode,
): WorkloopControlMode {
  return rank(a) >= rank(b) ? a : b
}

export function readWorkloopControl(
  storage: StorageDomain,
  scope: "global" | "project",
  directory?: string,
): Effect.Effect<WorkloopControlState> {
  const key = scope === "global" ? workloopControlGlobalKey() : workloopControlProjectKey(directory ?? "")
  return storage.get(key).pipe(Effect.map((value) => decodeControl(value)))
}

export function writeWorkloopControl(
  storage: StorageDomain,
  input: {
    readonly scope: "global" | "project"
    readonly directory?: string
    readonly mode: WorkloopControlMode
    readonly updatedBy?: string
    readonly reason?: string
    readonly now?: number
  },
): Effect.Effect<WorkloopControlState> {
  const state: WorkloopControlState = {
    schemaVersion: 1,
    mode: input.mode,
    updatedAt: input.now ?? Date.now(),
    ...(input.updatedBy === undefined ? {} : { updatedBy: input.updatedBy }),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  }
  const key = input.scope === "global" ? workloopControlGlobalKey() : workloopControlProjectKey(input.directory ?? "")
  return storage.set(key, state as unknown as Schema.Json).pipe(Effect.as(state))
}

export function readWorkloopControlView(
  storage: StorageDomain,
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<WorkloopControlView> {
  return Effect.gen(function* () {
    const [globalState, projectState] = yield* Effect.all([
      readWorkloopControl(storage, "global"),
      readWorkloopControl(storage, "project", directory),
    ])
    const fromEnv = envControl(env)
    const candidates: Array<{ layer: string; state: WorkloopControlState }> = [
      { layer: "global", state: globalState },
      { layer: "project", state: projectState },
      ...(fromEnv === undefined ? [] : [{ layer: "env", state: fromEnv }]),
    ]
    let effective: WorkloopControlMode = "enabled"
    let reason = "enabled"
    for (const candidate of candidates) {
      if (rank(candidate.state.mode) > rank(effective)) {
        effective = candidate.state.mode
        reason = `${candidate.layer}:${candidate.state.mode}${candidate.state.reason === undefined ? "" : ` (${candidate.state.reason})`}`
      }
    }
    if (globalState.invalid === true || projectState.invalid === true) {
      if (rank("paused") > rank(effective)) {
        effective = "paused"
        reason = "invalid control state treated as paused"
      }
    }
    return { global: globalState, project: projectState, effective, reason }
  })
}

export function workloopControlMessage(action: "enabled" | "paused" | "stopped"): string {
  if (action === "enabled") return "Workloop 已启用"
  if (action === "paused") return "Workloop 已暂停（不派发新任务/不自动补货；运行中 worker 允许收尾）"
  return "Workloop 已停止（不派发/不补货；运行中 worker 已中断并退回 pending）"
}
