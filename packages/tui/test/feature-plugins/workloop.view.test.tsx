/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import type { TaskDetail, WorkloopSnapshot } from "@opencode/harness/workloop/api"
import { testRender } from "@opentui/solid"
import { WorkloopFooterStatus, WorkloopPage, WorkloopSidebar } from "../../src/feature-plugins/system/workloop"
import { createWorkloopFeed } from "../../src/feature-plugins/system/workloop-feed"

function theme() {
  const base = RGBA.fromInts(220, 220, 220)
  const muted = RGBA.fromInts(140, 140, 140)
  const faint = RGBA.fromInts(90, 90, 90)
  const accent = RGBA.fromInts(120, 180, 255)
  const feedback = { base: accent, muted }
  return {
    text: {
      base,
      muted,
      faint,
      feedback: { info: feedback, success: feedback, warning: feedback, error: feedback },
    },
    background: {
      base: RGBA.fromInts(0, 0, 0),
      raised: { base: RGBA.fromInts(20, 20, 20), high: RGBA.fromInts(40, 40, 40) },
    },
  }
}

function context(
  snapshot: WorkloopSnapshot,
  detail: TaskDetail | null = null,
  options: { confirmResult?: boolean | undefined } = {},
) {
  const calls = {
    control: [] as Array<{ action: string; code?: string }>,
    ack: [] as Array<{ id?: string; all?: boolean }>,
    decideApproval: [] as Array<{ id: string; decision: string }>,
    toasts: [] as Array<{ title?: string; message: string; variant?: string }>,
  }
  const commands: Array<{ bind?: string; enabled?: boolean | (() => boolean); run: () => unknown }> = []
  const rpc = {
    snapshot: async () => snapshot,
    detail: async () => detail,
    control: async (input: { action: string; code?: string }) => {
      calls.control.push(input)
      return { ok: true, message: `${input.action} ok` }
    },
    ack: async (input: { id?: string; all?: boolean }) => {
      calls.ack.push(input)
      return { ok: true, message: "ack ok" }
    },
    decideApproval: async (input: { id: string; decision: string }) => {
      calls.decideApproval.push(input)
      return { ok: true, message: "decided" }
    },
    events: { on: () => () => {} },
  }
  const value = {
    theme: theme(),
    location: { directory: snapshot.directory },
    data: { location: { default: () => ({ directory: snapshot.directory }) } },
    client: { rpc: () => rpc },
    keymap: {
      layer: (factory: () => { commands?: typeof commands }) => {
        commands.push(...(factory().commands ?? []))
        return () => {}
      },
      dispatch: () => {},
    },
    ui: {
      router: { navigate: () => {} },
      toast: {
        show: (toast: { title?: string; message: string; variant?: string }) => {
          calls.toasts.push(toast)
        },
      },
      dialog: {
        confirm: async () => options.confirmResult ?? true,
        select: async () => undefined,
        clear: () => {},
        show: () => {},
        set: () => {},
        alert: async () => {},
        prompt: async () => undefined,
      },
    },
  } as unknown as Plugin.Context
  return { context: value, calls, commands }
}

const flush = async (app: Awaited<ReturnType<typeof testRender>>) => {
  await app.renderOnce()
  for (let index = 0; index < 10; index += 1) await Promise.resolve()
  await app.renderOnce()
}

const emptySnapshot: WorkloopSnapshot = {
  directory: "/project",
  generatedAt: 1_000,
  stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
  tasks: [],
}

