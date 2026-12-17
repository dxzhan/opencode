import { randomBytes, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, join, sep } from "node:path"
import { Effect } from "effect"
import { openHarnessDbAt, type ServiceEvent } from "../db.js"
import { createWorkloopStore } from "../workloop/store.js"
import { WORKLOOP_SESSION_SOURCE } from "../workloop/model-select.js"
import { normalizeTimelineEvent, normalizeTimelineMessages } from "./session-timeline.js"
import {
  ackNotifications,
  decideApproval,
  discoverProjects,
  evaluationsDirectory,
  isDiscoveredProject,
  listEvaluationReports,
  loadTaskDetail,
  mutateTask,
  projectSnapshotView,
  readEvidenceLog,
  readAutonomyView,
  requeueRunningTasksForStop,
  setAutonomyState,
  setWorkloopControl,
  taskSummaryFor,
} from "./store.js"
import { readWorkloopConfig, writeWorkloopConfig, type WorkloopConfigFile } from "./config-store.js"
import {
  mainServiceAuthHeaders,
  probeMainServer,
  readMainServiceRegistration,
  readWorkloopServiceState,
  removeWorkloopServiceState,
  workloopServiceURL,
  writeWorkloopServiceState,
  WORKLOOP_SERVICE_DEFAULT_PORT,
  WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
  type WorkloopServiceState,
} from "./state.js"
import { renderWorkloopHtml } from "./html.js"

/**
 * workloop service HTTP 管理台（独立子进程，随 opencode service 启动/停止）。
 *
 * 安全与边界（审计重点）：
 * - 只绑定 loopback（默认 127.0.0.1:49375）；本机免登录，但所有写请求必须带页面注入的随机 CSRF token
 *   （`X-WL-CSRF`）并校验 Origin/Host 为 loopback；跨站页面无法读取 HTML 中的 token，避免 CSRF。
 * - 主 opencode server 离线时所有写操作返回 503 明确提示，只保留 harness.db 只读观测（降级只读）。
 * - 目录参数只允许已发现项目（discoverProjects）；日志读取仅限任务 evidence 声明的 logPath；
 *   评估报告读取仅限 reports 目录单层文件名；配置写入仅限全局记忆目录 targetPath。
 * - 所有写操作写 harness_service_audit 审计 + harness_service_event 事件；危险动作由前端二次确认。
 * - 不把任何运行态写入项目目录，不修改官方 opencode.db。
 */
export interface WorkloopServiceServerOptions {
  readonly dataDirectory: string
  readonly stateDirectory: string
  readonly version: string
  readonly hostname?: string
  readonly port?: number
  readonly parentPid?: number
  readonly pollMs?: number
  readonly metricIntervalMs?: number
  readonly mainServerProbeMs?: number
  readonly csrfToken?: string
}

export interface WorkloopServiceServer {
  readonly url: string
  readonly port: number
  readonly csrfToken: string
  readonly close: () => Promise<void>
}

interface SseClient {
  readonly response: ServerResponse
  readonly directory?: string
  /** 设置后仅接收该会话的实时时间线事件，避免把全部会话增量广播给每个页面。 */
  readonly sessionID?: string
}

interface CollectorTask {
  readonly directory: string
  readonly code: string
  readonly status: string
  readonly blockedReason?: string
  readonly attempts: number
}

function safeParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function readBody(request: IncomingMessage, limit = 1_000_000): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > limit) return undefined
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  })
  response.end(text)
}

