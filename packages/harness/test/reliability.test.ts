import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import {
  createNotificationStore,
  DEFAULT_PUSH_MAX_ATTEMPTS,
  retryDueNotificationPushes,
} from "../src/notify.js"
import { collectObservation, renderObservationMarkdown } from "../src/observe.js"
import { isLeaseExpired } from "../src/workloop/lease.js"
import { decideWorkerMonitor } from "../src/workloop/monitor.js"
import type { StageEvidence } from "../src/workloop/model.js"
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
