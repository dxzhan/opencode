import type { HarnessDb } from "../db.js"
import { createApprovalStore } from "../approval.js"
import { memoryLayout } from "../memory.js"
import { createNotificationStore } from "../notify.js"
import {
  autonomyConfigPath,
  corruptAutonomyState,
  initialAutonomyState,
  loadAutonomyConfig,
  pauseAutonomyState,
  readAutonomyState,
  readHeartbeat,
  resumeAutonomyState,
  writeAutonomyState,
  type AutonomyConfig,
  type AutonomyState,
  type WorkloopHeartbeat,
} from "../workloop/autonomy.js"
import {
  readWorkloopControlView,
  workloopControlMessage,
  writeWorkloopControl,
  type WorkloopControlMode,
} from "../workloop/control.js"
import { projectTaskDetail, projectSnapshot, projectTaskSummary, taskStats } from "../workloop/projection.js"
import { createWorkloopStore } from "../workloop/store.js"
import { parseAutonomyConfig } from "../workloop/autonomy.js"
import { pipelinePath, loadPipeline, runDirectory } from "../workloop/pipeline.js"
import { parsePipeline } from "../workloop/toml.js"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Effect, Result } from "effect"

/**
 * workloop service 数据访问层（只通过独立 harness.db 与全局项目记忆目录，不触碰官方数据库/不写项目目录）。
 *
 * 关键约束（给读码审计者）：
 * - 项目发现：从 harness_state 的 `harness/workloop|notify|approval/<encoded>/` key 反解目录；
 *   页面与 API 必须显式传 directory，所有读取/控制动作只作用于该目录，严禁把别项目数据混入。
 * - 写操作：所有控制动作服务端再次校验目录属于已发现项目；危险动作由 HTTP 层强制 CSRF/Origin 与确认/审计。
 * - 降级只读：主 server 离线时 HTTP 层拒绝写操作；读操作仍可读 harness.db（不伪装在线）。
 * - 配置编辑只写全局记忆目录（`<data>/files/memory/projects/<project>/harness/...`），
 *   旧项目 `.ai` 仅作为只读兼容来源；保存前严格校验、备份、原子写并写审计。
 */
export interface WorkloopServiceOptions {
  readonly dataDirectory: string
  readonly stateDirectory: string
}

export interface ProjectInfo {
  readonly directory: string
  readonly name: string
  readonly taskCount: number
  readonly running: number
  readonly blocked: number
  readonly pending: number
  readonly done: number
  readonly lastActivityAt: number
}

const WORKLOOP_PREFIX = "harness/workloop/"
const NOTIFY_PREFIX = "harness/notify/"
const APPROVAL_PREFIX = "harness/approval/"

async function scanAll(db: HarnessDb, prefix: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const out: Array<{ key: string; value: unknown }> = []
      let after: string | undefined
      while (true) {
        const page = yield* db.storage.scan({
          prefix,
          limit: 500,
          ...(after === undefined ? {} : { after }),
        })
        out.push(...page.entries)
        if (page.next === undefined) break
        after = page.next
      }
      return out
    }),
  )
}

function decodeDirectory(segment: string): string | undefined {
  try {
    const value = decodeURIComponent(segment)
    if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) return value
    return undefined
  } catch {
    return undefined
  }
}

function directoryFromKey(key: string, prefix: string): string | undefined {
  if (!key.startsWith(prefix)) return undefined
  const rest = key.slice(prefix.length)
  const segment = rest.split("/")[0]
  if (!segment) return undefined
  return decodeDirectory(segment)
}

