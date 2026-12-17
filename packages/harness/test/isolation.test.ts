import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { createApprovalStore } from "../src/approval.js"
import { createNotificationStore } from "../src/notify.js"
import { initialAutonomyState, readAutonomyState, readHeartbeat, writeAutonomyState, writeHeartbeat } from "../src/workloop/autonomy.js"
import { createWorkloopStore } from "../src/workloop/store.js"

/**
 * 项目隔离反向测试（防止跨工作目录串数据）：
 * - 同一 harness.db/storage 下，项目 A 的任务、审批、通知、autonomy 状态/心跳绝不泄漏给项目 B；
 * - 即使损坏/误写把 directory=B 的任务塞进 A 的 key 前缀，A 的 store 也必须过滤掉（payload 目录二次校验）；
 * - 同名任务 code 在不同项目互不冲突，互不可见。
 */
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
const A = "/edata/ai/opencode"
const B = "/edata/qbittorrent/qBittorrent-Enhanced-Edition"

describe("harness project isolation (no cross-directory leakage)", () => {
  test("任务池按项目目录严格隔离，同名 code 互不冲突，A/B 互不可见", async () => {
    const { storage } = memoryStorage()
    const storeA = createWorkloopStore(storage, A)
    const storeB = createWorkloopStore(storage, B)
    await run(storeA.add({ code: "SAME", brief: "project A task" }))
    await run(storeB.add({ code: "SAME", brief: "project B task" }))
    expect((await run(storeA.list())).map((task) => task.brief)).toEqual(["project A task"])
    expect((await run(storeB.list())).map((task) => task.brief)).toEqual(["project B task"])
    const claimedA = await run(storeA.claimNext(1_000))
    expect(claimedA?.directory).toBe(A)
    expect((await run(storeB.list())).every((task) => task.directory === B)).toBe(true)
    expect((await run(storeB.ready(2_000))).map((task) => task.code)).toEqual(["SAME"])
  })

  test("误写/损坏记录：payload.directory 与当前 store 不一致时绝不返回", async () => {
    const { map, storage } = memoryStorage()
    const storeA = createWorkloopStore(storage, A)
    const storeB = createWorkloopStore(storage, B)
    await run(storeB.add({ code: "FOREIGN", brief: "b" }))
    const foreignKey = [...map.keys()].find((key) => key.startsWith("harness/workloop/"))!
    const foreignValue = map.get(foreignKey)
    // 模拟损坏/误写：把 B 的任务塞进 A 的 key 前缀（保留 directory=B）。
    map.set(`harness/workloop/${encodeURIComponent(A)}/task/forged`, foreignValue!)
    expect(await run(storeA.list())).toEqual([])
    await expect(run(storeA.byCode("FOREIGN"))).rejects.toThrow(/任务不存在/)
  })

  test("审批/通知/autonomy 状态与心跳同样按项目目录隔离", async () => {
    const { storage } = memoryStorage()
    const approvalsA = createApprovalStore(storage, A)
    const approvalsB = createApprovalStore(storage, B)
    await run(approvalsA.request({ kind: "git_push", action: "git push", reason: "a", now: 1_000 }))
    expect(await run(approvalsA.list())).toHaveLength(1)
    expect(await run(approvalsB.list())).toEqual([])

    const notifyA = createNotificationStore(storage, A)
    const notifyB = createNotificationStore(storage, B)
    await run(notifyA.add({ level: "info", kind: "test", title: "A only", body: "A" }))
    expect(await run(notifyA.list())).toHaveLength(1)
    expect(await run(notifyB.list())).toEqual([])

    const stateA = { ...initialAutonomyState(), lastAutoCode: "A-ONLY" }
    await run(writeAutonomyState(storage, A, stateA))
    expect(await run(readAutonomyState(storage, B))).toEqual(initialAutonomyState())
    await run(writeHeartbeat(storage, A, { schemaVersion: 1, at: 10, tick: 1, ready: 0, pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, verdict: "A" }))
    expect(await run(readHeartbeat(storage, B))).toBeUndefined()
  })
})
