import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema, Semaphore } from "effect"
import { memoryLayout } from "../src/memory.js"
import {
  autonomyConfigPath,
  autonomyStateKey,
  initialAutonomyState,
  loadAutonomyConfig,
  nextSelfDraft,
  parseAutonomyConfig,
  pauseAutonomyState,
  planCheckDrafts,
  readAutonomyState,
  replenishAutonomy,
  resumeAutonomyState,
  runShellCheck,
  parseCheckFailures,
  writeAutonomyState,
  type AutonomyConfig,
  type CheckRunner,
} from "../src/workloop/autonomy.js"
import { createWorkloopStore } from "../src/workloop/store.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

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

const baseConfig = (overrides: Partial<AutonomyConfig> = {}): AutonomyConfig => ({
  schemaVersion: 1,
  status: "active",
  taskCodePrefix: "WL",
  selfImprove: true,
  focusCycle: ["correctness", "performance"],
  focusCooldownMs: 0,
  dailyTaskLimit: 10,
  checkCommand: "true",
  checkTimeoutMs: 10_000,
  checkIntervalMs: 60_000,
  noCandidateLimit: 2,
  roundDeadlineMs: 45 * 60_000,
  maxParallelTasks: 1,
  humanStop: ["destructive", "push", "contract", "money", "compliance"],
  ...overrides,
})

function configSource(overrides: Record<string, string> = {}): string {
  const entries: Record<string, string> = {
    schema_version: "1",
    status: '"active"',
    task_code_prefix: '"WL"',
    self_improve: "true",
    focus_cycle: '["correctness", "performance"]',
    focus_cooldown_ms: "0",
    daily_task_limit: "10",
    check_command: '"true"',
    check_timeout_ms: "10000",
    check_interval_ms: "60000",
    no_candidate_limit: "2",
    round_deadline_ms: "2700000",
    human_stop: '["destructive", "push", "contract", "money", "compliance"]',
    ...overrides,
  }
  return Object.entries(entries)
    .filter(([, value]) => value !== "__omit__")
    .map(([key, value]) => `${key} = ${value}`)
    .join("\n")
}

