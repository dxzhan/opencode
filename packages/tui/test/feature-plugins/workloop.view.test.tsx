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
  extra?: {
    rpc?: Record<string, unknown>
    data?: Record<string, unknown>
    client?: Record<string, unknown>
  },
) {
  const calls = {
    control: [] as Array<{ action: string; code?: string; scope?: string; mode?: string }>,
    ack: [] as Array<{ id?: string; all?: boolean }>,
    decideApproval: [] as Array<{ id: string; decision: string }>,
    snapshots: 0,
    details: 0,
    toasts: [] as Array<{ title?: string; message: string; variant?: string }>,
    confirms: [] as Array<{ title?: string; message?: string }>,
  }
  const commands: Array<{ bind?: string; enabled?: boolean | (() => boolean); run: () => unknown }> = []
  const rpc = {
    snapshot: async () => {
      calls.snapshots += 1
      return snapshot
    },
    detail: async () => {
      calls.details += 1
      return detail
    },
    control: async (input: { action: string; code?: string; scope?: string; mode?: string }) => {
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
    ...(extra?.rpc ?? {}),
  }
  const value = {
    theme: theme(),
    location: { directory: snapshot.directory },
    data: { location: { default: () => ({ directory: snapshot.directory }) }, ...(extra?.data ?? {}) },
    client: { rpc: () => rpc, ...(extra?.client ?? {}) },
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
        confirm: async (dialogOptions: { title?: string; message?: string }) => {
          calls.confirms.push(dialogOptions)
          return options.confirmResult ?? true
        },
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
    expect(frame).toContain("当前项目还没有 workloop 任务。")
    expect(frame).toContain("workloop 工具")
    expect(frame).toContain("执行中 0")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view opens built-in usage guide with ? and closes it with escape", async () => {
  const { context: ctx, commands } = context(emptySnapshot)
  let closed = 0
  const app = await testRender(
    () => <WorkloopPage context={ctx} onClose={() => (closed += 1)} pollMs={0} locale="zh-CN" />,
    { width: 100, height: 30 },
  )
  try {
    await flush(app)
    const helpCommand = commands.find((command) => command.bind?.includes("?"))
    expect(helpCommand).toBeDefined()
    helpCommand!.run()
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("Workloop 使用说明")
    expect(frame).toContain("运行原理")
    expect(frame).toContain("每 15s 一拍")
    expect(closed).toBe(0)
    commands.find((command) => command.bind === "escape")!.run()
    await flush(app)
    expect(closed).toBe(0)
    expect(app.captureCharFrame()).not.toContain("Workloop 使用说明")
    commands.find((command) => command.bind === "escape")!.run()
    expect(closed).toBe(1)
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view shows task detail, brief, evidence and writable actions alongside DAG", async () => {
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
    expect(frame).toContain("执行中 · 执行中")
    expect(frame).toContain("o web")
    expect(frame).toContain("任务详情")
    expect(frame).toContain("Finish the running work")
    expect(frame).toContain("证据 (1)")
    expect(frame).toContain("dev #1 · pass · 退出码 0")
    expect(frame).toContain("/data/runs/R1/dev-attempt-1.log")
    expect(frame).toContain("[1] 任务")
    expect(frame).toContain("[2] 实时")
    expect(frame).toContain("[3] 审批")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view surfaces blocked/autonomy details and executes explicit TUI controls", async () => {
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
    expect(frame).toContain("已挂起")
    expect(frame).toContain("节拍 #12")
    expect(frame).toContain("已挂起：连续 3 拍无候选")
    expect(frame).toContain("未读 1")
    expect(frame).toContain("审批 1")
    expect(frame).toContain("阻塞 (environment)")
    expect(frame).toContain("execution failed: OpenCode Go")
    expect(frame).toContain("重试 59s后")
    expect(frame).toContain("Finish blocked work")
    // 渲染本身不自动触发写操作；所有写操作必须显式按键。
    expect(harness.calls.control).toEqual([])
    expect(harness.calls.ack).toEqual([])
    expect(harness.calls.decideApproval).toEqual([])
    const binds = harness.commands.map((command) => command.bind)
    for (const bind of ["escape", "r", "v", "o", "1", "2", "3", "4", "5", "j", "k", "t", "x", "n", "e", "l", "m", "g", "p", "u", "z", "a", "d", "c", "b"]) {
      expect(binds).toContain(bind)
    }

    // 审批/通知：切到 Approvals 页；默认选中审批；a 批准；j 切到通知后 c 确认；b 全部确认。
    harness.commands.find((command) => command.bind === "3")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "a")?.run()
    await flush(app)
    expect(harness.calls.decideApproval.at(-1)).toEqual({ id: "a1", decision: "approve" })
    harness.commands.find((command) => command.bind === "j")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "c")?.run()
    await flush(app)
    expect(harness.calls.ack.at(-1)).toEqual({ id: "n1" })
    harness.commands.find((command) => command.bind === "b")?.run()
    await flush(app)
    expect(harness.calls.ack.at(-1)).toEqual({ all: true })

    // 自主循环 pause/resume/reset。
    harness.commands.find((command) => command.bind === "p")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "u")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "z")?.run()
    await flush(app)
    expect(harness.calls.control.map((item) => item.action)).toEqual([
      "pause_autonomy",
      "resume_autonomy",
      "reset_autonomy",
    ])

    // 任务 retry/cancel。
    harness.commands.find((command) => command.bind === "t")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "x")?.run()
    await flush(app)
    expect(harness.calls.control.slice(-2)).toEqual([
      { action: "retry", code: "B1" },
      { action: "cancel", code: "B1" },
    ])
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
    expect(frame).toContain("运行 1 · 阻塞 1 · 待处理 1 · 完成 0")
    expect(frame).toContain("✗ wl R1 p90 · 第 1/2 次尝试 · active · 2s · 1 阻塞")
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
    expect(frame).toContain("任务 (5) · DAG")
    expect(frame).toContain("按依赖分层")
    expect(frame).toContain("L0 · 根层 (2)")
    expect(frame).toContain("L1 · 依赖前层 (2)")
    expect(frame).toContain("L2 · 依赖前层 (1)")
    expect(frame).toContain("BASE Base task")
    expect(frame).toContain("READY Ready task")
    expect(frame).toContain("未开始 · 就绪")
    expect(frame).toContain("RUN Running child")
    expect(frame).toContain("执行中 · active")
    expect(frame).toContain("需要 BASE")
    expect(frame).toContain("BLOCK Blocked child")
    expect(frame).toContain("阻塞 (task)：dev:fail exit 1")
    expect(frame).toContain("WAIT Waiting join")
    expect(frame).toContain("未开始 · 等待 RUN, BLOCK")
    expect(frame).toContain("o web")
    expect(frame).not.toContain("DAG · layer 1/2")
    expect(frame).not.toContain("Depends on: BASE [done]")
    expect(frame).not.toContain("Unlocks: WAIT [pending]")

    // v 在 DAG 与平铺列表间切换。
    harness.commands.find((command) => command.bind === "v")?.run()
    await flush(app)
    const listFrame = app.captureCharFrame()
    expect(listFrame).toContain("任务 (5) · 列表")
    expect(listFrame).not.toContain("按依赖分层")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop manual refresh reloads snapshot+detail with visible toast and switch keys send set_control", async () => {
  const wall = Date.now()
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: wall,
    stats: { pending: 0, running: 0, done: 0, blocked: 1, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "b",
        code: "WL-SELF-PERFORMANCE-R2",
        title: "自主迭代：性能优化",
        status: "blocked",
        priority: 80,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: wall - 10_000,
        updatedAt: wall - 1_000,
        blockedReason: "interrupted by the user",
      },
    ],
    autonomy: {
      configured: true,
      status: "active",
      state: { schemaVersion: 1, noCandidateTicks: 0 },
      control: {
        global: { schemaVersion: 1, mode: "enabled", updatedAt: 0 },
        project: { schemaVersion: 1, mode: "enabled", updatedAt: 0 },
        effective: "enabled",
        reason: "enabled",
      },
    },
  }
  const detail: TaskDetail = {
    id: "b",
    code: "WL-SELF-PERFORMANCE-R2",
    title: "自主迭代：性能优化",
    brief: "optimize workloop hot path",
    directory: "/project",
    status: "blocked",
    priority: 80,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 2,
    createdAt: wall - 10_000,
    updatedAt: wall - 1_000,
    blockedReason: "interrupted by the user",
    evidence: [],
  }
  const harness = context(snapshot, detail)
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} />,
    { width: 130, height: 42 },
  )
  try {
    await flush(app)
    const beforeSnapshots = harness.calls.snapshots
    const beforeDetails = harness.calls.details
    harness.commands.find((command) => command.bind === "r")?.run()
    await flush(app)
    await flush(app)
    expect(harness.calls.snapshots).toBeGreaterThan(beforeSnapshots)
    expect(harness.calls.details).toBeGreaterThan(beforeDetails)
    expect(`${harness.calls.toasts.at(-1)?.title} ${harness.calls.toasts.at(-1)?.message}`).toContain("已刷新")

    // 项目/全局 workloop 开关按键明确调用 set_control（停止前经 confirm）。
    harness.commands.find((command) => command.bind === "s")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "h")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "shift+s")?.run()
    await flush(app)
    harness.commands.find((command) => command.bind === "shift+y")?.run()
    await flush(app)
    expect(harness.calls.control.slice(-4)).toEqual([
      { action: "set_control", scope: "project", mode: "stopped" },
      { action: "set_control", scope: "project", mode: "paused" },
      { action: "set_control", scope: "global", mode: "stopped" },
      { action: "set_control", scope: "global", mode: "enabled" },
    ])
  } finally {
    app.renderer.destroy()
  }
})