export function parseTaskList(entries: ReadonlyArray<{ key: string; value: unknown }>) {
  const tasks = []
  for (const entry of entries) {
    if (!entry.key.includes("/task/")) continue
    const raw = typeof entry.value === "string" ? safeJson(entry.value) : entry.value
    if (raw !== null && typeof raw === "object") tasks.push(raw as Record<string, unknown>)
  }
  return tasks
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isSupportedDirectory(directory: string): boolean {
  return directory.startsWith("/") || /^[A-Za-z]:[\\/]/.test(directory)
}

/**
 * O(1 前缀探测) 判断目录是否属于已发现项目：
 * 管理台每个按项目范围的读/写请求都校验 directory，旧实现每次调用 discoverProjects 全量扫描
 * workloop/notify/approval 三个前缀；这里只按该目录编码后的精确前缀各取 1 行（命中即止），
 * 在保留“该目录在任一数据集下存在任一 key 即算已发现”语义的同时避免按全局数据量放大。
 */
export async function isDiscoveredProject(
  db: Pick<HarnessDb, "storage">,
  directory: string,
): Promise<boolean> {
  if (!isSupportedDirectory(directory)) return false
  const encoded = encodeURIComponent(directory)
  for (const prefix of [
    `${WORKLOOP_PREFIX}${encoded}/`,
    `${NOTIFY_PREFIX}${encoded}/`,
    `${APPROVAL_PREFIX}${encoded}/`,
  ]) {
    const page = await Effect.runPromise(db.storage.scan({ prefix, limit: 1 }))
    if (page.entries.length > 0) return true
  }
  return false
}

export async function discoverProjects(db: HarnessDb): Promise<ProjectInfo[]> {
  const [taskEntries, notifyEntries, approvalEntries] = await Promise.all([
    scanAll(db, WORKLOOP_PREFIX),
    scanAll(db, NOTIFY_PREFIX),
    scanAll(db, APPROVAL_PREFIX),
  ])
  const dirs = new Set<string>()
  for (const entry of taskEntries) {
    const dir = directoryFromKey(entry.key, WORKLOOP_PREFIX)
    if (dir !== undefined) dirs.add(dir)
  }
  for (const entry of notifyEntries) {
    const dir = directoryFromKey(entry.key, NOTIFY_PREFIX)
    if (dir !== undefined) dirs.add(dir)
  }
  for (const entry of approvalEntries) {
    const dir = directoryFromKey(entry.key, APPROVAL_PREFIX)
    if (dir !== undefined) dirs.add(dir)
  }
  const tasksByDir = new Map<string, Array<Record<string, unknown>>>()
  for (const entry of taskEntries) {
    if (!entry.key.includes("/task/")) continue
    const dir = directoryFromKey(entry.key, WORKLOOP_PREFIX)
    if (dir === undefined) continue
    const raw = typeof entry.value === "string" ? safeJson(entry.value) : entry.value
    if (raw === null || typeof raw !== "object") continue
    const task = raw as Record<string, unknown>
    if (task.directory !== dir) continue
    const list = tasksByDir.get(dir) ?? []
    list.push(task)
    tasksByDir.set(dir, list)
  }
  const projects: ProjectInfo[] = []
  for (const directory of dirs) {
    const tasks = tasksByDir.get(directory) ?? []
    const stats = taskStats(tasks as never)
    let lastActivityAt = 0
    for (const task of tasks) {
      const updated = typeof task.updatedAt === "number" ? task.updatedAt : 0
      if (updated > lastActivityAt) lastActivityAt = updated
    }
    const name = directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || directory
    projects.push({
      directory,
      name,
      taskCount: tasks.length,
      running: stats.running,
      blocked: stats.blocked,
      pending: stats.pending,
      done: stats.done,
      lastActivityAt,
    })
  }
  return projects.sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.directory.localeCompare(b.directory))
}

