import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema, Semaphore } from "effect"
import { createApprovalStore } from "../src/approval.js"
import { openHarnessDbAt, type HarnessLessonStore } from "../src/db.js"
import { planRetrospectivePass, promoteGlobalLessons } from "../src/lessons.js"
import { createNotificationStore } from "../src/notify.js"
import { isDiscoveredProject } from "../src/service/store.js"
import { replenishAutonomy } from "../src/workloop/autonomy.js"
import type { Task } from "../src/workloop/model.js"
import { runTaskStagesAsync } from "../src/workloop/pipeline.js"
import { createWorkloopStore, findUpstreamSkips, selectReadyTasks } from "../src/workloop/store.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

function countingStorage() {
  const map = new Map<string, Schema.Json>()
  let scans = 0
  let entriesRead = 0
  let sets = 0
  let removes = 0
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) =>
      Effect.sync(() => {
        sets += 1
        map.set(key, value)
      }),
    remove: (key) =>
      Effect.sync(() => {
        removes += 1
        map.delete(key)
      }),
    scan: (options) =>
      Effect.sync(() => {
        scans += 1
        const limit = options.limit ?? 100
        const rows = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
        const page = rows.slice(0, limit)
        entriesRead += page.length
        const lastKey = page.at(-1)?.[0]
        return {
          entries: page.map(([key, value]) => ({ key, value })),
          ...(rows.length > limit && lastKey !== undefined ? { next: lastKey } : {}),
        }
      }),
  }
  return {
    map,
    storage,
    scans: () => scans,
    entriesRead: () => entriesRead,
    sets: () => sets,
    removes: () => removes,
    reset: () => {
      scans = 0
      entriesRead = 0
      sets = 0
      removes = 0
    },
  }
}