async function withProject(fn: (paths: { project: string; data: string }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "opencode-autonomy-"))
  const project = join(root, "project")
  await mkdir(project, { recursive: true })
  try {
    await fn({ project, data: join(root, "data") })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function writeAnchor(data: string, project: string, source: string) {
  const path = join(memoryLayout(data, project).projectHarness, "loop-project.toml")
  await mkdir(join(path, ".."), { recursive: true })
  await writeFile(path, source, "utf8")
  return path
}

describe("native autonomy anchor parsing", () => {
  test("parses strict anchor and rejects unknown, duplicate, missing and inmutable removals", () => {
    const config = parseAutonomyConfig(
      `${configSource()}\nworker_agent = "build"\nworker_model = "anthropic/claude"\n`,
    )
    expect(config).toMatchObject({
      schemaVersion: 1,
      status: "active",
      selfImprove: true,
      focusCycle: ["correctness", "performance"],
      workerAgent: "build",
      workerModel: "anthropic/claude",
    })
    expect(() => parseAutonomyConfig(`${configSource()}\nunknown = 1`)).toThrow(/未知键 unknown/)
    expect(() => parseAutonomyConfig(`${configSource()}\nschema_version = 1`)).toThrow(/重复键/)
    expect(() => parseAutonomyConfig(configSource({ status: "__omit__" }))).toThrow(/缺必填项：status/)
    expect(() => parseAutonomyConfig(`${configSource()}\n[stage]\n`)).toThrow(/不支持分段配置/)
    expect(() => parseAutonomyConfig(configSource({ schema_version: "2" }))).toThrow(/schema_version=2/)
    expect(() => parseAutonomyConfig(configSource({ human_stop: '["push"]' }))).toThrow(/human_stop 不得删除默认项/)
    expect(() => parseAutonomyConfig(configSource({ focus_cycle: "[]" }))).toThrow(/focus_cycle 不能为空/)
    expect(() => parseAutonomyConfig(configSource({ round_deadline_ms: "0" }))).toThrow(/round_deadline_ms/)
    expect(parseAutonomyConfig(configSource()).roundDeadlineMs).toBe(2_700_000)
    expect(parseAutonomyConfig(configSource()).maxParallelTasks).toBe(1)
    expect(parseAutonomyConfig(`${configSource()}\nmax_parallel_tasks = 3`).maxParallelTasks).toBe(3)
    expect(() => parseAutonomyConfig(`${configSource()}\nmax_parallel_tasks = 0`)).toThrow(/max_parallel_tasks/)
    expect(() => parseAutonomyConfig(`${configSource()}\nmax_parallel_tasks = 17`)).toThrow(/max_parallel_tasks/)
    expect(() => parseAutonomyConfig(configSource({ status: '"running"' }))).toThrow(/status 只能是/)
  })

  test("preserves shared TOML scalar edge cases and E_AUTONOMY_CONFIG errors", () => {
    const escaped = parseAutonomyConfig(configSource({ check_command: '"a\\nb\\"c\\\\d"' }))
    expect(escaped.checkCommand).toBe('a\nb"c\\d')

    // 自主锚点允许空数组项/尾逗号，接受内联表的开关保持关闭。
    expect(parseAutonomyConfig(configSource({ focus_cycle: '["correctness", "performance",]' })).focusCycle).toEqual([
      "correctness",
      "performance",
    ])
    expect(parseAutonomyConfig(configSource({ focus_cycle: '["correctness",,]' })).focusCycle).toEqual([
      "correctness",
    ])
    expect(
      parseAutonomyConfig(configSource({ self_improve: "false", focus_cycle: "[]" })).focusCycle,
    ).toEqual([])

    expect(() => parseAutonomyConfig(configSource({ check_command: "unquoted" }))).toThrow(
      /E_AUTONOMY_CONFIG: L\d+: 字符串必须用双引号/,
    )
    expect(() => parseAutonomyConfig(configSource({ check_command: '{ action = "retry" }' }))).toThrow(
      /E_AUTONOMY_CONFIG: L\d+: 字符串必须用双引号/,
    )
    expect(() => parseAutonomyConfig(configSource({ focus_cycle: '["correctness"' }))).toThrow(
      /E_AUTONOMY_CONFIG: L\d+: 需要字符串数组/,
    )
    expect(() => parseAutonomyConfig(configSource({ focus_cycle: '["correctness]' }))).toThrow(
      /E_AUTONOMY_CONFIG: L\d+: 字符串未闭合/,
    )
  })

  test("prefers the global project memory anchor and falls back to legacy project .ai read-only", async () => {
    await withProject(async ({ project, data }) => {
      const legacyPath = join(project, ".ai", "loop-project.toml")
      await mkdir(join(project, ".ai"), { recursive: true })
      await writeFile(legacyPath, configSource({ status: '"paused"' }), "utf8")
      expect(autonomyConfigPath(project, data)).toBe(legacyPath)
      expect(loadAutonomyConfig(project, data)?.status).toBe("paused")

      const globalPath = await writeAnchor(data, project, configSource({ status: '"active"' }))
      expect(autonomyConfigPath(project, data)).toBe(globalPath)
      expect(loadAutonomyConfig(project, data)?.status).toBe("active")
    })
  })
})

describe("native autonomy candidate planning", () => {
  test("parses check failures and deduplicates repair / regression tasks", () => {
    expect(
      parseCheckFailures("ok\n✗ packages/harness:test\n❌ lint:fail\n"),
    ).toEqual([
      { name: "packages/harness:test", detail: "✗ packages/harness:test" },
      { name: "lint:fail", detail: "❌ lint:fail" },
    ])
    expect(parseCheckFailures("some command\nfailed hard\n")[0]).toMatchObject({
      name: "check",
      detail: "some command | failed hard",
    })

    const config = baseConfig()
    const failing = { exitCode: 1, output: "✗ typecheck: fail", timedOut: false }
    const first = planCheckDrafts(config, [], failing, { directory: "/project", now: 1_000 })
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({
      code: "WL-GATE-TYPECHECK-1",
      origin: "workloop:check:typecheck",
      priority: 95,
      dependsOn: [],
    })
    expect(first[0]!.brief).toContain("human_stop: destructive/push/contract/money/compliance")
    expect(first[0]!.candidate).toEqual({
      evidence: "check:typecheck:exit=1",
      acceptance: "修复 typecheck 后 check_command 返回 0，且流水线 dev/test/doc 证据全部 pass",
      impact: "恢复门禁 typecheck 为绿，阻断缺陷继续流入后续任务",
      fingerprint: "check:typecheck",
    })

    const pending = [
      {
        id: "t1",
        code: "WL-GATE-TYPECHECK",
        title: "pending",
        brief: "x",
        origin: "workloop:check:typecheck",
        directory: "/project",
        status: "pending" as const,
        priority: 95,
        dependsOn: [],
        attempts: 0,
        maxAttempts: 2,
        createdAt: 1,
        updatedAt: 1,
      },
    ]
    expect(planCheckDrafts(config, pending, failing, { directory: "/project", now: 2_000 })).toEqual([])

    const done = pending.map((task) => ({ ...task, status: "done" as const }))
    const regression = planCheckDrafts(config, done, failing, { directory: "/project", now: 3_000 })
    expect(regression[0]).toMatchObject({
      code: "WL-GATE-TYPECHECK-2",
      title: "门禁回归修复：typecheck",
    })

    const timeout = planCheckDrafts(
      config,
      done,
      { exitCode: 124, output: "", timedOut: true },
      { directory: "/project", now: 4_000 },
    )
    expect(timeout[0]).toMatchObject({ code: "WL-GATE-CHECK-TIMEOUT-2", origin: "workloop:check:check-timeout" })
    expect(planCheckDrafts(config, [], { exitCode: 0, output: "ok", timedOut: false }, { directory: "/p", now: 1 })).toEqual([])
  })

  test("schedules self-improvement focus by least count/oldest while honoring cooldown and daily limit", () => {
    const config = baseConfig({ focusCooldownMs: 1_000, dailyTaskLimit: 3 })
    const first = nextSelfDraft(config, [], { directory: "/project", now: 1_000 })
    expect(first.kind).toBe("task")
    if (first.kind !== "task") throw new Error("expected task")
    expect(first.draft).toMatchObject({
      code: "WL-SELF-CORRECTNESS-1",
      origin: "workloop:self:correctness",
      candidate: { evidence: "self:correctness:iteration=1", fingerprint: "self:correctness:1" },
    })

    const task = (code: string, focus: string, createdAt: number) => ({
      id: code,
      code,
      title: code,
      brief: "x",
      origin: `workloop:self:${focus}`,
      directory: "/project",
      status: "done" as const,
      priority: 50,
      dependsOn: [],
      attempts: 1,
      maxAttempts: 2,
      createdAt,
      updatedAt: createdAt,
    })
    const cooled = nextSelfDraft(config, [task("WL-SELF-CORRECTNESS", "correctness", 1_000)], {
      directory: "/project",
      now: 1_500,
    })
    expect(cooled.kind).toBe("task")
    if (cooled.kind !== "task") throw new Error("expected task")
    expect(cooled.focus).toBe("performance")

    const stillCooling = nextSelfDraft(
      config,
      [task("A", "correctness", 1_000), task("B", "performance", 1_100)],
      { directory: "/project", now: 1_500 },
    )
    expect(stillCooling).toEqual({ kind: "cooldown", nextAt: 2_000 })

    const limited = nextSelfDraft(
      baseConfig({ focusCooldownMs: 1_000, dailyTaskLimit: 2 }),
      [task("A", "correctness", 50_000), task("B", "performance", 50_100)],
      { directory: "/project", now: 50_200 },
    )
    expect(limited).toMatchObject({ kind: "rate_limited", count: 2, nextAt: 50_000 + 24 * 60 * 60 * 1000 })
    const atLimit = nextSelfDraft(
      config,
      [task("A", "correctness", 50_000), task("B", "performance", 50_001), task("C", "correctness", 50_002)],
      { directory: "/project", now: 50_003 },
    )
    expect(atLimit).toMatchObject({ kind: "rate_limited", count: 3, nextAt: 50_000 + 24 * 60 * 60 * 1000 })
    expect(nextSelfDraft(baseConfig({ selfImprove: false }), [], { directory: "/p", now: 1 }).kind).toBe("disabled")
    expect(
      nextSelfDraft(baseConfig(), [], { directory: "/p", now: 1, safeMode: true }),
    ).toEqual({ kind: "safe_mode" })
  })
})

describe("native autonomy replenish loop", () => {
  async function setup(anchor: string) {
    const { storage } = memoryStorage()
    const store = createWorkloopStore(storage, "/project")
    const project = await mkdtemp(join(tmpdir(), "opencode-autonomy-run-"))
    const data = join(project, "data")
    const work = join(project, "work")
    await mkdir(work, { recursive: true })
    const path = await writeAnchor(data, work, anchor)
    const lock = Semaphore.makeUnsafe(1)
    return {
      storage,
      store,
      project,
      work,
      data,
      path,
      lock,
      cleanup: () => rm(project, { recursive: true, force: true }),
      replenish: (options: { now?: number; runCheck?: CheckRunner; fence?: () => boolean } = {}) =>
        run(
          replenishAutonomy({
            storage,
            store,
            directory: work,
            dataDirectory: data,
            lock,
            ...(options.now === undefined ? {} : { clock: () => options.now! }),
            ...(options.runCheck === undefined ? {} : { runCheck: options.runCheck }),
            ...(options.fence === undefined ? {} : { fence: options.fence }),
          }),
        ),
    }
  }

  test("被接管的旧实例 fence=false 时拒绝补货：不跑 check、不建任务、不覆盖自主状态", async () => {
    const env = await setup(
      configSource({
        check_command: '"true"',
        check_interval_ms: "60000",
        focus_cycle: '["correctness"]',
        self_improve: "true",
      }),
    )
    try {
      let checks = 0
      const runner: CheckRunner = async () => {
        checks += 1
        return { exitCode: 0, output: "ok", timedOut: false }
      }
      const sentinel = { ...initialAutonomyState(), noCandidateTicks: 1 }
      await run(writeAutonomyState(env.storage, env.work, sentinel))

      const alreadyFenced = await env.replenish({ now: 1_000, runCheck: runner, fence: () => false })
      expect(alreadyFenced).toEqual({
        status: "fenced",
        created: [],
        state: initialAutonomyState(),
        notices: [],
      })
      expect(checks).toBe(0)
      expect(await run(env.store.list())).toEqual([])
      expect(await run(readAutonomyState(env.storage, env.work))).toEqual(sentinel)

      // 模拟 check 期间租约被新实例接管：第一段仍持有，check 后第二段 fence 失败，绝不写状态/建任务。
      let calls = 0
      const lostDuringCheck = await env.replenish({
        now: 2_000,
        runCheck: runner,
        fence: () => {
          calls += 1
          return calls === 1
        },
      })
      expect(lostDuringCheck.status).toBe("fenced")
      expect(checks).toBe(1)
      expect(await run(env.store.list())).toEqual([])
      expect(await run(readAutonomyState(env.storage, env.work))).toEqual(sentinel)
    } finally {
      await env.cleanup()
    }
  })

  test("第二段锁入口通过后租约被接管时仍拒绝写入（fence 在 commit 写入前再次校验）", async () => {
    const env = await setup(
      configSource({
        check_command: '"true"',
        check_interval_ms: "60000",
        focus_cycle: '["correctness"]',
        self_improve: "true",
      }),
    )
    try {
      let checks = 0
      const runner: CheckRunner = async () => {
        checks += 1
        return { exitCode: 0, output: "ok", timedOut: false }
      }
      const sentinel = { ...initialAutonomyState(), noCandidateTicks: 1 }
      await run(writeAutonomyState(env.storage, env.work, sentinel))
      let calls = 0
      const lostBeforeCommit = await env.replenish({
        now: 1_000,
        runCheck: runner,
        fence: () => {
          calls += 1
          return calls <= 2
        },
      })
      expect(lostBeforeCommit).toEqual({
        status: "fenced",
        created: [],
        state: initialAutonomyState(),
        notices: [],
      })
      expect(checks).toBe(1)
      expect(await run(env.store.list())).toEqual([])
      expect(await run(readAutonomyState(env.storage, env.work))).toEqual(sentinel)
    } finally {
      await env.cleanup()
    }
  })

  test("repairs failing gates first and deduplicates same failure", async () => {
    const env = await setup(configSource({ check_command: '"false"', self_improve: "true" }))
    try {
      let runs = 0
      const failing: CheckRunner = async () => {
        runs += 1
        return { exitCode: 1, output: "✗ security-scan: bad input", timedOut: false }
      }
      const first = await env.replenish({ now: 1_000, runCheck: failing })
      expect(first.status).toBe("created_check")
      expect(first.created.map((task) => task.code)).toEqual(["WL-GATE-SECURITY-SCAN-1"])
      expect(first.notices[0]?.taskCode).toBe("WL-GATE-SECURITY-SCAN-1")
      expect(first.state).toMatchObject({ lastCheckAt: 1_000, lastCheckExit: 1, lastCheckFailures: ["security-scan"] })

      const busy = await env.replenish({ now: 2_000, runCheck: failing })
      expect(busy.status).toBe("busy")
      expect(runs).toBe(1)
      expect(await run(env.store.list())).toHaveLength(1)
    } finally {
      await env.cleanup()
    }
  })

  test("manual pause gates replenishment and resume clears suspension/safe counters", async () => {
    const env = await setup(
      configSource({ check_command: '"true"', check_interval_ms: "60000", focus_cycle: '["correctness", "performance"]' }),
    )
    try {
      const passing: CheckRunner = async () => ({ exitCode: 0, output: "ok", timedOut: false })
      const first = await env.replenish({ now: 1_000, runCheck: passing })
      expect(first.status).toBe("created_self")
      const task = await run(env.store.byCode(first.created[0]!.code))
      await run(env.store.update(task, { status: "done", finishedAt: 1_500 }))

      // 人工暂停 + 同时存在的自动挂起：暂停优先级更高，不跑 check、不建任务。
      const pausedState = pauseAutonomyState(
        { ...first.state, suspendedAt: 1_800, suspendedReason: "simulated suspension", noCandidateTicks: 1 },
        2_000,
      )
      await run(writeAutonomyState(env.storage, env.work, pausedState))
      let checks = 0
      const shouldNotRun: CheckRunner = async () => {
        checks += 1
        return { exitCode: 1, output: "✗ unexpected: should not run", timedOut: false }
      }
      const paused = await env.replenish({ now: 2_100, runCheck: shouldNotRun })
      expect(paused.status).toBe("paused")
      expect(paused.created).toEqual([])
      expect(checks).toBe(0)

      // resume 清除 manualPaused 与自动挂起/计数，下一次可立即重新补货。
      const stored = await run(readAutonomyState(env.storage, env.work))
      expect(stored.manualPaused).toBe(true)
      await run(writeAutonomyState(env.storage, env.work, resumeAutonomyState(stored)))
      const resumedState = await run(readAutonomyState(env.storage, env.work))
      expect(resumedState.manualPaused).toBeUndefined()
      expect(resumedState.suspendedAt).toBeUndefined()
      expect(resumedState.safeMode).toBeUndefined()
      expect(resumedState.noCandidateTicks).toBe(0)
      const resumed = await env.replenish({ now: 2_200, runCheck: passing })
      expect(resumed.status).toBe("created_self")
    } finally {
      await env.cleanup()
    }
  })

  test("rotates self-improvement focuses when check passes and pool drains", async () => {
    const env = await setup(
      configSource({ check_command: '"true"', check_interval_ms: "60000", focus_cycle: '["correctness", "performance"]' }),
    )
    try {
      let runs = 0
      const passing: CheckRunner = async () => {
        runs += 1
        return { exitCode: 0, output: "ok", timedOut: false }
      }
      const first = await env.replenish({ now: 1_000, runCheck: passing })
      expect(first.status).toBe("created_self")
      expect(first.created[0]).toMatchObject({ code: "WL-SELF-CORRECTNESS-1", origin: "workloop:self:correctness" })
      expect(first.state).toMatchObject({ lastCheckAt: 1_000, lastCheckExit: 0, lastAutoCode: "WL-SELF-CORRECTNESS-1" })
      expect(runs).toBe(1)

      const task = await run(env.store.byCode("WL-SELF-CORRECTNESS-1"))
      await run(env.store.update(task, { status: "done", finishedAt: 1_500 }))
      const second = await env.replenish({ now: 2_000, runCheck: passing })
      expect(second.status).toBe("created_self")
      expect(second.created[0]).toMatchObject({ code: "WL-SELF-PERFORMANCE-2", origin: "workloop:self:performance" })
      expect(runs).toBe(1)

      const secondTask = await run(env.store.byCode("WL-SELF-PERFORMANCE-2"))
      await run(env.store.update(secondTask, { status: "done", finishedAt: 2_500 }))
      const third = await env.replenish({ now: 61_000, runCheck: passing })
      expect(third.status).toBe("created_self")
      expect(third.created[0].code).toBe("WL-SELF-CORRECTNESS-3")
      expect(runs).toBe(2)
    } finally {
      await env.cleanup()
    }
  })

  test("suspends after consecutive empty ticks, notifies, and clears on config change", async () => {
    const env = await setup(configSource({ self_improve: "false", no_candidate_limit: "2", check_command: '"none"' }))
    try {
      const first = await env.replenish({ now: 1_000 })
      expect(first.status).toBe("safe_mode")
      expect(first.state.noCandidateTicks).toBe(1)
      expect(first.state.safeMode).toBe(true)
      expect(first.notices[0]).toMatchObject({ kind: "workloop.autonomy_safe_mode", level: "warning" })
      const second = await env.replenish({ now: 2_000 })
      expect(second.status).toBe("suspended")
      expect(second.state.safeMode).toBe(true)
      expect(second.notices[0]).toMatchObject({ kind: "workloop.autonomy_suspended", level: "error" })
      const third = await env.replenish({ now: 3_000 })
      expect(third.status).toBe("suspended")
      expect(third.notices).toEqual([])

      await writeAnchor(env.data, env.work, configSource({ self_improve: "false", no_candidate_limit: "3", check_command: '"none"' }))
      const refreshed = await env.replenish({ now: 4_000 })
      expect(refreshed.status).toBe("no_candidates")
      expect(refreshed.state.noCandidateTicks).toBe(1)
      expect(refreshed.state.safeMode).toBeUndefined()
      expect(refreshed.state.suspendedAt).toBeUndefined()
      const safe = await env.replenish({ now: 5_000 })
      expect(safe.status).toBe("safe_mode")
      expect(safe.notices[0]).toMatchObject({ kind: "workloop.autonomy_safe_mode" })
      const paused = await env.replenish({ now: 6_000 })
      expect(paused.status).toBe("suspended")
      expect(paused.notices[0]).toMatchObject({ kind: "workloop.autonomy_suspended" })
    } finally {
      await env.cleanup()
    }
  })

  test("paused/draft anchors never run checks and real shell checks enforce timeout", async () => {
    const env = await setup(configSource({ status: '"draft"' }))
    try {
      let calls = 0
      const runner: CheckRunner = async () => {
        calls += 1
        return { exitCode: 0, output: "", timedOut: false }
      }
      expect((await env.replenish({ now: 1_000, runCheck: runner })).status).toBe("draft")
      expect(calls).toBe(0)
      expect((await env.replenish({ now: 2_000, runCheck: runner })).status).toBe("draft")
      expect(calls).toBe(0)
    } finally {
      await env.cleanup()
    }

    const started = Date.now()
    const timeout = await runShellCheck("sleep 5", 50, process.cwd())
    expect(timeout.timedOut).toBe(true)
    expect(timeout.exitCode).toBe(124)
    expect(Date.now() - started).toBeLessThan(4_000)

    const ok = await runShellCheck('printf "hello"', 2_000, process.cwd())
    expect(ok).toMatchObject({ exitCode: 0, output: "hello", timedOut: false })
  })

  test("rejects invalid anchor config instead of silently using defaults", async () => {
    const env = await setup(configSource({ check_timeout_ms: "0" }))
    try {
      await expect(env.replenish({ now: 1_000 })).rejects.toThrow(/check_timeout_ms 必须是 >= 1/)
    } finally {
      await env.cleanup()
    }
  })

  test("persists check timing during cooldown and skips self-drafting while a gate failure is blocked", async () => {
    const cooldownEnv = await setup(
      configSource({
        check_command: '"true"',
        check_interval_ms: "60000",
        focus_cycle: '["correctness"]',
        focus_cooldown_ms: "100000",
      }),
    )
    try {
      const existing = await run(
        cooldownEnv.store.add({
          code: "WL-SELF-CORRECTNESS",
          title: "old",
          brief: "old",
          origin: "workloop:self:correctness",
          candidate: { evidence: "self:test", acceptance: "test", impact: "test", fingerprint: "self:old" },
        }),
      )
      await run(cooldownEnv.store.update(existing, { status: "done", finishedAt: Date.now() + 1_000 }))
      let runs = 0
      const passing: CheckRunner = async () => {
        runs += 1
        return { exitCode: 0, output: "ok", timedOut: false }
      }
      const now = Date.now() + 50_000
      const first = await cooldownEnv.replenish({ now, runCheck: passing })
      expect(first.status).toBe("cooldown")
      expect(runs).toBe(1)
      expect((await run(readAutonomyState(cooldownEnv.storage, cooldownEnv.work))).lastCheckAt).toBe(now)
      const second = await cooldownEnv.replenish({ now: now + 1, runCheck: passing })
      expect(second.status).toBe("cooldown")
      expect(runs).toBe(1)
    } finally {
      await cooldownEnv.cleanup()
    }

    const gateEnv = await setup(
      configSource({
        check_command: '"false"',
        self_improve: "true",
        focus_cycle: '["correctness"]',
        no_candidate_limit: "3",
      }),
    )
    try {
      const existing = await run(
        gateEnv.store.add({
          code: "WL-GATE-TYPECHECK",
          title: "gate",
          brief: "gate",
          origin: "workloop:check:typecheck",
          candidate: { evidence: "check:typecheck", acceptance: "green", impact: "gate", fingerprint: "check:typecheck" },
        }),
      )
      await run(gateEnv.store.update(existing, { status: "blocked", blockedReason: "old failure" }))
      const result = await gateEnv.replenish({
        now: 1_000,
        runCheck: async () => ({ exitCode: 1, output: "✗ typecheck: fail", timedOut: false }),
      })
      expect(result.status).toBe("no_candidates")
      expect(result.created).toEqual([])
      const tasks = await run(gateEnv.store.list())
      expect(tasks.map((task) => task.code)).toEqual(["WL-GATE-TYPECHECK"])
      expect(await run(readAutonomyState(gateEnv.storage, gateEnv.work))).toMatchObject({
        lastCheckAt: 1_000,
        lastCheckExit: 1,
        lastCheckFailures: ["typecheck"],
        noCandidateTicks: 1,
      })
    } finally {
      await gateEnv.cleanup()
    }
  })

  test("corrupt persisted state stays safe-paused with one warning, is repaired, survives config change until explicit resume", async () => {
    const env = await setup(configSource({ check_command: '"true"', check_interval_ms: "60000" }))
    try {
      // 非 JSON 字符串与 schema 非法都按损坏态读取，不静默伪装成 initial（否则会丢掉暂停/挂起并继续跑）。
      await run(env.storage.set(autonomyStateKey(env.work), "{not-json"))
      const corrupt = await run(readAutonomyState(env.storage, env.work))
      expect(corrupt).toMatchObject({
        stateCorrupt: true,
        suspendedReason: expect.stringContaining("安全侧暂停"),
      })
      expect(corrupt.manualPaused).toBeUndefined()
      expect(corrupt.suspendedAt).toBeUndefined()

      let checks = 0
      const passing: CheckRunner = async () => {
        checks += 1
        return { exitCode: 0, output: "ok", timedOut: false }
      }
      const first = await env.replenish({ now: 1_000, runCheck: passing })
      expect(first.status).toBe("suspended")
      expect(first.created).toEqual([])
      expect(checks).toBe(0)
      expect(first.state).toMatchObject({ stateCorrupt: true, stateCorruptNotified: true })
      expect(first.notices).toEqual([
        expect.objectContaining({ kind: "workloop.autonomy_state_corrupt", level: "warning" }),
      ])
      expect(await run(env.store.list())).toEqual([])
      // 首拍已把安全态写回为合法 JSON，后续保持 suspended 且不重复告警/不跑 check。
      const repaired = await run(env.storage.get(autonomyStateKey(env.work)))
      expect(typeof repaired).toBe("string")
      const second = await env.replenish({ now: 2_000, runCheck: passing })
      expect(second.status).toBe("suspended")
      expect(second.notices).toEqual([])
      expect(checks).toBe(0)

      // 配置指纹变化也不能自动解除损坏态安全暂停（clearSuspension 不得清掉 stateCorrupt 暂停）。
      await writeAnchor(
        env.data,
        env.work,
        configSource({ check_command: '"true"', check_interval_ms: "30000" }),
      )
      const afterConfigChange = await env.replenish({ now: 3_000, runCheck: passing })
      expect(afterConfigChange.status).toBe("suspended")
      expect(afterConfigChange.notices).toEqual([])
      expect(checks).toBe(0)

      // 只有用户显式 resume 才清除损坏标记并恢复正常补货。
      const current = await run(readAutonomyState(env.storage, env.work))
      await run(writeAutonomyState(env.storage, env.work, resumeAutonomyState(current)))
      const resumed = await env.replenish({ now: 4_000, runCheck: passing })
      expect(resumed.status).toBe("created_self")
      expect(checks).toBe(1)
    } finally {
      await env.cleanup()
    }
  })

  test("new user task wakes auto-suspension and auto replenish resumes after user task finishes", async () => {
    const env = await setup(
      configSource({ check_command: '"true"', check_interval_ms: "60000", focus_cycle: '["correctness"]' }),
    )
    try {
      const passing: CheckRunner = async () => ({ exitCode: 0, output: "ok", timedOut: false })
      await run(
        writeAutonomyState(env.storage, env.work, {
          ...initialAutonomyState(),
          noCandidateTicks: 2,
          safeMode: true,
          suspendedAt: 1,
          suspendedReason: "no candidates",
        }),
      )
      const userTask = await run(env.store.add({ code: "WL-USER-1", brief: "user requirement", origin: "tui" }))
      // 用户任务存在时优先做用户任务，不补货。
      const busy = await env.replenish({ now: Date.now() + 1_000, runCheck: passing })
      expect(busy.status).toBe("busy")
      await run(env.store.update(userTask, { status: "done", finishedAt: Date.now() + 1_500 }))
      // 用户任务完成后自动进入自动补货（新用户任务已清除自动挂起/SAFE/计数）。
      const resumed = await env.replenish({ now: Date.now() + 2_000, runCheck: passing })
      expect(resumed.status).toBe("created_self")
      expect(resumed.created[0]?.origin).toBe("workloop:self:correctness")
      expect(resumed.state.suspendedAt).toBeUndefined()
      expect(resumed.state.safeMode).toBeUndefined()
    } finally {
      await env.cleanup()
    }
  })

  test("daily auto-task limit is a temporary waiting gate, not permanent suspension", async () => {
    const env = await setup(
      configSource({ check_command: '"none"', self_improve: "true", focus_cycle: '["correctness"]', daily_task_limit: "1" }),
    )
    try {
      const auto = await run(
        env.store.add({
          code: "WL-SELF-CORRECTNESS-1",
          brief: "old auto",
          origin: "workloop:self:correctness",
          candidate: { evidence: "self:old", acceptance: "a", impact: "i", fingerprint: "self:old" },
        }),
      )
      await run(env.store.update(auto, { status: "done", finishedAt: Date.now() }))
      const limited = await env.replenish({ now: Date.now() + 1_000 })
      expect(limited.status).toBe("rate_limited")
      expect(limited.state.suspendedAt).toBeUndefined()
      expect(limited.state.safeMode).toBeUndefined()
      expect(limited.state.noCandidateTicks).toBe(0)
    } finally {
      await env.cleanup()
    }
  })

  test("tool reset state clears persisted suspension", async () => {
    const env = await setup(configSource())
    try {
      const suspended = { ...initialAutonomyState(), noCandidateTicks: 2, suspendedAt: 100, suspendedReason: "x" }
      await run(writeAutonomyState(env.storage, env.work, suspended))
      expect(await run(readAutonomyState(env.storage, env.work))).toMatchObject({ suspendedReason: "x" })
      await run(writeAutonomyState(env.storage, env.work, initialAutonomyState()))
      expect(await run(readAutonomyState(env.storage, env.work))).toEqual(initialAutonomyState())
    } finally {
      await env.cleanup()
    }
  })
})
