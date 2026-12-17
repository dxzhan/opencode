import { afterAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import { setWorkloopControl, requeueRunningTasksForStop } from "../src/service/store.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import {
  readWorkloopControlView,
  writeWorkloopControl,
  workloopControlMessage,
  workloopControlProjectKey,
} from "../src/workloop/control.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

function memoryStorage() {
  const map = new Map<string, Schema.Json>()
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => ({
        entries: [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, value]) => ({ key, value })),
      })),
  }
  return { map, storage }
}

describe("workloop control switch (global/project pause & stop)", () => {
  test("defaults enabled, enforces most restrictive global/project/env mode, and treats corrupt state as paused", async () => {
    const { map, storage } = memoryStorage()
    const project = "/project/a"
    const initial = await run(readWorkloopControlView(storage, project, {}))
    expect(initial).toMatchObject({
      effective: "enabled",
      global: { mode: "enabled" },
      project: { mode: "enabled" },
    })

    await run(writeWorkloopControl(storage, { scope: "project", directory: project, mode: "paused", updatedBy: "test" }))
    expect((await run(readWorkloopControlView(storage, project, {}))).effective).toBe("paused")
    expect((await run(readWorkloopControlView(storage, "/project/b", {}))).effective).toBe("enabled")

    // global stopped 覆盖其它项目；project enabled 不能放宽 global stopped
    await run(writeWorkloopControl(storage, { scope: "global", mode: "stopped", updatedBy: "test", reason: "incident" }))
    expect(await run(readWorkloopControlView(storage, "/project/b", {}))).toMatchObject({
      effective: "stopped",
      reason: expect.stringContaining("global:stopped"),
    })
    await run(writeWorkloopControl(storage, { scope: "project", directory: "/project/b", mode: "enabled" }))
    expect((await run(readWorkloopControlView(storage, "/project/b", {}))).effective).toBe("stopped")

    // 环境变量 OPENCODE_WORKLOOP_DISABLED=1 等价全局 stopped（即使持久化都 enabled）
    await run(writeWorkloopControl(storage, { scope: "global", mode: "enabled" }))
    await run(writeWorkloopControl(storage, { scope: "project", directory: project, mode: "enabled" }))
    expect((await run(readWorkloopControlView(storage, project, { OPENCODE_WORKLOOP_DISABLED: "1" }))).effective).toBe(
      "stopped",
    )
    expect(
      (await run(readWorkloopControlView(storage, project, { OPENCODE_WORKLOOP_MODE: "paused" }))).effective,
    ).toBe("paused")

    // 损坏 KV 值不能静默当 enabled 继续无限跑，按安全侧 paused 并标记 invalid
    map.set(workloopControlProjectKey(project), "not-json")
    const corrupt = await run(readWorkloopControlView(storage, project, {}))
    expect(corrupt.project.invalid).toBe(true)
    expect(corrupt.effective).toBe("paused")
    expect(corrupt.reason).toContain("invalid control state")

    expect(workloopControlMessage("enabled")).toContain("已启用")
    expect(workloopControlMessage("paused")).toContain("已暂停")
    expect(workloopControlMessage("stopped")).toContain("已停止")
  })

  test("service stop requeue returns explicit requeued/failed result and requeues running tasks", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-stop-requeue-"))
    dirs.push(root)
    const db = openHarnessDbAt(join(root, "data"))
    try {
      const store = createWorkloopStore(db.storage, "/p")
      await run(store.add({ code: "RUN", brief: "run" }))
      const claimed = await run(store.claimNext(1_000, 500))
      expect(claimed).toMatchObject({ status: "running" })
      await run(store.update(claimed!, { sessionID: "ses_worker" }))
      const result = await requeueRunningTasksForStop(db, "/p")
      expect(result).toEqual({ requeued: [{ code: "RUN", sessionID: "ses_worker" }], failed: [] })
      expect(await run(store.byCode("RUN"))).toMatchObject({ status: "pending" })
    } finally {
      db.close()
    }
  })

  test("service control writer persists project/global switch and snapshot exposes effective status", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-control-"))
    dirs.push(root)
    const db = openHarnessDbAt(join(root, "data"))
    try {
      expect(await setWorkloopControl(db, { scope: "project", directory: "/p", mode: "paused", actor: "web" })).toMatchObject({
        ok: true,
      })
      const view = await run(readWorkloopControlView(db.storage, "/p", {}))
      expect(view.effective).toBe("paused")
      expect(view.project).toMatchObject({ mode: "paused", updatedBy: "web" })
      expect(await setWorkloopControl(db, { scope: "project", mode: "stopped", actor: "web" })).toMatchObject({
        ok: false,
      })
    } finally {
      db.close()
    }
  })
})