test("workloop view shows an actionable empty state", async () => {
  const app = await testRender(
    () => <WorkloopPage context={context(emptySnapshot).context} onClose={() => {}} pollMs={0} />,
    { width: 100, height: 30 },
  )
  try {
    await app.renderOnce()
    await Promise.resolve()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("workloop")
    expect(frame).toContain("No workloop tasks in this project yet.")
    expect(frame).toContain("workloop tool")
    expect(frame).toContain("running 0")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view highlights the running task with session, elapsed and current evidence", async () => {
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: 5_000,
    stats: { pending: 1, running: 1, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "p",
        code: "P1",
        title: "Pending task",
        status: "pending",
        priority: 99,
        dependsOn: [],
        attempts: 0,
        maxAttempts: 2,
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      {
        id: "r",
        code: "R1",
        title: "Running task",
        status: "running",
        priority: 10,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: 2_000,
        updatedAt: 5_000,
        startedAt: 3_000,
        sessionID: "ses_worker",
        elapsedMs: 2_000,
      },
    ],
  }
  const detail: TaskDetail = {
    id: "r",
    code: "R1",
    title: "Running task",
    brief: "Finish the running work",
    directory: "/project",
    status: "running",
    priority: 10,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 2,
    sessionID: "ses_worker",
    createdAt: 2_000,
    updatedAt: 5_000,
    startedAt: 3_000,
    elapsedMs: 2_000,
    evidence: [
      {
        stage: "dev",
        attempt: 1,
        verdict: "pass",
        exitCode: 0,
        logPath: "/data/runs/R1/dev-attempt-1.log",
        logSha256: "a".repeat(64),
        at: 4_000,
      },
    ],
  }
  const app = await testRender(
    () => <WorkloopPage context={context(snapshot, detail).context} onClose={() => {}} pollMs={0} />,
    { width: 100, height: 34 },
  )
  try {
    await app.renderOnce()
    await Promise.resolve()
    await Promise.resolve()
    await app.renderOnce()
    const frame = app.captureCharFrame()
    expect(frame).toContain("R1 Running task")
    expect(frame).toContain("ses_worker")
    expect(frame).toContain("Current evidence")
    expect(frame).toContain("/data/runs/R1/dev-attempt-1.log")
    expect(frame).toContain("Finish the running work")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view surfaces blocked env/autonomy/notifications/approvals and supports interactive controls", async () => {
  const wall = Date.now()
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: wall,
    stats: { pending: 0, running: 0, done: 0, blocked: 1, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "b",
        code: "B1",
        title: "Blocked env task",
        status: "blocked",
        priority: 80,
        dependsOn: [],
        attempts: 2,
        maxAttempts: 2,
        createdAt: wall - 50_000,
        updatedAt: wall - 1_000,
        blockedKind: "environment",
        blockedReason: "execution failed: OpenCode Go is active",
        blockedRetryAt: wall + 60_000,
      },
    ],
    autonomy: {
      configured: true,
      status: "suspended",
      state: {
        schemaVersion: 1,
        noCandidateTicks: 3,
        suspendedAt: wall - 10_000,
        suspendedReason: "连续 3 拍无候选",
      },
      heartbeat: {
        schemaVersion: 1,
        at: wall - 1_000,
        tick: 12,
        ready: 1,
        pending: 0,
        running: 0,
        done: 0,
        blocked: 1,
        cancelled: 0,
        verdict: "tick",
      },
    },
    notifications: [
      {
        id: "n1",
        level: "error",
        kind: "workloop.blocked",
        title: "Workloop task blocked: B1",
        body: "OpenCode Go is active",
        createdAt: wall - 1_000,
      },
    ],
    unreadNotifications: 1,
    pendingApprovals: [
      {
        id: "a1",
        kind: "git_push",
        status: "pending",
        defaultAction: "deny",
        reason: "git push origin dev",
        taskCode: "B1",
        requestedAt: wall - 5_000,
        expiresAt: wall + 40_000,
      },
    ],
  }
  const detail: TaskDetail = {
    id: "b",
    code: "B1",
    title: "Blocked env task",
    brief: "Finish blocked work",
    directory: "/project",
    status: "blocked",
    priority: 80,
    dependsOn: [],
    attempts: 2,
    maxAttempts: 2,
    createdAt: wall - 50_000,
    updatedAt: wall - 1_000,
    blockedKind: "environment",
    blockedReason: "execution failed: OpenCode Go is active",
    blockedRetryAt: wall + 60_000,
    infraFailures: 3,
    evidence: [],
  }
  const harness = context(snapshot, detail)
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} />,
    { width: 120, height: 42 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("suspended")
    expect(frame).toContain("Autonomy suspended: 连续 3 拍无候选")
    expect(frame).toContain("tick #12")
    expect(frame).toContain("Pending approvals")
    expect(frame).toContain("git_push")
    expect(frame).toContain("Unread notifications")
    expect(frame).toContain("Workloop task blocked: B1")
    expect(frame).toContain("auto retry in")
    expect(frame).toContain("environment blocked: execution failed: OpenCode Go is active")
    expect(frame).toContain("infra failures 3")

    // t retry：调用 control retry 并提示成功；不会对 running/done 误触发（这里只验证可重试的 blocked）。
    harness.commands.find((command) => command.bind === "t")?.run()
    await flush(app)
    expect(harness.calls.control[0]).toEqual({ action: "retry", code: "B1" })
    expect(harness.calls.toasts.at(-1)).toMatchObject({ message: "retry ok", variant: "success" })

    // p 在 suspended 状态下执行 resume_autonomy。
    harness.commands.find((command) => command.bind === "p")?.run()
    await flush(app)
    expect(harness.calls.control[1]).toEqual({ action: "resume_autonomy" })

    // a 确认全部未读通知。
    harness.commands.find((command) => command.bind === "a")?.run()
    await flush(app)
    expect(harness.calls.ack[0]).toEqual({ all: true })

    // y 审批唯一 pending approval（mock confirm=true，单条无需 select）。
    harness.commands.find((command) => command.bind === "y")?.run()
    await flush(app)
    expect(harness.calls.decideApproval[0]).toEqual({ id: "a1", decision: "approve" })

    // x 取消前先 confirm，然后调用 control cancel。
    harness.commands.find((command) => command.bind === "x")?.run()
    await flush(app)
    expect(harness.calls.control[2]).toEqual({ action: "cancel", code: "B1" })
  } finally {
    app.renderer.destroy()
  }
})

