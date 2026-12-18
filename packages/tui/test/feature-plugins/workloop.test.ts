import { describe, expect, test } from "bun:test"
import type { TaskDetail, TaskSummary } from "@opencode/harness/workloop/api"
import {
  autonomySummary,
  buildWorkloopDag,
  dagDependencyLabel,
  dagNodeStatus,
  defaultSelection,
  detailSummaryItems,
  emptyStateHint,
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
    dependsOn: [],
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
    expect(formatStats(stats)).toBe("执行中 1 · 未开始 2 · 阻塞 1 · 完成 3 · 已跳过 1 · 已取消 1")
    expect(formatStats(emptyStats())).toBe("执行中 0 · 未开始 0 · 阻塞 0 · 完成 0 · 已跳过 0 · 已取消 0")
    expect(statsEntries(stats).map((entry) => entry.status)).toEqual([
      "running",
      "pending",
      "blocked",
      "done",
      "skipped",
      "cancelled",
    ])
    expect(statusMarker("running")).toBe("●")
    expect(statusLabel("blocked")).toBe("阻塞")
    expect(
      formatTaskMeta(
        summary({ status: "running", priority: 70, attempts: 1, maxAttempts: 3, sessionID: "ses_1", elapsedMs: 12_000 }),
      ),
    ).toBe("p70 · 第 1/3 次尝试 · ses_1 · 12s")
    expect(formatTaskMeta(summary({ status: "blocked", blockedReason: "dev:fail" }))).toBe(
      "p50 · 第 0/2 次尝试 · dev:fail",
    )
  })

  test("formats details, evidence and the empty state", () => {
    expect(detailSummaryItems(detail)).toEqual([
      { label: "状态", value: "执行中" },
      { label: "优先级", value: "90" },
      { label: "尝试", value: "1/2" },
      { label: "会话", value: "ses_worker" },
      { label: "耗时", value: "1m 05s" },
      { label: "来源", value: "plan" },
      { label: "智能体", value: "build" },
      { label: "模型", value: "anthropic/claude" },
    ])
    expect(evidenceLabel(evidence)).toBe("test #2 · fail · 退出码 1")
    expect(latestEvidence(detail)).toEqual(evidence)
    expect(latestEvidence(undefined)).toBeUndefined()
    expect(emptyStateMessage()).toContain("当前项目还没有 workloop 任务")
    expect(emptyStateHint()).toContain("workloop 工具")
  })

  test("builds topological DAG layers, waiting/ready/executing/blocked statuses, transitions and cycles", () => {
    const tasks = [
      summary({ code: "BASE", title: "Base", status: "done", priority: 1 }),
      summary({ code: "READY", title: "Ready", status: "pending", priority: 90 }),
      summary({ code: "RUN", title: "Run", status: "running", priority: 70, dependsOn: ["BASE"] }),
      summary({ code: "BLOCK", title: "Block", status: "blocked", priority: 60, dependsOn: ["BASE"], blockedKind: "task", blockedReason: "dev:fail exit 1" }),
      summary({ code: "WAIT", title: "Wait", status: "pending", priority: 50, dependsOn: ["RUN", "BLOCK"] }),
      summary({ code: "END", title: "End", status: "pending", priority: 40, dependsOn: ["WAIT"] }),
    ]
    const dag = buildWorkloopDag(tasks)
    expect(dag.cycles).toEqual([])
    expect(dag.maxLevel).toBe(3)
    expect(dag.layers.map((layer) => layer.level)).toEqual([0, 1, 2, 3])
    expect(dag.layers[0]!.nodes.map((node) => node.task.code)).toEqual(["READY", "BASE"])
    expect(dag.layers[1]!.nodes.map((node) => node.task.code)).toEqual(["RUN", "BLOCK"])
    expect(dag.layers[2]!.nodes.map((node) => node.task.code)).toEqual(["WAIT"])
    expect(dag.layers[3]!.nodes.map((node) => node.task.code)).toEqual(["END"])
    const wait = dag.byCode.get("WAIT")!
    expect(wait.waitingOn).toEqual(["RUN", "BLOCK"])
    expect(dagNodeStatus(wait, 1_000)).toBe("未开始 · 等待 RUN, BLOCK")
    expect(dagNodeStatus(dag.byCode.get("READY")!, 1_000)).toBe("未开始 · 就绪")
    expect(dagNodeStatus(dag.byCode.get("RUN")!, 1_000)).toContain("执行中")
    expect(dagNodeStatus(dag.byCode.get("BLOCK")!, 1_000)).toBe("阻塞 (task)：dev:fail exit 1")
    expect(dag.byCode.get("BLOCK")!.children).toEqual(["WAIT"])
    expect(dagDependencyLabel(dag.byCode.get("WAIT")!, dag.byCode)).toBe("RUN [running], BLOCK [blocked]")

    // 异常数据成环：不死循环，输出有限层并标记 cycle/cycles。
    const cyclic = buildWorkloopDag([
      summary({ code: "A", status: "pending", dependsOn: ["B"] }),
      summary({ code: "B", status: "pending", dependsOn: ["A"] }),
    ])
    expect(cyclic.layers.length).toBeGreaterThan(0)
    expect(cyclic.cycles.length).toBeGreaterThan(0)
    expect(cyclic.nodes.some((node) => node.cycle)).toBe(true)
  })

  test("formats autonomy, heartbeat, relative retry/progress and attention metadata", () => {
    expect(formatRelative(1_000, 1_000)).toBe("现在")
    expect(formatRelative(5_000, 1_000)).toBe("4s后")
    expect(formatRelative(1_000, 61_000)).toBe("1m 00s前")
    expect(formatRelative(undefined, 1_000)).toBe("—")

    const blocked = summary({
      status: "blocked",
      blockedKind: "environment",
      blockedReason: "execution failed: OpenCode Go is active",
      blockedRetryAt: 91_000,
    })
    expect(formatTaskMeta(blocked, 1_000)).toBe(
      "p50 · 第 0/2 次尝试 · environment · execution failed: OpenCode Go is active · 自动重试 1m 30s后",
    )
    expect(formatTaskMeta({ ...blocked, blockedRetryAt: 500 }, 1_000)).toContain("自动重试到期")
    const running = summary({
      status: "running",
      workerPhase: "active",
      lastProgressAt: 1_000,
      elapsedMs: 90_000,
    })
    expect(formatTaskMeta(running, 16_000)).toBe("p50 · 第 0/2 次尝试 · active · 进度 15s前 · 1m 30s")
    expect(formatTaskMeta(summary({ status: "pending", nextAutoAt: 5_000 }), 1_000)).toBe(
      "p50 · 第 0/2 次尝试 · 4s后就绪",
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
      label: "已挂起",
      tone: "error",
      reason: "连续 3 拍无候选",
    })
    // 损坏态安全暂停在 TUI 必须可区分：不能只显示普通 suspended，且原因可读。
    expect(
      autonomySummary({
        ...snapshot.autonomy,
        state: {
          schemaVersion: 1,
          noCandidateTicks: 0,
          stateCorrupt: true,
          stateCorruptNotified: true,
          suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
        },
        heartbeat: {
          ...snapshot.autonomy.heartbeat,
          stateCorrupt: true,
          suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
        },
      }),
    ).toEqual({
      status: "suspended",
      label: "已挂起（状态损坏）",
      tone: "error",
      reason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
    })
    expect(heartbeatLabel(snapshot.autonomy, 70_000)).toBe("节拍 #7 · 1m 09s前 · 已过期")
    expect(unreadNotifications(snapshot).map((item) => item.id)).toEqual(["n1"])
    expect(pendingApprovals(snapshot).map((item) => item.id)).toEqual(["a1"])
    expect(hasWorkloopActivity(snapshot)).toBe(true)
    expect(taskActionHint(summary({ status: "blocked" }))).toBe("t 重试")
    expect(taskActionHint(summary({ status: "running" }))).toBe("x 取消")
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
    ).toMatchObject({ status: "paused", label: "已暂停（手动）", tone: "warning" })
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