const makeTask = (overrides: Partial<Task> = {}): Task => ({
  id: "task-1",
  code: "T1",
  title: "T1",
  brief: "do T1",
  directory: "/project",
  status: "pending",
  priority: 50,
  dependsOn: [],
  attempts: 0,
  maxAttempts: 2,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe("workloop performance invariants", () => {
  test("selectReadyTasks builds the dependency index once instead of once per task", () => {
    let codeReads = 0
    const tasks = Array.from({ length: 200 }, (_, index) => {
      const task = makeTask({
        id: `id-${String(index).padStart(3, "0")}`,
        code: `T${String(index).padStart(3, "0")}`,
        priority: index,
        createdAt: index,
      })
      return new Proxy(task, {
        get(target, prop) {
          if (prop === "code") codeReads += 1
          return (target as unknown as Record<PropertyKey, unknown>)[prop]
        },
      })
    })

    const ready = selectReadyTasks(tasks, 100)
    expect(ready).toHaveLength(200)
    expect(ready[0]?.code).toBe("T199")
    // 旧实现会在每个任务的 isReady 内重建 Map，code 读取次数接近 n²；线性实现只需常数轮。
    expect(codeReads).toBeLessThanOrEqual(tasks.length * 2)

    const sample = [
      makeTask({ code: "A", priority: 10 }),
      makeTask({ code: "B", priority: 90, dependsOn: ["A"] }),
      makeTask({ code: "C", priority: 80, nextAutoAt: 101 }),
      makeTask({ code: "D", status: "done", priority: 99 }),
      makeTask({ code: "E", priority: 70, dependsOn: ["D"] }),
    ]
    expect(selectReadyTasks(sample, 100).map((task) => task.code)).toEqual(["E", "A"])
  })

  test("findUpstreamSkips resolves deep reverse-ordered chains in linear passes", () => {
    const depth = 300
    const tasks: Task[] = [
      makeTask({ id: "root", code: "ROOT", status: "blocked", blockedReason: "boom" }),
      ...Array.from({ length: depth }, (_, offset) => {
        const level = offset + 1
        return makeTask({
          id: `task-${level}`,
          code: `T${level}`,
          dependsOn: [level === 1 ? "ROOT" : `T${level - 1}`],
        })
      }),
    ].reverse()

    let dependencyReads = 0
    const observed = tasks.map((task) =>
      new Proxy(task, {
        get(target, prop) {
          if (prop === "dependsOn") dependencyReads += 1
          return (target as unknown as Record<PropertyKey, unknown>)[prop]
        },
      }),
    )
    const skipped = findUpstreamSkips(observed, 5_000)
    expect(skipped).toHaveLength(depth)
    expect(skipped.find((task) => task.code === "T1")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:ROOT",
      finishedAt: 5_000,
    })
    expect(skipped.find((task) => task.code === `T${depth}`)).toMatchObject({
      status: "skipped",
      blockedReason: `upstream_failed:T${depth - 1}`,
    })
    // 旧实现按轮全表扫描，每轮都重新读取 dependsOn，逆序长链为 O(n²)；线性闭包为 O(n+e)。
    expect(dependencyReads).toBeLessThanOrEqual(tasks.length * 4)

    const multi = [
      makeTask({ code: "A", status: "blocked" }),
      makeTask({ code: "B", status: "cancelled" }),
      makeTask({ code: "C", dependsOn: ["B", "A"] }),
    ]
    expect(findUpstreamSkips(multi, 7_000)[0]?.blockedReason).toBe("upstream_failed:B")
  })

  test("store avoids redundant full scans in cancel and combined update", async () => {
    const { storage, scans, reset } = countingStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    await run(store.add({ code: "C", brief: "c", dependsOn: ["B"] }))

    reset()
    const cancelled = await run(store.cancel("A"))
    expect(cancelled.status).toBe("cancelled")
    expect(scans()).toBe(1)
    const downstream = await run(store.list())
    expect(downstream.find((task) => task.code === "B")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:A",
    })
    expect(downstream.find((task) => task.code === "C")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:B",
    })

    const { storage: updateStorage, scans: updateScans, reset: resetUpdate } = countingStorage()
    const updateStore = createWorkloopStore(updateStorage, "/project")
    const x = await run(updateStore.add({ code: "X", brief: "x" }))
    const y = await run(updateStore.add({ code: "Y", brief: "y" }))
    await run(updateStore.add({ code: "Z", brief: "z", dependsOn: ["X"] }))
    resetUpdate()
    const updated = await run(updateStore.update(x, { dependsOn: [y.code], status: "blocked", blockedReason: "x" }))
    expect(updated).toMatchObject({ status: "blocked", dependsOn: ["Y"] })
    expect(updateScans()).toBe(1)
    const afterUpdate = await run(updateStore.list())
    expect(afterUpdate.find((task) => task.code === "Z")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:X",
    })
  })

  test("approval request/check settle expiry and decisions with one scan", async () => {
    const { storage, scans, reset } = countingStorage()
    const store = createApprovalStore(storage, "/project")
    const first = await run(store.request({ kind: "git_push", sessionID: "ses_a", now: 1_000 }))
    expect(first.created).toBe(true)

    reset()
    const duplicate = await run(store.request({ kind: "git_push", sessionID: "ses_a", now: 1_100 }))
    expect(duplicate).toMatchObject({ created: false, approval: { id: first.approval.id } })
    expect(scans()).toBe(1)

    reset()
    const pending = await run(store.check({ kind: "git_push", sessionID: "ses_a", now: 1_200 }))
    expect(pending).toMatchObject({ allowed: false, created: false, approvalId: first.approval.id })
    expect(scans()).toBe(1)

    reset()
    const fresh = await run(store.check({ kind: "delete_data", taskCode: "T1", now: 1_300 }))
    expect(fresh).toMatchObject({ allowed: false, created: true })
    expect(scans()).toBe(1)

    const expiring = await run(
      store.request({ kind: "delete_data", sessionID: "ses_x", ttlMs: 500, now: 2_000 }),
    )
    reset()
    const recreated = await run(store.check({ kind: "delete_data", sessionID: "ses_x", now: 2_600 }))
    expect(recreated).toMatchObject({ allowed: false, created: true })
    expect(recreated.approvalId).not.toBe(expiring.approval.id)
    expect(scans()).toBe(1)
    const listed = await run(store.list())
    expect(listed.find((item) => item.id === expiring.approval.id)).toMatchObject({
      status: "denied",
      decidedBy: "expiry",
    })

    await run(store.decide(first.approval.id, "approve", "ok", 3_000))
    reset()
    const allowed = await run(store.check({ kind: "git_push", sessionID: "ses_a", now: 3_100 }))
    expect(allowed).toMatchObject({ allowed: true, created: false, approvalId: first.approval.id })
    expect(scans()).toBe(1)
  })

  test("approval gate settles expiry, approval and pending reuse in one scan", async () => {
    const { storage, scans, reset } = countingStorage()
    const store = createApprovalStore(storage, "/project")
    reset()
    const first = await run(
      store.gate({ kind: "git_push", action: "publish branch", sessionID: "ses_a", now: 1_000 }),
    )
    expect(first).toMatchObject({ allowed: false, created: true, expired: [] })
    expect(scans()).toBe(1)
    const firstId = first.approvalId!

    reset()
    const pending = await run(store.gate({ kind: "git_push", sessionID: "ses_a", now: 1_100 }))
    expect(pending).toMatchObject({ allowed: false, created: false, approvalId: firstId, expired: [] })
    expect(scans()).toBe(1)

    await run(store.decide(firstId, "approve", undefined, 1_200))
    reset()
    const allowed = await run(store.gate({ kind: "git_push", sessionID: "ses_a", now: 1_300 }))
    expect(allowed).toMatchObject({ allowed: true, created: false, approvalId: firstId })
    expect(scans()).toBe(1)

    const expiring = await run(
      store.request({ kind: "delete_data", sessionID: "ses_x", ttlMs: 500, now: 2_000 }),
    )
    reset()
    const afterExpiry = await run(store.gate({ kind: "delete_data", sessionID: "ses_x", now: 2_600 }))
    expect(afterExpiry.expired.map((item) => item.id)).toEqual([expiring.approval.id])
    expect(afterExpiry).toMatchObject({ allowed: false, created: true })
    expect(afterExpiry.approvalId).not.toBe(expiring.approval.id)
    expect(scans()).toBe(1)

    // check 对外返回形状保持兼容（不泄露内部 expired 收集字段），仍只扫描一次。
    reset()
    const checked = await run(store.check({ kind: "delete_data", sessionID: "ses_x", now: 2_700 }))
    expect("expired" in checked).toBe(false)
    expect(scans()).toBe(1)
  })

  test("running worker lookup uses maintained index instead of decoding the whole task pool", async () => {
    const { map, storage, scans, entriesRead, reset } = countingStorage()
    const directory = "/project"
    const taskKeyPrefix = `harness/workloop/${encodeURIComponent(directory)}/task/`
    const runningTask = makeTask({
      id: "running-1",
      code: "RUN",
      status: "running",
      sessionID: "ses_worker",
      priority: 100,
    })
    map.set(`${taskKeyPrefix}${runningTask.id}`, JSON.stringify(runningTask))
    for (let index = 0; index < 200; index += 1) {
      const pending = makeTask({
        id: `pending-${String(index).padStart(3, "0")}`,
        code: `P${String(index).padStart(3, "0")}`,
        priority: index,
        createdAt: index + 1,
      })
      map.set(`${taskKeyPrefix}${pending.id}`, JSON.stringify(pending))
    }
    const store = createWorkloopStore(storage, directory)

    // 首次调用懒回填旧记录（扫描全池一次），返回结果与旧 filter 语义一致。
    const first = await run(store.listRunningWorkers())
    expect(first).toMatchObject([{ code: "RUN", status: "running", sessionID: "ses_worker" }])

    reset()
    const indexed = await run(store.listRunningWorkers())
    expect(indexed).toMatchObject([{ code: "RUN", status: "running", sessionID: "ses_worker" }])
    expect(scans()).toBe(1)
    expect(entriesRead()).toBe(1)

    reset()
    await run(store.list())
    expect(entriesRead()).toBeGreaterThanOrEqual(200)

    // 新认领/绑定会话的 running 任务自动进入索引，转终态后索引移除。
    const claimed = await run(store.claimNext(10_000, 60_000))
    expect(claimed?.code).toBe("P199")
    const bound = await run(store.update(claimed!, { sessionID: "ses_next" }))
    const withNext = await run(store.listRunningWorkers())
    expect(withNext.map((task) => task.code).sort()).toEqual(["P199", "RUN"])
    await run(store.update(bound, { status: "done", finishedAt: 11_000 }))
    expect((await run(store.listRunningWorkers())).map((task) => task.code)).toEqual(["RUN"])
  })

  test("running worker session lookup reads only the running index and one task key", async () => {
    const { map, storage, scans, entriesRead, reset } = countingStorage()
    const directory = "/project"
    const taskKeyPrefix = `harness/workloop/${encodeURIComponent(directory)}/task/`
    const firstRunning = makeTask({
      id: "running-a",
      code: "RUN-A",
      status: "running",
      sessionID: "ses_worker",
      createdAt: 2,
    })
    const secondRunning = makeTask({
      id: "running-b",
      code: "RUN-B",
      status: "running",
      sessionID: "ses_worker",
      createdAt: 3,
    })
    map.set(`${taskKeyPrefix}${firstRunning.id}`, JSON.stringify(firstRunning))
    map.set(`${taskKeyPrefix}${secondRunning.id}`, JSON.stringify(secondRunning))
    for (let index = 0; index < 200; index += 1) {
      const pending = makeTask({
        id: `pending-${String(index).padStart(3, "0")}`,
        code: `P${String(index).padStart(3, "0")}`,
        priority: index,
        createdAt: index + 10,
      })
      map.set(`${taskKeyPrefix}${pending.id}`, JSON.stringify(pending))
    }
    const store = createWorkloopStore(storage, directory)

    // 首次懒回填索引需要扫一次任务池，但返回与原 list().find 相同的首个匹配（createdAt 最早）。
    const first = await run(store.findRunningTaskBySession("ses_worker"))
    expect(first).toMatchObject({ code: "RUN-A", status: "running", sessionID: "ses_worker" })

    reset()
    const second = await run(store.findRunningTaskBySession("ses_worker"))
    expect(second?.code).toBe("RUN-A")
    // 只扫描 running/ 索引前缀（2 条），任务本体走单 key get，不读取 200+ 条 pending 任务。
    expect(scans()).toBe(1)
    expect(entriesRead()).toBe(2)

    // 未匹配的会话（普通用户会话事件）也不得回退全量扫描任务池。
    reset()
    expect(await run(store.findRunningTaskBySession("ses_unrelated"))).toBeUndefined()
    expect(scans()).toBe(1)
    expect(entriesRead()).toBe(2)

    // 会话绑定变更后索引同步更新：旧会话只命中仍在运行的 RUN-B，新会话命中 RUN-A。
    await run(store.update(second!, { sessionID: "ses_next" }))
    expect((await run(store.findRunningTaskBySession("ses_worker")))?.code).toBe("RUN-B")
    expect((await run(store.findRunningTaskBySession("ses_next")))?.code).toBe("RUN-A")

    // 反向样本：索引残留指向已结束任务时必须二次校验并跳过，仍能找到同会话的有效 running 任务。
    const indexKeyPrefix = `harness/workloop/${encodeURIComponent(directory)}/running/`
    map.set(
      `${indexKeyPrefix}stale-done`,
      JSON.stringify({ id: "done-1", code: "DONE", sessionID: "ses_next", createdAt: 1 }),
    )
    map.set(
      `${taskKeyPrefix}done-1`,
      JSON.stringify(
        makeTask({ id: "done-1", code: "DONE", status: "done", sessionID: "ses_next", createdAt: 1 }),
      ),
    )
    expect((await run(store.findRunningTaskBySession("ses_next")))?.code).toBe("RUN-A")
  })

  test("worker heartbeat update rewrites only the task row, not the unchanged running index", async () => {
    const { storage, sets, removes, reset } = countingStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "RUN", brief: "run" }))
    const claimed = await run(store.claimNext(1_000, 60_000))
    const bound = await run(store.update(claimed!, { sessionID: "ses_worker" }))
    await run(store.listRunningWorkers())

    reset()
    const heartbeat = await run(store.update(bound, { heartbeatAt: 5_000, lastProbeAt: 5_000 }))
    expect(heartbeat.heartbeatAt).toBe(5_000)
    // 旧实现会把未变化的 running 索引记录再写一遍（2 次 set）；现在只写任务本体 1 次。
    expect(sets()).toBe(1)
    expect(removes()).toBe(0)
    expect((await run(store.listRunningWorkers())).map((item) => item.code)).toEqual(["RUN"])

    // 会话变化必须同步改写索引（索引 + 任务 2 次 set），语义不丢。
    reset()
    const rebound = await run(store.update(heartbeat, { sessionID: "ses_next" }))
    expect(sets()).toBe(2)
    expect((await run(store.findRunningTaskBySession("ses_next")))?.code).toBe("RUN")

    // 转终态必须写任务并删除索引，不再被事件查找命中。
    reset()
    await run(store.update(rebound, { status: "done", finishedAt: 6_000 }))
    expect(sets()).toBe(1)
    expect(removes()).toBe(1)
    expect(await run(store.findRunningTaskBySession("ses_next"))).toBeUndefined()
  })

  test("single approval decide/get and notification ack use direct key reads (zero scans)", async () => {
    const { storage, scans, entriesRead, reset } = countingStorage()
    const approvals = createApprovalStore(storage, "/project")
    const requested = await run(
      approvals.request({ kind: "git_push", sessionID: "ses_a", now: 1_000 }),
    )
    for (let index = 0; index < 40; index += 1) {
      await run(
        approvals.request({ kind: "delete_data", sessionID: `ses_${index}`, now: 1_100 + index }),
      )
    }
    reset()
    const fetched = await run(approvals.get(requested.approval.id))
    expect(fetched.id).toBe(requested.approval.id)
    expect(scans()).toBe(0)
    expect(entriesRead()).toBe(0)

    reset()
    const decided = await run(approvals.decide(requested.approval.id, "approve", "ok", 2_000))
    expect(decided).toMatchObject({ status: "approved", decidedBy: "user" })
    expect(scans()).toBe(0)
    expect(entriesRead()).toBe(0)

    const notifications = createNotificationStore(storage, "/project")
    const older = await run(notifications.add({ kind: "workloop.done", title: "old", body: "old", now: 1_000 }))
    await run(notifications.add({ kind: "workloop.done", title: "new", body: "new", now: 2_000 }))
    reset()
    const acked = await run(notifications.ack(older.id, 3_000))
    expect(acked.readAt).toBe(3_000)
    expect(scans()).toBe(0)
    expect(entriesRead()).toBe(0)
    expect((await run(notifications.list({ unreadOnly: true }))).map((item) => item.title)).toEqual(["new"])
  })

  test("service directory ownership check probes only the target prefix instead of all datasets", async () => {
    const { map, storage, scans, entriesRead, reset } = countingStorage()
    const target = "/target/project"
    const encodedTarget = encodeURIComponent(target)
    map.set(
      `harness/workloop/${encodedTarget}/task/target-1`,
      JSON.stringify(makeTask({ id: "target-1", code: "TARGET", directory: target })),
    )
    for (let index = 0; index < 300; index += 1) {
      const directory = `/foreign/${index}`
      map.set(
        `harness/workloop/${encodeURIComponent(directory)}/task/task-${index}`,
        JSON.stringify(makeTask({ id: `task-${index}`, code: `F${index}`, directory })),
      )
    }
    reset()
    expect(await isDiscoveredProject({ storage }, target)).toBe(true)
    expect(scans()).toBe(1)
    expect(entriesRead()).toBe(1)

    expect(await isDiscoveredProject({ storage }, "/missing/project")).toBe(false)
    expect(scans()).toBe(4)
    expect(await isDiscoveredProject({ storage }, "relative/path")).toBe(false)
    expect(scans()).toBe(4)
  })

  test("notification summary derives latest entries and unread count from one scan", async () => {
    const { storage, scans, reset } = countingStorage()
    const store = createNotificationStore(storage, "/project")
    const older = await run(store.add({ kind: "workloop.done", title: "old", body: "old", now: 1_000 }))
    const newer = await run(store.add({ kind: "workloop.done", title: "new", body: "new", now: 2_000 }))

    reset()
    const summary = await run(store.summary(1))
    expect(summary.notifications.map((item) => item.id)).toEqual([newer.id])
    expect(summary.unread).toBe(2)
    expect(scans()).toBe(1)

    await run(store.ack(older.id, 3_000))
    reset()
    const after = await run(store.summary(20))
    expect(after.notifications.map((item) => item.id)).toEqual([newer.id, older.id])
    expect(after.unread).toBe(1)
    expect(scans()).toBe(1)
  })

  test("retrospective pass caches finalized terminal tasks instead of re-extracting and querying every tick", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-retro-cache-"))
    try {
      const db = openHarnessDbAt(join(root, "data"))
      try {
        const project = "/project"
        const terminalTask = (index: number): Task => {
          const hasSignal = index % 2 === 0
          return makeTask({
            id: `retro-${index}`,
            code: `R${index}`,
            directory: project,
            status: hasSignal ? "blocked" : "done",
            attempts: hasSignal ? 2 : 1,
            ...(hasSignal ? { blockedKind: "task" as const, blockedReason: "dev exit 1" } : {}),
            evidence: hasSignal
              ? [
                  {
                    stage: "dev",
                    attempt: 1,
                    verdict: "fail",
                    exitCode: 1,
                    logPath: `/data/runs/R${index}/dev-attempt-1.log`,
                    logSha256: "a".repeat(64),
                    at: 3_000,
                  },
                ]
              : [],
            createdAt: 1_000 + index,
            updatedAt: 10_000 + index,
            startedAt: 2_000 + index,
            finishedAt: 10_000 + index,
          })
        }
        const tasks = Array.from({ length: 120 }, (_, index) => terminalTask(index))
        let listCalls = 0
        const store: Pick<HarnessLessonStore, "list" | "insert"> = {
          list: (options) => {
            listCalls += 1
            return db.lessons.list(options)
          },
          insert: (input) => db.lessons.insert(input),
        }
        const cache = new Map<string, string>()

        const first = planRetrospectivePass({ projectDirectory: project, tasks, store, cache, now: 20_000 })
        expect(first.projectionDirty).toBe(true)
        expect(first.pendingModels).toHaveLength(60)
        expect(listCalls).toBe(120)

        // pending 记录不写 cache：模型摘要未收口前下一拍仍必须重查推进。
        listCalls = 0
        const second = planRetrospectivePass({ projectDirectory: project, tasks, store, cache, now: 20_001 })
        expect(second.pendingModels).toHaveLength(60)
        expect(second.projectionDirty).toBe(true)
        expect(listCalls).toBe(60)

        for (const item of second.pendingModels) {
          db.lessons.update(item.recordId, { modelStatus: "done", status: "active", at: 20_002 })
        }
        listCalls = 0
        const third = planRetrospectivePass({ projectDirectory: project, tasks, store, cache, now: 20_003 })
        expect(third.pendingModels).toEqual([])
        expect(third.projectionDirty).toBe(false)
        expect(listCalls).toBe(60)

        // 稳态：120 个终态任务全部命中签名缓存，零 lesson 查询、零机械提取。
        listCalls = 0
        const fourth = planRetrospectivePass({ projectDirectory: project, tasks, store, cache, now: 20_004 })
        expect(fourth).toEqual({ projectionDirty: false, pendingModels: [] })
        expect(listCalls).toBe(0)
        expect(cache.size).toBe(120)

        // 缓存按当前终态任务集合裁剪，任务被移除后不会在内存里无界增长。
        planRetrospectivePass({ projectDirectory: project, tasks: tasks.slice(0, 10), store, cache, now: 20_005 })
        expect(cache.size).toBe(10)

        // 任务字段/证据变化会改变签名并按原逻辑重新核对。
        const changed = { ...tasks[1]!, attempts: 3, blockedReason: "dev exit 2" }
        listCalls = 0
        planRetrospectivePass({ projectDirectory: project, tasks: [changed], store, cache, now: 20_006 })
        expect(listCalls).toBe(1)
      } finally {
        db.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("global lesson promotion checks existing global fingerprints once instead of per eligible group", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-lesson-promotion-"))
    try {
      const db = openHarnessDbAt(join(root, "data"))
      try {
        for (const group of [0, 1, 2]) {
          for (const project of [0, 1, 2]) {
            db.lessons.insert({
              projectDirectory: `/project-${project}`,
              source: "task",
              taskCode: `T-${group}-${project}`,
              fingerprint: `fp-${group}`,
              status: "active",
              modelStatus: "done",
              signals: ["stage:dev"],
              mechanical: {},
              title: `title-${group}`,
              summaryText: `summary-${group}`,
              guidance: "guidance",
              tags: ["stage:dev"],
              evidenceRefs: [],
              at: 1_000 + group * 10 + project,
            })
          }
        }
        let globalListCalls = 0
        let fingerprintQueries = 0
        const store: HarnessLessonStore = {
          ...db.lessons,
          list: (options) => {
            if (options?.source === "global") globalListCalls += 1
            return db.lessons.list(options)
          },
          sourceFingerprints: (source) => {
            fingerprintQueries += 1
            return db.lessons.sourceFingerprints(source)
          },
        }
        const globalHome = join(root, "home", ".ai")
        const promoted = await promoteGlobalLessons({ store, globalHome, now: 30_000 })
        expect([...promoted.promoted].sort()).toEqual(["fp-0", "fp-1", "fp-2"])
        expect(globalListCalls).toBe(0)
        expect(fingerprintQueries).toBe(1)

        const again = await promoteGlobalLessons({ store, globalHome, now: 31_000 })
        expect(again.promoted).toEqual([])
        expect(globalListCalls).toBe(0)
        expect(fingerprintQueries).toBe(2)
      } finally {
        db.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("autonomy replenish avoids a second full task scan when the check is not due", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-autonomy-scan-"))
    try {
      const project = join(root, "project")
      const data = join(root, "data")
      await mkdir(join(project, ".ai"), { recursive: true })
      await writeFile(
        join(project, ".ai", "loop-project.toml"),
        [
          "schema_version = 1",
          'status = "active"',
          'task_code_prefix = "WL"',
          "self_improve = false",
          'focus_cycle = ["performance"]',
          "focus_cooldown_ms = 0",
          "daily_task_limit = 5",
          'check_command = "none"',
          "check_timeout_ms = 10000",
          "check_interval_ms = 60000",
          "no_candidate_limit = 2",
          "round_deadline_ms = 2700000",
          'human_stop = ["destructive", "push", "contract", "money", "compliance"]',
        ].join("\n"),
      )
      const { storage, scans, reset } = countingStorage()
      const store = createWorkloopStore(storage, project)
      reset()
      const result = await run(
        replenishAutonomy({
          storage,
          store,
          directory: project,
          dataDirectory: data,
          lock: Semaphore.makeUnsafe(1),
          clock: () => 1_000,
        }),
      )
      expect(result.status).toBe("safe_mode")
      // 旧实现即使 check 未到期也要释放锁再重读配置/状态并重新 store.list()（2 次全量扫描）。
      expect(scans()).toBe(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("async pipeline keeps the event loop responsive and produces the same evidence shape", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-pipeline-async-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 5000
silence_timeout_ms = 5000
cmd = ["sh", "-c", "sleep 0.25; echo dev-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 1
[stage.test]
order_no = 2
timeout_ms = 5000
silence_timeout_ms = 5000
cmd = ["sh", "-c", "echo test-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 1
`,
      )
      const task = makeTask({ id: "async-1", code: "ASYNC-1", directory: root, status: "running", attempts: 1 })
      let ticks = 0
      const ticker = setInterval(() => {
        ticks += 1
      }, 20)
      try {
        const result = await runTaskStagesAsync(task, { projectRoot: root }, 5_000)
        expect(result.ok).toBe(true)
        expect(result.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["dev:pass", "test:pass"])
        expect(result.evidence.every((item) => item.logSha256.length === 64 && item.at === 5_000)).toBe(true)
        // 旧同步路径会阻塞事件循环直到 sleep 结束，interval 一次都不会触发；异步路径期间至少触发多次。
        expect(ticks).toBeGreaterThanOrEqual(3)
      } finally {
        clearInterval(ticker)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("async pipeline enforces stage timeout without hanging", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-pipeline-timeout-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 80
silence_timeout_ms = 0
cmd = ["sleep", "5"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 1
`,
      )
      const task = makeTask({ id: "timeout-1", code: "TIMEOUT-1", directory: root, status: "running", attempts: 1 })
      const started = Date.now()
      const result = await runTaskStagesAsync(task, { projectRoot: root }, 6_000)
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(result.ok).toBe(false)
      expect(result.evidence[0]).toMatchObject({ stage: "dev", verdict: "fail", exitCode: 127 })
      expect(result.evidence[0]?.detail).toContain("exit=127")
      expect(result.blockedReason).toMatch(/^dev:fail/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("async pipeline timeout stays failed even if stage traps SIGTERM and exits 0", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-pipeline-timeout-trap-"))
    try {
      await mkdir(join(root, ".ai", "superagent"), { recursive: true })
      await writeFile(
        join(root, ".ai", "superagent", "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 400
silence_timeout_ms = 0
cmd = ["sh", "-c", "trap 'exit 0' TERM; while :; do :; done"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 1
`,
      )
      const task = makeTask({ id: "timeout-trap-1", code: "TIMEOUT-TRAP-1", directory: root, status: "running", attempts: 1 })
      const started = Date.now()
      const result = await runTaskStagesAsync(task, { projectRoot: root }, 7_000)
      expect(Date.now() - started).toBeLessThan(3_000)
      // 反向样本：子进程捕获 SIGTERM 后 exit 0 也不能把超时伪装成 pass。
      expect(result.ok).toBe(false)
      expect(result.evidence[0]).toMatchObject({ stage: "dev", verdict: "fail", exitCode: 127 })
      expect(result.blockedReason).toMatch(/^dev:fail/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
