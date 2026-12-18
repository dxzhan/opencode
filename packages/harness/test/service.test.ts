import { afterAll, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import { memoryLayout } from "../src/memory.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import { readWorkloopControlView } from "../src/workloop/control.js"
import { startWorkloopServiceServer } from "../src/service/server.js"
import { mutateTask } from "../src/service/store.js"
import {
  readWorkloopServiceState,
  workloopServiceStatePath,
  writeWorkloopServiceState,
  type WorkloopServiceState,
} from "../src/service/state.js"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

const loopProject = [
  "schema_version = 1",
  'status = "active"',
  'task_code_prefix = "WL"',
  "self_improve = false",
  'focus_cycle = ["correctness"]',
  "focus_cooldown_ms = 0",
  "daily_task_limit = 5",
  'check_command = "none"',
  "check_timeout_ms = 10000",
  "check_interval_ms = 60000",
  "no_candidate_limit = 2",
  "round_deadline_ms = 2700000",
  'human_stop = ["destructive", "push", "contract", "money", "compliance"]',
].join("\n")

const pipeline = [
  "schema_version = 1",
  "project_coupled_patterns = []",
  "[stage.dev]",
  "order_no = 1",
  "timeout_ms = 1000",
  "silence_timeout_ms = 1000",
  'cmd = ["sh", "-c", "true"]',
  'assert = ["exit == 0"]',
  "n_min = 0",
  "max_attempts = 1",
  "backoff_s = 1",
].join("\n")

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("timed out waiting for condition")
}

describe("harness.db service tables", () => {
  test("migrates to v4 and persists events, audits and metrics with retention pruning", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-service-db-"))
    dirs.push(root)
    const db = openHarnessDbAt(root)
    try {
      expect(db.version).toBe(5)
      const event = db.service.appendEvent({
        projectDirectory: "/project",
        kind: "task.status",
        level: "warning",
        taskCode: "T1",
        message: "blocked",
        data: { from: "running", to: "blocked" },
        at: 1_000,
      })
      expect(event.id).toBeGreaterThan(0)
      expect(db.service.listEvents({ projectDirectory: "/project" })[0]).toMatchObject({
        kind: "task.status",
        taskCode: "T1",
        data: { from: "running", to: "blocked" },
      })
      expect(db.service.listEvents({ projectDirectory: "/other" })).toEqual([])
      db.service.appendAudit({
        projectDirectory: "/project",
        actor: "web",
        action: "control.retry",
        target: "T1",
        result: "ok",
        detail: { message: "retried" },
        at: 2_000,
      })
      expect(db.service.listAudit({ projectDirectory: "/project" })[0]).toMatchObject({
        action: "control.retry",
        target: "T1",
        result: "ok",
      })
      db.service.appendMetric({ projectDirectory: "/project", name: "running", value: 1, at: 1_000 })
      db.service.appendMetric({ projectDirectory: "/project", name: "running", value: 2, at: 2_000 })
      expect(db.service.listMetrics({ projectDirectory: "/project", name: "running" }).map((m) => m.value)).toEqual([
        1, 2,
      ])
      const pruned = db.service.pruneServiceData({
        now: 100_000,
        eventRetentionMs: 1_000,
        auditRetentionMs: 1_000,
        metricRetentionMs: 1_000,
      })
      expect(pruned.total).toBeGreaterThan(0)
      expect(db.service.listEvents({ projectDirectory: "/project" })).toEqual([])
    } finally {
      db.close()
    }
    const reopened = openHarnessDbAt(root)
    try {
      expect(reopened.version).toBe(5)
      reopened.service.appendMetric({ projectDirectory: "/project", name: "pending", value: 3, at: 9_000 })
      expect(reopened.service.listMetrics({ projectDirectory: "/project", name: "pending" })[0]?.value).toBe(3)
    } finally {
      reopened.close()
    }
  })
})