test("workloop sidebar and footer status show live visibility and stay hidden when inactive", async () => {
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: 50_000,
    stats: { pending: 1, running: 1, done: 0, blocked: 1, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "r",
        code: "R1",
        title: "Running task",
        status: "running",
        priority: 90,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: 1_000,
        updatedAt: 49_000,
        startedAt: 48_000,
        elapsedMs: 2_000,
        workerPhase: "active",
      },
      {
        id: "b",
        code: "B1",
        title: "Blocked task",
        status: "blocked",
        priority: 80,
        dependsOn: [],
        attempts: 2,
        maxAttempts: 2,
        createdAt: 1_000,
        updatedAt: 49_000,
        blockedKind: "environment",
        blockedReason: "env unavailable",
      },
    ],
    autonomy: {
      configured: true,
      status: "active",
      state: { schemaVersion: 1, noCandidateTicks: 0 },
    },
    notifications: [],
    unreadNotifications: 0,
    pendingApprovals: [],
  }
  const harness = context(snapshot)
  const feed = createWorkloopFeed(harness.context, { pollMs: 0 })
  const app = await testRender(
    () => (
      <box flexDirection="column">
        <WorkloopSidebar context={harness.context} feed={feed} />
        <WorkloopFooterStatus context={harness.context} feed={feed} />
      </box>
    ),
    { width: 100, height: 20 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("Workloop")
    expect(frame).toContain("R1 Running task")
    expect(frame).toContain("✗ B1 [environment] env unavailable")
    expect(frame).toContain("running 1 · blocked 1 · pending 1 · done 0")
    expect(frame).toContain("✗ wl R1 2s · 1 blocked")
  } finally {
    app.renderer.destroy()
  }

  const inactiveSnapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: 50_000,
    stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [],
    autonomy: { configured: false, status: "not_configured", state: { schemaVersion: 1, noCandidateTicks: 0 } },
    notifications: [],
    unreadNotifications: 0,
    pendingApprovals: [],
  }
  const inactive = context(inactiveSnapshot)
  const inactiveFeed = createWorkloopFeed(inactive.context, { pollMs: 0 })
  const emptyApp = await testRender(
    () => (
      <box flexDirection="column">
        <WorkloopSidebar context={inactive.context} feed={inactiveFeed} />
        <WorkloopFooterStatus context={inactive.context} feed={inactiveFeed} />
      </box>
    ),
    { width: 80, height: 10 },
  )
  try {
    await flush(emptyApp)
    const frame = emptyApp.captureCharFrame()
    expect(frame).not.toContain("Workloop")
    expect(frame).not.toContain("wl ")
  } finally {
    emptyApp.renderer.destroy()
  }
})

