import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openWorkloopWeb } from "../../src/feature-plugins/system/workloop-open"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

test("openWorkloopWeb reads state file, probes health and opens the announced URL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wl-open-"))
  dirs.push(dir)
  await writeFile(
    join(dir, "workloop-service.json"),
    JSON.stringify({ schemaVersion: 1, url: "http://127.0.0.1:49375", status: "ready" }),
  )
  const opened: string[] = []
  const result = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async (url) => {
      expect(url).toBe("http://127.0.0.1:49375")
      return { ok: true, status: 200 }
    },
    opener: (url) => opened.push(url),
  })
  expect(result).toMatchObject({ ok: true, url: "http://127.0.0.1:49375" })
  expect(result.message).toContain("workloop 管理台")
  expect(opened).toEqual(["http://127.0.0.1:49375"])
})

test("openWorkloopWeb reports explicit unavailable messages instead of pretending success", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wl-open-"))
  dirs.push(dir)
  const missing = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, error: "connection refused" }),
  })
  expect(missing.ok).toBe(false)
  expect(missing.message).toContain("未运行")
  expect(missing.message).toContain("workloop-service.json")

  await writeFile(
    join(dir, "workloop-service.json"),
    JSON.stringify({ schemaVersion: 1, url: "http://127.0.0.1:49375", status: "ready" }),
  )
  const unhealthy = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, status: 503, error: "HTTP 503" }),
  })
  expect(unhealthy.ok).toBe(false)
  expect(unhealthy.message).toContain("不可用")
  expect(unhealthy.message).toContain("127.0.0.1:49375")
})
