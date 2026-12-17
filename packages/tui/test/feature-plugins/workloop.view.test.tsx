/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import type { TaskDetail, WorkloopSnapshot } from "@opencode/harness/workloop/api"
import { testRender } from "@opentui/solid"
import { WorkloopPage } from "../../src/feature-plugins/system/workloop"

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

function context(snapshot: WorkloopSnapshot, detail: TaskDetail | null = null) {
  const rpc = {
    snapshot: async () => snapshot,
    detail: async () => detail,
    events: { on: () => () => {} },
  }
  return {
    theme: theme(),
    location: { directory: snapshot.directory },
    data: { location: { default: () => ({ directory: snapshot.directory }) } },
    client: { rpc: () => rpc },
    keymap: { layer: () => () => {} },
    ui: { router: { navigate: () => {} } },
  } as unknown as Plugin.Context
}

const emptySnapshot: WorkloopSnapshot = {
  directory: "/project",
  generatedAt: 1_000,
  stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
  tasks: [],
}

test("workloop view shows an actionable empty state", async () => {
  const app = await testRender(
    () => <WorkloopPage context={context(emptySnapshot)} onClose={() => {}} pollMs={0} />,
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
    () => <WorkloopPage context={context(snapshot, detail)} onClose={() => {}} pollMs={0} />,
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
