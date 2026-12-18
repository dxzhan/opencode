import { afterAll, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  workloopServiceStatePath,
  writeWorkloopServiceState,
  type WorkloopServiceState,
} from "@opencode/harness/service/state"
import { openWorkloopWeb } from "../../src/feature-plugins/system/workloop-open"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempStateDir() {
  const dir = await mkdtemp(join(tmpdir(), "wl-open-"))
  dirs.push(dir)
  return dir
}

function readyState(overrides: Partial<WorkloopServiceState> = {}): WorkloopServiceState {
  return {
    schemaVersion: 1,
    id: "wl-test",
    version: "test",
    hostname: "127.0.0.1",
    port: 49375,
    url: "http://127.0.0.1:49375",
    pid: 1234,
    startedAt: 1_000,
    updatedAt: 2_000,
    status: "ready",
    ...overrides,
  }
}

test("openWorkloopWeb reads state file, probes health and opens the announced URL", async () => {
  const dir = await tempStateDir()
  writeWorkloopServiceState(dir, readyState())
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

test("openWorkloopWeb uses the announced non-default URL from the shared state contract", async () => {
  const dir = await tempStateDir()
  const url = "http://127.0.0.1:51234"
  writeWorkloopServiceState(dir, readyState({ port: 51234, url }))
  const opened: string[] = []
  const result = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async (probed) => {
      expect(probed).toBe(url)
      return { ok: true, status: 200 }
    },
    opener: (value) => opened.push(value),
  })
  expect(result).toMatchObject({ ok: true, url })
  expect(opened).toEqual([url])
})

test("openWorkloopWeb reports explicit unavailable messages instead of pretending success", async () => {
  const dir = await tempStateDir()
  const missing = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, error: "connection refused" }),
  })
  expect(missing.ok).toBe(false)
  expect(missing.message).toContain("未运行")
  expect(missing.message).toContain("workloop-service.json")

  writeWorkloopServiceState(dir, readyState())
  const unhealthy = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, status: 503, error: "HTTP 503" }),
  })
  expect(unhealthy.ok).toBe(false)
  expect(unhealthy.message).toContain("不可用")
  expect(unhealthy.message).toContain("127.0.0.1:49375")
})

test("openWorkloopWeb localizes user-facing messages for zh-CN and en locales", async () => {
  const dir = await tempStateDir()
  const missingZh = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, error: "connection refused" }),
    locale: "zh-CN",
  })
  expect(missingZh.ok).toBe(false)
  expect(missingZh.message).toContain("未运行")
  const missingEn = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: false, error: "connection refused" }),
    locale: "en",
  })
  expect(missingEn.ok).toBe(false)
  expect(missingEn.message).toContain("not running")
  expect(missingEn.message).not.toContain("未运行")

  writeWorkloopServiceState(dir, readyState())
  const openedEn = await openWorkloopWeb({
    stateDirectory: dir,
    probe: async () => ({ ok: true, status: 200 }),
    opener: () => {},
    locale: "en",
  })
  expect(openedEn.ok).toBe(true)
  expect(openedEn.message).toContain("Opened workloop console")
})

test("openWorkloopWeb rejects stale or malformed state files without probing another URL", async () => {
  for (const content of [
    JSON.stringify({ schemaVersion: 99, url: "http://127.0.0.1:51234", status: "ready" }),
    JSON.stringify({ schemaVersion: 1, url: "http://127.0.0.1:51234", status: "ready" }),
    "{not-json",
  ]) {
    const dir = await tempStateDir()
    await writeFile(workloopServiceStatePath(dir), content)
    let probed = false
    const result = await openWorkloopWeb({
      stateDirectory: dir,
      probe: async () => {
        probed = true
        return { ok: true, status: 200 }
      },
    })
    expect(result.ok).toBe(false)
    expect(result.message).toContain("状态文件无效")
    expect(result.message).toContain(workloopServiceStatePath(dir))
    expect(probed).toBe(false)
  }
})
