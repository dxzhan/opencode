import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * workloop service 状态文件契约（给 CLI/TUI/测试共用，单一真源）。
 *
 * 设计要点（审计者先看这里）：
 * - 状态文件放在 `<global.state>/workloop-service.json`（随 `opencode workloop status/open` 和 TUI 读取），
 *   与主服务 `service.json` 同目录但不混用；主服务注册文件格式保持不变。
 * - 子进程只绑定 127.0.0.1（本机免登录），默认端口 49375（可被 `--port` 或 env `OPENCODE_WORKLOOP_PORT` 覆盖）。
 * - 写入采用同目录临时文件 + rename 原子替换，权限 0600；读失败/坏 JSON 返回 undefined（调用方显式报告，不猜）。
 * - `mainServerOnline` 是写操作安全门槛：主 server 离线时管理台降级只读；该字段由服务进程周期探测写入。
 */
export const WORKLOOP_SERVICE_STATE_SCHEMA_VERSION = 1
export const WORKLOOP_SERVICE_DEFAULT_PORT = 49375
export const WORKLOOP_SERVICE_STATE_FILE = "workloop-service.json"

export type WorkloopServiceStatus = "starting" | "ready" | "degraded" | "stopped"

export interface WorkloopServiceState {
  readonly schemaVersion: 1
  readonly id: string
  readonly version: string
  readonly hostname: string
  readonly port: number
  readonly url: string
  readonly pid: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly status: WorkloopServiceStatus
  readonly error?: string
  readonly restartCount?: number
  readonly parentPid?: number
  readonly dataDirectory?: string
  readonly mainServerOnline?: boolean
}

export function workloopServiceStatePath(stateDirectory: string): string {
  return join(stateDirectory, WORKLOOP_SERVICE_STATE_FILE)
}

export function mainServiceRegistrationPath(stateDirectory: string): string {
  return join(stateDirectory, "service.json")
}

export function workloopServiceURL(hostname: string, port: number): string {
  const host = hostname.includes(":") ? `[${hostname}]` : hostname
  return `http://${host}:${port}`
}

export function readWorkloopServiceState(stateDirectory: string): WorkloopServiceState | undefined {
  const path = workloopServiceStatePath(stateDirectory)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkloopServiceState>
    if (
      parsed.schemaVersion !== WORKLOOP_SERVICE_STATE_SCHEMA_VERSION ||
      typeof parsed.id !== "string" ||
      typeof parsed.url !== "string" ||
      typeof parsed.hostname !== "string" ||
      typeof parsed.port !== "number" ||
      typeof parsed.pid !== "number" ||
      typeof parsed.startedAt !== "number" ||
      typeof parsed.status !== "string"
    )
      return undefined
    return parsed as WorkloopServiceState
  } catch {
    return undefined
  }
}

export function writeWorkloopServiceState(
  stateDirectory: string,
  state: WorkloopServiceState,
): WorkloopServiceState {
  const path = workloopServiceStatePath(stateDirectory)
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // 失败清理不覆盖原始写入错误。
    }
    throw error
  }
  return state
}

export function removeWorkloopServiceState(stateDirectory: string): void {
  try {
    rmSync(workloopServiceStatePath(stateDirectory), { force: true })
  } catch {
    // 清理状态文件失败不抛错，下次启动覆盖即可。
  }
}

export interface WorkloopServiceProbe {
  readonly ok: boolean
  readonly status?: number
  readonly body?: unknown
  readonly error?: string
}

/** 探测 workloop service 健康端点；超时/连接失败返回 ok=false 与原因，不伪装在线。 */
export async function probeWorkloopService(
  url: string,
  timeoutMs = 2_000,
): Promise<WorkloopServiceProbe> {
  try {
    const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(timeoutMs) })
    const body = await response.json().catch(() => undefined)
    return { ok: response.ok, status: response.status, body }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 读取主 opencode 服务注册信息（只读；用于管理台探测主服务在线与中断 worker 会话）。 */
export interface MainServiceRegistration {
  readonly url: string
  readonly password?: string
  readonly pid?: number
  readonly version?: string
  readonly id?: string
}

export function readMainServiceRegistration(stateDirectory: string): MainServiceRegistration | undefined {
  const path = mainServiceRegistrationPath(stateDirectory)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<MainServiceRegistration>
    if (typeof parsed.url !== "string" || parsed.url.trim() === "") return undefined
    return {
      url: parsed.url,
      ...(typeof parsed.password === "string" ? { password: parsed.password } : {}),
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
      ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
    }
  } catch {
    return undefined
  }
}

export function mainServiceAuthHeaders(
  registration: MainServiceRegistration | undefined,
): Record<string, string> {
  if (registration?.password === undefined) return {}
  return {
    authorization: `Basic ${Buffer.from(`opencode:${registration.password}`).toString("base64")}`,
  }
}

/** 探测主 opencode server 是否在线（GET /api/info）。只返回布尔与原因，不缓存状态。 */
export async function probeMainServer(
  stateDirectory: string,
  timeoutMs = 1_500,
): Promise<{ readonly online: boolean; readonly url?: string; readonly reason?: string }> {
  const registration = readMainServiceRegistration(stateDirectory)
  if (registration === undefined) return { online: false, reason: "service.json not found" }
  try {
    const response = await fetch(new URL("/api/info", registration.url), {
      headers: mainServiceAuthHeaders(registration),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) return { online: false, url: registration.url, reason: `HTTP ${response.status}` }
    return { online: true, url: registration.url }
  } catch (error) {
    return {
      online: false,
      url: registration.url,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
