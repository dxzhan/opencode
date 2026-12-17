import { describe, expect, test } from "bun:test"
import type { Approval } from "../src/approval.js"
import type { Notification } from "../src/notify.js"
import { collectObservation, renderObservationMarkdown } from "../src/observe.js"
import type { Task } from "../src/workloop/model.js"

const task = (overrides: Partial<Task> = {}): Task => ({
  id: "task-1",
  code: "T1",
  title: "First task",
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

const approval = (overrides: Partial<Approval> = {}): Approval => ({
  id: "approval-1",
  kind: "git_push",
  status: "pending",
  defaultAction: "deny",
  requestedAt: 1_000,
  expiresAt: 5_000,
  ...overrides,
})

const notification = (overrides: Partial<Notification> = {}): Notification => ({
  id: "n1",
  level: "warning",
  kind: "approval.requested",
  title: "Approval needed",
  body: "git_push",
  createdAt: 1_000,
  ...overrides,
})

describe("native observation projection", () => {
  test("derives task stats, ready count, DAG edges, deadletter and evidence gaps", () => {
    const tasks = [
      task({ code: "A", status: "done", finishedAt: 2_000 }),
      task({ code: "B", dependsOn: ["A"], status: "pending" }),
      task({ code: "C", dependsOn: ["B"], status: "pending" }),
      task({
        code: "D",
        status: "running",
        evidence: [
          {
            stage: "dev",
            attempt: 1,
            verdict: "fail",
            exitCode: 1,
            logPath: "/global/runs/D/dev-attempt-1.log",
            logSha256: "a".repeat(64),
            at: 3_000,
          },
        ],
      }),
      task({ code: "E", status: "running" }),
      task({
        code: "F",
        status: "blocked",
        blockedReason: "dev:fail",
        evidence: [
          {
            stage: "dev",
            attempt: 2,
            verdict: "unknown",
            exitCode: 2,
            logPath: "/global/runs/F/dev-attempt-2.log",
            logSha256: "b".repeat(64),
            at: 4_000,
          },
        ],
      }),
      task({ code: "G", dependsOn: ["missing"], status: "pending" }),
    ]
    const report = collectObservation({
      directory: "/project",
      tasks,
      approvals: [
        approval(),
        approval({ id: "approval-2", kind: "delete_data", status: "denied", expiresAt: 3_000 }),
      ],
      notifications: [notification(), notification({ id: "n2", readAt: 2_000, createdAt: 2_000 }), notification({ id: "n3", title: "Done" })],
      now: 4_500,
    })
    expect(report.totals).toEqual({ pending: 3, running: 2, done: 1, blocked: 1, cancelled: 0, skipped: 0 })
    expect(report.ready).toBe(1)
    expect(report.running).toBe(2)
    expect(report.deadletter).toEqual(["F"])
    expect(report.evidenceGaps).toEqual(["E/-", "F/dev"])
    expect(report.approvals).toHaveLength(1)
    expect(report.approvals[0]).toMatchObject({
      id: "approval-1",
      kind: "git_push",
      remainingMs: 500,
      defaultAction: "deny",
    })
    expect(report.edges).toEqual([
      { from: "A", to: "B", fromStatus: "done", unsatisfied: false },
      { from: "B", to: "C", fromStatus: "pending", unsatisfied: true },
      { from: "missing", to: "G", fromStatus: "missing", unsatisfied: true },
    ])
    expect(report.unreadNotifications).toBe(2)
    expect(report.tasks.find((item) => item.code === "D")).toMatchObject({
      stage: "dev",
      attempt: 1,
      verdict: "fail",
      hasEvidence: true,
    })
  })

  test("does not treat cancelled dependencies as satisfied, matching the scheduler", () => {
    const report = collectObservation({
      directory: "/project",
      tasks: [
        task({ code: "A", status: "cancelled", dependsOn: [] }),
        task({ code: "B", status: "pending", dependsOn: ["A"] }),
      ],
      approvals: [],
      now: 1_000,
    })
    expect(report.ready).toBe(0)
    expect(report.edges).toEqual([
      { from: "A", to: "B", fromStatus: "cancelled", unsatisfied: true },
    ])
  })

  test("renders stable markdown without writing project state", () => {
    const report = collectObservation({
      directory: "/project",
      tasks: [task({ code: "A", status: "blocked", blockedReason: "dev:fail" }), task({ code: "B", dependsOn: ["A"] })],
      approvals: [approval()],
      notifications: [notification()],
      now: 4_500,
    })
    const markdown = renderObservationMarkdown(report)
    expect(markdown).toContain("# Harness 观测报告")
    expect(markdown).toContain("pending=1 running=0 done=0 blocked=1 cancelled=0 skipped=0 ready=0")
    expect(markdown).toContain("| A | blocked | - | - | - | 无 |")
    expect(markdown).toContain("approval-1 | git_push | project | 500 | deny")
    expect(markdown).toContain("## 死信 / 需人（1）")
    expect(markdown).toContain("- A")
    expect(markdown).toContain("A → B：blocked（未满足）")
    expect(markdown).toContain("approval.requested: Approval needed")
  })
})
