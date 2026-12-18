import { describe, expect, test } from "bun:test"
import { decideWorkerMonitor } from "../src/workloop/monitor.js"
import type { Task } from "../src/workloop/model.js"
import {
  blockedEnvironmentRetryDelayMs,
  classifyFailure,
  DEFAULT_INFRA_MAX_FAILURES,
  infrastructureBackoffMs,
} from "../src/workloop/retry.js"

/**
 * 僵死/长期 blocked 自愈机制测试（给审计者）：
 * - 失败归因：环境/模型错误独立于任务内容 attempts；pipeline/内容失败仍是 task；worker/审批可区分。
 * - blocked monitor：environment blocked 下一次自动重试时间按指数退避封顶，不会永久死锁。
 * - 僵死探针：session 仍 active 但进度指纹长期不变 -> 判定 stalled/timeout，不允许只报告 active；
 *   新进度指纹会刷新 lastProgressAt 并保持 active。
 */
const task = (overrides: Partial<Task> = {}): Task => ({
  id: "t1",
  code: "WL-M1",
  title: "monitor",
  brief: "do",
  directory: "/project",
  status: "running",
  priority: 50,
  dependsOn: [],
  attempts: 1,
  maxAttempts: 2,
  sessionID: "ses_1",
  startedAt: 1_000,
  heartbeatAt: 1_000,
  leaseExpiresAt: 9_000_000,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...overrides,
})

describe("failure classification and blocked environment retry", () => {
  test("模型路由/环境错误归 environment，pipeline/内容失败归 task，worker/审批可区分", () => {
    expect(classifyFailure({ reason: "execution failed: OpenCode Go is active. Switch to an OpenCode Go model to keep going." })).toBe("environment")
    expect(classifyFailure({ reason: "prompt failed: provider credential unauthorized" })).toBe("environment")
    expect(classifyFailure({ reason: "session create failed: session create timeout" })).toBe("environment")
    expect(classifyFailure({ reason: "dev:fail:exit == 0", hasFailedEvidence: true })).toBe("task")
    expect(classifyFailure({ reason: "pipeline:stage exited", hasFailedEvidence: true })).toBe("task")
    expect(classifyFailure({ reason: "worker lease expired (deadline=1)" })).toBe("worker")
    expect(classifyFailure({ reason: "approval expired" })).toBe("approval")
  })

  test("环境失败与 blocked 重入退避有界且指数增长，不永久停留且不无限紧密循环", () => {
    expect(infrastructureBackoffMs(1)).toBe(15_000)
    expect(infrastructureBackoffMs(2)).toBe(30_000)
    expect(infrastructureBackoffMs(2, 10_000)).toBe(30_000)
    expect(infrastructureBackoffMs(99)).toBe(30 * 60_000)
    // 非法 retryAfterMs/计数不得产出 NaN/Infinity 污染 nextAutoAt/blockedRetryAt。
    expect(infrastructureBackoffMs(1, Number.POSITIVE_INFINITY)).toBe(15_000)
    expect(infrastructureBackoffMs(1, Number.NaN)).toBe(15_000)
    expect(infrastructureBackoffMs(1, -100)).toBe(15_000)
    expect(infrastructureBackoffMs(Number.NaN)).toBe(15_000)
    expect(infrastructureBackoffMs(Number.POSITIVE_INFINITY)).toBe(30 * 60_000)
    expect(blockedEnvironmentRetryDelayMs(DEFAULT_INFRA_MAX_FAILURES)).toBe(5 * 60_000)
    expect(blockedEnvironmentRetryDelayMs(DEFAULT_INFRA_MAX_FAILURES + 1)).toBe(10 * 60_000)
    expect(blockedEnvironmentRetryDelayMs(99)).toBe(6 * 60 * 60_000)
    expect(blockedEnvironmentRetryDelayMs(Number.NaN)).toBe(5 * 60_000)
    expect(blockedEnvironmentRetryDelayMs(Number.NEGATIVE_INFINITY)).toBe(5 * 60_000)
  })
})

describe("progress-aware stall probe", () => {
  test("active 但进度指纹 15 分钟不变 -> 判定探测失败/停滞，不再只报告 active", () => {
    const stalled = task({ lastProgressKey: "3:assistant:100", lastProgressAt: 1_000 })
    const decision = decideWorkerMonitor({
      task: stalled,
      probe: { kind: "active", progressKey: "3:assistant:100" },
      now: 1_000 + 16 * 60_000,
      leaseMs: 45 * 60_000,
    })
    expect(decision).toMatchObject({
      action: "probe_failed",
      patch: { workerPhase: "stalled" },
    })
    expect(decision.action === "probe_failed" ? decision.notice?.body : "").toContain("no progress")
  })

  test("进度指纹变化或首次观测 -> 保持 active 并刷新 lastProgressAt/lastProgressKey", () => {
    const task1 = task({ lastProgressKey: "3:assistant:100", lastProgressAt: 1_000 })
    const advanced = decideWorkerMonitor({
      task: task1,
      probe: { kind: "active", progressKey: "4:assistant:180" },
      now: 1_000 + 20 * 60_000,
      leaseMs: 45 * 60_000,
    })
    expect(advanced).toMatchObject({
      action: "active",
      patch: { lastProgressKey: "4:assistant:180", lastProgressAt: 1_000 + 20 * 60_000 },
    })
    const first = decideWorkerMonitor({
      task: task({ lastProgressKey: undefined, lastProgressAt: undefined }),
      probe: { kind: "active", progressKey: "2:assistant:50" },
      now: 2_000,
      leaseMs: 45 * 60_000,
    })
    expect(first).toMatchObject({
      action: "active",
      patch: { lastProgressKey: "2:assistant:50", lastProgressAt: 2_000 },
    })
  })
})
