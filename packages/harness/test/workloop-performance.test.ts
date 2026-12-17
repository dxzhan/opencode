import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { createApprovalStore } from "../src/approval.js"
import { createNotificationStore } from "../src/notify.js"
import type { Task } from "../src/workloop/model.js"
import { createWorkloopStore, findUpstreamSkips, selectReadyTasks } from "../src/workloop/store.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

function countingStorage() {
  const map = new Map<string, Schema.Json>()
  let scans = 0
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        scans += 1
        const limit = options.limit ?? 100
        const rows = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
        const page = rows.slice(0, limit)
        const lastKey = page.at(-1)?.[0]
        return {
          entries: page.map(([key, value]) => ({ key, value })),
          ...(rows.length > limit && lastKey !== undefined ? { next: lastKey } : {}),
        }
      }),
  }
  return { map, storage, scans: () => scans, reset: () => void (scans = 0) }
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
})