function loopbackHost(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false
  const match = /^(?:\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(hostHeader.trim())
  if (match === null) return false
  if (match[1] === undefined) return true
  const port = Number(match[1])
  return port >= 1 && port <= 65535
}

function loopbackOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true
  return (
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`
  )
}

function collectorSnapshot(entries: ReadonlyArray<{ key: string; value: unknown }>): Map<string, CollectorTask> {
  const out = new Map<string, CollectorTask>()
  for (const entry of entries) {
    if (!entry.key.includes("/task/")) continue
    const raw = typeof entry.value === "string" ? safeParseJson(entry.value) : entry.value
    if (raw === null || typeof raw !== "object") continue
    const task = raw as Record<string, unknown>
    if (
      typeof task.directory !== "string" ||
      typeof task.code !== "string" ||
      typeof task.status !== "string" ||
      typeof task.attempts !== "number"
    )
      continue
    out.set(`${task.directory}\u0000${task.code}`, {
      directory: task.directory,
      code: task.code,
      status: task.status,
      attempts: task.attempts,
      ...(typeof task.blockedReason === "string" ? { blockedReason: task.blockedReason } : {}),
    })
  }
  return out
}

export async function startWorkloopServiceServer(
  options: WorkloopServiceServerOptions,
): Promise<WorkloopServiceServer> {
  const hostname = options.hostname ?? "127.0.0.1"
  const requestedPort = options.port ?? Number(process.env.OPENCODE_WORKLOOP_PORT ?? WORKLOOP_SERVICE_DEFAULT_PORT)
  const csrfToken = options.csrfToken ?? randomBytes(24).toString("base64url")
  const id = randomUUID()
  const startedAt = Date.now()
  const db = openHarnessDbAt(options.dataDirectory)
  const pollMs = Math.max(200, options.pollMs ?? 1_000)
  const metricIntervalMs = Math.max(pollMs, options.metricIntervalMs ?? 15_000)
  const mainServerProbeMs = Math.max(500, options.mainServerProbeMs ?? 3_000)
  const clients = new Set<SseClient>()
  let mainServerOnline = false
  let mainServerReason: string | undefined
  let lastCollector = new Map<string, CollectorTask>()
  const lastMetricAt = new Map<string, number>()
  let closed = false
  // 主 server `/api/event` 的上游订阅：只做内存转发（脱敏/截断），绝不写入 harness.db。
  let upstreamAbort: AbortController | undefined
  let upstreamRunning = false
  let upstreamRetryTimer: ReturnType<typeof setTimeout> | undefined
  let port = requestedPort
  let url = workloopServiceURL(hostname, port)
  let server: Server | undefined

  const writeState = (status: WorkloopServiceState["status"], error?: string) => {
    try {
      writeWorkloopServiceState(options.stateDirectory, {
        schemaVersion: WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
        id,
        version: options.version,
        hostname,
        port,
        url,
        pid: process.pid,
        startedAt,
        updatedAt: Date.now(),
        status,
        ...(error === undefined ? {} : { error }),
        ...(options.parentPid === undefined ? {} : { parentPid: options.parentPid }),
        dataDirectory: options.dataDirectory,
        mainServerOnline,
      })
    } catch {
      // 状态文件写入失败不阻塞 HTTP 服务；CLI/TUI 会通过 health 探测发现异常。
    }
  }

  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of clients) {
      if (event === "refresh" && client.directory !== undefined && data !== undefined) {
        const target = (data as { directory?: string; all?: boolean }).directory
        if (target !== undefined && target !== client.directory) continue
      }
      if (event === "session") {
        // 只给显式订阅会话时间线的连接推送 session 增量；普通刷新连接不接收高频流。
        if (client.sessionID === undefined) continue
        const target = (data as { sessionID?: string }).sessionID
        if (target !== undefined && target !== client.sessionID) continue
      }
      try {
        client.response.write(payload)
      } catch {
        clients.delete(client)
      }
    }
  }

  /**
   * 主 server JSON 只读代理：统一走 service.json 里的 Basic 凭证与超时；上游错误显式返回
   * { ok:false, status, message }，不把 4xx/5xx 伪装成空数据。
   */
  const mainFetchJson = async (
    path: string,
    timeoutMs = 10_000,
  ): Promise<{ ok: true; data: unknown } | { ok: false; status: number; message: string }> => {
    const registration = readMainServiceRegistration(options.stateDirectory)
    if (registration === undefined)
      return { ok: false, status: 503, message: "主 opencode 服务注册信息缺失" }
    try {
      const response = await fetch(new URL(path, registration.url), {
        headers: { ...mainServiceAuthHeaders(registration), accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      const parsed = safeParseJson(text)
      if (!response.ok) {
        const upstreamMessage =
          parsed !== null && typeof parsed === "object" && "message" in parsed
            ? String((parsed as { message?: unknown }).message ?? "")
            : ""
        return {
          ok: false,
          status: response.status,
          message: upstreamMessage || `主服务 HTTP ${response.status}`,
        }
      }
      if (parsed === undefined) return { ok: false, status: 502, message: "主服务响应不是合法 JSON" }
      return { ok: true, data: parsed }
    } catch (error) {
      return {
        ok: false,
        status: 502,
        message: `读取主服务失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  /** 校验会话确实属于当前项目目录，防止通过 directory 参数读取其它项目会话。 */
  const sessionBelongsToDirectory = async (sessionID: string, directory: string): Promise<boolean> => {
    const result = await mainFetchJson(`/api/session/${encodeURIComponent(sessionID)}`)
    if (!result.ok) return false
    const data =
      result.data !== null && typeof result.data === "object" && "data" in result.data
        ? (result.data as { data?: unknown }).data
        : undefined
    if (data === null || typeof data !== "object") return false
    const location = (data as { location?: unknown }).location
    if (location === null || typeof location !== "object") return false
    const sessionDirectory = (location as { directory?: unknown }).directory
    return typeof sessionDirectory === "string" && sessionDirectory.replace(/[\\/]+$/, "") === directory.replace(/[\\/]+$/, "")
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  /**
   * 上游事件泵：订阅主 server `/api/event`，把 session.* 事件归一化后经 SSE 推给订阅了
   * sessionID 的客户端（只内存转发、不落库）。主服务离线/断线时自动退避重连；关闭服务时 abort。
   */
  const startUpstreamEvents = () => {
    if (closed || upstreamRunning || !mainServerOnline) return
    upstreamRunning = true
    const run = async () => {
      while (!closed && mainServerOnline) {
        const registration = readMainServiceRegistration(options.stateDirectory)
        if (registration === undefined) break
        const controller = new AbortController()
        upstreamAbort = controller
        try {
          const response = await fetch(new URL("/api/event", registration.url), {
            headers: { ...mainServiceAuthHeaders(registration), accept: "text/event-stream" },
            signal: controller.signal,
          })
          if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
          const reader = response.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""
          while (!closed) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n")
            let boundary = buffer.indexOf("\n\n")
            while (boundary >= 0) {
              const block = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + 2)
              boundary = buffer.indexOf("\n\n")
              const dataLines = block
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart())
              if (dataLines.length === 0) continue
              const parsed = safeParseJson(dataLines.join("\n"))
              if (parsed === undefined) continue
              const event = normalizeTimelineEvent(parsed)
              if (event !== undefined) broadcast("session", event)
            }
          }
        } catch {
          // 断线/主服务重启/主动 abort 都按退避重连处理，不向浏览器伪造成功事件。
        } finally {
          if (upstreamAbort === controller) upstreamAbort = undefined
        }
        if (closed || !mainServerOnline) break
        await sleep(1_000)
      }
      upstreamRunning = false
    }
    void run().finally(() => {
      upstreamRunning = false
      if (!closed && mainServerOnline) {
        upstreamRetryTimer = setTimeout(() => {
          upstreamRetryTimer = undefined
          startUpstreamEvents()
        }, 1_000)
      }
    })
  }

  const stopUpstreamEvents = () => {
    if (upstreamRetryTimer !== undefined) {
      clearTimeout(upstreamRetryTimer)
      upstreamRetryTimer = undefined
    }
    upstreamAbort?.abort()
    upstreamAbort = undefined
  }

  const refreshMain = async (broadcastChange = true) => {
    const previous = mainServerOnline
    const probe = await probeMainServer(options.stateDirectory)
    mainServerOnline = probe.online
    mainServerReason = probe.reason
    writeState("ready")
    if (mainServerOnline) startUpstreamEvents()
    else stopUpstreamEvents()
    if (broadcastChange && previous !== mainServerOnline) {
      db.service.appendEvent({
        projectDirectory: "",
        kind: "service.main_server",
        level: mainServerOnline ? "info" : "warning",
        message: mainServerOnline ? "主 opencode 服务已上线，写操作可用" : `主 opencode 服务离线（${probe.reason ?? "unknown"}），管理台降级只读`,
      })
      broadcast("refresh", { all: true })
    }
  }

  const scanTaskEntries = async () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const out: Array<{ key: string; value: unknown }> = []
        let after: string | undefined
        while (true) {
          const page = yield* db.storage.scan({
            prefix: "harness/workloop/",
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

  const collect = async () => {
    if (closed) return
    const now = Date.now()
    const entries = await scanTaskEntries()
    const next = collectorSnapshot(entries)
    for (const [key, task] of next) {
      const previous = lastCollector.get(key)
      if (previous === undefined) {
        db.service.appendEvent({
          projectDirectory: task.directory,
          taskCode: task.code,
          kind: "task.created",
          level: "info",
          message: `新建任务 ${task.code}（${task.status}）`,
          data: { status: task.status, attempts: task.attempts },
        })
        broadcast("event", { directory: task.directory })
        broadcast("refresh", { directory: task.directory })
        continue
      }
      if (previous.status !== task.status) {
        const level =
          task.status === "blocked" ? "error" : task.status === "running" ? "info" : task.status === "done" ? "info" : "warning"
        db.service.appendEvent({
          projectDirectory: task.directory,
          taskCode: task.code,
          kind: "task.status",
          level,
          message: `${task.code} 状态 ${previous.status} → ${task.status}${
            task.blockedReason === undefined ? "" : `（${task.blockedReason}）`
          }`,
          data: { from: previous.status, to: task.status, blockedReason: task.blockedReason ?? null },
        })
        broadcast("event", { directory: task.directory })
        broadcast("refresh", { directory: task.directory })
      } else if (previous.blockedReason !== task.blockedReason && task.blockedReason !== undefined) {
        db.service.appendEvent({
          projectDirectory: task.directory,
          taskCode: task.code,
          kind: "task.blocked_reason",
          level: "warning",
          message: `${task.code} 阻塞原因更新：${task.blockedReason}`,
          data: { blockedReason: task.blockedReason },
        })
        broadcast("refresh", { directory: task.directory })
      }
    }
    for (const [key, previous] of lastCollector) {
      if (next.has(key)) continue
      db.service.appendEvent({
        projectDirectory: previous.directory,
        taskCode: previous.code,
        kind: "task.removed",
        level: "info",
        message: `任务 ${previous.code} 已从存储中移除/裁剪`,
      })
      broadcast("refresh", { directory: previous.directory })
    }
    lastCollector = next

    // 心跳/状态趋势采样：按项目每 metricIntervalMs 落一条，保留 14 天。
    const projectDirs = new Set<string>()
    for (const task of next.values()) projectDirs.add(task.directory)
    const heartbeats = entries.filter((entry) => entry.key.endsWith("/autonomy/heartbeat"))
    for (const entry of heartbeats) {
      const rest = entry.key.slice("harness/workloop/".length)
      const segment = rest.split("/")[0]
      if (segment === undefined) continue
      try {
        const dir = decodeURIComponent(segment)
        if (dir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(dir)) projectDirs.add(dir)
      } catch {
        // 忽略损坏 key
      }
    }
    for (const directory of projectDirs) {
      const last = lastMetricAt.get(directory) ?? 0
      if (now - last < metricIntervalMs) continue
      lastMetricAt.set(directory, now)
      try {
        const store = createWorkloopStore(db.storage, directory)
        const tasks = await Effect.runPromise(store.list())
        const view = readAutonomyView(db, directory, options.dataDirectory)
        for (const [name, value] of [
          ["running", tasks.filter((task) => task.status === "running").length],
          ["pending", tasks.filter((task) => task.status === "pending").length],
          ["blocked", tasks.filter((task) => task.status === "blocked").length],
          ["done", tasks.filter((task) => task.status === "done").length],
          ["heartbeat_tick", view.heartbeat?.tick ?? 0],
        ] as const) {
          db.service.appendMetric({ projectDirectory: directory, name, value, at: now })
        }
      } catch {
        // 单个项目采样失败不中断其它项目
      }
    }
  }

  const checkWriteAllowed = (response: ServerResponse): boolean => {
    if (!mainServerOnline) {
      sendJson(response, 503, { ok: false, message: "主 opencode 服务离线，管理台当前只读" })
      return false
    }
    return true
  }

  const requireWriteAuth = (request: IncomingMessage, response: ServerResponse): boolean => {
    if (!loopbackHost(request.headers.host) || !loopbackOrigin(request.headers.origin, port)) {
      sendJson(response, 403, { ok: false, message: "拒绝非本机/跨源写请求" })
      return false
    }
    const token = request.headers["x-wl-csrf"]
    if (typeof token !== "string" || token !== csrfToken) {
      sendJson(response, 403, { ok: false, message: "CSRF token 校验失败，请刷新页面重试" })
      return false
    }
    return true
  }

  const interruptRunningSession = async (directory: string, code: string) => {
    const task = taskSummaryFor(db, directory, code)
    if (task === undefined) return { ok: false as const, message: `任务不存在：${code}` }
    if (task.status !== "running" || task.sessionID === undefined) return { ok: true as const }
    const registration = readMainServiceRegistration(options.stateDirectory)
    if (registration === undefined) return { ok: false as const, message: "主服务注册信息缺失，无法中断 worker 会话" }
    try {
      const response = await fetch(
        new URL(`/api/session/${encodeURIComponent(task.sessionID)}/interrupt`, registration.url),
        {
          method: "POST",
          headers: { ...mainServiceAuthHeaders(registration), "content-type": "application/json" },
          body: JSON.stringify({ resume: false }),
          signal: AbortSignal.timeout(5_000),
        },
      )
      if (!response.ok) {
        return { ok: false as const, message: `中断 worker 会话失败：HTTP ${response.status}` }
      }
      return { ok: true as const }
    } catch (error) {
      return { ok: false as const, message: `中断 worker 会话失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? "GET"
    const urlObj = new URL(request.url ?? "/", `http://${hostname}:${port}`)
    const path = urlObj.pathname
    if (!loopbackHost(request.headers.host)) {
      sendJson(response, 403, { ok: false, message: "只允许 loopback 访问" })
      return
    }

    if (method === "GET" && path === "/") {
      const html = renderWorkloopHtml({ csrfToken, version: options.version })
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
      })
      response.end(html)
      return
    }
    if (method === "GET" && path === "/api/health") {
      const projects = await discoverProjects(db)
      sendJson(response, 200, {
        ok: true,
        service: "workloop-service",
        version: options.version,
        id,
        pid: process.pid,
        port,
        url,
        startedAt,
        uptimeMs: Date.now() - startedAt,
        mainServer: { online: mainServerOnline, ...(mainServerReason === undefined ? {} : { reason: mainServerReason }) },
        projects: projects.length,
      })
      return
    }
    if (method === "GET" && path === "/api/projects") {
      sendJson(response, 200, { projects: await discoverProjects(db) })
      return
    }
    if (method === "GET" && path === "/api/session/list") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      if (!directory) return sendJson(response, 400, { ok: false, message: "缺少 directory" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      if (!mainServerOnline)
        return sendJson(response, 503, { ok: false, message: "主 opencode 服务离线，无法读取会话列表" })
      const query = new URLSearchParams({
        "location[directory]": directory,
        directory,
        limit: "100",
        order: "desc",
      })
      const [listed, activeResult] = await Promise.all([
        mainFetchJson(`/api/session?${query.toString()}`),
        mainFetchJson("/api/session/active"),
      ])
      if (!listed.ok) return sendJson(response, listed.status, { ok: false, message: listed.message })
      const payload = listed.data
      const rawSessions =
        payload !== null && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
          ? ((payload as { data: unknown[] }).data)
          : []
      const activeIDs = new Set<string>()
      if (activeResult.ok && activeResult.data !== null && typeof activeResult.data === "object") {
        const data = (activeResult.data as { data?: unknown }).data
        if (data !== null && typeof data === "object") for (const id of Object.keys(data as Record<string, unknown>)) activeIDs.add(id)
      }
      const store = createWorkloopStore(db.storage, directory)
      const tasks = await Effect.runPromise(store.list())
      const taskBySession = new Map<string, { code: string; title: string; status: string }>()
      for (const task of tasks) {
        if (task.sessionID !== undefined)
          taskBySession.set(task.sessionID, { code: task.code, title: task.title, status: task.status })
      }
      const normalizeSession = (raw: unknown, kind: "worker" | "root") => {
        if (raw === null || typeof raw !== "object") return undefined
        const session = raw as Record<string, unknown>
        if (typeof session.id !== "string") return undefined
        const location = session.location
        const locDir =
          location !== null && typeof location === "object"
            ? (location as { directory?: unknown }).directory
            : undefined
        if (typeof locDir === "string" && locDir.replace(/[\\/]+$/, "") !== directory.replace(/[\\/]+$/, ""))
          return undefined
        const time = session.time !== null && typeof session.time === "object" ? (session.time as Record<string, unknown>) : {}
        const metadata = session.metadata !== null && typeof session.metadata === "object" ? (session.metadata as Record<string, unknown>) : {}
        const model =
          session.model !== null && typeof session.model === "object"
            ? (session.model as { providerID?: unknown; id?: unknown; variant?: unknown })
            : undefined
        const task = taskBySession.get(session.id)
        return {
          id: session.id,
          kind,
          title: typeof session.title === "string" ? session.title : "",
          active: activeIDs.has(session.id),
          ...(typeof session.parentID === "string" ? { parentID: session.parentID } : {}),
          ...(typeof session.agent === "string" ? { agent: session.agent } : {}),
          ...(model !== undefined && typeof model.providerID === "string" && typeof model.id === "string"
            ? {
                model: `${model.providerID}/${model.id}${
                  typeof model.variant === "string" && model.variant !== "default" ? `#${model.variant}` : ""
                }`,
              }
            : {}),
          updatedAt: typeof time.updated === "number" ? time.updated : 0,
          createdAt: typeof time.created === "number" ? time.created : 0,
          ...(typeof metadata.source === "string" ? { source: metadata.source } : {}),
          ...(task === undefined ? {} : { taskCode: task.code, taskTitle: task.title, taskStatus: task.status }),
        }
      }
      const sessions = rawSessions
        .map((item) => {
          if (item === null || typeof item !== "object") return undefined
          const session = item as Record<string, unknown>
          const metadata = session.metadata !== null && typeof session.metadata === "object" ? (session.metadata as Record<string, unknown>) : {}
          const isWorker = metadata.source === WORKLOOP_SESSION_SOURCE
          if (!isWorker && typeof session.parentID === "string") return undefined
          const time = session.time !== null && typeof session.time === "object" ? (session.time as Record<string, unknown>) : {}
          if (time.archived !== undefined) return undefined
          return normalizeSession(session, isWorker ? "worker" : "root")
        })
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
      const workers = sessions.filter((item) => item.kind === "worker").slice(0, 20)
      const roots = sessions.filter((item) => item.kind === "root").slice(0, 20)
      sendJson(response, 200, { ok: true, mainServerOnline: true, sessions: [...workers, ...roots] })
      return
    }
    if (method === "GET" && path === "/api/session/timeline") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      const sessionID = urlObj.searchParams.get("sessionID") ?? ""
      if (!directory || !sessionID) return sendJson(response, 400, { ok: false, message: "缺少 directory/sessionID" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      if (!mainServerOnline)
        return sendJson(response, 503, { ok: false, message: "主 opencode 服务离线，无法读取会话时间线" })
      if (!(await sessionBelongsToDirectory(sessionID, directory)))
        return sendJson(response, 404, { ok: false, message: "会话不存在或不属于当前项目" })
      const limitRaw = Number(urlObj.searchParams.get("limit") ?? "40")
      const limit = Math.max(1, Math.min(100, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 40))
      const cursor = urlObj.searchParams.get("cursor")
      const messageQuery = new URLSearchParams({ limit: String(limit), order: "desc" })
      if (cursor !== null && cursor !== "") messageQuery.set("cursor", cursor)
      const [messagesResult, sessionResult, activeResult] = await Promise.all([
        mainFetchJson(`/api/session/${encodeURIComponent(sessionID)}/message?${messageQuery.toString()}`),
        mainFetchJson(`/api/session/${encodeURIComponent(sessionID)}`),
        mainFetchJson("/api/session/active"),
      ])
      if (!messagesResult.ok) return sendJson(response, messagesResult.status, { ok: false, message: messagesResult.message })
      const payload = messagesResult.data
      const rawMessages =
        payload !== null && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
          ? ((payload as { data: unknown[] }).data)
          : []
      const cursorValue =
        payload !== null && typeof payload === "object" && (payload as { cursor?: unknown }).cursor !== null && typeof (payload as { cursor?: unknown }).cursor === "object"
          ? ((payload as { cursor: { previous?: unknown; next?: unknown } }).cursor)
          : {}
      const messages = normalizeTimelineMessages(rawMessages).reverse()
      const info =
        sessionResult.ok &&
        sessionResult.data !== null &&
        typeof sessionResult.data === "object" &&
        "data" in sessionResult.data
          ? ((sessionResult.data as { data?: Record<string, unknown> }).data ?? {})
          : {}
      const active =
        activeResult.ok &&
        activeResult.data !== null &&
        typeof activeResult.data === "object" &&
        (activeResult.data as { data?: unknown }).data !== null &&
        typeof (activeResult.data as { data?: unknown }).data === "object" &&
        sessionID in ((activeResult.data as { data: Record<string, unknown> }).data)
      const model =
        info.model !== null && typeof info.model === "object"
          ? (info.model as { providerID?: unknown; id?: unknown; variant?: unknown })
          : undefined
      sendJson(response, 200, {
        ok: true,
        session: {
          id: sessionID,
          title: typeof info.title === "string" ? info.title : "",
          active,
          ...(typeof info.agent === "string" ? { agent: info.agent } : {}),
          ...(model !== undefined && typeof model.providerID === "string" && typeof model.id === "string"
            ? {
                model: `${model.providerID}/${model.id}${
                  typeof model.variant === "string" && model.variant !== "default" ? `#${model.variant}` : ""
                }`,
              }
            : {}),
          updatedAt:
            info.time !== null && typeof info.time === "object" && typeof (info.time as { updated?: unknown }).updated === "number"
              ? (info.time as { updated: number }).updated
              : 0,
        },
        messages,
        cursor: {
          ...(typeof cursorValue.previous === "string" ? { previous: cursorValue.previous } : {}),
          ...(typeof cursorValue.next === "string" ? { next: cursorValue.next } : {}),
        },
        hasMore: typeof cursorValue.next === "string",
      })
      return
    }
    if (method === "POST" && path === "/api/session/raw") {
      if (!requireWriteAuth(request, response)) return
      if (!mainServerOnline) return sendJson(response, 503, { ok: false, message: "主 opencode 服务离线，无法读取原文" })
      const body = safeParseJson((await readBody(request)) ?? "")
      if (body === null || typeof body !== "object") return sendJson(response, 400, { ok: false, message: "非法 JSON" })
      const input = body as Record<string, unknown>
      const directory = typeof input.directory === "string" ? input.directory : ""
      const sessionID = typeof input.sessionID === "string" ? input.sessionID : ""
      const messageID = typeof input.messageID === "string" ? input.messageID : ""
      if (!directory || !sessionID || !messageID)
        return sendJson(response, 400, { ok: false, message: "需要 directory/sessionID/messageID" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      if (!(await sessionBelongsToDirectory(sessionID, directory)))
        return sendJson(response, 404, { ok: false, message: "会话不存在或不属于当前项目" })
      const raw = await mainFetchJson(
        `/api/session/${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`,
      )
      if (!raw.ok) {
        db.service.appendAudit({
          projectDirectory: directory,
          actor: "web",
          action: "session.raw_view",
          target: messageID,
          result: "rejected",
          detail: { message: raw.message },
        })
        return sendJson(response, raw.status, { ok: false, message: raw.message })
      }
      db.service.appendAudit({
        projectDirectory: directory,
        actor: "web",
        action: "session.raw_view",
        target: messageID,
        result: "ok",
        detail: { sessionID },
      })
      const rawPayload =
        raw.data !== null &&
        typeof raw.data === "object" &&
        "data" in raw.data
          ? (raw.data as { data?: unknown }).data
          : raw.data
      sendJson(response, 200, {
        ok: true,
        message: rawPayload,
        notice: "本机原文查看：未做截断/脱敏，仅在本机查看，请勿复制敏感信息。",
      })
      return
    }
    if (method === "GET" && path === "/api/snapshot") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      if (!directory) return sendJson(response, 400, { ok: false, message: "缺少 directory" })
      const projects = await discoverProjects(db)
      if (!projects.some((item) => item.directory === directory))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      const snapshot = await projectSnapshotView(db, options.dataDirectory, directory)
      sendJson(response, 200, { ...snapshot, mainServerOnline })
      return
    }
    if (method === "GET" && path === "/api/task") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      const code = urlObj.searchParams.get("code") ?? ""
      if (!directory || !code) return sendJson(response, 400, { ok: false, message: "缺少 directory/code" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      const detail = loadTaskDetail(db, directory, code)
      if (detail === null) return sendJson(response, 404, { ok: false, message: "任务不存在" })
      sendJson(response, 200, detail)
      return
    }
    if (method === "GET" && path === "/api/log") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      const code = urlObj.searchParams.get("code") ?? ""
      const stage = urlObj.searchParams.get("stage") ?? ""
      const attemptRaw = urlObj.searchParams.get("attempt")
      const attempt = attemptRaw === null ? undefined : Number(attemptRaw)
      if (!directory || !code || !stage) return sendJson(response, 400, { ok: false, message: "缺少参数" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      const result = readEvidenceLog(
        db,
        directory,
        code,
        stage,
        Number.isFinite(attempt) ? attempt : undefined,
        options.dataDirectory,
      )
      sendJson(response, result.ok ? 200 : 404, result)
      return
    }
    if (method === "GET" && path === "/api/observability") {
      const directory = urlObj.searchParams.get("directory") ?? undefined
      if (directory !== undefined && !(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      const now = Date.now()
      const hoursRaw = Number(urlObj.searchParams.get("hours") ?? "6")
      const hours = Math.max(0.25, Math.min(14 * 24, Number.isFinite(hoursRaw) ? hoursRaw : 6))
      sendJson(response, 200, {
        generatedAt: now,
        events: db.service.listEvents({
          ...(directory === undefined ? {} : { projectDirectory: directory }),
          limit: 300,
        }),
        audits: db.service.listAudit({
          ...(directory === undefined ? {} : { projectDirectory: directory }),
          limit: 200,
        }),
        metrics:
          directory === undefined
            ? []
            : db.service.listMetrics({
                projectDirectory: directory,
                since: now - hours * 60 * 60 * 1000,
                limit: 3000,
              }),
        mainServer: { online: mainServerOnline, ...(mainServerReason === undefined ? {} : { reason: mainServerReason }) },
      })
      return
    }
    if (method === "GET" && path === "/api/config") {
      const directory = urlObj.searchParams.get("directory") ?? ""
      if (!directory) return sendJson(response, 400, { ok: false, message: "缺少 directory" })
      if (!(await isDiscoveredProject(db, directory)))
        return sendJson(response, 404, { ok: false, message: "项目不在已发现列表中" })
      sendJson(response, 200, {
        loopProject: readWorkloopConfig(options.dataDirectory, directory, "loop-project"),
        pipeline: readWorkloopConfig(options.dataDirectory, directory, "pipeline"),
      })
      return
    }
    if (method === "GET" && path === "/api/evaluations") {
      sendJson(response, 200, { reports: listEvaluationReports(options.dataDirectory) })
      return
    }
    if (method === "GET" && path === "/api/evaluation") {
      const name = urlObj.searchParams.get("name") ?? ""
      if (!name || basename(name) !== name) return sendJson(response, 400, { ok: false, message: "非法报告名" })
      const root = evaluationsDirectory(options.dataDirectory)
      const dir = join(root, name)
      const dirStat = (() => {
        try {
          return lstatSync(dir)
        } catch {
          return undefined
        }
      })()
      if (dirStat === undefined) return sendJson(response, 404, { ok: false, message: "报告不存在" })
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory())
        return sendJson(response, 400, { ok: false, message: "非法报告目录" })
      const rootReal = existsSync(root) ? realpathSync(root) : undefined
      const dirReal = realpathSync(dir)
      if (rootReal === undefined || dirReal === rootReal || !dirReal.startsWith(rootReal + sep))
        return sendJson(response, 400, { ok: false, message: "报告目录越界" })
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
      sendJson(response, 200, {
        name,
        json: jsonText === undefined ? null : safeParseJson(jsonText) ?? null,
        markdown: markdownText ?? null,
      })
      return
    }
    if (method === "GET" && path === "/api/stream") {
      const directory = urlObj.searchParams.get("directory") ?? undefined
      const sessionID = urlObj.searchParams.get("sessionID") ?? undefined
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      })
      const client: SseClient = {
        response,
        ...(directory === undefined ? {} : { directory }),
        ...(sessionID === undefined || sessionID === "" ? {} : { sessionID }),
      }
      clients.add(client)
      response.write(
        `event: hello\ndata: ${JSON.stringify({
          version: options.version,
          mainServerOnline,
          now: Date.now(),
          ...(client.sessionID === undefined ? {} : { sessionID: client.sessionID }),
        })}\n\n`,
      )
      const keepalive = setInterval(() => {
        try {
          response.write(`event: ping\ndata: ${Date.now()}\n\n`)
        } catch {
          clearInterval(keepalive)
          clients.delete(client)
        }
      }, 10_000)
      request.on("close", () => {
        clearInterval(keepalive)
        clients.delete(client)
      })
      return
    }
    if (method === "POST" && path === "/api/control") {
      if (!requireWriteAuth(request, response) || !checkWriteAllowed(response)) return
      const body = safeParseJson((await readBody(request)) ?? "")
      if (body === null || typeof body !== "object") return sendJson(response, 400, { ok: false, message: "非法 JSON" })
      const input = body as Record<string, unknown>
      const directory = typeof input.directory === "string" ? input.directory : ""
      const action = typeof input.action === "string" ? input.action : ""
      const projects = await discoverProjects(db)
      if (!directory || !projects.some((item) => item.directory === directory))
        return sendJson(response, 404, { ok: false, message: "未知项目目录" })
      if (action === "cancel" && typeof input.code === "string") {
        const interrupted = await interruptRunningSession(directory, input.code)
        if (!interrupted.ok) {
          db.service.appendAudit({
            projectDirectory: directory,
            actor: "web",
            action: `control.${action}`,
            target: input.code,
            result: "rejected",
            detail: { message: interrupted.message },
          })
          return sendJson(response, 409, { ok: false, message: interrupted.message })
        }
      }
      let outcome: { ok: boolean; message: string; task?: unknown }
      if (action === "add_task") {
        outcome = await mutateTask(db, directory, "add", input)
      } else if (action === "update_task") {
        outcome = await mutateTask(db, directory, "update", input)
      } else if (action === "retry" || action === "cancel") {
        outcome = await mutateTask(db, directory, action, input)
      } else if (action === "set_control") {
        const scope = input.scope === "global" ? "global" : "project"
        const requestedMode = input.mode
        if (requestedMode !== "enabled" && requestedMode !== "paused" && requestedMode !== "stopped") {
          return sendJson(response, 400, { ok: false, message: "set_control 需要 mode=enabled|paused|stopped" })
        }
        outcome = await setWorkloopControl(db, {
          scope,
          ...(scope === "project" ? { directory } : {}),
          mode: requestedMode,
          actor: "web",
          ...(typeof input.reason === "string" ? { reason: input.reason } : {}),
        })
        if (outcome.ok && requestedMode === "stopped") {
          const targetDirectories =
            scope === "global" ? projects.map((item) => item.directory) : [directory]
          const registration = readMainServiceRegistration(options.stateDirectory)
          const stopFailures: string[] = []
          for (const target of targetDirectories) {
            const stopped = await requeueRunningTasksForStop(db, target)
            for (const item of stopped.failed)
              stopFailures.push(`${target}:${item.code}: requeue failed: ${item.message}`)
            for (const item of stopped.requeued) {
              if (item.sessionID === undefined) continue
              if (registration === undefined) {
                stopFailures.push(`${target}:${item.code}: interrupt failed: main service registration missing`)
                continue
              }
              const response = await fetch(
                new URL(`/api/session/${encodeURIComponent(item.sessionID)}/interrupt`, registration.url),
                {
                  method: "POST",
                  headers: { ...mainServiceAuthHeaders(registration), "content-type": "application/json" },
                  body: JSON.stringify({ resume: false }),
                  signal: AbortSignal.timeout(5_000),
                },
              ).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
              if (response instanceof Error) {
                stopFailures.push(`${target}:${item.code}: interrupt failed: ${response.message}`)
              } else if (!response.ok) {
                stopFailures.push(`${target}:${item.code}: interrupt HTTP ${response.status}`)
              }
            }
            if (target !== directory) broadcast("refresh", { directory: target })
          }
          // 停止开关已写入，但部分任务退回/中断失败必须如实返回，不能伪装全部成功。
          if (stopFailures.length > 0)
            outcome = {
              ok: false,
              message: `${outcome.message}；停止处理失败 ${stopFailures.length} 项：${stopFailures.join("; ")}`,
            }
        }
      } else if (action === "pause_autonomy" || action === "resume_autonomy" || action === "reset_autonomy") {
        outcome = await setAutonomyState(db, directory, action)
      } else if (action === "ack_notification" || action === "ack_all") {
        outcome = await ackNotifications(
          db,
          directory,
          action === "ack_all"
            ? { all: true }
            : { ...(typeof input.id === "string" ? { id: input.id } : {}) },
        )
      } else if (action === "decide_approval") {
        const id = typeof input.id === "string" ? input.id : ""
        const decision = input.decision === "approve" || input.decision === "deny" ? input.decision : undefined
        if (!id || decision === undefined) {
          return sendJson(response, 400, { ok: false, message: "decide_approval 需要 id 与 decision" })
        }
        outcome = await decideApproval(db, directory, {
          id,
          decision,
          ...(typeof input.note === "string" ? { note: input.note } : {}),
        })
      } else {
        return sendJson(response, 400, { ok: false, message: `未知控制动作：${action}` })
      }
      db.service.appendAudit({
        projectDirectory: directory,
        actor: "web",
        action: `control.${action}`,
        ...(typeof input.code === "string" ? { target: input.code } : {}),
        result: outcome.ok ? "ok" : "rejected",
        detail: { message: outcome.message },
      })
      if (outcome.ok) {
        db.service.appendEvent({
          projectDirectory: directory,
          ...(typeof input.code === "string" ? { taskCode: input.code } : {}),
          kind: `control.${action}`,
          level: "info",
          message: outcome.message,
          data: { action },
        })
        broadcast("refresh", { directory })
        broadcast("event", { directory })
      }
      sendJson(response, outcome.ok ? 200 : 409, outcome)
      return
    }
    if (method === "PUT" && path === "/api/config") {
      if (!requireWriteAuth(request, response) || !checkWriteAllowed(response)) return
      const body = safeParseJson((await readBody(request)) ?? "")
      if (body === null || typeof body !== "object") return sendJson(response, 400, { ok: false, message: "非法 JSON" })
      const input = body as Record<string, unknown>
      const directory = typeof input.directory === "string" ? input.directory : ""
      const file = input.file === "loop-project" || input.file === "pipeline" ? (input.file as WorkloopConfigFile) : undefined
      if (!directory || file === undefined || typeof input.content !== "string")
        return sendJson(response, 400, { ok: false, message: "需要 directory/file/content" })
      const projects = await discoverProjects(db)
      if (!projects.some((item) => item.directory === directory))
        return sendJson(response, 404, { ok: false, message: "未知项目目录" })
      const outcome = writeWorkloopConfig(
        db,
        options.dataDirectory,
        directory,
        {
          file,
          content: input.content,
          ...(typeof input.expectedHash === "string" ? { expectedHash: input.expectedHash } : {}),
        },
        "web",
      )
      if (outcome.ok) {
        broadcast("refresh", { directory })
        broadcast("event", { directory })
      }
      sendJson(response, outcome.ok ? 200 : 409, outcome)
      return
    }
    if (method === "POST" && path === "/api/evaluation/run") {
      if (!requireWriteAuth(request, response) || !checkWriteAllowed(response)) return
      db.service.appendAudit({
        actor: "web",
        action: "evaluation.run",
        result: "rejected",
        detail: { reason: "evaluation kernel not enabled" },
      })
      sendJson(response, 501, { ok: false, message: "评估内核尚未启用：evaluate CLI/内核尚未接入，本次未执行任何评估" })
      return
    }
    sendJson(response, 404, { ok: false, message: "not found" })
  }

  await new Promise<void>((resolve, reject) => {
    const instance = createServer((request, response) => {
      void handle(request, response).catch((error) => {
        try {
          sendJson(response, 500, { ok: false, message: error instanceof Error ? error.message : String(error) })
        } catch {
          // 已发送头/连接断开时忽略
        }
      })
    })
    instance.once("error", reject)
    instance.listen(requestedPort, hostname, () => {
      const address = instance.address()
      if (address !== null && typeof address === "object") port = address.port
      url = workloopServiceURL(hostname, port)
      server = instance
      resolve()
    })
  })

  mkdirSync(join(options.dataDirectory, "harness"), { recursive: true })
  writeState("starting")
  lastCollector = collectorSnapshot(await scanTaskEntries())
  await refreshMain(false)
  writeState("ready")

  const collectorTimer = setInterval(() => {
    void collect().catch(() => undefined)
  }, pollMs)
  const probeTimer = setInterval(() => {
    void refreshMain(true).catch(() => undefined)
  }, mainServerProbeMs)
  const pruneTimer = setInterval(
    () => {
      try {
        db.service.pruneServiceData()
      } catch {
        // 清理失败留待下次
      }
    },
    60 * 60 * 1000,
  )

  const close = async () => {
    if (closed) return
    closed = true
    clearInterval(collectorTimer)
    clearInterval(probeTimer)
    clearInterval(pruneTimer)
    stopUpstreamEvents()
    for (const client of clients) {
      try {
        client.response.end()
      } catch {
        // 忽略
      }
    }
    clients.clear()
    await new Promise<void>((resolve) => {
      if (server === undefined) return resolve()
      server.close(() => resolve())
      // 防止 keep-alive/SSE 连接拖延退出
      setTimeout(() => resolve(), 1_000).unref?.()
    })
    const current = readWorkloopServiceState(options.stateDirectory)
    if (current?.pid === process.pid) removeWorkloopServiceState(options.stateDirectory)
    db.close()
  }

  return { url, port, csrfToken, close }
}

export type { ServiceEvent }