test("workloop live view shows worker/root sessions with redacted streaming timeline and expandable tool calls", async () => {
  const wall = Date.now()
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: wall,
    stats: { pending: 0, running: 1, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [
      {
        id: "r",
        code: "R1",
        title: "Running worker task",
        status: "running",
        priority: 90,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: wall - 10_000,
        updatedAt: wall - 1_000,
        startedAt: wall - 5_000,
        elapsedMs: 4_000,
        sessionID: "ses_worker",
      },
    ],
    notifications: [],
    unreadNotifications: 0,
    pendingApprovals: [],
  }
  const messages = [
    { id: "msg_u", type: "user", time: { created: 1_000 }, text: "please inspect token=supersecret", files: [] },
    {
      id: "msg_a",
      type: "assistant",
      time: { created: 2_000 },
      agent: "build",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
      content: [
        { type: "reasoning", text: "thinking token=supersecret" },
        { type: "text", text: "streaming output" },
        {
          type: "tool",
          id: "call_1",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo hi", api_key: "supersecret" },
            content: [{ type: "text", text: "tool output ok" }],
          },
        },
      ],
    },
  ]
  const harness = context(snapshot, null, {}, {
    client: {
      session: {
        list: async () => ({
          data: [
            {
              id: "ses_worker",
              title: "Worker live",
              agent: "build",
              model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
              location: { directory: "/project" },
              metadata: { source: "opencode.harness.workloop" },
              time: { created: 1_000, updated: 5_000 },
            },
            {
              id: "ses_root",
              title: "Root live",
              location: { directory: "/project" },
              time: { created: 1_500, updated: 4_000 },
            },
          ],
        }),
      },
    },
    data: {
      session: {
        status: (id: string) => (id === "ses_worker" ? "running" : "idle"),
        message: {
          list: (id: string) => (id === "ses_worker" ? messages : []),
          sync: async () => {},
          more: () => false,
          loadMore: async () => {},
        },
      },
    },
  })
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} />,
    { width: 130, height: 42 },
  )
  try {
    await flush(app)
    harness.commands.find((command) => command.bind === "2")?.run()
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("会话 (2)")
    expect(frame).toContain("Worker live")
    expect(frame).toContain("Root live")
    expect(frame).toContain("streaming output")
    expect(frame).toContain("thinking")
    expect(frame).toContain("shell")
    expect(frame).not.toContain("supersecret")
    // 工具调用默认折叠，只有摘要；m 展开完整输入/输出（仍需脱敏）。
    expect(frame).not.toContain("输入：")
    expect(frame).not.toContain("tool output ok")
    harness.commands.find((command) => command.bind === "m")?.run()
    await flush(app)
    const expanded = app.captureCharFrame()
    expect(expanded).toContain("输入：")
    expect(expanded).toContain('"api_key": "***"')
    expect(expanded).toContain("输出：")
    expect(expanded).toContain("tool output ok")
    expect(expanded).not.toContain("supersecret")
    // j 切到根会话
    harness.commands.find((command) => command.bind === "j")?.run()
    await flush(app)
    expect(app.captureCharFrame()).toContain("Root live")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop events and config tabs surface observability, evaluations and config validation", async () => {
  const wall = Date.now()
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: wall,
    stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [],
    autonomy: { configured: true, status: "active", state: { schemaVersion: 1, noCandidateTicks: 0 } },
  }
  const harness = context(snapshot, null, {}, {
    rpc: {
      observability: async () => ({
        generatedAt: wall,
        events: [{ id: 1, at: wall, kind: "task.status", level: "info", message: "R1 running" }],
        audits: [{ id: 2, at: wall, actor: "web", action: "control.retry", result: "ok", target: "R1" }],
        metrics: [{ id: 3, at: wall, name: "running", value: 1 }],
        evaluations: [{ name: "eval-1", generatedAt: wall, hasMarkdown: true, hasJson: true }],
      }),
      evaluation: async () => ({ ok: true, name: "eval-1", markdown: "# report markdown", json: null }),
      config: async () => ({
        loopProject: {
          file: "loop-project",
          exists: true,
          sourcePath: "/data/files/memory/projects/project/harness/loop-project.toml",
          targetPath: "/data/files/memory/projects/project/harness/loop-project.toml",
          legacySource: false,
          content: 'status = "active"',
          sha256: "abc",
          valid: true,
          parsed: { status: "active" },
        },
        pipeline: {
          file: "pipeline",
          exists: true,
          sourcePath: "/data/files/memory/projects/project/harness/superagent/pipeline.toml",
          targetPath: "/data/files/memory/projects/project/harness/superagent/pipeline.toml",
          legacySource: false,
          content: "[stage.dev]",
          sha256: "def",
          valid: false,
          validationError: "missing cmd",
        },
      }),
      saveConfig: async () => ({ ok: true, message: "saved" }),
    },
  })
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} />,
    { width: 130, height: 42 },
  )
  try {
    await flush(app)
    harness.commands.find((command) => command.bind === "4")?.run()
    await flush(app)
    const eventsFrame = app.captureCharFrame()
    expect(eventsFrame).toContain("事件 (1)")
    expect(eventsFrame).toContain("R1 running")
    expect(eventsFrame).toContain("control.retry")
    expect(eventsFrame).toContain("running=1")
    expect(eventsFrame).toContain("评估 (1)")
    expect(eventsFrame).toContain("eval-1")
    expect(eventsFrame).toContain("# report markdown")
    harness.commands.find((command) => command.bind === "5")?.run()
    await flush(app)
    const configFrame = app.captureCharFrame()
    expect(configFrame).toContain("配置 (2)")
    expect(configFrame).toContain("loop-project.toml")
    expect(configFrame).toContain("pipeline.toml")
    expect(configFrame).toContain("无效")
    expect(configFrame).toContain("missing cmd")
    expect(configFrame).toContain('status = "active"')
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view switches tabs, empty state and built-in guide to English when locale is en", async () => {
  const harness = context(emptySnapshot)
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} locale="en" />,
    { width: 140, height: 36 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("[1] Tasks")
    expect(frame).toContain("[2] Live")
    expect(frame).toContain("[3] Approvals")
    expect(frame).toContain("[4] Events")
    expect(frame).toContain("[5] Config")
    expect(frame).toContain("Tasks (0) · DAG")
    expect(frame).toContain("No workloop tasks in this project yet.")
    expect(frame).toContain("Add work with the workloop tool (action: add)")
    expect(frame).toContain("Task detail")
    expect(frame).toContain("Select a task with j/k")
    expect(frame).toContain("? guide")
    expect(frame).toContain("esc back")
    expect(frame).not.toContain("当前项目还没有 workloop 任务")
    expect(frame).not.toContain("[1] 任务")

    harness.commands.find((command) => command.bind?.includes("?"))?.run()
    await flush(app)
    const helpFrame = app.captureCharFrame()
    expect(helpFrame).toContain("Workloop Guide")
    expect(helpFrame).toContain("How Workloop Works")
    expect(helpFrame).toContain("TUI Tabs & Features")
    expect(helpFrame).not.toContain("Workloop 使用说明")
    harness.commands.find((command) => command.bind === "escape")?.run()
    await flush(app)
    expect(app.captureCharFrame()).not.toContain("Workloop Guide")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view renders English task status, confirmation and approvals copy when locale is en", async () => {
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
        blockedKind: "task",
        blockedReason: "dev:fail exit 1",
      },
    ],
    autonomy: {
      configured: true,
      status: "suspended",
      state: {
        schemaVersion: 1,
        noCandidateTicks: 3,
        suspendedAt: wall - 10_000,
        suspendedReason: "no candidates",
      },
      heartbeat: {
        schemaVersion: 1,
        at: wall - 1_000,
        tick: 12,
        ready: 0,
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
        body: "dev:fail",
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
        reason: "push origin dev",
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
    blockedKind: "task",
    blockedReason: "dev:fail exit 1",
    evidence: [],
  }
  const harness = context(snapshot, detail)
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} locale="en" />,
    { width: 140, height: 44 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("Tasks (1) · DAG")
    expect(frame).toContain("L0 · roots (1)")
    expect(frame).toContain("blocked (task): dev:fail exit 1")
    expect(frame).toContain("Task detail")
    expect(frame).toContain("status blocked")
    expect(frame).toContain("Evidence (0)")
    expect(frame).toContain("No pipeline evidence yet.")
    expect(frame).toContain("[suspended]")
    expect(frame).toContain("tick #12")
    expect(frame).toContain("unread 1")
    expect(frame).toContain("approvals 1")
    expect(frame).toContain("blocked 1")

    harness.commands.find((command) => command.bind === "t")?.run()
    await flush(app)
    expect(harness.calls.confirms.at(-1)).toEqual({
      title: "Retry B1?",
      message: "Resets attempts and re-queues this task.",
    })
    expect(harness.calls.toasts.at(-1)?.message).toContain("retry ok")

    harness.commands.find((command) => command.bind === "3")?.run()
    await flush(app)
    const approvalsFrame = app.captureCharFrame()
    expect(approvalsFrame).toContain("Approvals & notifications (2)")
    expect(approvalsFrame).toContain("a approve")
    expect(approvalsFrame).toContain("d deny")
    expect(approvalsFrame).toContain("expires")
    expect(approvalsFrame).toContain("unread")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop view renders load errors in English when locale is en", async () => {
  const harness = context(emptySnapshot, null, {}, {
    rpc: {
      snapshot: async () => {
        throw new Error("service offline")
      },
    },
  })
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} locale="en" />,
    { width: 120, height: 30 },
  )
  try {
    await flush(app)
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("Could not load workloop")
    expect(frame).toContain("service offline")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop sidebar and footer status render English summaries when locale is en", async () => {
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
        <WorkloopSidebar context={harness.context} feed={feed} locale="en" />
        <WorkloopFooterStatus context={harness.context} feed={feed} locale="en" />
      </box>
    ),
    { width: 110, height: 20 },
  )
  try {
    await flush(app)
    const frame = app.captureCharFrame()
    expect(frame).toContain("running 1 · blocked 1 · pending 1 · done 0")
    expect(frame).toContain("● R1 Running task · p90 · attempt 1/2 · active · 2s")
    expect(frame).toContain("1 blocked")
    expect(frame).not.toContain("运行 1 · 阻塞 1")
  } finally {
    app.renderer.destroy()
  }
})

