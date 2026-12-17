import { describe, expect, test } from "bun:test"
import type { WorkloopSnapshot } from "@opencode/harness/workloop/api"
import type { Plugin } from "@opencode/plugin/tui"
import { createWorkloopFeed } from "../../src/feature-plugins/system/workloop-feed"

type ChangedHandler = (event: { data: { directory: string } }) => void

function snapshot(generatedAt: number): WorkloopSnapshot {
  return {
    directory: "/project",
    generatedAt,
    stats: { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 },
    tasks: [],
    notifications: [
      {
        id: `n-${generatedAt}`,
        level: "warning",
        kind: "workloop.blocked",
        title: "Blocked",
        body: "Task blocked",
        createdAt: generatedAt,
      },
    ],
    unreadNotifications: 1,
    pendingApprovals: [],
  }
}

function harnessContext(snapshotImpl: () => Promise<WorkloopSnapshot>) {
  const calls = {
    toasts: [] as Array<{ title?: string; message: string; variant?: string }>,
    snapshots: 0,
    unsubscribed: 0,
    handlers: [] as ChangedHandler[],
  }
  const rpc = {
    snapshot: () => {
      calls.snapshots += 1
      return snapshotImpl()
    },
    detail: async () => null,
    control: async () => ({ ok: true, message: "ok" }),
    ack: async () => ({ ok: true, message: "ok" }),
    decideApproval: async () => ({ ok: true, message: "ok" }),
    events: {
      on: (_name: string, handler: ChangedHandler) => {
        calls.handlers.push(handler)
        return () => {
          calls.unsubscribed += 1
        }
      },
    },
  }
  const context = {
    location: { directory: "/project" },
    data: { location: { default: () => ({ directory: "/project" }) } },
    client: { rpc: () => rpc },
    ui: {
      toast: {
        show: (toast: { title?: string; message: string; variant?: string }) => {
          calls.toasts.push(toast)
        },
      },
    },
  } as unknown as Plugin.Context
  return { context, calls }
}

const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

describe("workloop TUI shared feed lifecycle", () => {
  test("releasing the last subscriber discards in-flight snapshots and never toasts after unmount", async () => {
    let resolveSnapshot!: (value: WorkloopSnapshot) => void
    const pending = new Promise<WorkloopSnapshot>((resolve) => {
      resolveSnapshot = resolve
    })
    const harness = harnessContext(() => pending)
    const feed = createWorkloopFeed(harness.context, { pollMs: 0 })
    const release = feed.acquire()
    expect(feed.loading()).toBe(true)
    release()
    expect(feed.loading()).toBe(false)
    resolveSnapshot(snapshot(1))
    await flush()
    expect(feed.snapshot()).toBeUndefined()
    expect(harness.calls.toasts).toEqual([])
    expect(harness.calls.unsubscribed).toBe(1)
  })

  test("changed events refresh only the current directory and late responses cannot overwrite newer snapshots", async () => {
    const resolvers: Array<(value: WorkloopSnapshot) => void> = []
    const harness = harnessContext(
      () =>
        new Promise<WorkloopSnapshot>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const feed = createWorkloopFeed(harness.context, { pollMs: 0 })
    const release = feed.acquire()
    expect(resolvers).toHaveLength(1)
    const onChanged = harness.calls.handlers[0]!
    onChanged({ data: { directory: "/other" } })
    expect(resolvers).toHaveLength(1)
    onChanged({ data: { directory: "/project" } })
    expect(resolvers).toHaveLength(2)
    resolvers[1]!(snapshot(2))
    await flush()
    expect(feed.snapshot()?.generatedAt).toBe(2)
    resolvers[0]!(snapshot(1))
    await flush()
    expect(feed.snapshot()?.generatedAt).toBe(2)
    release()
  })
})
