import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { createNotificationStore, Notification } from "../src/notify.js"

function memoryStorage() {
  const map = new Map<string, Schema.Json>()
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        const entries = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, options.limit ?? 100)
          .map(([key, value]) => ({ key, value }))
        return { entries }
      }),
  }
  return { map, storage }
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

describe("native notification store", () => {
  test("records, lists newest first, acks, and isolates per project", async () => {
    const { storage } = memoryStorage()
    const one = createNotificationStore(storage, "/project-a")
    const two = createNotificationStore(storage, "/project-b")
    const older = await run(
      one.add({
        kind: "approval.requested",
        title: "Approval needed",
        body: "git_push token sk-abcdefghijk",
        level: "warning",
        approvalId: "a1",
        now: 1_000,
      }),
    )
    const newer = await run(
      one.add({
        kind: "workloop.done",
        title: "Task done",
        body: "T1 passed",
        level: "success",
        taskCode: "T1",
        sessionID: "ses_1",
        now: 2_000,
      }),
    )
    expect(older.body).toBe("git_push token ***")
    expect(Schema.decodeUnknownSync(Notification)(older)).toEqual(older)
    expect(await run(two.list())).toEqual([])

    const listed = await run(one.list())
    expect(listed.map((item) => item.id)).toEqual([newer.id, older.id])
    expect(await run(one.list({ unreadOnly: true, limit: 1 }))).toHaveLength(1)

    const read = await run(one.ack(older.id, 3_000))
    expect(read.readAt).toBe(3_000)
    expect(await run(one.list({ unreadOnly: true }))).toHaveLength(1)
    expect(await run(one.ackAll(4_000))).toHaveLength(1)
    expect(await run(one.list({ unreadOnly: true }))).toEqual([])
    await expect(run(one.ack("missing"))).rejects.toThrow(/E_NOTIFICATION_NOT_FOUND/)
  })
})