test("workloop events and config tabs render English copy when locale is en", async () => {
  const wall = Date.now()
  const snapshot: WorkloopSnapshot = {
    directory: "/project",
    generatedAt: wall,
    stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [],
    autonomy: { configured: true, status: "active", state: { schemaVersion: 1, noCandidateTicks: 0 } },
  }
  const harness = context(snapshot, null, {}, {
    rpc: {
      observability: async () => ({
        generatedAt: wall,
        events: [{ id: 1, at: wall, kind: "task.status", level: "info", message: "R1 running" }],
        audits: [{ id: 2, at: wall, actor: "web", action: "control.retry", result: "ok", target: "R1" }],
        metrics: [{ id: 3, at: wall, name: "running", value: 1 }],
        evaluations: [{ name: "eval-1", generatedAt: wall, hasMarkdown: true, hasJson: true }],
      }),
      evaluation: async () => ({ ok: true, name: "eval-1", markdown: "# report markdown", json: null }),
      config: async () => ({
        loopProject: {
          file: "loop-project",
          exists: true,
          sourcePath: "/data/files/memory/projects/project/harness/loop-project.toml",
          targetPath: "/data/files/memory/projects/project/harness/loop-project.toml",
          legacySource: false,
          content: 'status = "active"',
          sha256: "abc",
          valid: true,
          parsed: { status: "active" },
        },
        pipeline: {
          file: "pipeline",
          exists: true,
          sourcePath: "/data/files/memory/projects/project/harness/superagent/pipeline.toml",
          targetPath: "/data/files/memory/projects/project/harness/superagent/pipeline.toml",
          legacySource: false,
          content: "[stage.dev]",
          sha256: "def",
          valid: false,
          validationError: "missing cmd",
        },
      }),
    },
  })
  const app = await testRender(
    () => <WorkloopPage context={harness.context} onClose={() => {}} pollMs={0} locale="en" />,
    { width: 140, height: 42 },
  )
  try {
    await flush(app)
    harness.commands.find((command) => command.bind === "4")?.run()
    await flush(app)
    const eventsFrame = app.captureCharFrame()
    expect(eventsFrame).toContain("Autonomy & events")
    expect(eventsFrame).toContain("Events (1)")
    expect(eventsFrame).toContain("Audits (1)")
    expect(eventsFrame).toContain("Evaluations (1)")
    expect(eventsFrame).toContain("eval-1")
    expect(eventsFrame).not.toContain("事件 (1)")

    harness.commands.find((command) => command.bind === "5")?.run()
    await flush(app)
    const configFrame = app.captureCharFrame()
    expect(configFrame).toContain("Configuration (2)")
    expect(configFrame).toContain("loop-project.toml")
    expect(configFrame).toContain("pipeline.toml")
    expect(configFrame).toContain("invalid")
    expect(configFrame).toContain("source /data/files")
    expect(configFrame).not.toContain("配置 (2)")
  } finally {
    app.renderer.destroy()
  }
})