export async function projectSnapshotView(
  db: HarnessDb,
  dataDirectory: string,
  directory: string,
  now = Date.now(),
): Promise<Record<string, unknown>> {
  const store = createWorkloopStore(db.storage, directory)
  const tasks = await Effect.runPromise(store.list())
  const base = projectSnapshot(tasks, directory, now)
  const autonomy = readAutonomyView(db, directory, dataDirectory)
  const control = await Effect.runPromise(readWorkloopControlView(db.storage, directory))
  const notificationStore = createNotificationStore(db.storage, directory)
  const approvals = await Effect.runPromise(
    createApprovalStore(db.storage, directory)
      .list()
      .pipe(Effect.catchCause(() => Effect.succeed([]))),
  )
  const notifications = await Effect.runPromise(
    notificationStore.list().pipe(Effect.catchCause(() => Effect.succeed([]))),
  )
  return {
    directory,
    generatedAt: now,
    tasks: base.tasks,
    stats: base.stats,
    autonomy: {
      configured: autonomy.configured,
      status:
        autonomy.configError !== undefined
          ? "config_error"
          : control.effective !== "enabled"
            ? control.effective
            : autonomy.status,
      control,
      ...(autonomy.config === undefined
        ? {}
        : {
            config: {
              status: autonomy.config.status,
              selfImprove: autonomy.config.selfImprove,
              taskCodePrefix: autonomy.config.taskCodePrefix,
              dailyTaskLimit: autonomy.config.dailyTaskLimit,
              checkIntervalMs: autonomy.config.checkIntervalMs,
              checkCommand: autonomy.config.checkCommand,
              noCandidateLimit: autonomy.config.noCandidateLimit,
              roundDeadlineMs: autonomy.config.roundDeadlineMs,
              ...(autonomy.config.workerAgent === undefined ? {} : { workerAgent: autonomy.config.workerAgent }),
              ...(autonomy.config.workerModel === undefined ? {} : { workerModel: autonomy.config.workerModel }),
            },
          }),
      state: autonomy.state,
      ...(autonomy.heartbeat === undefined ? {} : { heartbeat: autonomy.heartbeat }),
      ...(autonomy.configError === undefined ? {} : { configError: autonomy.configError }),
    },
    notifications: notifications.slice(0, 100),
    unreadNotifications: notifications.filter((item) => item.readAt === undefined).length,
    approvals,
    pendingApprovals: approvals.filter((item) => item.status === "pending" && item.expiresAt > now),
  }
}

export function readAutonomyView(
  db: HarnessDb,
  directory: string,
  dataDirectory: string,
): {
  configured: boolean
  status: string
  config?: AutonomyConfig
  state: AutonomyState
  heartbeat?: WorkloopHeartbeat
  configError?: string
} {
  const state = Effect.runSync(
    readAutonomyState(db.storage, directory).pipe(
      Effect.catchCause(() =>
        Effect.succeed(corruptAutonomyState("读取持久化自主运行态失败，已按安全侧暂停")),
      ),
    ),
  )
  const heartbeat = Effect.runSync(
    readHeartbeat(db.storage, directory).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    ),
  )
  let config: AutonomyConfig | undefined
  let configError: string | undefined
  try {
    config = loadAutonomyConfig(directory, dataDirectory)
  } catch (error) {
    configError = error instanceof Error ? error.message : String(error)
  }
  let status: string
  if (configError !== undefined) status = "config_error"
  else if (config === undefined) {
    if (state.manualPaused === true) status = "paused"
    else if (state.stateCorrupt === true || state.suspendedAt !== undefined) status = "suspended"
    else status = "not_configured"
  } else if (config.status !== "active") status = config.status
  else if (state.manualPaused === true) status = "paused"
  else if (state.stateCorrupt === true || state.suspendedAt !== undefined) status = "suspended"
  else if (state.safeMode === true) status = "safe_mode"
  else status = "active"
  return {
    configured: config !== undefined,
    status,
    ...(config === undefined ? {} : { config }),
    state,
    ...(heartbeat === undefined ? {} : { heartbeat }),
    ...(configError === undefined ? {} : { configError }),
  }
}

export function loopProjectPaths(directory: string, dataDirectory: string) {
  const layout = memoryLayout(dataDirectory, directory)
  const globalPath = join(layout.projectHarness, "loop-project.toml")
  const sourcePath = autonomyConfigPath(directory, dataDirectory)
  return {
    globalPath,
    sourcePath,
    legacy: sourcePath !== globalPath,
    exists: existsSync(sourcePath),
    content: existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : "",
  }
}

export function pipelinePaths(directory: string, dataDirectory: string) {
  const layout = memoryLayout(dataDirectory, directory)
  const globalPath = join(layout.projectHarness, "superagent", "pipeline.toml")
  const sourcePath = pipelinePath(directory, dataDirectory)
  return {
    globalPath,
    sourcePath,
    legacy: sourcePath !== globalPath,
    exists: existsSync(sourcePath),
    content: existsSync(sourcePath) ? readFileSync(sourcePath, "utf8") : "",
  }
}

