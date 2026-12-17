import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { isLeaseExpired, leaseDeadline } from "../src/workloop/lease.js"
import { pickRecentSessionModel, resolveTaskModel, WORKLOOP_SESSION_SOURCE } from "../src/workloop/model-select.js"
import { runTaskStages } from "../src/workloop/pipeline.js"
import { decideFailureRetry } from "../src/workloop/retry.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import { parsePipeline } from "../src/workloop/toml.js"
import type { StageEvidence, Task } from "../src/workloop/model.js"

function memoryStorage() {
  const map = new Map<string, Schema.Json>()
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        const entries = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, options.limit ?? 100)
          .map(([key, value]) => ({ key, value }))
        return { entries }
      }),
  }
  return { map, storage }
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

describe("native workloop task store", () => {
  test("adds tasks, rejects duplicates/cycles and claims dependency-ready work by priority", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "A", title: "A", brief: "do A", priority: 10 }))
    await run(store.add({ code: "B", title: "B", brief: "do B", priority: 90, dependsOn: ["A"] }))
    await expect(run(store.add({ code: "A", brief: "dup" }))).rejects.toThrow(/E_WORKLOOP_DUPLICATE/)
    await expect(run(store.add({ code: "C", brief: "self", dependsOn: ["C"] }))).rejects.toThrow(/E_WORKLOOP_DAG/)
    await expect(run(store.add({ code: "D", brief: "missing", dependsOn: ["nope"] }))).rejects.toThrow(/依赖不存在/)

    expect((await run(store.ready())).map((task) => task.code)).toEqual(["A"])
    const first = await run(store.claimNext())
    expect(first).toMatchObject({ code: "A", status: "running", attempts: 1 })
    expect(await run(store.claimNext())).toBeUndefined()

    const done = await run(store.update(first!, { status: "done", finishedAt: Date.now() }))
    expect(done.status).toBe("done")
    expect((await run(store.ready())).map((task) => task.code)).toEqual(["B"])
    expect((await run(store.claimNext()))?.code).toBe("B")
  })

  test("retry returns a blocked task to pending and cancel closes it", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const task = await run(store.add({ code: "X", brief: "x" }))
    const blocked = await run(store.update(task, { status: "blocked", blockedReason: "boom" }))
    const retried = await run(store.retry(blocked.code))
    expect(retried).toMatchObject({ code: "X", status: "pending" })
    expect(retried.blockedReason).toBeUndefined()
    const cancelled = await run(store.cancel("X"))
    expect(cancelled.status).toBe("cancelled")
  })

  test("isolates task pools by project directory", async () => {
    const { storage } = memoryStorage()
    const one = createWorkloopStore(storage, "/project-a")
    const two = createWorkloopStore(storage, "/project-b")
    await run(one.add({ code: "A", brief: "a" }))
    expect(await run(two.list())).toEqual([])
    await run(two.add({ code: "A", brief: "b" }))
    expect((await run(one.byCode("A"))).brief).toBe("a")
  })

  test("claims with a lease, respects nextAutoAt backoff, and recovers pending/blocked state", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const task = await run(store.add({ code: "A", brief: "a", maxAttempts: 3 }))
    await run(store.update(task, { nextAutoAt: 2_000 }))

    expect(await run(store.claimNext(1_000, 500))).toBeUndefined()
    const claimed = await run(store.claimNext(2_000, 500))
    expect(claimed).toMatchObject({
      code: "A",
      status: "running",
      attempts: 1,
      startedAt: 2_000,
      leaseExpiresAt: 2_500,
      heartbeatAt: 2_000,
    })
    expect(claimed!.nextAutoAt).toBeUndefined()
    expect(leaseDeadline(claimed!)).toBe(2_500)
    expect(isLeaseExpired(claimed!, 2_499)).toBe(false)
    expect(isLeaseExpired(claimed!, 2_500)).toBe(true)

    const requeued = await run(
      store.requeueTask(claimed!, {
        nextAutoAt: 5_000,
        now: 2_100,
        evidence: [
          {
            stage: "dev",
            attempt: 1,
            verdict: "fail",
            exitCode: 1,
            logPath: "/tmp/dev.log",
            logSha256: "0".repeat(64),
            at: 2_100,
          },
        ],
      }),
    )
    expect(requeued).toMatchObject({ status: "pending", nextAutoAt: 5_000, attempts: 1 })
    expect(requeued.leaseExpiresAt).toBeUndefined()
    expect(requeued.heartbeatAt).toBeUndefined()
    expect(requeued.startedAt).toBeUndefined()
    expect(requeued.sessionID).toBeUndefined()
    expect((await run(store.ready(4_999))).map((item) => item.code)).toEqual([])
    expect((await run(store.ready(5_000))).map((item) => item.code)).toEqual(["A"])

    const blocked = await run(store.blockTask(requeued, "dev:fail", { now: 5_001 }))
    expect(blocked).toMatchObject({ status: "blocked", blockedReason: "dev:fail", finishedAt: 5_001 })
    expect(blocked.nextAutoAt).toBeUndefined()
    expect(blocked.leaseExpiresAt).toBeUndefined()
  })

  test("inherits the newest project session model and lets explicit task model win", () => {
    const sessions = [
      {
        metadata: { source: WORKLOOP_SESSION_SOURCE },
        model: { providerID: "worker", id: "forced" },
      },
      { metadata: {} },
      { model: { providerID: "anthropic", id: "claude", variant: "high" } },
      { model: { providerID: "older", id: "model" } },
    ]
    expect(pickRecentSessionModel(sessions)).toBe("anthropic/claude#high")
    expect(resolveTaskModel(undefined, sessions)).toBe("anthropic/claude#high")
    expect(resolveTaskModel("openai/gpt-5", sessions)).toBe("openai/gpt-5")
    expect(resolveTaskModel(undefined, [{ metadata: {} }])).toBeUndefined()
  })
})

