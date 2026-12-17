import { randomBytes, randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, join, sep } from "node:path"
import { Effect } from "effect"
import { openHarnessDbAt, type ServiceEvent } from "../db.js"
import { createWorkloopStore } from "../workloop/store.js"
import {
  ackNotifications,
  decideApproval,
  discoverProjects,
  evaluationsDirectory,
  listEvaluationReports,
  loadTaskDetail,
  mutateTask,
  projectSnapshotView,
  readEvidenceLog,
  readAutonomyView,
  setAutonomyState,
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
      try {
        client.response.write(payload)
      } catch {
        clients.delete(client)
      }
    }
  }

  const refreshMain = async (broadcastChange = true) => {
    const previous = mainServerOnline
    const probe = await probeMainServer(options.stateDirectory)
    mainServerOnline = probe.online
    mainServerReason = probe.reason
    writeState("ready")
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

  const isDiscoveredProject = async (directory: string): Promise<boolean> => {
    const projects = await discoverProjects(db)
    return projects.some((item) => item.directory === directory)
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
      if (!(await isDiscoveredProject(directory)))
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
      if (!(await isDiscoveredProject(directory)))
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
      if (directory !== undefined && !(await isDiscoveredProject(directory)))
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
      if (!(await isDiscoveredProject(directory)))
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
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      })
      const client: SseClient = { response, ...(directory === undefined ? {} : { directory }) }
      clients.add(client)
      response.write(
        `event: hello\ndata: ${JSON.stringify({ version: options.version, mainServerOnline, now: Date.now() })}\n\n`,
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