export function validateLoopProject(content: string) {
  try {
    const config = parseAutonomyConfig(content)
    return { ok: true as const, parsed: config }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
  }
}

export function validatePipeline(content: string) {
  try {
    const parsed = parsePipeline(content)
    return { ok: true as const, parsed }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
  }
}

export function loadTaskDetail(db: HarnessDb, directory: string, code: string) {
  const store = createWorkloopStore(db.storage, directory)
  const tasks = Effect.runSync(store.list())
  const task = tasks.find((item) => item.code === code || item.id === code)
  return task === undefined ? null : projectTaskDetail(task, Date.now())
}

export function taskSummaryFor(db: HarnessDb, directory: string, code: string) {
  const store = createWorkloopStore(db.storage, directory)
  const tasks = Effect.runSync(store.list())
  return tasks.find((item) => item.code === code || item.id === code)
}

export function allTaskDetails(db: HarnessDb, directory: string) {
  const store = createWorkloopStore(db.storage, directory)
  const tasks = Effect.runSync(store.list())
  return tasks.map((task) => projectTaskDetail(task, Date.now()))
}

export async function mutateTask(
  db: HarnessDb,
  directory: string,
  action: "add" | "retry" | "cancel" | "update",
  input: Record<string, unknown>,
): Promise<{ ok: boolean; message: string; task?: unknown }> {
  const store = createWorkloopStore(db.storage, directory)
  try {
    if (action === "add") {
      const code = typeof input.code === "string" ? input.code.trim() : ""
      const brief = typeof input.brief === "string" && input.brief.trim() !== "" ? input.brief : ""
      const title = typeof input.title === "string" ? input.title : code
      if (!code) return { ok: false, message: "新建任务需要 code" }
      if (!brief) return { ok: false, message: "新建任务需要 brief" }
      const task = await Effect.runPromise(
        store.add({
          code,
          title,
          brief,
          origin: "web",
          ...(typeof input.priority === "number" ? { priority: input.priority } : {}),
          ...(Array.isArray(input.dependsOn)
            ? { dependsOn: input.dependsOn.filter((item): item is string => typeof item === "string") }
            : {}),
          ...(typeof input.agent === "string" && input.agent.trim() !== "" ? { agent: input.agent } : {}),
          ...(typeof input.model === "string" && input.model.trim() !== "" ? { model: input.model } : {}),
          ...(typeof input.maxAttempts === "number" ? { maxAttempts: input.maxAttempts } : {}),
        }),
      )
      return { ok: true, message: `已创建任务 ${task.code}`, task: projectTaskSummary(task) }
    }
    const code = typeof input.code === "string" ? input.code.trim() : ""
    if (!code) return { ok: false, message: `${action} 需要 code` }
    if (action === "retry") {
      const task = await Effect.runPromise(store.retry(code))
      return { ok: true, message: `已重试任务 ${task.code}`, task: projectTaskSummary(task) }
    }
    if (action === "cancel") {
      const before = await Effect.runPromise(store.byCode(code))
      if (before.status === "running" && before.sessionID !== undefined) {
        // 由 HTTP 层在主服务在线时先中断会话；这里仅写库取消。调用方保证 server 在线。
      }
      const task = await Effect.runPromise(store.cancel(code))
      return { ok: true, message: `已取消任务 ${task.code}`, task: projectTaskSummary(task) }
    }
    const current = await Effect.runPromise(store.byCode(code))
    if (current.status !== "pending" && current.status !== "blocked") {
      return { ok: false, message: `仅 pending/blocked 任务可编辑（当前 ${current.status}）` }
    }
    if (input.title !== undefined && typeof input.title !== "string") return { ok: false, message: "title 必须是字符串" }
    if (input.brief !== undefined && typeof input.brief !== "string") return { ok: false, message: "brief 必须是字符串" }
    if (input.priority !== undefined && typeof input.priority !== "number") return { ok: false, message: "priority 必须是数字" }
    if (input.dependsOn !== undefined && !Array.isArray(input.dependsOn))
      return { ok: false, message: "dependsOn 必须是字符串数组" }
    if (input.agent !== undefined && typeof input.agent !== "string") return { ok: false, message: "agent 必须是字符串" }
    if (input.model !== undefined && typeof input.model !== "string") return { ok: false, message: "model 必须是字符串" }
    if (input.maxAttempts !== undefined && typeof input.maxAttempts !== "number")
      return { ok: false, message: "maxAttempts 必须是数字" }
    const patch: Record<string, unknown> = {}
    if (typeof input.title === "string" && input.title.trim() !== "") patch.title = input.title.trim()
    if (typeof input.brief === "string" && input.brief.trim() !== "") patch.brief = input.brief
    if (typeof input.priority === "number") patch.priority = input.priority
    if (Array.isArray(input.dependsOn)) {
      patch.dependsOn = input.dependsOn.filter((item): item is string => typeof item === "string")
    }
    if (typeof input.agent === "string" && input.agent.trim() !== "") patch.agent = input.agent.trim()
    if (typeof input.model === "string" && input.model.trim() !== "") patch.model = input.model.trim()
    if (typeof input.maxAttempts === "number") patch.maxAttempts = input.maxAttempts
    if (Object.keys(patch).length === 0) {
      return { ok: false, message: "update_task 至少需要 title/brief/priority/dependsOn/agent/model/maxAttempts 之一" }
    }
    const task = await Effect.runPromise(store.update(current, patch as never))
    return { ok: true, message: `已更新任务 ${task.code}`, task: projectTaskSummary(task) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

export async function setWorkloopControl(
  db: HarnessDb,
  input: {
    readonly scope: "global" | "project"
    readonly directory?: string
    readonly mode: WorkloopControlMode
    readonly actor: string
    readonly reason?: string
  },
): Promise<{ ok: boolean; message: string }> {
  try {
    if (input.scope === "project" && (!input.directory || input.directory.trim() === ""))
      return { ok: false, message: "项目开关需要 directory" }
    await Effect.runPromise(
      writeWorkloopControl(db.storage, {
        scope: input.scope,
        ...(input.scope === "project" ? { directory: input.directory! } : {}),
        mode: input.mode,
        updatedBy: input.actor,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }),
    )
    return { ok: true, message: `${workloopControlMessage(input.mode)}（${input.scope === "global" ? "全局" : input.directory}）` }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 停止 workloop 时把指定项目 running 任务退回 pending，返回成功列表供 HTTP 层中断主 server 会话；
 * 写入失败单独记录在 failed 中，调用方必须暴露而不是伪装成全部停止成功。
 */
export async function requeueRunningTasksForStop(
  db: HarnessDb,
  directory: string,
): Promise<{
  readonly requeued: Array<{ readonly code: string; readonly sessionID?: string }>
  readonly failed: Array<{ readonly code: string; readonly message: string }>
}> {
  const store = createWorkloopStore(db.storage, directory)
  const tasks = await Effect.runPromise(store.list())
  const requeued: Array<{ code: string; sessionID?: string }> = []
  const failed: Array<{ code: string; message: string }> = []
  for (const task of tasks) {
    if (task.status !== "running") continue
    try {
      await Effect.runPromise(store.requeueTask(task, { nextAutoAt: Date.now(), now: Date.now() }))
      requeued.push({ code: task.code, ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }) })
    } catch (error) {
      failed.push({ code: task.code, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { requeued, failed }
}

export async function setAutonomyState(
  db: HarnessDb,
  directory: string,
  action: "pause_autonomy" | "resume_autonomy" | "reset_autonomy",
): Promise<{ ok: boolean; message: string }> {
  try {
    const current = await Effect.runPromise(readAutonomyState(db.storage, directory))
    const next =
      action === "pause_autonomy"
        ? pauseAutonomyState(current, Date.now())
        : action === "resume_autonomy"
          ? resumeAutonomyState(current)
          : initialAutonomyState()
    await Effect.runPromise(writeAutonomyState(db.storage, directory, next))
    return {
      ok: true,
      message:
        action === "pause_autonomy"
          ? "自主补货已暂停"
          : action === "resume_autonomy"
            ? "自主补货已恢复"
            : "自主补货运行态已重置",
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

export async function ackNotifications(
  db: HarnessDb,
  directory: string,
  input: { id?: string; all?: boolean },
): Promise<{ ok: boolean; message: string }> {
  const store = createNotificationStore(db.storage, directory)
  try {
    if (input.all === true) {
      const items = await Effect.runPromise(store.ackAll())
      return { ok: true, message: `已确认 ${items.length} 条通知` }
    }
    if (typeof input.id !== "string" || input.id.trim() === "")
      return { ok: false, message: "ack 需要 id 或 all=true" }
    const item = await Effect.runPromise(store.ack(input.id))
    return { ok: true, message: `已确认通知：${item.title}` }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

export async function decideApproval(
  db: HarnessDb,
  directory: string,
  input: { id: string; decision: "approve" | "deny"; note?: string },
): Promise<{ ok: boolean; message: string }> {
  const store = createApprovalStore(db.storage, directory)
  const outcome = await Effect.runPromise(
    Effect.result(store.decide(input.id, input.decision, input.note, Date.now())),
  )
  if (Result.isFailure(outcome)) {
    return { ok: false, message: outcome.failure instanceof Error ? outcome.failure.message : String(outcome.failure) }
  }
  return { ok: true, message: `${outcome.success.kind} ${outcome.success.status} (${outcome.success.id})` }
}

/**
 * 检查 base 之下到 target 的路径组件：任一组件是符号链接或非目录都拒绝，防止把 `.ai/state`/runs
 * 替换成符号链接后让允许根目录“跟随”到项目/数据目录之外。base 本身可为合法项目路径（允许其祖先含符号链接）。
 */
function hasUnsafePathBelow(base: string, target: string): boolean {
  const basePath = resolve(base)
  const targetPath = resolve(target)
  const rel = relative(basePath, targetPath)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return true
  let current = basePath
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return true
    } catch {
      return true
    }
  }
  return false
}

/** 检查 filePath 的每一级组件（含末级）都不是符号链接，拒绝父目录被替换成符号链接的读取路径。 */
function hasSymlinkComponentOrEscape(root: string, filePath: string): boolean {
  const rootPath = resolve(root)
  const targetPath = resolve(filePath)
  const rel = relative(rootPath, targetPath)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return true
  let current = rootPath
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) return true
    } catch {
      return true
    }
  }
  return false
}

/** 运行日志读取：仅允许读取运行日志根目录内的普通文件，拒绝路径穿越、符号链接（含根目录被替换）与超大文件整读。 */
export function readEvidenceLog(
  db: HarnessDb,
  directory: string,
  code: string,
  stage: string,
  attempt?: number,
  dataDirectory?: string,
  maxBytes = 256 * 1024,
): { ok: true; content: string; truncated: boolean; path: string } | { ok: false; message: string } {
  const detail = loadTaskDetail(db, directory, code)
  if (detail === null) return { ok: false, message: `任务不存在：${code}` }
  const evidence = detail.evidence.find(
    (item) => item.stage === stage && (attempt === undefined || item.attempt === attempt),
  )
  if (evidence === undefined) return { ok: false, message: `未找到证据：${stage}` }
  try {
    const logPath = evidence.logPath
    const fileStat = lstatSync(logPath)
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, message: "日志不可读：不是普通文件或为符号链接" }
    }
    const roots: Array<{ root: string; base: string }> = [
      { root: join(resolve(directory), ".ai", "state", "workloop", "runs"), base: directory },
      ...(dataDirectory === undefined
        ? []
        : [{ root: runDirectory(directory, dataDirectory), base: dataDirectory }]),
    ]
    const candidateReal = realpathSync(logPath)
    const allowed = roots.some(({ root, base }) => {
      if (!existsSync(root)) return false
      if (hasUnsafePathBelow(base, root)) return false
      const baseReal = existsSync(base) ? realpathSync(base) : undefined
      const rootReal = realpathSync(root)
      if (baseReal === undefined) return false
      // 允许根必须仍位于项目/数据目录之下，且日志到根的路径无符号链接组件。
      if (rootReal === baseReal || !rootReal.startsWith(baseReal + sep)) return false
      if (hasSymlinkComponentOrEscape(root, logPath)) return false
      return candidateReal !== rootReal && candidateReal.startsWith(rootReal + sep)
    })
    if (!allowed) return { ok: false, message: "日志路径超出允许的运行日志目录" }
    const limit = Math.max(0, Math.min(1024 * 1024, Math.floor(maxBytes)))
    const fd = openSync(candidateReal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let content: string
    let truncated: boolean
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) return { ok: false, message: "日志不可读：不是普通文件" }
      truncated = stat.size > limit
      const start = truncated ? Math.max(0, stat.size - limit) : 0
      const length = stat.size - start
      const buffer = Buffer.alloc(length)
      let offset = 0
      while (offset < length) {
        const bytesRead = readSync(fd, buffer, offset, length - offset, start + offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      content = buffer.subarray(0, offset).toString("utf8")
    } finally {
      closeSync(fd)
    }
    return { ok: true, content, truncated, path: logPath }
  } catch (error) {
    return { ok: false, message: `日志不可读：${error instanceof Error ? error.message : String(error)}` }
  }
}

export function pipelineConfigView(directory: string, dataDirectory: string) {
  try {
    const config = loadPipeline(directory, dataDirectory)
    return { ok: true as const, config: config ?? null }
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
  }
}

export function evaluationsDirectory(dataDirectory: string): string {
  return join(dataDirectory, "harness", "evaluation", "reports")
}

export function listEvaluationReports(dataDirectory: string) {
  const root = evaluationsDirectory(dataDirectory)
  if (!existsSync(root)) return []
  const readReport = (path: string): string | undefined => {
    try {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined
      return readFileSync(path, "utf8")
    } catch {
      return undefined
    }
  }
  const entries = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = join(root, entry.name)
      const jsonText = readReport(join(dir, "evaluation-report.json"))
      const mdText = readReport(join(dir, "evaluation-report.md"))
      let summary: unknown
      let mtime = 0
      try {
        mtime = statSync(dir).mtimeMs
      } catch {
        // 忽略瞬时消失
      }
      if (jsonText !== undefined) {
        try {
          summary = JSON.parse(jsonText)
        } catch {
          summary = undefined
        }
      }
      return {
        name: entry.name,
        path: dir,
        generatedAt: mtime,
        hasMarkdown: mdText !== undefined,
        hasJson: jsonText !== undefined,
        summary,
      }
    })
  return entries.sort((a, b) => b.generatedAt - a.generatedAt).slice(0, 100)
}

/**
 * 读取单个评估报告（供 TUI RPC 复用）：限制单层报告目录名、拒绝符号链接与目录逃逸，
 * 只读 `evaluation-report.json/.md`；失败显式返回 ok=false，不伪装空报告。
 */
export function readEvaluationReport(
  dataDirectory: string,
  name: string,
):
  | { readonly ok: true; readonly name: string; readonly json: unknown; readonly markdown: string | null }
  | { readonly ok: false; readonly message: string } {
  if (!name || basename(name) !== name) return { ok: false, message: "非法报告名" }
  const root = evaluationsDirectory(dataDirectory)
  const dir = join(root, name)
  const dirStat = (() => {
    try {
      return lstatSync(dir)
    } catch {
      return undefined
    }
  })()
  if (dirStat === undefined) return { ok: false, message: "报告不存在" }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return { ok: false, message: "非法报告目录" }
  const rootReal = existsSync(root) ? realpathSync(root) : undefined
  const dirReal = realpathSync(dir)
  if (rootReal === undefined || dirReal === rootReal || !dirReal.startsWith(rootReal + sep))
    return { ok: false, message: "报告目录越界" }
  const readReportFile = (path: string): string | undefined => {
    try {
      const stat = lstatSync(path)
      if (stat.isSymbolicLink() || !stat.isFile()) return undefined
      return readFileSync(path, "utf8")
    } catch {
      return undefined
    }
  }
  const jsonText = readReportFile(join(dir, "evaluation-report.json"))
  const markdownText = readReportFile(join(dir, "evaluation-report.md"))
  let json: unknown = null
  if (jsonText !== undefined) {
    try {
      json = JSON.parse(jsonText)
    } catch {
      json = null
    }
  }
  return { ok: true, name, json, markdown: markdownText ?? null }
}

export function memoryLayoutFor(dataDirectory: string, directory: string) {
  return memoryLayout(dataDirectory, directory)
}
