import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { runTaskStages } from "../src/workloop/pipeline.js"
import { createWorkloopStore } from "../src/workloop/store.js"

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