describe("workloop service HTTP API", () => {
  test("serves read APIs, enforces CSRF, degrades read-only offline, then writes with audit when main server is online", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-service-"))
    dirs.push(root)
    const dataDir = join(root, "data")
    const stateDir = join(root, "state")
    const projectDir = join(root, "project")
    await mkdir(stateDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    const layout = memoryLayout(dataDir, projectDir)
    await mkdir(join(layout.projectHarness, "superagent"), { recursive: true })
    await writeFile(join(layout.projectHarness, "loop-project.toml"), loopProject)
    await writeFile(join(layout.projectHarness, "superagent", "pipeline.toml"), pipeline)

    const db = openHarnessDbAt(dataDir)
    const store = createWorkloopStore(db.storage, projectDir)
    const task = await Effect.runPromise(store.add({ code: "T1", title: "Blocked task", brief: "do T1" }))
    await Effect.runPromise(store.blockTask(task, "test blocked", { now: 1_000 }))
    db.close()

    const server = await startWorkloopServiceServer({
      dataDirectory: dataDir,
      stateDirectory: stateDir,
      version: "test",
      hostname: "127.0.0.1",
      port: 0,
      pollMs: 200,
      metricIntervalMs: 200,
      mainServerProbeMs: 50,
    })
    let mockServer: ReturnType<typeof createServer> | undefined
    let sseResponse: import("node:http").ServerResponse | undefined
    try {
      expect((await readWorkloopServiceState(stateDir))?.status).toBe("ready")
      const html = await fetch(server.url + "/").then((r) => r.text())
      expect(html).toContain("Workloop 管理台")
      expect(html).toContain(server.csrfToken)
      expect(html).toContain("使用说明")
      expect(html).toContain("Workloop 使用说明")
      expect(html).toContain("TUI 快捷键")

      const health = await fetch(server.url + "/api/health").then((r) => r.json())
      expect(health).toMatchObject({ ok: true, service: "workloop-service" })
      const projects = (await fetch(server.url + "/api/projects").then((r) => r.json())) as {
        projects: Array<{ directory: string }>
      }
      expect(projects.projects[0]?.directory).toBe(projectDir)

      const snapshot = (await fetch(
        server.url + "/api/snapshot?directory=" + encodeURIComponent(projectDir),
      ).then((r) => r.json())) as {
        tasks: Array<{ code: string }>
        autonomy: { status: string }
        mainServerOnline: boolean
      }
      expect(snapshot.tasks.map((t) => t.code)).toEqual(["T1"])
      expect(snapshot.autonomy.status).toBe("active")
      expect(snapshot.mainServerOnline).toBe(false)

      const config = (await fetch(server.url + "/api/config?directory=" + encodeURIComponent(projectDir)).then((r) =>
        r.json(),
      )) as { loopProject: { valid: boolean; sha256: string }; pipeline: { valid: boolean } }
      expect(config.loopProject.valid).toBe(true)
      expect(config.pipeline.valid).toBe(true)

      // 无 CSRF 写请求被拒绝
      const noCsrf = await fetch(server.url + "/api/control", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory: projectDir, action: "retry", code: "T1" }),
      })
      expect(noCsrf.status).toBe(403)

      // 主服务离线时，带 CSRF 的写操作也必须明确 503 降级只读
      const offline = await fetch(server.url + "/api/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, action: "retry", code: "T1" }),
      })
      expect(offline.status).toBe(503)

      // 起一个模拟主 server，验证在线后写操作可用，并验证只读会话时间线代理不落 harness.db。
      mockServer = createServer((request, response) => {
        const reqURL = new URL(request.url ?? "/", "http://127.0.0.1")
        if (reqURL.pathname === "/api/info") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ version: "test", pid: process.pid, urls: [] }))
          return
        }
        if (reqURL.pathname === "/api/event") {
          response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          response.write(": connected\n\n")
          sseResponse = response
          request.on("close", () => {
            if (sseResponse === response) sseResponse = undefined
          })
          return
        }
        if (reqURL.pathname === "/api/session") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(
            JSON.stringify({
              data: [
                {
                  id: "ses_worker",
                  title: "Worker session",
                  location: { directory: projectDir },
                  metadata: { source: "opencode.harness.workloop", taskID: "t1" },
                  agent: "build",
                  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                  time: { created: 1_000, updated: 5_000 },
                },
                {
                  id: "ses_root",
                  title: "Root session",
                  location: { directory: projectDir },
                  time: { created: 2_000, updated: 4_000 },
                },
                {
                  id: "ses_child",
                  title: "Child session",
                  parentID: "ses_root",
                  location: { directory: projectDir },
                  time: { created: 3_000, updated: 3_000 },
                },
                {
                  id: "ses_other",
                  title: "Other project",
                  location: { directory: "/other/project" },
                  time: { created: 3_000, updated: 6_000 },
                },
              ],
              cursor: {},
            }),
          )
          return
        }
        if (reqURL.pathname === "/api/session/active") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data: { ses_worker: { type: "running" } } }))
          return
        }
        if (reqURL.pathname === "/api/session/ses_worker") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(
            JSON.stringify({
              data: {
                id: "ses_worker",
                title: "Worker session",
                location: { directory: projectDir },
                agent: "build",
                model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "default" },
                time: { created: 1_000, updated: 5_000 },
              },
            }),
          )
          return
        }
        if (reqURL.pathname === "/api/session/ses_worker/message") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(
            JSON.stringify({
              data: [
                {
                  id: "msg_2",
                  type: "assistant",
                  agent: "build",
                  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                  time: { created: 2_000 },
                  content: [
                    { type: "text", text: "final answer api_key=supersecret" },
                    {
                      type: "tool",
                      id: "call_1",
                      name: "shell",
                      state: {
                        status: "completed",
                        input: { command: "cat secret.txt", api_key: "supersecret" },
                        content: [{ type: "text", text: "output token=supersecret" }],
                      },
                    },
                  ],
                },
                {
                  id: "msg_1",
                  type: "user",
                  time: { created: 1_000 },
                  text: "please inspect",
                  files: [],
                },
              ],
              cursor: { next: "older-cursor" },
            }),
          )
          return
        }
        if (reqURL.pathname === "/api/session/ses_worker/message/msg_2") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ data: { id: "msg_2", raw: "api_key=supersecret" } }))
          return
        }
        if (reqURL.pathname === "/api/session/ses_other") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(
            JSON.stringify({
              data: { id: "ses_other", title: "Other", location: { directory: "/other/project" } },
            }),
          )
          return
        }
        response.writeHead(404)
        response.end()
      })
      await new Promise<void>((resolve) => mockServer!.listen(0, "127.0.0.1", () => resolve()))
      const address = mockServer.address() as { port: number }
      await writeFile(
        join(stateDir, "service.json"),
        JSON.stringify({ url: `http://127.0.0.1:${address.port}`, password: "pw", pid: process.pid, version: "test" }),
      )
      await waitFor(async () => {
        const current = (await fetch(server.url + "/api/health").then((r) => r.json())) as {
          mainServer?: { online?: boolean }
        }
        return current.mainServer?.online === true ? current : undefined
      })

      // 只读会话时间线代理：只列当前项目的 worker+根会话，消息脱敏/倒序还原，原文需 CSRF 并写审计。
      const sessionList = (await fetch(
        server.url + "/api/session/list?directory=" + encodeURIComponent(projectDir),
      ).then((r) => r.json())) as {
        ok: boolean
        sessions: Array<{ id: string; kind: string; active: boolean; model?: string }>
      }
      expect(sessionList.ok).toBe(true)
      expect(sessionList.sessions.map((s) => `${s.kind}:${s.id}`)).toEqual([
        "worker:ses_worker",
        "root:ses_root",
      ])
      expect(sessionList.sessions.find((s) => s.id === "ses_worker")).toMatchObject({
        active: true,
        model: "opencode-go/deepseek-v4.1-flash",
      })
      const timelineResponse = await fetch(
        server.url +
          "/api/session/timeline?directory=" +
          encodeURIComponent(projectDir) +
          "&sessionID=ses_worker&limit=10",
      )
      const timeline = (await timelineResponse.json()) as {
        ok: boolean
        messages: Array<{ id: string; type: string; text?: string; tools?: Array<{ summary: string; input?: string; output?: string }> }>
        hasMore: boolean
        cursor: { next?: string }
      }
      expect(timelineResponse.status).toBe(200)
      expect(timeline.messages.map((m) => m.id)).toEqual(["msg_1", "msg_2"])
      expect(timeline.messages[1]?.text).not.toContain("supersecret")
      expect(timeline.messages[1]?.tools?.[0]?.summary).toContain("shell")
      expect(timeline.messages[1]?.tools?.[0]?.input).not.toContain("supersecret")
      expect(timeline.messages[1]?.tools?.[0]?.output).not.toContain("supersecret")
      expect(timeline.hasMore).toBe(true)
      expect(timeline.cursor.next).toBe("older-cursor")
      // 其它项目会话不能通过 directory 参数读取
      const crossProject = await fetch(
        server.url +
          "/api/session/timeline?directory=" +
          encodeURIComponent(projectDir) +
          "&sessionID=ses_other",
      )
      expect(crossProject.status).toBe(404)
      // 原文查看必须带 CSRF，且返回未脱敏原文并写审计
      const rawNoCsrf = await fetch(server.url + "/api/session/raw", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ directory: projectDir, sessionID: "ses_worker", messageID: "msg_2" }),
      })
      expect(rawNoCsrf.status).toBe(403)
      const raw = await fetch(server.url + "/api/session/raw", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, sessionID: "ses_worker", messageID: "msg_2" }),
      })
      const rawBody = (await raw.json()) as { ok: boolean; message: { raw: string }; notice: string }
      expect(raw.status).toBe(200)
      expect(rawBody.ok).toBe(true)
      expect(rawBody.message.raw).toBe("api_key=supersecret")
      expect(rawBody.notice).toContain("本机原文")

      // SSE 实时增量：上游主 server 推送 session.text.delta 后，订阅该 sessionID 的客户端收到脱敏增量。
      const streamAbort = new AbortController()
      const streamResponse = await fetch(server.url + "/api/stream?sessionID=ses_worker", {
        signal: streamAbort.signal,
      })
      expect(streamResponse.status).toBe(200)
      const reader = streamResponse.body!.getReader()
      const decoder = new TextDecoder()
      // 等上游连接建立后推送一条带 secret 的增量事件
      await waitFor(async () => (sseResponse === undefined ? undefined : true))
      sseResponse!.write(
        `data: ${JSON.stringify({
          id: "evt_1",
          created: 7_000,
          type: "session.text.delta",
          data: { sessionID: "ses_worker", assistantMessageID: "msg_2", ordinal: 0, delta: "hello token=supersecret " },
        })}\n\n`,
      )
      let chunkText = ""
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline && !chunkText.includes("event: session")) {
        const { value, done } = await reader.read()
        if (done) break
        chunkText += decoder.decode(value, { stream: true })
      }
      streamAbort.abort()
      expect(chunkText).toContain("event: session")
      expect(chunkText).toContain("hello token=")
      expect(chunkText).not.toContain("supersecret")

      const retry = await fetch(server.url + "/api/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, action: "retry", code: "T1" }),
      })
      expect(retry.status).toBe(200)
      expect(await retry.json()).toMatchObject({ ok: true })

      const add = await fetch(server.url + "/api/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, action: "add_task", code: "T2", title: "New", brief: "do T2" }),
      })
      expect(await add.json()).toMatchObject({ ok: true })

      const configEdit = await fetch(server.url + "/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({
          directory: projectDir,
          file: "loop-project",
          content: loopProject.replace("daily_task_limit = 5", "daily_task_limit = 6"),
          expectedHash: config.loopProject.sha256,
        }),
      })
      const edited = (await configEdit.json()) as { ok: boolean; backupPath?: string }
      expect(edited).toMatchObject({ ok: true })
      expect(edited.backupPath).toBeTruthy()
      expect(await readFile(join(layout.projectHarness, "loop-project.toml"), "utf8")).toContain(
        "daily_task_limit = 6",
      )

      // 非法配置不允许保存
      const invalid = await fetch(server.url + "/api/config", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, file: "loop-project", content: "not = valid" }),
      })
      expect(invalid.status).toBe(409)

      const evaluationRun = await fetch(server.url + "/api/evaluation/run", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: "{}",
      })
      expect(evaluationRun.status).toBe(501)

      const obs = (await fetch(
        server.url + "/api/observability?directory=" + encodeURIComponent(projectDir),
      ).then((r) => r.json())) as {
        audits: Array<{ action: string; result: string }>
        events: Array<{ kind: string }>
      }
      expect(
        obs.audits.some((item) => item.action === "control.retry" && item.result === "ok"),
      ).toBe(true)
      expect(obs.audits.some((item) => item.action === "session.raw_view" && item.result === "ok")).toBe(true)
      expect(obs.events.some((item) => item.kind === "config.updated")).toBe(true)
    } finally {
      sseResponse?.end()
      await server.close()
      await new Promise<void>((resolve) => (mockServer ? mockServer.close(() => resolve()) : resolve()))
    }
    expect(readWorkloopServiceState(stateDir)).toBeUndefined()
  })

  test("set_control stopped reports missing main service registration instead of faking success", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-stop-missing-registration-"))
    dirs.push(root)
    const dataDir = join(root, "data")
    const stateDir = join(root, "state")
    const projectDir = join(root, "project")
    await mkdir(stateDir, { recursive: true })
    await mkdir(projectDir, { recursive: true })
    const db = openHarnessDbAt(dataDir)
    try {
      const store = createWorkloopStore(db.storage, projectDir)
      await Effect.runPromise(store.add({ code: "RUN", title: "Running", brief: "run until stopped" }))
      const claimed = await Effect.runPromise(store.claimNext(Date.now(), 60_000))
      expect(claimed).toMatchObject({ status: "running" })
      await Effect.runPromise(store.update(claimed!, { sessionID: "ses_worker" }))
    } finally {
      db.close()
    }
    const mockServer = createServer((request, response) => {
      if (new URL(request.url ?? "/", "http://127.0.0.1").pathname === "/api/info") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ version: "test", pid: process.pid, urls: [] }))
        return
      }
      response.writeHead(404)
      response.end()
    })
    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()))
    const address = mockServer.address() as { port: number }
    const registrationPath = join(stateDir, "service.json")
    await writeFile(
      registrationPath,
      JSON.stringify({ url: `http://127.0.0.1:${address.port}`, password: "pw", pid: process.pid, version: "test" }),
    )
    // 主服务探测间隔拉长，确保删除注册文件后、下一次探测前到达控制请求，模拟主服务注册丢失窗口。
    const server = await startWorkloopServiceServer({
      dataDirectory: dataDir,
      stateDirectory: stateDir,
      version: "test",
      hostname: "127.0.0.1",
      port: 0,
      pollMs: 200,
      mainServerProbeMs: 60_000,
    })
    try {
      await waitFor(async () => {
        const health = (await fetch(server.url + "/api/health").then((r) => r.json())) as {
          mainServer?: { online?: boolean }
        }
        return health.mainServer?.online === true ? health : undefined
      })
      await rm(registrationPath, { force: true })
      const stopped = await fetch(server.url + "/api/control", {
        method: "POST",
        headers: { "content-type": "application/json", "x-wl-csrf": server.csrfToken },
        body: JSON.stringify({ directory: projectDir, action: "set_control", scope: "project", mode: "stopped" }),
      })
      expect(stopped.status).toBe(409)
      const body = (await stopped.json()) as { ok: boolean; message: string }
      expect(body.ok).toBe(false)
      expect(body.message).toContain("registration missing")
      const verify = openHarnessDbAt(dataDir)
      try {
        // 任务已安全退回 pending、开关已生效，但中断失败必须如实暴露而不是伪装全部成功。
        const store = createWorkloopStore(verify.storage, projectDir)
        expect(await Effect.runPromise(store.byCode("RUN"))).toMatchObject({ status: "pending" })
        expect(await Effect.runPromise(readWorkloopControlView(verify.storage, projectDir, {}))).toMatchObject({
          effective: "stopped",
        })
      } finally {
        verify.close()
      }
    } finally {
      await server.close()
      await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    }
  })
})