describe("native workloop retry policy", () => {
  const pipeline = parsePipeline(`schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "true"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`)

  const task = (attempts: number, maxAttempts: number): Task => ({
    id: "t1",
    code: "T1",
    title: "T1",
    brief: "do T1",
    directory: "/project",
    status: "running",
    priority: 50,
    dependsOn: [],
    attempts,
    maxAttempts,
    createdAt: 1,
    updatedAt: 1,
  })

  const evidence = (attempt: number): StageEvidence => ({
    stage: "dev",
    attempt,
    verdict: "fail",
    exitCode: 1,
    logPath: `/tmp/dev-${attempt}.log`,
    logSha256: "a".repeat(64),
    at: 100,
  })

  test("re-queues failed tasks with stage backoff while both limits allow retry", () => {
    const decision = decideFailureRetry({
      task: task(1, 3),
      evidence: [evidence(1)],
      pipeline,
      now: 1_000,
    })
    expect(decision).toMatchObject({
      retry: true,
      nextAutoAt: 31_000,
      backoffMs: 30_000,
      stage: "dev",
      stageAttempts: 1,
      stageMaxAttempts: 2,
      taskAttempts: 1,
      taskMaxAttempts: 3,
    })
  })

  test("blocks once stage max_attempts or task maxAttempts is exhausted", () => {
    const stageExhausted = decideFailureRetry({
      task: task(2, 3),
      evidence: [evidence(1), evidence(2)],
      pipeline,
      now: 1_000,
    })
    expect(stageExhausted).toMatchObject({ retry: false, stageAttempts: 2, stageMaxAttempts: 2 })

    const taskExhausted = decideFailureRetry({
      task: task(2, 2),
      evidence: [evidence(1)],
      pipeline,
      now: 1_000,
    })
    expect(taskExhausted).toMatchObject({ retry: false, taskAttempts: 2, taskMaxAttempts: 2 })

    const executionFailure = decideFailureRetry({
      task: task(1, 2),
      evidence: [],
      pipeline,
      now: 1_000,
      defaultBackoffMs: 5_000,
    })
    expect(executionFailure).toMatchObject({ retry: true, nextAutoAt: 6_000, backoffMs: 5_000 })
  })
})

describe("native workloop evidence pipeline", () => {
  test("runs configured stages and records passing evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo dev-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
[stage.test]
order_no = 2
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo test-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
      )
      const task = {
        id: "t1",
        code: "T1",
        title: "T1",
        brief: "do T1",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const data = join(root, "global-data")
      const result = runTaskStages(task, { projectRoot: root, dataDirectory: data })
      expect(result.ok).toBe(true)
      expect(result.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["dev:pass", "test:pass"])
      expect(result.evidence.every((item) => item.logSha256.length === 64)).toBe(true)
      // Runtime logs stay in global state; the project tree is not polluted with .ai/state.
      expect(result.evidence.every((item) => item.logPath.startsWith(join(data, "harness", "workloop", "runs")))).toBe(true)
      await expect(
        Bun.file(join(root, ".ai", "state", "workloop", "runs", "T1", "dev-attempt-1.log")).exists(),
      ).resolves.toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("runs dev/test/doc stages in order and requires every stage to pass", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-dtd-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo dev-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
[stage.test]
order_no = 2
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo test-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
[stage.doc]
order_no = 3
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo doc-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
      )
      const task = {
        id: "t1",
        code: "DTD-1",
        title: "DTD",
        brief: "do DTD",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const result = runTaskStages(task, { projectRoot: root })
      expect(result.ok).toBe(true)
      expect(result.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual([
        "dev:pass",
        "test:pass",
        "doc:pass",
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("retry resumes after already-passed stages instead of rerunning them", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-retry-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(join(root, ".ai", "pass.flag"), "ok", "utf8")
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "test -f .ai/pass.flag"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
[stage.test]
order_no = 2
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "test -f .ai/test.flag"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
      )
      const task = {
        id: "t1",
        code: "T1",
        title: "T1",
        brief: "do T1",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const first = runTaskStages(task, { projectRoot: root })
      expect(first.ok).toBe(false)
      expect(first.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["dev:pass", "test:fail"])
      await writeFile(join(root, ".ai", "test.flag"), "ok", "utf8")
      const second = runTaskStages({ ...task, evidence: [...first.evidence] }, { projectRoot: root })
      expect(second.ok).toBe(true)
      expect(second.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["test:pass"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects undeclared project-coupled stage commands", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-coupled-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = ["npm"]
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["npm", "test"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
      )
      const task = {
        id: "t1",
        code: "T1",
        title: "T1",
        brief: "do T1",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      expect(() => runTaskStages(task, { projectRoot: root })).toThrow(/E_PROJECT_COUPLED/)
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = ["npm"]
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo npm"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
project_specific = true
`,
      )
      expect(runTaskStages(task, { projectRoot: root }).ok).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("failing stage blocks with verdict reason and stops following stages", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-fail-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo boom; exit 1"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
[stage.test]
order_no = 2
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo test-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
      )
      const task = {
        id: "t1",
        code: "T1",
        title: "T1",
        brief: "do T1",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const result = runTaskStages(task, { projectRoot: root })
      expect(result.ok).toBe(false)
      expect(result.evidence).toHaveLength(1)
      expect(result.blockedReason).toMatch(/^dev:fail/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
