import { afterAll, describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import { memoryLayout } from "../src/memory.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import { startWorkloopServiceServer } from "../src/service/server.js"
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
  test("migrates to v3 and persists events, audits and metrics with retention pruning", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-service-db-"))
    dirs.push(root)
    const db = openHarnessDbAt(root)
    try {
      expect(db.version).toBe(3)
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
      expect(reopened.version).toBe(3)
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
    try {
      expect((await readWorkloopServiceState(stateDir))?.status).toBe("ready")
      const html = await fetch(server.url + "/").then((r) => r.text())
      expect(html).toContain("Workloop 管理台")
      expect(html).toContain(server.csrfToken)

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

      // 起一个模拟主 server，验证在线后写操作可用
      mockServer = createServer((request, response) => {
        if (request.url === "/api/info") {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ version: "test", pid: process.pid, urls: [] }))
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
      expect(obs.events.some((item) => item.kind === "config.updated")).toBe(true)
    } finally {
      await server.close()
      await new Promise<void>((resolve) => (mockServer ? mockServer.close(() => resolve()) : resolve()))
    }
    expect(readWorkloopServiceState(stateDir)).toBeUndefined()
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
