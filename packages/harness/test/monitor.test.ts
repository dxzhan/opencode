import { describe, expect, test } from "bun:test"
import { decideWorkerMonitor } from "../src/workloop/monitor.js"
import type { Task } from "../src/workloop/model.js"

/**
 * worker 监控决策测试（给审计者）：
 * - 正样本：active 刷新探测；idle 直接进入证据结算。
 * - 反向/异常：探测超时先进入 stalled，达到阈值后续作；续作次数耗尽后重新派出。
 * - 租约边界：租约过期即使探测仍 active 也触发恢复；会话 unavailable 不空喊续作，直接重派。
 */
const runningTask = (overrides: Partial<Task> = {}): Task => ({
  id: "t1",
  code: "WL-W1",
  title: "worker task",
  brief: "do work",
  directory: "/project",
  status: "running",
  priority: 50,
  dependsOn: [],
  attempts: 1,
  maxAttempts: 2,
  sessionID: "ses_worker",
  startedAt: 1_000,
  heartbeatAt: 1_000,
  leaseExpiresAt: 100_000,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...overrides,
})

describe("worker monitor decisions", () => {
  test("idle 优先结算，active 刷新探测并清理 stalledSince", () => {
    expect(decideWorkerMonitor({ task: runningTask(), probe: { kind: "idle" }, now: 2_000 })).toMatchObject({
      action: "settle",
    })
    const recovered = decideWorkerMonitor({
      task: runningTask({ workerPhase: "stalled", stalledSince: 1_500, probeFailures: 1 }),
      probe: { kind: "active" },
      now: 2_000,
    })
    expect(recovered).toMatchObject({
      action: "active",
      patch: { workerPhase: "active", lastProbeAt: 2_000, probeFailures: 0, heartbeatAt: 2_000 },
      notice: { kind: "workloop.worker_recovered" },
    })
    const active = decideWorkerMonitor({ task: runningTask(), probe: { kind: "active" }, now: 2_000 })
    expect(active).toMatchObject({ action: "active" })
    expect(active.action === "active" ? active.notice : "unexpected").toBeUndefined()
  })

  test("探测超时先 record stalled，达到阈值后同会话续作一次，耗尽后重新派出", () => {
    const first = decideWorkerMonitor({ task: runningTask(), probe: { kind: "timeout" }, now: 2_000 })
    expect(first).toMatchObject({
      action: "probe_failed",
      patch: { workerPhase: "stalled", probeFailures: 1, stalledSince: 2_000 },
      notice: { kind: "workloop.worker_stalled" },
    })
    const stalled = runningTask({
      workerPhase: "stalled",
      stalledSince: 2_000,
      probeFailures: 1,
      lastProbeAt: 2_000,
    })
    const resume = decideWorkerMonitor({ task: stalled, probe: { kind: "timeout" }, now: 3_000 })
    expect(resume).toMatchObject({
      action: "resume",
      patch: {
        workerPhase: "resuming",
        recoveryAttempts: 1,
        lastRecoveryAction: "resume",
        leaseExpiresAt: 3_000 + 45 * 60_000,
      },
      notice: { kind: "workloop.worker_resumed" },
    })
    if (resume.action !== "resume") throw new Error("expected resume decision")
    const resumed = runningTask({ ...stalled, ...resume.patch })
    // 续作后仍超时：recoveryAttempts 已到 1，上限 maxResumes=1 ⇒ 必须重派而不是无限续作。
    const redispatch = decideWorkerMonitor({
      task: { ...resumed, probeFailures: 1 },
      probe: { kind: "timeout" },
      now: 4_000,
    })
    expect(redispatch).toMatchObject({
      action: "redispatch",
      patch: { workerPhase: "redispatched", recoveryAttempts: 2, lastRecoveryAction: "redispatched" },
      notice: { kind: "workloop.worker_redispatched" },
    })
  })

  test("租约过期触发恢复；会话 unavailable 直接重派，不尝试对死会话续作", () => {
    const expired = decideWorkerMonitor({
      task: runningTask({ leaseExpiresAt: 1_500 }),
      probe: { kind: "active" },
      now: 2_000,
    })
    expect(expired).toMatchObject({ action: "resume", notice: { kind: "workloop.worker_resumed" } })

    const unavailable = decideWorkerMonitor({
      task: runningTask(),
      probe: { kind: "unavailable", reason: "session missing" },
      now: 2_000,
    })
    expect(unavailable).toMatchObject({
      action: "redispatch",
      patch: { workerPhase: "redispatched", recoveryAttempts: 1 },
    })
    expect(unavailable.action === "redispatch" ? unavailable.reason : "").toContain("session missing")

    expect(
      decideWorkerMonitor({ task: runningTask({ status: "done" }), probe: { kind: "idle" }, now: 2_000 }),
    ).toMatchObject({ action: "settle" })
  })
})