test("workloop DAG view groups tasks by dependency layer and shows executing/blocked/not-started states", async () => {
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: 50_000,
    stats: { pending: 2, running: 1, done: 2, blocked: 1, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "base",
        code: "BASE",
        title: "Base task",
        status: "done",
        priority: 10,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: 1_000,
        updatedAt: 2_000,
        startedAt: 1_500,
        finishedAt: 2_000,
        elapsedMs: 500,
      },
      {
        id: "ready",
        code: "READY",
        title: "Ready task",
        status: "pending",
        priority: 90,
        dependsOn: [],
        attempts: 0,
        maxAttempts: 2,
        createdAt: 3_000,
        updatedAt: 3_000,
      },
      {
        id: "run",
        code: "RUN",
        title: "Running child",
        status: "running",
        priority: 70,
        dependsOn: ["BASE"],
        attempts: 1,
        maxAttempts: 2,
        createdAt: 2_100,
        updatedAt: 5_000,
        startedAt: 4_000,
        elapsedMs: 1_000,
        workerPhase: "active",
      },
      {
        id: "block",
        code: "BLOCK",
        title: "Blocked child",
        status: "blocked",
        priority: 60,
        dependsOn: ["BASE"],
        attempts: 2,
        maxAttempts: 2,
        createdAt: 2_200,
        updatedAt: 4_500,
        blockedKind: "task",
        blockedReason: "dev:fail exit 1",
      },
      {
        id: "wait",
        code: "WAIT",
        title: "Waiting join",
        status: "pending",
        priority: 50,
        dependsOn: ["RUN", "BLOCK"],
        attempts: 0,
        maxAttempts: 2,
        createdAt: 2_300,
        updatedAt: 2_300,
      },
    ],
    notifications: [],
    unreadNotifications: 0,
    pendingApprovals: [],
  }
  const detail: TaskDetail = {
    id: "run",
    code: "RUN",
    title: "Running child",
    brief: "Run child work",
    directory: "/project",
    status: "running",
    priority: 70,
    dependsOn: ["BASE"],
    attempts: 1,
    maxAttempts: 2,
    createdAt: 2_100,
    updatedAt: 5_000,
    startedAt: 4_000,
    elapsedMs: 1_000,
    workerPhase: "active",
    evidence: [],
  }
  const harness = context(snapshot, detail)
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} />,
    { width: 130, height: 42 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("Tasks (5) · DAG")
    expect(frame).toContain("DAG by dependency layer")
    expect(frame).toContain("L0 · roots (2)")
    expect(frame).toContain("L1 · depends on earlier (2)")
    expect(frame).toContain("L2 · depends on earlier (1)")
    expect(frame).toContain("BASE Base task")
    expect(frame).toContain("READY Ready task")
    expect(frame).toContain("not started · ready")
    expect(frame).toContain("RUN Running child")
    expect(frame).toContain("executing · active")
    expect(frame).toContain("needs BASE")
    expect(frame).toContain("BLOCK Blocked child")
    expect(frame).toContain("blocked (task) · dev:fail exit 1")
    expect(frame).toContain("WAIT Waiting join")
    expect(frame).toContain("not started · waiting on RUN, BLOCK")
    expect(frame).toContain("DAG · layer 1/2")
    expect(frame).toContain("Depends on: BASE [done]")
    expect(frame).toContain("Unlocks: WAIT [pending]")

    // v 在 DAG 与平铺列表间切换。
    harness.commands.find((command) => command.bind === "v")?.run()
    await flush(app)
    const listFrame = app.captureCharFrame()
    expect(listFrame).toContain("Tasks (5) · list")
    expect(listFrame).not.toContain("DAG by dependency layer")
  } finally {
    app.renderer.destroy()
  }
})
