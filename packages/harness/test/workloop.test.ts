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

  test("用户任务永远优先于自动补货任务（即使自动任务 priority 更高）", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(
      store.add({
        code: "WL-GATE-X",
        brief: "auto gate",
        origin: "workloop:check:typecheck",
        priority: 95,
        candidate: { evidence: "e", acceptance: "a", impact: "i", fingerprint: "f" },
      }),
    )
    await run(store.add({ code: "WL-USER-1", brief: "user task", origin: "tui", priority: 50 }))
    const ready = await run(store.ready())
    expect(ready.map((task) => task.code)).toEqual(["WL-USER-1", "WL-GATE-X"])
    expect((await run(store.claimNext()))?.code).toBe("WL-USER-1")
  })

  test("上游 blocked/cancelled/skipped 时机械传播 skipped，不阻塞其他分支，并可手动 retry", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const a = await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    await run(store.add({ code: "C", brief: "c", dependsOn: ["B"] }))
    await run(store.add({ code: "D", brief: "d", dependsOn: ["A"] }))
    await run(store.add({ code: "E", brief: "e", priority: 10 }))

    // 上游 blocked：整条依赖链都标 skipped，独立分支 E 仍可 ready/认领。
    await run(store.blockTask(a, "boom", { now: 1_000 }))
    const afterBlock = await run(store.list())
    expect(afterBlock.find((t) => t.code === "B")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:A",
      finishedAt: 1_000,
    })
    expect(afterBlock.find((t) => t.code === "C")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:B",
    })
    expect(afterBlock.find((t) => t.code === "D")?.blockedReason).toBe("upstream_failed:A")
    expect((await run(store.ready(1_001))).map((t) => t.code)).toEqual(["E"])

    // 新建任务若依赖失败节点，入池即 skipped，不会永远 pending。
    const late = await run(store.add({ code: "F", brief: "f", dependsOn: ["A"] }))
    expect(late).toMatchObject({ status: "skipped", blockedReason: "upstream_failed:A" })

    // 手动 retry 需要上游恢复后才可执行；retry A 后把 A 做完，再 retry B/C/D。
    const retriedA = await run(store.retry("A"))
    expect(retriedA).toMatchObject({ status: "pending", attempts: 0 })
    const claimedA = await run(store.claimNext(2_000))
    expect(claimedA?.code).toBe("A")
    await run(store.update(claimedA!, { status: "done", finishedAt: 2_100 }))
    const retriedB = await run(store.retry("B"))
    expect(retriedB.status).toBe("pending")
    expect((await run(store.ready(2_200))).map((t) => t.code).sort()).toEqual(["B", "E"])
    expect((await run(store.retry("C"))).status).toBe("pending")
  })

  test("cancel 同样向上游下游传播 skipped", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    await run(store.cancel("A"))
    expect((await run(store.byCode("B"))).status).toBe("skipped")
    expect((await run(store.byCode("B"))).blockedReason).toBe("upstream_failed:A")
  })

  test("update 把 pending 依赖改为失败上游时立即 skipped 并向下传播", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const a = await run(store.add({ code: "A", brief: "a" }))
    const b = await run(store.add({ code: "B", brief: "b" }))
    await run(store.add({ code: "C", brief: "c", dependsOn: ["B"] }))
    await run(store.blockTask(a, "boom", { now: 1_000 }))

    const updated = await run(store.update(b, { dependsOn: ["A"] }))
    expect(updated).toMatchObject({
      code: "B",
      status: "skipped",
      blockedReason: "upstream_failed:A",
    })
    expect(updated.finishedAt).toBeGreaterThanOrEqual(1_000)
    const downstream = await run(store.byCode("C"))
    expect(downstream).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:B",
    })
    expect((await run(store.ready())).map((task) => task.code)).not.toContain("B")
  })

  test("旧快照不能回滚或复活已被并发更新/取消的任务", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const pending = await run(store.add({ code: "P", brief: "p", priority: 10 }))
    await run(store.update(pending, { priority: 90 }))
    // 用更新前的旧快照改另一个字段：必须基于持久化最新任务合并，不能把 priority 回滚成 10。
    const merged = await run(store.update(pending, { title: "renamed" }))
    expect(merged).toMatchObject({ title: "renamed", priority: 90 })

    await run(store.add({ code: "S", brief: "s", priority: 100 }))
    const claimed = await run(store.claimNext(1_000, 500))
    const cancelled = await run(store.cancel("S"))
    expect(claimed?.code).toBe("S")
    expect(claimed?.status).toBe("running")
    expect(cancelled.status).toBe("cancelled")
    // 反向样本：长异步结算前拿到的 running 快照不得把 cancelled 覆盖成 done/running/pending/blocked。
    await expect(run(store.update(claimed!, { status: "done", finishedAt: 2_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.update(claimed!, { workerPhase: "active" }))).rejects.toThrow(/E_WORKLOOP_STALE/)
    await expect(run(store.requeueTask(claimed!, { nextAutoAt: 2_000, now: 2_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.blockTask(claimed!, "interrupted by the user", { now: 2_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    const final = await run(store.byCode("S"))
    expect(final).toMatchObject({ status: "cancelled" })
    expect(final.finishedAt).toBe(cancelled.finishedAt)
  })

  test("同状态重排后旧执行快照不得覆盖新执行的结算/中断/重排/阻塞", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "R", brief: "r", maxAttempts: 3 }))
    const first = await run(store.claimNext(1_000, 500))
    const boundFirst = await run(store.update(first!, { sessionID: "ses_old", workerPhase: "running" }))
    expect(first?.revision).toBe(2)
    expect(boundFirst.revision).toBe(2)
    const requeued = await run(store.requeueTask(boundFirst, { nextAutoAt: 2_000, now: 1_500 }))
    expect(requeued.revision).toBe(3)
    const second = await run(store.claimNext(2_000, 500))
    expect(second).toMatchObject({ code: "R", status: "running", attempts: 2, revision: 4 })
    const boundSecond = await run(store.update(second!, { sessionID: "ses_new", workerPhase: "running" }))

    // 反向样本：旧 session 快照仍显示 running，但已属于上一轮执行（rev 2 vs 当前 rev 4），
    // 任何结算/心跳更新/重排/阻塞都必须被拒绝，不能覆盖新执行。
    await expect(run(store.update(boundFirst, { status: "done", finishedAt: 3_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.update(boundFirst, { workerPhase: "active", heartbeatAt: 3_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.requeueTask(boundFirst, { nextAutoAt: 3_000, now: 3_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.blockTask(boundFirst, "interrupted by the user", { now: 3_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    const afterStale = await run(store.byCode("R"))
    expect(afterStale).toMatchObject({
      status: "running",
      attempts: 2,
      sessionID: "ses_new",
      revision: boundSecond.revision,
    })
    expect(afterStale.finishedAt).toBeUndefined()
    expect(afterStale.blockedReason).toBeUndefined()

    // 新执行自己的新鲜快照仍可正常结算。
    const done = await run(store.update(boundSecond, { status: "done", finishedAt: 3_100 }))
    expect(done).toMatchObject({ status: "done", finishedAt: 3_100, revision: 5 })
  })

  test("已删除任务不能被旧快照复活，终态任务不能被阻塞/重排", async () => {
    const { map, storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const task = await run(store.add({ code: "D", brief: "d" }))
    const key = `harness/workloop/${encodeURIComponent("/project")}/task/${task.id}`
    map.delete(key)
    await expect(run(store.update(task, { title: "resurrect" }))).rejects.toThrow(/E_WORKLOOP_STALE/)
    await expect(run(store.requeueTask(task, { nextAutoAt: 1_000, now: 1_000 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.blockTask(task, "boom", { now: 1_000 }))).rejects.toThrow(/E_WORKLOOP_STALE/)
    expect(map.has(key)).toBe(false)

    const done = await run(store.add({ code: "DONE", brief: "done" }))
    const finished = await run(store.update(done, { status: "done", finishedAt: 2_000 }))
    await expect(run(store.blockTask(finished, "late failure", { now: 2_100 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )
    await expect(run(store.requeueTask(finished, { nextAutoAt: 2_200, now: 2_200 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )
    await expect(run(store.cancel("DONE"))).rejects.toThrow(/E_WORKLOOP_TRANSITION/)
    const cancelTarget = await run(store.add({ code: "CANCEL", brief: "cancel" }))
    const cancelled = await run(store.cancel("CANCEL"))
    expect(cancelled.status).toBe("cancelled")
    await expect(run(store.blockTask(cancelTarget, "late failure", { now: 2_300 }))).rejects.toThrow(
      /E_WORKLOOP_STALE/,
    )
    await expect(run(store.blockTask(cancelled, "late failure", { now: 2_300 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )
    await expect(run(store.requeueTask(cancelled, { nextAutoAt: 2_350, now: 2_350 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )

    const root = await run(store.add({ code: "ROOT", brief: "root" }))
    const skipped = await run(store.add({ code: "SKIP", brief: "skip", dependsOn: ["ROOT"] }))
    await run(store.blockTask(root, "boom", { now: 2_400 }))
    const skippedNow = await run(store.byCode("SKIP"))
    expect(skippedNow).toMatchObject({ status: "skipped" })
    expect(skippedNow.revision).toBe((skipped.revision ?? 0) + 1)
    await expect(run(store.blockTask(skippedNow, "late failure", { now: 2_500 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )
    await expect(run(store.requeueTask(skippedNow, { nextAutoAt: 2_600, now: 2_600 }))).rejects.toThrow(
      /E_WORKLOOP_TRANSITION/,
    )
  })

  test("非法状态迁移、不可变字段/非法 schema patch 与损坏租约参数均被拒绝且不产生部分写入", async () => {
    const { map, storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const pending = await run(store.add({ code: "P", brief: "p" }))
    await expect(run(store.retry("P"))).rejects.toThrow(/E_WORKLOOP_TRANSITION/)
    const claimed = await run(store.claimNext(1_000, 500))
    expect(claimed).toMatchObject({ code: "P", status: "running", revision: 2 })
    await expect(run(store.retry("P"))).rejects.toThrow(/E_WORKLOOP_TRANSITION/)

    // update 运行时边界：不可变字段、非数组依赖与非法状态都必须在写盘前拒绝。
    await expect(run(store.update(pending, { code: "HACK" } as never))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.update(pending, { revision: 99 } as never))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.update(pending, { dependsOn: "P" } as never))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.update(claimed!, { status: "bogus" } as never))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.update(claimed!, { attempts: Number.NaN }))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    expect(await run(store.byCode("P"))).toMatchObject({
      code: "P",
      status: "running",
      revision: 2,
      attempts: 1,
    })
    expect([...map.keys()].filter((key) => key.endsWith("/task/" + pending.id))).toHaveLength(1)

    // claimNext 租约参数反向样本：0/负数/NaN/溢出都不得写 running 或损坏 leaseExpiresAt。
    const leaseTask = await run(store.add({ code: "L", brief: "l" }))
    await expect(run(store.claimNext(2_000, 0))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.claimNext(2_000, -10))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.claimNext(2_000, Number.NaN))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.claimNext(Number.NaN, 500))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.claimNext(Number.MAX_VALUE, Number.MAX_VALUE))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    expect(await run(store.byCode("L"))).toMatchObject({
      id: leaseTask.id,
      status: "pending",
      attempts: 0,
      revision: 1,
    })
  })

  test("update 拒绝跨多跳依赖成环/缺失/自依赖且不产生部分写入", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    await run(store.add({ code: "C", brief: "c", dependsOn: ["B"] }))
    await run(store.add({ code: "D", brief: "d", dependsOn: ["C"] }))
    const a = await run(store.byCode("A"))
    const b = await run(store.byCode("B"))
    // 多跳成环：A -> D -> C -> B -> A；自依赖；缺失依赖；重复依赖归一化不误伤。
    await expect(run(store.update(a, { dependsOn: ["D"] }))).rejects.toThrow(/E_WORKLOOP_DAG/)
    await expect(run(store.update(b, { dependsOn: ["B"] }))).rejects.toThrow(/E_WORKLOOP_DAG/)
    await expect(run(store.update(b, { dependsOn: ["missing"] }))).rejects.toThrow(/依赖不存在/)
    const sameDeps = await run(store.update(b, { dependsOn: ["A", "A"] }))
    expect(sameDeps.dependsOn).toEqual(["A"])
    const snapshot = await run(store.list())
    expect(snapshot.find((item) => item.code === "A")?.dependsOn).toEqual([])
    expect(snapshot.find((item) => item.code === "B")?.dependsOn).toEqual(["A"])
    expect(snapshot.find((item) => item.code === "D")?.status).toBe("pending")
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

  test("rejects invalid task inputs and DAG violations on add/update", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    // 自动候选四要素门禁：缺项直接拒绝；普通人工任务不强制 candidate。
    await expect(
      run(store.add({ code: "W1", brief: "w", origin: "workloop:self:correctness" })),
    ).rejects.toThrow(/candidate 四要素/)
    await expect(
      run(
        store.add({
          code: "W2",
          brief: "w",
          origin: "workloop:self:correctness",
          candidate: { evidence: "e", acceptance: "a", impact: "", fingerprint: "f" },
        }),
      ),
    ).rejects.toThrow(/evidence\/acceptance\/impact\/fingerprint/)
    await expect(
      run(
        store.add({
          code: "W2B",
          brief: "w",
          origin: "workloop:self:correctness",
          candidate: null as never,
        }),
      ),
    ).rejects.toThrow(/candidate 四要素/)
    const w3 = await run(
      store.add({
        code: "W3",
        brief: "w",
        origin: "workloop:self:correctness",
        candidate: { evidence: "e", acceptance: "a", impact: "i", fingerprint: "f" },
      }),
    )
    expect(w3.candidate?.fingerprint).toBe("f")
    await expect(run(store.add({ code: "N", brief: "n", maxAttempts: 0 }))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.add({ code: "N", brief: "n", maxAttempts: 1.5 }))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.add({ code: "N", brief: "n", priority: Number.NaN }))).rejects.toThrow(/E_WORKLOOP_INPUT/)

    const a = await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    // dependsOn 运行时反向样本：非数组/非字符串不能按字符展开或落盘半成品。
    await expect(run(store.add({ code: "BAD1", brief: "bad", dependsOn: "A" as never }))).rejects.toThrow(
      /E_WORKLOOP_INPUT/,
    )
    await expect(run(store.add({ code: "BAD2", brief: "bad", dependsOn: ["A", 2] as never }))).rejects.toThrow(
      /E_WORKLOOP_INPUT/,
    )
    expect((await run(store.list())).some((task) => task.code.startsWith("BAD"))).toBe(false)
    await expect(run(store.update(a, { dependsOn: ["A"] }))).rejects.toThrow(/E_WORKLOOP_DAG/)
    await expect(run(store.update(a, { dependsOn: ["B"] }))).rejects.toThrow(/E_WORKLOOP_DAG/)
    await expect(run(store.update(a, { dependsOn: ["missing"] }))).rejects.toThrow(/依赖不存在/)
    await expect(run(store.update(a, { attempts: -1 }))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    await expect(run(store.update(a, { recoveryAttempts: 1.5 }))).rejects.toThrow(/E_WORKLOOP_INPUT/)
    expect((await run(store.byCode("A"))).attempts).toBe(0)
  })

  test("终态任务不能重复取消，上游未恢复时重试被拒绝而不产生自动撤销的 pending", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const root = await run(store.add({ code: "ROOT", brief: "root" }))
    await run(store.add({ code: "CHILD", brief: "child", dependsOn: ["ROOT"] }))
    await run(store.add({ code: "GRAND", brief: "grand", dependsOn: ["CHILD"] }))
    await run(store.blockTask(root, "boom", { now: 1_000 }))
    expect((await run(store.byCode("CHILD"))).status).toBe("skipped")
    expect((await run(store.byCode("GRAND"))).status).toBe("skipped")

    const childBefore = await run(store.byCode("CHILD"))
    await expect(run(store.retry("CHILD"))).rejects.toThrow(/上游任务尚未恢复/)
    expect(await run(store.byCode("CHILD"))).toMatchObject({
      status: "skipped",
      revision: childBefore.revision,
      blockedReason: "upstream_failed:ROOT",
    })

    // 上游回到 pending（尚未失败）后允许重试，后继等待上游完成而不是被 reconcile 立刻撤销。
    await run(store.retry("ROOT"))
    const retriedChild = await run(store.retry("CHILD"))
    expect(retriedChild.status).toBe("pending")
    expect((await run(store.reconcile(1_100))).skipped).toEqual([])
    expect((await run(store.byCode("CHILD"))).status).toBe("pending")

    // 终态（已取消/已跳过）不可再次取消，反向样本不得改写 revision/finishedAt。
    const cancelled = await run(store.cancel("ROOT"))
    await expect(run(store.cancel("ROOT"))).rejects.toThrow(/终态任务不能取消（当前 cancelled）/)
    expect(await run(store.byCode("ROOT"))).toMatchObject({
      status: "cancelled",
      revision: cancelled.revision,
      finishedAt: cancelled.finishedAt,
    })
    expect((await run(store.byCode("CHILD"))).status).toBe("skipped")
    await expect(run(store.cancel("CHILD"))).rejects.toThrow(/终态任务不能取消（当前 skipped）/)
  })

  test("manual retry 清掉上一轮 transient 监控字段，但保留 recovery 审计计数", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "TR", brief: "transient", maxAttempts: 3 }))
    const claimed = await run(store.claimNext(1_000, 500))
    const stalled = await run(
      store.update(claimed!, {
        sessionID: "ses_old",
        monitorOwner: "owner-old",
        workerPhase: "stalled",
        stalledSince: 1_100,
        lastProbeAt: 1_200,
        probeFailures: 2,
        lastProgressAt: 1_100,
        lastProgressKey: "2:assistant:10",
        recoveryAttempts: 1,
        lastRecoveryAction: "resume",
        lastRecoveryAt: 1_200,
      }),
    )
    const blocked = await run(store.blockTask(stalled, "worker stalled", { now: 1_300 }))
    const retried = await run(store.retry(blocked.code))
    expect(retried).toMatchObject({
      status: "pending",
      attempts: 0,
      recoveryAttempts: 1,
      lastRecoveryAction: "resume",
    })
    expect(retried.sessionID).toBeUndefined()
    expect(retried.workerPhase).toBeUndefined()
    expect(retried.monitorOwner).toBeUndefined()
    expect(retried.stalledSince).toBeUndefined()
    expect(retried.lastProbeAt).toBeUndefined()
    expect(retried.probeFailures).toBeUndefined()
    expect(retried.lastProgressAt).toBeUndefined()
    expect(retried.lastProgressKey).toBeUndefined()
  })

  test("manual retry resets failed evidence while keeping passed stages skipped", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const task = await run(store.add({ code: "R", brief: "r", maxAttempts: 2 }))
    const evidence: StageEvidence[] = [
      {
        stage: "dev",
        attempt: 1,
        verdict: "pass",
        exitCode: 0,
        logPath: "/tmp/dev-1.log",
        logSha256: "a".repeat(64),
        at: 1,
      },
      {
        stage: "test",
        attempt: 1,
        verdict: "fail",
        exitCode: 1,
        logPath: "/tmp/test-1.log",
        logSha256: "b".repeat(64),
        at: 2,
      },
      {
        stage: "test",
        attempt: 2,
        verdict: "fail",
        exitCode: 1,
        logPath: "/tmp/test-2.log",
        logSha256: "c".repeat(64),
        at: 3,
      },
    ]
    await run(store.update(task, { status: "blocked", blockedReason: "test:fail", evidence }))
    const retried = await run(store.retry("R"))
    expect(retried.status).toBe("pending")
    expect(retried.attempts).toBe(0)
    expect(retried.evidence?.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["dev:pass"])
  })

  test("claim clears stale session state and cancel clears scheduling/lease fields", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const task = await run(store.add({ code: "S", brief: "s" }))
    await run(
      store.update(task, {
        status: "pending",
        sessionID: "ses_stale",
        leaseExpiresAt: 9_000,
        heartbeatAt: 8_000,
        nextAutoAt: 1_000,
      }),
    )
    const claimed = await run(store.claimNext(1_000, 500))
    expect(claimed).toMatchObject({ code: "S", status: "running", attempts: 1, leaseExpiresAt: 1_500 })
    expect(claimed?.sessionID).toBeUndefined()
    expect(claimed?.nextAutoAt).toBeUndefined()

    const cancelled = await run(store.cancel("S"))
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.leaseExpiresAt).toBeUndefined()
    expect(cancelled.heartbeatAt).toBeUndefined()
    expect(cancelled.nextAutoAt).toBeUndefined()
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

  test("upgrades opencode free model to OpenCode Go counterpart when Go is available", () => {
    const available = [
      {
        providerID: "opencode-go",
        id: "deepseek-v4.1-flash",
        enabled: true,
        status: "active",
        capabilities: { input: ["text"], output: ["text"] },
        variants: [{ id: "default" }],
      },
      {
        providerID: "opencode-go",
        id: "fallback-go",
        enabled: true,
        status: "active",
        capabilities: { input: ["text"], output: ["text"] },
      },
    ]
    const freeSession = [
      {
        metadata: {},
        model: { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "default" },
      },
      { metadata: {}, model: { providerID: "opencode-go", id: "older-go" } },
    ]
    // 有精确 Go 对应模型：直接升级到 Go，不继承会被 FreeLimitGoActiveError 拒绝的 free 模型。
    expect(resolveTaskModel(undefined, freeSession, { available })).toBe("opencode-go/deepseek-v4.1-flash#default")
    // 无精确对应模型：跳过 free，继承最近的非 free 会话模型。
    expect(
      resolveTaskModel(
        undefined,
        [
          { metadata: {}, model: { providerID: "opencode", id: "unknown-free" } },
          { metadata: {}, model: { providerID: "opencode-go", id: "older-go" } },
        ],
        { available },
      ),
    ).toBe("opencode-go/older-go")
    // 全部都是 free 且无对应模型，但 Go 可用：回退到第一个可用 Go 文本模型，避免 worker 持续失败。
    expect(
      resolveTaskModel(
        undefined,
        [{ metadata: {}, model: { providerID: "opencode", id: "unknown-free" } }],
        { available },
      ),
    ).toBe("opencode-go/deepseek-v4.1-flash")
    // 不传 available 时保持旧行为（兼容旧宿主与旧测试）。
    expect(
      resolveTaskModel(undefined, [{ metadata: {}, model: { providerID: "opencode", id: "deepseek-v4.1-flash-free" } }]),
    ).toBe("opencode/deepseek-v4.1-flash-free")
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

  test("本次失败证据优先：历史失败不把 worker/prompt 失败误判为旧阶段耗尽", () => {
    const history = [evidence(1), evidence(2)]
    const withHistory = { ...task(2, 5), evidence: history }
    // 当前失败没有新流水线证据（例如 prompt/worker 失败）：必须走默认退避，
    // 不能套用历史已耗尽的 dev 阶段 max_attempts/backoff。
    const workerFailure = decideFailureRetry({
      task: withHistory,
      evidence: history,
      currentEvidence: [],
      pipeline,
      defaultBackoffMs: 5_000,
      now: 1_000,
    })
    expect(workerFailure).toMatchObject({ retry: true, nextAutoAt: 6_000, backoffMs: 5_000 })
    expect(workerFailure.stage).toBeUndefined()
    expect(workerFailure.stageAttempts).toBeUndefined()

    // 当前确实是 dev 失败：仍按累计 history 计算 stageAttempts 并触发阶段上限。
    const stageFailure = decideFailureRetry({
      task: withHistory,
      evidence: history,
      currentEvidence: [evidence(2)],
      pipeline,
      now: 1_000,
    })
    expect(stageFailure).toMatchObject({
      retry: false,
      stage: "dev",
      stageAttempts: 2,
      stageMaxAttempts: 2,
    })
  })
})

describe("native workloop pipeline config validation", () => {
  const source = (stageBody: string, topBody = "") => `schema_version = 1
project_coupled_patterns = []
${topBody}
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "true"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
${stageBody}`

  test("rejects wrong types, negative bounds and duplicate keys", () => {
    expect(() => parsePipeline(source("").replace("timeout_ms = 60000", "timeout_ms = true"))).toThrow(/timeout_ms/)
    expect(() => parsePipeline(source("timeout_ms = true"))).toThrow(/E_CONFIG_DUPLICATE_KEY/)
    expect(() => parsePipeline(source("", "schema_version = 1"))).toThrow(/E_CONFIG_DUPLICATE_KEY/)
    expect(() => parsePipeline(source('project_specific = "yes"'))).toThrow(/project_specific/)
    expect(() => parsePipeline(source("max_attempts = 0"))).toThrow(/max_attempts/)
    expect(() => parsePipeline(source("backoff_s = -1"))).toThrow(/backoff_s/)
    expect(() => parsePipeline(source("order_no = 1.5"))).toThrow(/E_CONFIG_TYPE|E_CONFIG_SYNTAX/)
    expect(() => parsePipeline(source("fallback_plan_json = [1]"))).toThrow(/E_CONFIG_TYPE/)
    expect(() => parsePipeline(source('fallback_plan_json = "plain"'))).not.toThrow()
    const withDuplicate = source("").replace("max_attempts = 2", "max_attempts = 2\nmax_attempts = 3")
    expect(() => parsePipeline(withDuplicate)).toThrow(/E_CONFIG_DUPLICATE_KEY/)
    // 反向样本：空流水线不能无条件判成功，必须至少声明一个阶段。
    expect(() => parsePipeline(`schema_version = 1
project_coupled_patterns = []
`)).toThrow(/至少需要一个.*stage/)
  })

  test("accepts a valid fallback inline table and sorts stages by order", () => {
    const config = parsePipeline(`schema_version = 1
project_coupled_patterns = []
[stage.later]
order_no = 2
timeout_ms = 1000
silence_timeout_ms = 0
cmd = ["true"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 0
fallback_plan_json = { action = "retry", note = "safe" }
[stage.earlier]
order_no = 1
timeout_ms = 1000
silence_timeout_ms = 1000
cmd = ["true"]
assert = ["exit == 0"]
n_min = 1
max_attempts = 2
backoff_s = 10
`)
    expect(config.stages.map((stage) => stage.code)).toEqual(["earlier", "later"])
    expect(config.stages[1]?.fallback_plan_json).toBe('{"action":"retry","note":"safe"}')
  })

  test("preserves shared TOML scalar edge cases and E_CONFIG_* errors", () => {
    const escaped = parsePipeline(
      source('').replace('assert = ["exit == 0"]', 'assert = ["a\\nb\\"c\\\\d"]'),
    )
    expect(escaped.stages[0]?.assert).toEqual(['a\nb"c\\d'])
    expect(parsePipeline(source("")).project_coupled_patterns).toEqual([])
    expect(parsePipeline(source("").replace('assert = ["exit == 0"]', "assert = []")).stages[0]?.assert).toEqual([])

    const withInline = parsePipeline(
      source('fallback_plan_json = { "action" = "retry", note = "safe", }'),
    )
    expect(withInline.stages[0]?.fallback_plan_json).toBe('{"action":"retry","note":"safe"}')

    // 流水线配置保留严格数组解析：尾逗号/空项不再被静默跳过，且内联表语法错误使用 E_CONFIG_SYNTAX。
    expect(() =>
      parsePipeline(source("").replace('cmd = ["sh", "-c", "true"]', 'cmd = ["sh",]')),
    ).toThrow(/E_CONFIG_TYPE: L\d+: 字符串必须用双引号/)
    expect(() =>
      parsePipeline(source("").replace('cmd = ["sh", "-c", "true"]', 'cmd = ["sh",, "true"]')),
    ).toThrow(/E_CONFIG_TYPE: L\d+: 字符串必须用双引号/)
    expect(() =>
      parsePipeline(source("").replace('cmd = ["sh", "-c", "true"]', 'cmd = ["sh]')),
    ).toThrow(/E_CONFIG_TYPE: L\d+: 字符串未闭合/)
    expect(() =>
      parsePipeline(source("").replace('cmd = ["sh", "-c", "true"]', 'cmd = ["sh"')),
    ).toThrow(/E_CONFIG_TYPE: L\d+: 需要字符串数组/)
    expect(() => parsePipeline(source('fallback_plan_json = { action "retry" }'))).toThrow(
      /E_CONFIG_SYNTAX: L\d+: 内联表缺 : 或 =/,
    )
    expect(() => parsePipeline(source('fallback_plan_json = { action = "retry"'))).toThrow(
      /E_CONFIG_TYPE: L\d+: 字符串必须用双引号/,
    )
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

  test("keeps task run directories inside the configured runs root for dot-only codes", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-dotcode-"))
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
cmd = ["sh", "-c", "echo ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 30
`,
      )
      const data = join(root, "global-data")
      const task = {
        id: "t1",
        code: "..",
        title: "dot",
        brief: "dot",
        directory: root,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 1,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const result = runTaskStages(task, { projectRoot: root, dataDirectory: data })
      expect(result.ok).toBe(true)
      const logPath = result.evidence[0]?.logPath ?? ""
      expect(logPath.startsWith(join(data, "harness", "workloop", "runs"))).toBe(true)
      expect(logPath.includes("/../")).toBe(false)
      expect(logPath.endsWith(join("_", "dev-attempt-1.log"))).toBe(true)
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
