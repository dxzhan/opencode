import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import { collectObservation, renderObservationMarkdown } from "../src/observe.js"
import {
  heartbeatKey,
  initialHeartbeat,
  readHeartbeat,
  writeHeartbeat,
  type WorkloopHeartbeat,
} from "../src/workloop/autonomy.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "opencode-heartbeat-"))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function inheritedEnv(): Record<string, string> {
  const proc = (globalThis as unknown as { process: { ["env"]: Record<string, string | undefined> } }).process
  return Object.fromEntries(
    Object.entries(proc["env"]).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
}

function cleanEnv(): Record<string, string> {
  const env = inheritedEnv()
  delete env["AI_PROJECT"]
  return env
}

describe("native workloop heartbeat", () => {
  test("persists structured tick heartbeat in harness.db and degrades missing/invalid records to undefined", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      try {
        expect(await run(readHeartbeat(db.storage, "/project"))).toBeUndefined()
        const heartbeat: WorkloopHeartbeat = {
          ...initialHeartbeat(10_000),
          tick: 3,
          ready: 1,
          pending: 2,
          running: 1,
          done: 4,
          blocked: 1,
          cancelled: 2,
          skipped: 1,
          verdict: "created_self",
          owner: "owner-a",
          epoch: 2,
          phase: "tick",
          lastCheckAt: 9_500,
          lastCheckExit: 0,
          suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
          stateCorrupt: true,
        }
        await run(writeHeartbeat(db.storage, "/project", heartbeat))
        expect(await run(readHeartbeat(db.storage, "/project"))).toEqual(heartbeat)
        expect(heartbeatKey("/project")).toBe("harness/workloop/%2Fproject/autonomy/heartbeat")
        expect(await run(db.storage.get(heartbeatKey("/project")))).toMatchObject({
          schemaVersion: 1,
          at: 10_000,
          tick: 3,
          verdict: "created_self",
        })

        // 下一拍覆盖同一条记录并推进 tick/at，而不是堆积不可读的历史行。
        const next: WorkloopHeartbeat = { ...heartbeat, at: 25_000, tick: heartbeat.tick + 1, verdict: "busy" }
        await run(writeHeartbeat(db.storage, "/project", next))
        expect(await run(readHeartbeat(db.storage, "/project"))).toMatchObject({
          at: 25_000,
          tick: 4,
          verdict: "busy",
        })

        // 兼容旧格式（value 为 JSON 字符串）读取。
        await run(db.storage.set(heartbeatKey("/project"), JSON.stringify(heartbeat)))
        expect(await run(readHeartbeat(db.storage, "/project"))).toEqual(heartbeat)

        await run(db.storage.set(heartbeatKey("/project"), "not-json"))
        expect(await run(readHeartbeat(db.storage, "/project"))).toBeUndefined()
        await run(db.storage.set(heartbeatKey("/project"), JSON.stringify({ tick: 1 })))
        expect(await run(readHeartbeat(db.storage, "/project"))).toBeUndefined()
      } finally {
        db.close()
      }
    })
  })

  test("observation report exposes structured heartbeat age, phase, owner/epoch and counts", () => {
    const heartbeat: WorkloopHeartbeat = {
      ...initialHeartbeat(10_000),
      tick: 4,
      ready: 2,
      pending: 3,
      running: 1,
      done: 5,
      blocked: 1,
      cancelled: 2,
      skipped: 1,
      verdict: "busy",
      owner: "owner-a",
      epoch: 3,
      phase: "tick",
      lastCheckAt: 9_500,
      lastCheckExit: 0,
    }
    const report = collectObservation({
      directory: "/project",
      tasks: [],
      approvals: [],
      heartbeat,
      now: 13_000,
    })
    expect(report.heartbeat).toEqual({
      schemaVersion: 1,
      at: 10_000,
      ageMs: 3_000,
      tick: 4,
      ready: 2,
      pending: 3,
      running: 1,
      done: 5,
      blocked: 1,
      cancelled: 2,
      skipped: 1,
      verdict: "busy",
      owner: "owner-a",
      epoch: 3,
      phase: "tick",
      lastCheckAt: 9_500,
      lastCheckExit: 0,
    })
    const markdown = renderObservationMarkdown(report)
    expect(markdown).toContain(
      "心跳：at=1970-01-01T00:00:10.000Z age=3000ms tick=4 verdict=busy phase=tick owner=owner-a epoch=3",
    )
    expect(markdown).toContain(
      "心跳计数：ready=2 pending=3 running=1 done=5 blocked=1 cancelled=2 skipped=1",
    )
    const missing = collectObservation({ directory: "/project", tasks: [], approvals: [], now: 13_000 })
    expect(missing.heartbeat).toBeUndefined()
    expect(renderObservationMarkdown(missing)).toContain("心跳：不可得")

    // 损坏自主运行态的安全暂停标记必须透传到观测与报告，不能伪装成普通 suspended。
    const corrupt = collectObservation({
      directory: "/project",
      tasks: [],
      approvals: [],
      heartbeat: {
        ...heartbeat,
        verdict: "suspended",
        suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
        stateCorrupt: true,
      },
      now: 13_000,
    })
    expect(corrupt.heartbeat).toMatchObject({
      verdict: "suspended",
      stateCorrupt: true,
      suspendedReason: "持久化自主运行态无法通过 schema 校验，已按安全侧暂停",
    })
    expect(renderObservationMarkdown(corrupt)).toContain("stateCorrupt=true")
  })

  test("external heartbeat gate is read-only and exits 0 fresh, 1 stale/missing, 2 unavailable without guessing", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      const dbPath = db.path
      const project = "/project"
      const script = join(import.meta.dir, "..", "assets", "default", "gates", "check-native-workloop-heartbeat.sh")
      const invoke = (args: readonly string[], overrides: Record<string, string> = {}) =>
        Bun.spawnSync(["bash", script, ...args], {
          env: { ...cleanEnv(), HARNESS_DB: dbPath, LOOP_HEARTBEAT_MAX_AGE_S: "60", ...overrides },
        })
      try {
        const missing = invoke([project])
        expect(missing.exitCode).toBe(1)
        expect(missing.stderr.toString()).toContain("E_HEARTBEAT_MISSING")
        expect(missing.stdout.toString()).not.toContain(": OK")

        await run(
          writeHeartbeat(db.storage, project, {
            ...initialHeartbeat(Date.now() - 120_000),
            tick: 1,
            verdict: "tick",
          }),
        )
        const stale = invoke([project])
        expect(stale.exitCode).toBe(1)
        expect(stale.stderr.toString()).toContain("E_HEARTBEAT_STALE")
        expect(stale.stdout.toString()).not.toContain(": OK")

        await run(
          writeHeartbeat(db.storage, project, {
            ...initialHeartbeat(Date.now()),
            tick: 2,
            verdict: "busy",
            owner: "owner-a",
            epoch: 2,
            phase: "tick",
          }),
        )
        const fresh = invoke([project])
        expect(fresh.exitCode).toBe(0)
        const stdout = fresh.stdout.toString()
        expect(stdout).toContain("workloop heartbeat ok")
        expect(stdout.trim().split("\n").at(-1)).toBe("check-native-workloop-heartbeat: OK")

        // 无参数契约：AI_PROJECT 指向项目即可；不依赖位置参数。
        const envProject = invoke([], { AI_PROJECT: project })
        expect(envProject.exitCode).toBe(0)

        // 从项目子目录运行：cwd 上溯到项目根后匹配 heartbeat key。
        const cwdProject = join(root, "cwd-project")
        const nested = join(cwdProject, "src", "nested")
        await mkdir(join(cwdProject, ".ai"), { recursive: true })
        await writeFile(join(cwdProject, ".ai", "STACKS.md"), "## 已声明的栈\n", "utf8")
        await mkdir(nested, { recursive: true })
        await run(writeHeartbeat(db.storage, cwdProject, { ...initialHeartbeat(Date.now()), tick: 7, verdict: "tick" }))
        const byCwd = Bun.spawnSync(["bash", script], {
          cwd: nested,
          env: { ...cleanEnv(), HARNESS_DB: dbPath, LOOP_HEARTBEAT_MAX_AGE_S: "60" },
        })
        expect(byCwd.exitCode).toBe(0)
        expect(byCwd.stdout.toString()).toContain("tick=7")

        // 只读：门禁运行前后 harness.db 内容、mtime 与所在目录文件集合都不变化。
        const beforeBytes = await readFile(dbPath)
        const beforeStat = await stat(dbPath)
        const beforeFiles = (await readdir(root)).sort()
        const readOnly = invoke([project])
        expect(readOnly.exitCode).toBe(0)
        expect(await readFile(dbPath)).toEqual(beforeBytes)
        expect((await stat(dbPath)).mtimeMs).toBe(beforeStat.mtimeMs)
        expect((await readdir(root)).sort()).toEqual(beforeFiles)

        await run(db.storage.set(heartbeatKey(project), "not-json"))
        const invalid = invoke([project])
        expect(invalid.exitCode).toBe(2)
        expect(invalid.stderr.toString()).toContain("E_HEARTBEAT_INVALID")

        await run(db.storage.set(heartbeatKey(project), JSON.stringify(JSON.stringify({ tick: 1 }))))
        const noTimestamp = invoke([project])
        expect(noTimestamp.exitCode).toBe(2)
        expect(noTimestamp.stderr.toString()).toContain("E_HEARTBEAT_INVALID")

        const unavailable = invoke([project], { HARNESS_DB: join(root, "missing.db") })
        expect(unavailable.exitCode).toBe(2)
        expect(unavailable.stderr.toString()).toContain("E_DB_MISSING")
        const badConfig = invoke([project], { LOOP_HEARTBEAT_MAX_AGE_S: "0" })
        expect(badConfig.exitCode).toBe(2)
        expect(badConfig.stderr.toString()).toContain("E_CONFIG")
      } finally {
        db.close()
      }
    })
  })
})
