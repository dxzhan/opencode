import { describe, expect, test } from "bun:test"
import type { TaskDetail, TaskSummary } from "@opencode/harness/workloop/api"
import {
  defaultSelection,
  detailSummaryItems,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
  evidenceLabel,
  formatElapsed,
  formatStats,
  formatTaskMeta,
  latestEvidence,
  sortTasks,
  statsEntries,
  statusLabel,
  statusMarker,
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
})