describe("workloop service task update parity", () => {
  test("update_task supports maxAttempts/agent/model and rejects invalid values or empty patches", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-update-"))
    dirs.push(root)
    const db = openHarnessDbAt(root)
    try {
      const added = await mutateTask(db, "/project", "add", {
        code: "U1",
        title: "Update task",
        brief: "update fields",
        maxAttempts: 2,
      })
      expect(added.ok).toBe(true)

      const updated = await mutateTask(db, "/project", "update", {
        code: "U1",
        maxAttempts: 5,
        agent: "reviewer",
        model: "test/model",
      })
      expect(updated.ok).toBe(true)
      const store = createWorkloopStore(db.storage, "/project")
      expect(await Effect.runPromise(store.byCode("U1"))).toMatchObject({
        maxAttempts: 5,
        agent: "reviewer",
        model: "test/model",
      })

      const invalid = await mutateTask(db, "/project", "update", { code: "U1", maxAttempts: 0 })
      expect(invalid.ok).toBe(false)
      expect(invalid.message).toContain("maxAttempts")
      const badType = await mutateTask(db, "/project", "update", { code: "U1", maxAttempts: "5" })
      expect(badType.ok).toBe(false)
      expect(badType.message).toContain("maxAttempts")
      const empty = await mutateTask(db, "/project", "update", { code: "U1" })
      expect(empty.ok).toBe(false)
      expect(empty.message).toContain("至少需要")
      expect((await Effect.runPromise(store.byCode("U1"))).maxAttempts).toBe(5)
    } finally {
      db.close()
    }
  })
})

describe("workloop service state file contract", () => {
  test("accepts state written by the shared writer and rejects malformed, partial or stale versions", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-state-"))
    dirs.push(root)
    expect(readWorkloopServiceState(root)).toBeUndefined()
    const state: WorkloopServiceState = {
      schemaVersion: 1,
      id: "wl-1",
      version: "test",
      hostname: "127.0.0.1",
      port: 49375,
      url: "http://127.0.0.1:49375",
      pid: 1234,
      startedAt: 1_000,
      updatedAt: 2_000,
      status: "ready",
      mainServerOnline: true,
    }
    writeWorkloopServiceState(root, state)
    expect(readWorkloopServiceState(root)).toEqual(state)

    for (const invalid of [
      "{bad-json",
      JSON.stringify({ ...state, schemaVersion: 99 }),
      JSON.stringify({ schemaVersion: 1, url: state.url, status: "ready" }),
      JSON.stringify({ ...state, port: "49375" }),
    ]) {
      await writeFile(workloopServiceStatePath(root), invalid)
      expect(readWorkloopServiceState(root)).toBeUndefined()
    }
  })
})
