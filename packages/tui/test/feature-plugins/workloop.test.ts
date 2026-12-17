import { describe, expect, test } from "bun:test"
import type { TaskDetail, TaskSummary } from "@opencode/harness/workloop/api"
import {
  autonomySummary,
  defaultSelection,
  detailSummaryItems,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
  evidenceLabel,
  formatElapsed,
  formatRelative,
  formatStats,
  formatTaskMeta,
  hasWorkloopActivity,
  heartbeatLabel,
  latestEvidence,
  pendingApprovals,
  sortTasks,
  statsEntries,
  statusLabel,
  statusMarker,
  taskActionHint,
  unreadNotifications,
} from "../../src/feature-plugins/system/workloop-data"

const evidence = {
  stage: "test",
  attempt: 2,
  verdict: "fail" as const,
  exitCode: 1,
  logPath: "/data/harness/workloop/runs/project/T2/test-attempt-2.log",
  logSha256: "b".repeat(64),
  at: 5_000,
}

function summary(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "id-1",
    code: "T1",
    title: "Task one",
    status: "pending",
    priority: 50,
    attempts: 0,
    maxAttempts: 2,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

const detail: TaskDetail = {
  id: "id-2",
  code: "T2",
  title: "Running task",
  brief: "Run the test stage",
  origin: "plan",
  directory: "/project",
  status: "running",
  priority: 90,
  dependsOn: ["T1"],
  agent: "build",
  model: "anthropic/claude",
  attempts: 1,
  maxAttempts: 2,
  sessionID: "ses_worker",
  createdAt: 1_000,
  updatedAt: 2_000,
  startedAt: 2_000,
  elapsedMs: 65_000,
  evidence: [evidence],
}

describe("workloop TUI formatting", () => {
  test("formats elapsed durations from milliseconds to compact units", () => {
    expect(formatElapsed(undefined)).toBe("—")
    expect(formatElapsed(0)).toBe("0ms")
    expect(formatElapsed(999)).toBe("999ms")
    expect(formatElapsed(1_000)).toBe("1s")
    expect(formatElapsed(65_000)).toBe("1m 05s")
    expect(formatElapsed(3_600_000 + 7 * 60_000)).toBe("1h 07m")
  })

  test("sorts running work first, then priority and creation order", () => {
    const tasks = [
      summary({ id: "d", code: "D", status: "done", priority: 99, createdAt: 1 }),
      summary({ id: "p2", code: "P2", status: "pending", priority: 10, createdAt: 2 }),
      summary({ id: "p1", code: "P1", status: "pending", priority: 80, createdAt: 3 }),
      summary({ id: "r", code: "R", status: "running", priority: 1, createdAt: 4 }),
      summary({ id: "b", code: "B", status: "blocked", priority: 90, createdAt: 5 }),
    ]
    expect(sortTasks(tasks).map((task) => task.code)).toEqual(["R", "P1", "P2", "B", "D"])
    expect(defaultSelection([])).toBeUndefined()
    expect(defaultSelection(tasks)).toBe("R")
  })

  test("formats stats, status markers and row metadata", () => {
    const stats = { pending: 2, running: 1, done: 3, blocked: 1, cancelled: 1, skipped: 1 }
    expect(formatStats(stats)).toBe("running 1 · pending 2 · blocked 1 · done 3 · skipped 1 · cancelled 1")
    expect(formatStats(emptyStats())).toBe("running 0 · pending 0 · blocked 0 · done 0 · skipped 0 · cancelled 0")
    expect(statsEntries(stats).map((entry) => entry.status)).toEqual([
      "running",
      "pending",
      "blocked",
      "done",
      "skipped",
      "cancelled",
    ])
    expect(statusMarker("running")).toBe("●")
    expect(statusLabel("blocked")).toBe("blocked")
    expect(
      formatTaskMeta(
        summary({ status: "running", priority: 70, attempts: 1, maxAttempts: 3, sessionID: "ses_1", elapsedMs: 12_000 }),
      ),
    ).toBe("p70 · attempt 1/3 · ses_1 · 12s")
    expect(formatTaskMeta(summary({ status: "blocked", blockedReason: "dev:fail" }))).toBe(
      "p50 · attempt 0/2 · dev:fail",
    )
  })

  test("formats details, evidence and the empty state", () => {
    expect(detailSummaryItems(detail)).toEqual([
      { label: "status", value: "running" },
      { label: "priority", value: "90" },
      { label: "attempts", value: "1/2" },
      { label: "session", value: "ses_worker" },
      { label: "elapsed", value: "1m 05s" },
      { label: "origin", value: "plan" },
      { label: "agent", value: "build" },
      { label: "model", value: "anthropic/claude" },
    ])
    expect(evidenceLabel(evidence)).toBe("test #2 · fail · exit 1")
    expect(latestEvidence(detail)).toEqual(evidence)
    expect(latestEvidence(undefined)).toBeUndefined()
    expect(emptyStateMessage()).toContain("No workloop tasks")
    expect(EMPTY_STATE_HINT).toContain("workloop tool")
  })

  test("formats autonomy, heartbeat, relative retry/progress and attention metadata", () => {
    expect(formatRelative(1_000, 1_000)).toBe("now")
    expect(formatRelative(5_000, 1_000)).toBe("in 4s")
    expect(formatRelative(1_000, 61_000)).toBe("1m 00s ago")
    expect(formatRelative(undefined, 1_000)).toBe("—")

    const blocked = summary({
      status: "blocked",
      blockedKind: "environment",
      blockedReason: "execution failed: OpenCode Go is active",
      blockedRetryAt: 91_000,
    })
    expect(formatTaskMeta(blocked, 1_000)).toBe(
      "p50 · attempt 0/2 · environment · execution failed: OpenCode Go is active · auto retry in 1m 30s",
    )
    expect(formatTaskMeta({ ...blocked, blockedRetryAt: 500 }, 1_000)).toContain("auto retry due")
    const running = summary({
      status: "running",
      workerPhase: "active",
      lastProgressAt: 1_000,
      elapsedMs: 90_000,
    })
    expect(formatTaskMeta(running, 16_000)).toBe("p50 · attempt 0/2 · active · progress 15s ago · 1m 30s")
    expect(formatTaskMeta(summary({ status: "pending", nextAutoAt: 5_000 }), 1_000)).toBe(
      "p50 · attempt 0/2 · ready in 4s",
    )
  })

  test("summarizes autonomy/halt/heartbeat/attention and hides when no activity exists", () => {
    const snapshot = {
      directory: "/project",
      generatedAt: 10_000,
      stats: emptyStats(),
      tasks: [],
      autonomy: {
        configured: true,
        status: "suspended",
        state: {
          schemaVersion: 1 as const,
          noCandidateTicks: 3,
          suspendedAt: 9_000,
          suspendedReason: "连续 3 拍无候选",
        },
        heartbeat: {
          schemaVersion: 1 as const,
          at: 1_000,
          tick: 7,
          ready: 0,
          pending: 0,
          running: 0,
          done: 0,
          blocked: 0,
          cancelled: 0,
          verdict: "tick",
        },
      },
      notifications: [
        {
          id: "n1",
          level: "error" as const,
          kind: "workloop.blocked",
          title: "Task blocked",
          body: "env",
          createdAt: 9_000,
        },
        {
          id: "n2",
          level: "info" as const,
          kind: "workloop.done",
          title: "Done",
          body: "ok",
          createdAt: 1_000,
          readAt: 2_000,
        },
      ],
      unreadNotifications: 1,
      pendingApprovals: [
        {
          id: "a1",
          kind: "git_push" as const,
          status: "pending" as const,
          defaultAction: "deny" as const,
          requestedAt: 9_000,
          expiresAt: 20_000,
        },
      ],
    }
    expect(autonomySummary(snapshot.autonomy)).toEqual({
      status: "suspended",
      label: "suspended",
      tone: "error",
      reason: "连续 3 拍无候选",
    })
    expect(heartbeatLabel(snapshot.autonomy, 70_000)).toBe("tick #7 · 1m 09s ago · STALE")
    expect(unreadNotifications(snapshot).map((item) => item.id)).toEqual(["n1"])
    expect(pendingApprovals(snapshot).map((item) => item.id)).toEqual(["a1"])
    expect(hasWorkloopActivity(snapshot)).toBe(true)
    expect(taskActionHint(summary({ status: "blocked" }))).toBe("t retry")
    expect(taskActionHint(summary({ status: "running" }))).toBe("x cancel")
    expect(taskActionHint(summary({ status: "done" }))).toBe("")

    expect(autonomySummary({ configured: false, status: "not_configured", state: { schemaVersion: 1, noCandidateTicks: 0 } })).toMatchObject({
      status: "not_configured",
      tone: "muted",
    })
    expect(autonomySummary({ configured: true, status: "config_error", state: { schemaVersion: 1, noCandidateTicks: 0 }, configError: "L12: 未知键 round_deadline_ms" })).toMatchObject({
      status: "config_error",
      tone: "error",
      reason: "L12: 未知键 round_deadline_ms",
    })
    expect(
      autonomySummary({
        configured: true,
        status: "paused",
        state: { schemaVersion: 1, noCandidateTicks: 0, manualPaused: true },
      }),
    ).toMatchObject({ status: "paused", label: "paused (manual)", tone: "warning" })
    expect(
      hasWorkloopActivity({
        directory: "/p",
        generatedAt: 1,
        stats: emptyStats(),
        tasks: [],
        autonomy: { configured: false, status: "not_configured", state: { schemaVersion: 1, noCandidateTicks: 0 } },
      }),
    ).toBe(false)
  })
})
