import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Definition, TaskDetail, TaskSummary, WorkloopSnapshot } from "../src/workloop/api.js"
import type { Task } from "../src/workloop/model.js"
import { projectSnapshot, projectTaskDetail, projectTaskSummary, taskElapsedMs, taskStats } from "../src/workloop/projection.js"

const evidence = {
  stage: "dev",
  attempt: 1,
  verdict: "fail" as const,
  exitCode: 1,
  logPath: "/global/runs/T1/dev-attempt-1.log",
  logSha256: "a".repeat(64),
  detail: "exit == 0:fail",
  at: 1_100,
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    code: "T1",
    title: "First task",
    brief: "Implement the feature",
    origin: "user",
    directory: "/project",
    status: "running",
    priority: 80,
    dependsOn: ["T0"],
    agent: "build",
    model: "anthropic/claude",
    attempts: 2,
    maxAttempts: 3,
    sessionID: "ses_worker",
    nextAutoAt: 2_000,
    leaseExpiresAt: 5_000,
    heartbeatAt: 1_500,
    createdAt: 1_000,
    updatedAt: 1_500,
    startedAt: 1_200,
    evidence: [evidence],
    ...overrides,
  }
}

describe("native workloop TUI projection", () => {
  test("summarizes status counts across the whole pool", () => {
    const tasks = [
      task({ id: "a", code: "A", status: "pending" }),
      task({ id: "b", code: "B", status: "running" }),
      task({ id: "c", code: "C", status: "done", finishedAt: 2_000 }),
      task({ id: "d", code: "D", status: "blocked", blockedReason: "dev:fail:exit == 0" }),
      task({ id: "e", code: "E", status: "cancelled" }),
      task({ id: "f", code: "F", status: "pending" }),
    ]
    expect(taskStats(tasks)).toEqual({ pending: 2, running: 1, done: 1, blocked: 1, cancelled: 1, skipped: 0 })
    const snapshot = projectSnapshot(tasks, "/project", 3_000)
    expect(snapshot).toMatchObject({
      directory: "/project",
      generatedAt: 3_000,
      stats: { pending: 2, running: 1, done: 1, blocked: 1, cancelled: 1, skipped: 0 },
    })
    expect(snapshot.tasks.map((item) => item.code)).toEqual(["A", "B", "C", "D", "E", "F"])
    expect(Schema.decodeUnknownSync(WorkloopSnapshot)(snapshot)).toEqual(snapshot)
  })

  test("summary exposes scheduler fields and derived elapsed time", () => {
    const running = projectTaskSummary(task(), 1_800)
    expect(running).toMatchObject({
      id: "task-1",
      code: "T1",
      title: "First task",
      status: "running",
      priority: 80,
      attempts: 2,
      maxAttempts: 3,
      startedAt: 1_200,
      sessionID: "ses_worker",
      elapsedMs: 600,
    })
    expect(running.blockedReason).toBeUndefined()
    expect(Schema.decodeUnknownSync(TaskSummary)(running)).toEqual(running)

    expect(taskElapsedMs(task({ status: "done", startedAt: 1_200, finishedAt: 4_000 }), 9_000)).toBe(2_800)
    expect(taskElapsedMs(task({ status: "blocked", startedAt: 1_200, updatedAt: 2_500 }), 9_000)).toBe(1_300)
    expect(taskElapsedMs(task({ startedAt: undefined }), 9_000)).toBeUndefined()
  })

  test("detail includes brief, dependencies, session, evidence and elapsed time", () => {
    const detail = projectTaskDetail(task(), 1_800)
    expect(detail).toMatchObject({
      id: "task-1",
      code: "T1",
      title: "First task",
      brief: "Implement the feature",
      origin: "user",
      dependsOn: ["T0"],
      sessionID: "ses_worker",
      elapsedMs: 600,
      evidence: [
        {
          stage: "dev",
          verdict: "fail",
          exitCode: 1,
          logPath: "/global/runs/T1/dev-attempt-1.log",
        },
      ],
    })
    expect(Schema.decodeUnknownSync(TaskDetail)(detail)).toEqual(detail)

    const empty = projectTaskDetail(task({ evidence: undefined, origin: undefined }), 1_800)
    expect(empty.evidence).toEqual([])
    expect(empty.origin).toBeUndefined()
    expect(Schema.decodeUnknownSync(TaskDetail)(empty)).toEqual(empty)
  })

  test("exposes a portable workloop RPC definition with read and control methods", () => {
    expect(Definition.id).toBe("opencode.harness.workloop")
    expect(Object.keys(Definition.methods).sort()).toEqual([
      "ack",
      "config",
      "control",
      "decideApproval",
      "detail",
      "evaluation",
      "observability",
      "saveConfig",
      "snapshot",
    ])
    expect(Object.keys(Definition.events)).toEqual(["changed"])
    expect(Definition.methods.snapshot.input["~standard"].vendor).toBe("effect")
    expect(Definition.events.changed.schema["~standard"].vendor).toBe("effect")
  })

  test("snapshot schema accepts enriched autonomy, notification and approval projections", () => {
    const snapshot = {
      directory: "/project",
      generatedAt: 3_000,
      stats: { pending: 0, running: 0, done: 0, blocked: 1, cancelled: 0, skipped: 0 },
      tasks: [projectTaskSummary(task({ status: "blocked", blockedKind: "environment", blockedRetryAt: 9_000 }), 3_000)],
      autonomy: {
        configured: true,
        status: "paused",
        config: {
          status: "active",
          selfImprove: true,
          taskCodePrefix: "WL",
          dailyTaskLimit: 20,
          checkIntervalMs: 300_000,
          checkCommand: "true",
          noCandidateLimit: 3,
          roundDeadlineMs: 2_700_000,
        },
        state: { schemaVersion: 1, noCandidateTicks: 0, manualPaused: true, manualPausedAt: 2_000 },
        heartbeat: {
          schemaVersion: 1,
          at: 2_500,
          tick: 4,
          ready: 0,
          pending: 0,
          running: 0,
          done: 0,
          blocked: 1,
          cancelled: 0,
          verdict: "paused",
        },
      },
      notifications: [
        {
          id: "n1",
          level: "warning",
          kind: "workloop.blocked_environment",
          title: "blocked",
          body: "environment failure",
          createdAt: 2_000,
          taskCode: "T1",
        },
      ],
      unreadNotifications: 1,
      pendingApprovals: [
        {
          id: "a1",
          kind: "git_push",
          status: "pending",
          defaultAction: "deny",
          action: "git push origin dev",
          reason: "push",
          taskCode: "T1",
          requestedAt: 2_000,
          expiresAt: 8_000,
        },
      ],
    }
    const decoded = Schema.decodeUnknownSync(WorkloopSnapshot)(snapshot)
    expect(decoded).toMatchObject({
      autonomy: { configured: true, status: "paused", state: { manualPaused: true } },
      unreadNotifications: 1,
      pendingApprovals: [{ id: "a1", kind: "git_push" }],
    })
  })

  test("projection schema keeps corrupt autonomy markers through RPC output encoding", async () => {
    const snapshot = {
      directory: "/project",
      generatedAt: 3_000,
      stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
      tasks: [],
      autonomy: {
        configured: true,
        status: "suspended",
        state: {
          schemaVersion: 1 as const,
          noCandidateTicks: 0,
          stateCorrupt: true,
          stateCorruptNotified: true,
          suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
        },
        heartbeat: {
          schemaVersion: 1 as const,
          at: 2_500,
          tick: 1,
          ready: 0,
          pending: 0,
          running: 0,
          done: 0,
          blocked: 0,
          cancelled: 0,
          verdict: "suspended",
          suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
          stateCorrupt: true,
        },
      },
    }
    // 与真实 RPC 输出相同的 Standard Schema 路径：之前 schema 缺字段会被静默裁剪，TUI 看不到损坏标记。
    const output = Definition.methods.snapshot.output
    if (!("~standard" in output)) throw new Error("snapshot output must be a Standard Schema")
    const validated = await output["~standard"].validate(snapshot)
    expect(validated.issues).toBeUndefined()
    const value = (validated as { value: WorkloopSnapshot }).value
    expect(value.autonomy?.state).toMatchObject({
      stateCorrupt: true,
      stateCorruptNotified: true,
    })
    expect(value.autonomy?.heartbeat).toMatchObject({
      stateCorrupt: true,
      suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
    })
  })
})
