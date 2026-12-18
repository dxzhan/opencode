import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { harnessDbPath, openHarnessDbAt } from "../src/db.js"
import {
  createNotificationStore,
  DEFAULT_PUSH_MAX_ATTEMPTS,
  retryDueNotificationPushes,
} from "../src/notify.js"
import { collectObservation, renderObservationMarkdown } from "../src/observe.js"
import { isLeaseExpired } from "../src/workloop/lease.js"
import {
  decideWorkerMonitor,
  isExpectedRecoveryInterrupt,
  WORKER_RECOVERY_INTERRUPT_TTL_MS,
} from "../src/workloop/monitor.js"
import type { StageEvidence, Task } from "../src/workloop/model.js"
import { runTaskStagesAsync } from "../src/workloop/pipeline.js"
import { decideFailureRetry } from "../src/workloop/retry.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import { parsePipeline } from "../src/workloop/toml.js"

/**
 * 可靠性回归测试（恢复路径而非仅 happy path）：
 * - 部分写入/崩溃：blockTask 写 blocked 后传播 skipped 失败，错误必须抛出；重开 store 后 reconcile 幂等补全。
 * - 损坏持久化：无法解码的 task key 不静默消失，reconcile 显式返回 invalidKeys。
 * - 重启恢复：真实 harness.db 关闭重开后 running/lease/attempts 仍在；租约过期 + 会话失联经 monitor 重派并按退避重新认领。
 * - 通知投递：push 失败保留未读 feed 与 pending/attempts/lastError，到点重试；sender 抛错被如实记为失败，达上限标 failed。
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

describe("workloop crash and partial-write recovery", () => {
  test("失败的上游传播写回会抛错，reconcile 幂等补全 skipped 并保持后续可认领状态", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const a = await run(store.add({ code: "A", brief: "a" }))
    await run(store.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    await run(store.add({ code: "C", brief: "c", dependsOn: ["B"] }))
    await run(store.add({ code: "D", brief: "d" }))

    let injected = false
    const flaky: StorageDomain = {
      ...storage,
      set: (key, value) => {
        if (!injected && typeof value === "string" && value.includes('"status":"skipped"')) {
          injected = true
          return Effect.die(new Error("injected partial write failure"))
        }
        return storage.set(key, value)
      },
    }
    const crashing = createWorkloopStore(flaky, "/project")
    let exposed = false
    try {
      await run(crashing.blockTask(a, "boom", { now: 1_000 }))
    } catch (error) {
      exposed = String(error).includes("injected partial write failure")
    }
    expect(exposed).toBe(true)

    const mid = await run(store.list())
    expect(mid.find((task) => task.code === "A")?.status).toBe("blocked")
    expect(mid.find((task) => task.code === "B")?.status).toBe("pending")
    expect(mid.find((task) => task.code === "C")?.status).toBe("pending")

    const reconciled = await run(store.reconcile(2_000))
    expect(reconciled.skipped.map((task) => task.code).sort()).toEqual(["B", "C"])
    expect(reconciled.tasks.find((task) => task.code === "B")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:A",
      finishedAt: 2_000,
    })
    expect(reconciled.tasks.find((task) => task.code === "C")?.blockedReason).toBe("upstream_failed:B")
    expect((await run(store.ready(2_001))).map((task) => task.code)).toEqual(["D"])

    const second = await run(store.reconcile(3_000))
    expect(second.skipped).toEqual([])
    expect(second.tasks.map((task) => task.code).sort()).toEqual(["A", "B", "C", "D"])
  })

  test("上游任务恢复 done 后 reconcile 自动解除直接下游 skipped，并等待其自身完成后再放行更深下游", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const root = await run(store.add({ code: "ROOT", brief: "root" }))
    await run(store.add({ code: "CHILD", brief: "child", dependsOn: ["ROOT"] }))
    await run(store.add({ code: "GRAND", brief: "grand", dependsOn: ["CHILD"] }))
    await run(store.add({ code: "SIBLING", brief: "sibling", dependsOn: ["ROOT"] }))

    await run(store.blockTask(root, "boom", { now: 1_000 }))
    expect((await run(store.byCode("CHILD"))).status).toBe("skipped")
    expect((await run(store.byCode("GRAND"))).status).toBe("skipped")
    expect((await run(store.byCode("SIBLING"))).status).toBe("skipped")
    const childBefore = await run(store.byCode("CHILD"))

    await run(store.retry("ROOT"))
    // 上游回到 pending 尚未完成时，skipped 下游不得提前恢复。
    expect((await run(store.reconcile(1_100))).restored).toEqual([])
    expect((await run(store.byCode("CHILD"))).status).toBe("skipped")

    const claimedRoot = await run(store.claimNext(1_200, 500))
    expect(claimedRoot?.code).toBe("ROOT")
    await run(store.update(claimedRoot!, { status: "done", finishedAt: 1_300 }))
    const first = await run(store.reconcile(1_400))
    expect(first.restored.map((task) => task.code).sort()).toEqual(["CHILD", "SIBLING"])
    const child = first.tasks.find((task) => task.code === "CHILD")!
    expect(child).toMatchObject({ status: "pending" })
    expect(child.revision).toBe((childBefore.revision ?? 0) + 1)
    expect(child.blockedReason).toBeUndefined()
    expect(child.finishedAt).toBeUndefined()
    expect(first.tasks.find((task) => task.code === "SIBLING")?.status).toBe("pending")
    // 更深下游仍依赖 CHILD 自身 done，不能一并恢复。
    expect(first.tasks.find((task) => task.code === "GRAND")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:CHILD",
    })
    expect((await run(store.ready(1_500))).map((task) => task.code).sort()).toEqual(["CHILD", "SIBLING"])

    const claimedFirst = await run(store.claimNext(1_600, 500))
    expect(["CHILD", "SIBLING"]).toContain(claimedFirst?.code ?? "")
    await run(store.update(claimedFirst!, { status: "done", finishedAt: 1_700 }))
    const claimedSecond = await run(store.claimNext(1_750, 500))
    expect(["CHILD", "SIBLING"]).toContain(claimedSecond?.code ?? "")
    expect(claimedSecond?.code).not.toBe(claimedFirst?.code)
    await run(store.update(claimedSecond!, { status: "done", finishedAt: 1_800 }))
    const second = await run(store.reconcile(1_900))
    expect(second.restored.map((task) => task.code)).toEqual(["GRAND"])
    expect((await run(store.byCode("GRAND"))).status).toBe("pending")
  })

  test("自动重试累计阶段证据，不覆盖旧失败历史，阶段 max_attempts 到期即拒绝继续重试", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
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
    const evidence = (attempt: number): StageEvidence => ({
      stage: "dev",
      attempt,
      verdict: "fail",
      exitCode: 1,
      logPath: `/tmp/dev-${attempt}.log`,
      logSha256: "a".repeat(64),
      at: attempt,
    })
    await run(store.add({ code: "E", brief: "e", maxAttempts: 5 }))

    const firstClaim = await run(store.claimNext(1_000, 500))
    expect(firstClaim?.attempts).toBe(1)
    const firstRequeue = await run(
      store.requeueTask(firstClaim!, { nextAutoAt: 2_000, now: 1_100, evidence: [evidence(1)] }),
    )
    expect(firstRequeue.evidence?.map((item) => `${item.stage}:${item.attempt}`)).toEqual(["dev:1"])

    const secondClaim = await run(store.claimNext(2_000, 500))
    expect(secondClaim?.attempts).toBe(2)
    const secondRequeue = await run(
      store.requeueTask(secondClaim!, { nextAutoAt: 3_000, now: 2_100, evidence: [evidence(2)] }),
    )
    // 旧实现用本轮证据覆盖历史，导致阶段计数永远从 1 开始、阶段 max_attempts 失效。
    expect(secondRequeue.evidence?.map((item) => item.attempt)).toEqual([1, 2])
    expect(
      decideFailureRetry({
        task: secondRequeue,
        evidence: secondRequeue.evidence,
        pipeline,
        now: 2_200,
      }),
    ).toMatchObject({ retry: false, stage: "dev", stageAttempts: 2, stageMaxAttempts: 2 })

    const blocked = await run(
      store.blockTask(secondRequeue, "dev:fail", { now: 2_300, evidence: [evidence(3)] }),
    )
    expect(blocked.evidence?.map((item) => item.attempt)).toEqual([1, 2, 3])
  })

  test("依赖目标缺失时 reconcile 机械标 skipped 并向下传播，不留下永久 pending；blockTask 快照缺失仍传播", async () => {
    const { map, storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const dep = await run(store.add({ code: "DEP", brief: "dep" }))
    await run(store.add({ code: "CHILD", brief: "child", dependsOn: ["DEP"] }))
    await run(store.add({ code: "GRAND", brief: "grand", dependsOn: ["CHILD"] }))
    const depKey = `harness/workloop/${encodeURIComponent("/project")}/task/${dep.id}`
    map.delete(depKey)

    const reconciled = await run(store.reconcile(4_000))
    expect(reconciled.skipped.map((task) => task.code).sort()).toEqual(["CHILD", "GRAND"])
    expect(reconciled.tasks.find((task) => task.code === "CHILD")).toMatchObject({
      status: "skipped",
      blockedReason: "upstream_failed:DEP",
      finishedAt: 4_000,
    })
    expect(reconciled.tasks.find((task) => task.code === "GRAND")?.blockedReason).toBe("upstream_failed:CHILD")
    // 缺失依赖未恢复时手动 retry 也必须拒绝，不能先回 pending 再被下一拍 reconcile 撤销。
    await expect(run(store.retry("CHILD"))).rejects.toThrow(/上游任务尚未恢复/)

    const { storage: secondStorage } = memoryStorage()
    const secondStore = createWorkloopStore(secondStorage, "/project")
    const a = await run(secondStore.add({ code: "A", brief: "a" }))
    await run(secondStore.add({ code: "B", brief: "b", dependsOn: ["A"] }))
    let droppedAfterBlockedWrite = false
    const flaky: StorageDomain = {
      ...secondStorage,
      set: (key, value) => {
        if (!droppedAfterBlockedWrite && typeof value === "string" && value.includes('"status":"blocked"')) {
          droppedAfterBlockedWrite = true
          return secondStorage.set(key, value).pipe(Effect.tap(() => secondStorage.remove(key)))
        }
        return secondStorage.set(key, value)
      },
    }
    const crashing = createWorkloopStore(flaky, "/project")
    // 写 blocked 后任务本体因并发删除/损坏不在后续 scan 快照里，仍必须以本次终态传播下游 skipped。
    await run(crashing.blockTask(a, "boom", { now: 5_000 }))
    expect((await run(secondStore.byCode("B"))).status).toBe("skipped")
  })

  test("损坏任务记录不会静默消失：reconcile 返回 invalidKeys 且保留其余任务", async () => {
    const { storage } = memoryStorage()
    const prefix = `harness/workloop/${encodeURIComponent("/project")}/task/`
    const store = createWorkloopStore(storage, "/project")
    const valid = await run(store.add({ code: "OK", brief: "ok" }))
    await run(storage.set(`${prefix}broken-json`, "{bad"))
    await run(storage.set(`${prefix}bad-directory`, JSON.stringify({ ...valid, id: "x", code: "FOREIGN", directory: "/other" })))

    const reconciled = await run(store.reconcile(5_000))
    expect(reconciled.tasks.map((task) => task.code)).toEqual(["OK"])
    expect(reconciled.invalidKeys.sort()).toEqual([`${prefix}bad-directory`, `${prefix}broken-json`].sort())
    // 显式暴露后仍可继续正常认领，不会被一条坏记录拖垮整个池。
    expect((await run(store.claimNext(5_000, 500)))?.code).toBe("OK")
  })

  test("底层 SQLite 行 JSON 损坏不被静默丢弃：scan 保留原始值供 reconcile 显式暴露", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-corrupt-row-"))
    try {
      const db = openHarnessDbAt(root)
      const store = createWorkloopStore(db.storage, "/project")
      await run(store.add({ code: "OK", brief: "ok" }))
      db.close()

      const prefix = `harness/workloop/${encodeURIComponent("/project")}/task/`
      const badKey = `${prefix}corrupt-row`
      const raw = new DatabaseSync(harnessDbPath(root))
      try {
        raw
          .prepare("INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?)")
          .run(badKey, "{not-json", 1)
      } finally {
        raw.close()
      }

      const reopened = openHarnessDbAt(root)
      try {
        const reopenedStore = createWorkloopStore(reopened.storage, "/project")
        const page = await run(reopened.storage.scan({ prefix }))
        expect(page.entries.find((entry) => entry.key === badKey)).toEqual({ key: badKey, value: "{not-json" })
        const reconciled = await run(reopenedStore.reconcile(5_000))
        expect(reconciled.invalidKeys).toContain(badKey)
        expect(reconciled.tasks.map((task) => task.code)).toEqual(["OK"])
      } finally {
        reopened.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("真实 harness.db 重启后 running/lease/attempts 保持，租约过期后按重派与退避恢复", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-reliability-"))
    let db = openHarnessDbAt(root)
    try {
      const store = createWorkloopStore(db.storage, "/project")
      const added = await run(store.add({ code: "R", brief: "r", maxAttempts: 3 }))
      const claimed = await run(store.claimNext(1_000, 500))
      expect(claimed).toMatchObject({ code: "R", status: "running", attempts: 1, leaseExpiresAt: 1_500 })
      db.close()

      db = openHarnessDbAt(root)
      const reopened = createWorkloopStore(db.storage, "/project")
      const persisted = await run(reopened.list())
      expect(persisted).toHaveLength(1)
      expect(persisted[0]).toMatchObject({
        id: added.id,
        code: "R",
        status: "running",
        attempts: 1,
        leaseExpiresAt: 1_500,
      })
      expect(isLeaseExpired(persisted[0]!, 1_499, 500)).toBe(false)
      expect(isLeaseExpired(persisted[0]!, 1_500, 500)).toBe(true)

      const decision = decideWorkerMonitor({
        task: persisted[0]!,
        probe: { kind: "unavailable", reason: "worker session lost after restart" },
        now: 2_000,
        leaseMs: 500,
      })
      expect(decision).toMatchObject({
        action: "redispatch",
        patch: { workerPhase: "redispatched", recoveryAttempts: 1, lastRecoveryAction: "redispatched" },
      })
      if (decision.action !== "redispatch") throw new Error("expected redispatch after restart")
      const patched = await run(reopened.update(persisted[0]!, decision.patch))
      const requeued = await run(reopened.requeueTask(patched, { nextAutoAt: 3_000, now: 2_000 }))
      expect(requeued).toMatchObject({
        status: "pending",
        nextAutoAt: 3_000,
        attempts: 1,
        recoveryAttempts: 1,
      })
      db.close()

      db = openHarnessDbAt(root)
      const afterRetry = createWorkloopStore(db.storage, "/project")
      expect(await run(afterRetry.ready(2_999))).toEqual([])
      expect((await run(afterRetry.ready(3_000))).map((task) => task.code)).toEqual(["R"])
      const second = await run(afterRetry.claimNext(3_000, 500))
      expect(second).toMatchObject({
        code: "R",
        status: "running",
        attempts: 2,
        leaseExpiresAt: 3_500,
        recoveryAttempts: 1,
      })
    } finally {
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test("running 索引与任务记录部分写入不一致时以任务真源自愈并清理陈旧索引", async () => {
    const { map, storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "IDX", brief: "idx" }))
    const claimed = await run(store.claimNext(1_000, 500))
    const bound = await run(store.update(claimed!, { sessionID: "ses_old", workerPhase: "running" }))
    expect((await run(store.listRunningWorkers())).map((worker) => worker.sessionID)).toEqual(["ses_old"])

    const prefix = `harness/workloop/${encodeURIComponent("/project")}/`
    const taskKey = `${prefix}task/${bound.id}`
    const indexKey = `${prefix}running/${bound.id}`
    let failed = false
    const flaky: StorageDomain = {
      ...storage,
      set: (key, value) => {
        if (!failed && key === taskKey) {
          failed = true
          return Effect.die(new Error("injected task write failure after index write"))
        }
        return storage.set(key, value)
      },
    }
    const crashing = createWorkloopStore(flaky, "/project")
    let exposed = false
    try {
      await run(crashing.update(bound, { sessionID: "ses_new" }))
    } catch (error) {
      exposed = String(error).includes("injected task write failure after index write")
    }
    expect(exposed).toBe(true)
    // 崩溃窗口：索引已写新 session，任务本体仍是旧 session。
    expect(JSON.parse(String(map.get(indexKey))).sessionID).toBe("ses_new")
    expect(JSON.parse(String(map.get(taskKey))).sessionID).toBe("ses_old")

    // 读取 running worker 必须以任务真源修复索引：不能漏掉真正在运行的 ses_old，
    // 也不能把未运行的 ses_new 误报为 running worker。
    expect((await run(store.listRunningWorkers())).map((worker) => worker.sessionID)).toEqual(["ses_old"])
    expect(JSON.parse(String(map.get(indexKey))).sessionID).toBe("ses_old")
    expect((await run(store.findRunningTaskBySession("ses_old")))?.sessionID).toBe("ses_old")
    expect(await run(store.findRunningTaskBySession("ses_new"))).toBeUndefined()

    // 残留索引指向不存在/已终态任务时删除，不污染 guard 与事件查找。
    const ghostKey = `${prefix}running/ghost`
    map.set(ghostKey, JSON.stringify({ id: "ghost", code: "GHOST", sessionID: "ses_ghost", createdAt: 1 }))
    expect((await run(store.listRunningWorkers())).map((worker) => worker.code)).toEqual(["IDX"])
    expect(map.has(ghostKey)).toBe(false)
  })

  test("monitor 主动中断的期望标记只吞一次恢复中断，真实用户中断仍 blocked，状态迁移会清理标记", async () => {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    await run(store.add({ code: "W", brief: "w", maxAttempts: 3 }))
    const claimed = await run(store.claimNext(1_000, 500))
    expect(claimed?.status).toBe("running")

    // monitor 决定续作：先更新 resuming，再中断旧执行并记录 recoveryInterruptAt。
    const resuming = await run(
      store.update(claimed!, {
        workerPhase: "resuming",
        recoveryAttempts: 1,
        lastRecoveryAction: "resume",
        recoveryInterruptAt: 2_000,
      }),
    )
    expect(isExpectedRecoveryInterrupt(resuming, 2_000)).toBe(true)
    expect(isExpectedRecoveryInterrupt(resuming, 2_000 + WORKER_RECOVERY_INTERRUPT_TTL_MS)).toBe(true)
    expect(isExpectedRecoveryInterrupt(resuming, 2_000 + WORKER_RECOVERY_INTERRUPT_TTL_MS + 1)).toBe(false)

    // 事件处理消费内部中断：只清标记，任务保持 running，不能误 blocked。
    const consumed = await run(store.update(resuming, { recoveryInterruptAt: undefined }))
    expect(consumed).toMatchObject({ status: "running", workerPhase: "resuming" })
    expect(consumed.recoveryInterruptAt).toBeUndefined()
    expect(isExpectedRecoveryInterrupt(consumed, 2_100)).toBe(false)

    // 之后真正的用户中断没有标记，必须如实收敛为 blocked 并清掉旧标记。
    const blocked = await run(
      store.blockTask({ ...consumed, recoveryInterruptAt: 2_500 }, "interrupted by the user", {
        now: 3_000,
      }),
    )
    expect(blocked).toMatchObject({ status: "blocked", blockedReason: "interrupted by the user" })
    expect(blocked.recoveryInterruptAt).toBeUndefined()

    // 迁移边界：requeue / claim / cancel 都不能把旧标记带到下一轮执行。
    const retried = await run(store.retry("W"))
    const rearmed = await run(store.update(retried, { recoveryInterruptAt: 4_000 }))
    const requeued = await run(store.requeueTask(rearmed, { nextAutoAt: 4_100, now: 4_000 }))
    expect(requeued.recoveryInterruptAt).toBeUndefined()
    const claimedAgain = await run(store.claimNext(4_100, 500))
    const marked = await run(store.update(claimedAgain!, { recoveryInterruptAt: 4_200 }))
    const cancelled = await run(store.cancel(marked.code))
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.recoveryInterruptAt).toBeUndefined()
  })

  test("异步流水线在长阶段期间周期回调进度续租，回调抛错不影响阶段结论且结束后停止", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-progress-"))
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
cmd = ["sh", "-c", "sleep 0.12; echo ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 30
`,
      )
      const task: Task = {
        id: "t-progress",
        code: "PROGRESS",
        title: "progress",
        brief: "progress",
        directory: root,
        status: "running",
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: 1,
        updatedAt: 1,
      }
      let pulses = 0
      const result = await runTaskStagesAsync(task, {
        projectRoot: root,
        progressIntervalMs: 15,
        onProgress: () => {
          pulses += 1
          if (pulses === 2) throw new Error("progress callback defect must not change stage verdict")
        },
      })
      expect(result.ok).toBe(true)
      expect(result.evidence.map((item) => `${item.stage}:${item.verdict}`)).toEqual(["dev:pass"])
      expect(pulses).toBeGreaterThanOrEqual(3)
      const afterFinish = pulses
      await Bun.sleep(60)
      expect(pulses).toBe(afterFinish)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("durable notification push delivery", () => {
  test("push 失败保留通知本体并记录 pending/attempts/lastError，到退避时间后重试成功", async () => {
    const { storage } = memoryStorage()
    const store = createNotificationStore(storage, "/project")
    const notification = await run(
      store.add({
        kind: "workloop.blocked",
        title: "Blocked",
        body: "task failed",
        level: "error",
        sessionID: "ses_1",
        now: 1_000,
      }),
    )
    expect(notification).toMatchObject({
      pushState: "pending",
      pushAttempts: 0,
      pushNextAt: 1_000,
    })
    expect((await run(store.listDuePushes(1_000))).map((item) => item.id)).toEqual([notification.id])

    const failing = () => Effect.succeed({ ok: false as const, error: "relay down token sk-abcdefghijk" })
    expect(await run(retryDueNotificationPushes(store, failing, 1_000))).toEqual({
      attempted: 1,
      sent: 0,
      retryScheduled: 1,
      permanentlyFailed: 0,
    })
    const failedOnce = (await run(store.list()))[0]!
    expect(failedOnce).toMatchObject({
      id: notification.id,
      pushState: "pending",
      pushAttempts: 1,
      pushNextAt: 31_000,
    })
    expect(failedOnce.readAt).toBeUndefined()
    expect(failedOnce.pushLastError).toBe("relay down token ***")
    expect(await run(store.listDuePushes(30_999))).toEqual([])
    expect((await run(store.listDuePushes(31_000))).map((item) => item.id)).toEqual([notification.id])

    const report = await run(
      retryDueNotificationPushes(store, () => Effect.succeed({ ok: true as const }), 31_000),
    )
    expect(report).toEqual({ attempted: 1, sent: 1, retryScheduled: 0, permanentlyFailed: 0 })
    const sent = (await run(store.list()))[0]!
    expect(sent).toMatchObject({ id: notification.id, pushState: "sent", pushAttempts: 2 })
    expect(sent.pushLastError).toBeUndefined()
    expect(sent.pushNextAt).toBeUndefined()
    expect(sent.readAt).toBeUndefined()
  })

  test("sender 抛错被记录而非吞掉；达到上限标 failed 并保留脱敏错误，观察报告显式展示", async () => {
    const { storage } = memoryStorage()
    const store = createNotificationStore(storage, "/project")
    await run(
      store.add({
        kind: "approval.requested",
        title: "Approval needed",
        body: "approval requested by worker",
        level: "warning",
        sessionID: "ses_2",
        now: 1_000,
      }),
    )
    let now = 1_000
    let report = { attempted: 0, sent: 0, retryScheduled: 0, permanentlyFailed: 0 }
    for (let attempt = 1; attempt <= DEFAULT_PUSH_MAX_ATTEMPTS; attempt += 1) {
      report = await run(
        retryDueNotificationPushes(
          store,
          () => Effect.die(new Error(`push exploded with token sk-abcdefghijk attempt ${attempt}`)),
          now,
        ),
      )
      const current = (await run(store.list()))[0]!
      if (attempt < DEFAULT_PUSH_MAX_ATTEMPTS) {
        expect(current.pushState).toBe("pending")
        expect(current.pushAttempts).toBe(attempt)
        expect(current.pushLastError).toContain("push sender defect")
        expect(current.pushLastError).not.toContain("sk-abcdefghijk")
        now = current.pushNextAt!
      }
    }
    expect(report).toEqual({ attempted: 1, sent: 0, retryScheduled: 0, permanentlyFailed: 1 })
    const failed = (await run(store.list()))[0]!
    expect(failed).toMatchObject({
      pushState: "failed",
      pushAttempts: DEFAULT_PUSH_MAX_ATTEMPTS,
    })
    expect(failed.pushNextAt).toBeUndefined()
    expect(failed.pushLastError).toContain("push sender defect")
    expect(failed.pushLastError).not.toContain("sk-abcdefghijk")
    expect(await run(store.listDuePushes(now + 10_000_000))).toEqual([])

    const observation = collectObservation({
      directory: "/project",
      tasks: [],
      approvals: [],
      notifications: [failed],
      now: now + 1_000,
    })
    const markdown = renderObservationMarkdown(observation)
    expect(markdown).toContain("推送失败")
    expect(markdown).toContain("push sender defect")
    expect(markdown).not.toContain("sk-abcdefghijk")
  })

  test("单条通知落盘失败不中断同批其它推送重试，错误计入 errored 且该条保持 pending 可恢复", async () => {
    const { storage } = memoryStorage()
    const base = createNotificationStore(storage, "/project")
    const first = await run(
      base.add({
        kind: "workloop.blocked",
        title: "First",
        body: "first failed push record",
        level: "error",
        sessionID: "ses_a",
        now: 1_000,
      }),
    )
    const second = await run(
      base.add({
        kind: "workloop.done",
        title: "Second",
        body: "second should still send",
        level: "success",
        sessionID: "ses_b",
        now: 1_000,
      }),
    )
    const firstKey = `harness/notify/${encodeURIComponent("/project")}/entry/${first.id}`
    let failOnce = true
    const flaky: StorageDomain = {
      ...storage,
      set: (key, value) => {
        if (failOnce && key === firstKey) {
          failOnce = false
          return Effect.die(new Error("injected notification record write failure"))
        }
        return storage.set(key, value)
      },
    }
    const store = createNotificationStore(flaky, "/project")
    const sent: string[] = []
    const report = await run(
      retryDueNotificationPushes(
        store,
        (notification) => {
          sent.push(notification.id)
          return Effect.succeed({ ok: true as const })
        },
        1_000,
      ),
    )
    expect(report).toEqual({
      attempted: 2,
      sent: 1,
      retryScheduled: 0,
      permanentlyFailed: 0,
      errored: 1,
    })
    expect(sent.sort()).toEqual([first.id, second.id].sort())
    const after = await run(base.list())
    expect(after.find((item) => item.id === first.id)).toMatchObject({
      pushState: "pending",
      pushAttempts: 0,
    })
    expect(after.find((item) => item.id === second.id)).toMatchObject({
      pushState: "sent",
      pushAttempts: 1,
    })

    // 下一拍只重试仍 pending 的第一条并恢复成功，不因上一拍局部写失败永久卡死。
    const next = await run(
      retryDueNotificationPushes(store, () => Effect.succeed({ ok: true as const }), 2_000),
    )
    expect(next).toEqual({ attempted: 1, sent: 1, retryScheduled: 0, permanentlyFailed: 0 })
    expect((await run(base.list())).find((item) => item.id === first.id)?.pushState).toBe("sent")
  })

  test("无 sessionID 的通知不进入推送队列", async () => {
    const { storage } = memoryStorage()
    const store = createNotificationStore(storage, "/project")
    const notification = await run(
      store.add({ kind: "harness.db.maintenance_failed", title: "Maintenance", body: "failed", now: 1_000 }),
    )
    expect(notification.pushState).toBeUndefined()
    expect(notification.sessionID).toBeUndefined()
    expect(await run(store.listDuePushes(10_000))).toEqual([])
  })
})
