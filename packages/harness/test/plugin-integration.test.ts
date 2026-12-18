import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Global } from "@opencode/util/global"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import { Effect, Result, Schema, Stream } from "effect"
import { openHarnessDbAt } from "../src/db.js"
import { Plugin } from "../src/plugin.js"
import { projectHarnessRoot } from "../src/project-paths.js"
import { autonomyStateKey } from "../src/workloop/autonomy.js"
import { Definition, WorkloopSnapshot } from "../src/workloop/api.js"
import { loopLeaseKey } from "../src/workloop/loop-lease.js"
import { createWorkloopStore } from "../src/workloop/store.js"

/**
 * 原生 harness 插件集成测试（验证插件与 OpenCode 宿主生命周期/RPC/工具权限的真实接线）：
 * - 启动：注册预期工具集、RPC handler 方法集与 execute.before 机械闸门，工具执行走 permission.assert；
 * - 控制面：RPC add_task/update_task 支持 maxAttempts/agent/model 并拒绝非法值与空补丁；
 * - 事件联动：approval/notify 工具写操作 emit changed（TUI 即时刷新），损坏自主运行态在 RPC 投影中保留 stateCorrupt；
 * - worker guard：running worker 会话调用 approval decide 被 execute.before 在工具执行前拒绝；
 * - 注销：作用域关闭后 finalizer 释放跨进程 loop lease，新实例可立即接管（不是只关内存对象）。
 */

type ToolExecutor = (input: unknown, context: unknown) => Effect.Effect<unknown, unknown>
type HookExecutor = (event: unknown) => Effect.Effect<void, unknown>
type RpcHandler = (input: unknown, context?: unknown) => Effect.Effect<unknown, unknown>

interface Capture {
  tools: Map<string, { name: string; execute: ToolExecutor }>
  toolHooks: Map<string, HookExecutor>
  rpcHandlers?: Record<string, RpcHandler>
  rpcEvents: Array<{ name: string; data: unknown }>
  permissionCalls: Array<{ action: string; resources: ReadonlyArray<string> }>
  /** 设置后对应 action 的 permission.assert 显式失败，用于验证工具不会绕过宿主权限拒绝。 */
  permissionDenied?: string
}

const waitFor = (predicate: () => boolean, timeoutMs = 3_000) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      yield* Effect.sleep("10 millis")
    }
    throw new Error("timed out waiting for plugin integration condition")
  })

function makeContext(projectDirectory: string, capture: Capture): PluginContext {
  const registration = Effect.succeed({ dispose: Effect.void })
  const editorFor = (onAdd: (value: any) => void) => ({
    list: () => [],
    get: () => undefined,
    add: (value: any) => onAdd(value),
    update: (_id: unknown, _update: (value: any) => void) => undefined,
    remove: () => undefined,
    default: () => undefined,
    namespace: () => undefined,
  })
  return {
    app: { name: "test", version: "test", channel: "test" },
    location: { directory: projectDirectory },
    options: {},
    skill: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback(editorFor(() => undefined))
        }).pipe(Effect.as({ dispose: Effect.void })),
      reload: () => Effect.void,
    },
    agent: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback(editorFor(() => undefined))
        }).pipe(Effect.as({ dispose: Effect.void })),
      reload: () => Effect.void,
    },
    rpc: {
      register: (_definition: unknown, handlers: Record<string, RpcHandler>) =>
        Effect.sync(() => {
          capture.rpcHandlers = handlers
          return {
            dispose: Effect.void,
            events: {
              emit: (name: string, data: unknown) =>
                Effect.sync(() => {
                  capture.rpcEvents.push({ name, data })
                }),
            },
          }
        }),
    },
    tool: {
      transform: (callback: (editor: any) => void) =>
        Effect.sync(() => {
          callback(
            editorFor((tool: { name: string; execute: ToolExecutor }) => {
              capture.tools.set(tool.name, tool)
            }),
          )
        }).pipe(Effect.as({ dispose: Effect.void })),
      reload: () => Effect.void,
      list: () => Effect.succeed([]),
      hook: (name: string, callback: HookExecutor) =>
        Effect.sync(() => {
          capture.toolHooks.set(name, callback)
          return { dispose: Effect.void }
        }),
    },
    permission: {
      assert: (input: { action: string; resources: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          capture.permissionCalls.push({ action: input.action, resources: [...input.resources] })
          if (capture.permissionDenied === input.action) {
            return yield* Effect.fail(new Error(`permission denied: ${input.action}`))
          }
        }),
      list: () => Effect.succeed([]),
      get: () => Effect.succeed(undefined),
      reply: () => Effect.void,
      hook: () => registration,
    },
    event: {
      subscribe: () => Stream.empty,
    },
    session: {
      list: () => Effect.succeed({ data: [], cursor: {} }),
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({ id: sessionID, title: sessionID, location: { directory: projectDirectory }, time: {} }),
      context: () => Effect.succeed([]),
      interrupt: () => Effect.succeed({ interrupted: false }),
      create: () => Effect.die("not used"),
      prompt: () => Effect.die("not used"),
      wait: () => Effect.die("not used"),
      generate: () => Effect.die("not used"),
    },
    model: {
      list: () => Effect.succeed({ data: [] }),
      default: () => Effect.succeed(undefined),
      transform: () => registration,
      reload: () => Effect.void,
    },
    experimental: {
      push: {
        send: () => Effect.void,
        hook: () => registration,
        clear: () => Effect.void,
      },
      generate: {
        text: () => Effect.die("not used"),
        image: () => Effect.die("not used"),
        decisions: () => Effect.die("not used"),
        transcription: () => Effect.die("not used"),
      },
      terminal: { read: () => Effect.die("not used") },
      artifact: { transform: () => registration, reload: () => Effect.void },
      automation: {
        create: () => Effect.die("not used"),
        list: () => Effect.die("not used"),
        delete: () => Effect.die("not used"),
      },
    },
    generate: { text: () => Effect.die("not used") },
    integration: {},
    mcp: {},
    plugin: { list: () => Effect.succeed([]) },
    provider: {},
    reference: {},
    shell: { hook: () => registration },
    storage: {},
    vcs: {},
    websearch: {},
    workloop: { register: () => Effect.die("not used") },
    worktree: {},
    aisdk: { hook: () => registration },
    command: {},
    credential: { activate: () => Effect.die("not used") },
  } as unknown as PluginContext
}

describe("native harness plugin integration", () => {
  test("starts tools/RPC/hook with permission checks, updates task fields, guards workers, and releases lease on dispose", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-plugin-"))
    const home = join(root, "home")
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    const capture: Capture = {
      tools: new Map(),
      toolHooks: new Map(),
      rpcEvents: [],
      permissionCalls: [],
    }
    try {
      // 只触碰临时 HOME/data；测试通道默认关闭全局同步，~/.ai 已存在时启动不写任何默认资产。
      await mkdir(join(home, ".ai"), { recursive: true })
      await mkdir(project, { recursive: true })
      const globalService = Global.Service.of({
        home,
        data,
        cache: join(root, "cache"),
        config: join(root, "config"),
        state,
        tmp: join(root, "tmp"),
        bin: join(root, "bin"),
        log: join(root, "log"),
        repos: join(root, "repos"),
      })
      const context = makeContext(project, capture)

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Plugin.effect(context))
            yield* waitFor(() => capture.rpcHandlers !== undefined)
            const handlers = capture.rpcHandlers!
            expect(Object.keys(handlers).sort()).toEqual(Object.keys(Definition.methods).sort())
            expect([...capture.tools.keys()].sort()).toEqual([
              "approval",
              "harness_docs",
              "memory",
              "notify",
              "observe",
              "review",
              "workloop",
            ])
            const before = capture.toolHooks.get("execute.before")
            expect(before).toBeDefined()

            // 工具执行走宿主权限断言，不是直接绕过 permission 边界。
            const workloopTool = capture.tools.get("workloop")!
            const listed = yield* workloopTool.execute(
              { action: "list" },
              { sessionID: "ses_root", agent: "build", messageID: "msg_1", id: "call_1" },
            )
            expect(listed).toMatchObject({ output: { action: "list", tasks: [] } })
            expect(capture.permissionCalls).toContainEqual({ action: "workloop", resources: ["list"] })

            // 所有注册工具都必须先走宿主 permission.assert，不存在绕过权限边界的元工具。
            const toolContext = (sessionID: string) => ({
              sessionID,
              agent: "build",
              messageID: "msg_tools",
              id: "call_tools",
            })
            const toolCases: ReadonlyArray<readonly [string, unknown]> = [
              ["memory", { action: "path" }],
              ["review", { action: "roles" }],
              ["harness_docs", { action: "list" }],
              ["approval", { action: "policies" }],
              ["notify", { action: "list" }],
              ["observe", { action: "snapshot" }],
            ]
            for (const [name, input] of toolCases) {
              yield* capture.tools.get(name)!.execute(input, toolContext("ses_tools"))
            }
            expect(new Set(capture.permissionCalls.map((call) => call.action))).toEqual(
              new Set(["workloop", "memory", "review", "harness_docs", "approval", "notify", "observe"]),
            )
            // 反向样本：宿主 permission 明确拒绝时工具必须失败且不产生输出（不能把 deny 吞成成功）。
            capture.permissionDenied = "memory"
            const denied = yield* Effect.result(
              capture.tools.get("memory")!.execute({ action: "path" }, toolContext("ses_denied")),
            )
            expect(Result.isFailure(denied)).toBe(true)
            if (Result.isFailure(denied)) expect(String(denied.failure)).toContain("permission denied: memory")
            capture.permissionDenied = undefined

            const added = yield* handlers.control!({
              action: "add_task",
              code: "T1",
              title: "Integration task",
              brief: "verify plugin RPC control",
              maxAttempts: 2,
            })
            expect(added).toMatchObject({ ok: true })
            expect(
              capture.rpcEvents.some(
                (item) => item.name === "changed" && (item.data as { directory?: string }).directory === project,
              ),
            ).toBe(true)

            const updated = yield* handlers.control!({
              action: "update_task",
              code: "T1",
              maxAttempts: 5,
              agent: "reviewer",
              model: "test/model",
            })
            expect(updated).toMatchObject({ ok: true })
            const detail = yield* handlers.detail!({ code: "T1" })
            expect(detail).toMatchObject({ code: "T1", maxAttempts: 5, agent: "reviewer", model: "test/model" })

            // 反向样本：非法 maxAttempts 与空补丁必须被拒绝且不污染已存字段。
            const invalid = yield* handlers.control!({ action: "update_task", code: "T1", maxAttempts: 0 })
            expect(invalid).toMatchObject({ ok: false })
            expect((invalid as { message: string }).message).toContain("maxAttempts")
            const empty = yield* handlers.control!({ action: "update_task", code: "T1" })
            expect(empty).toMatchObject({ ok: false })
            expect((empty as { message: string }).message).toContain("至少需要")
            expect(yield* handlers.detail!({ code: "T1" })).toMatchObject({ maxAttempts: 5 })

            const changedCount = () =>
              capture.rpcEvents.filter(
                (item) => item.name === "changed" && (item.data as { directory?: string }).directory === project,
              ).length

            // 工具侧的审批/通知写操作必须触发 changed 事件，TUI 侧边栏与列表无需等 2s 轮询才发现状态变化。
            const approvalTool = capture.tools.get("approval")!
            const beforeApprovalRequest = changedCount()
            const requested = (yield* approvalTool.execute(
              {
                action: "request",
                kind: "git_push",
                command: ["git", "push", "origin", "main"].join(" "),
                reason: "plugin integration approval event",
              },
              toolContext("ses_approval"),
            )) as { output: { approval: { id: string } } }
            expect(changedCount()).toBeGreaterThan(beforeApprovalRequest)
            expect(requested.output.approval.id).toBeString()
            const beforeApprovalDecide = changedCount()
            const decided = yield* approvalTool.execute(
              { action: "decide", id: requested.output.approval.id, decision: "deny", note: "test" },
              toolContext("ses_approval"),
            )
            expect(decided).toMatchObject({
              output: { action: "decide", approval: { status: "denied", decisionNote: "test" } },
            })
            expect(changedCount()).toBeGreaterThan(beforeApprovalDecide)

            const notifyTool = capture.tools.get("notify")!
            const addedNotification = (yield* notifyTool.execute(
              { action: "add", kind: "workloop.integration", title: "Integration notice", body: "visible to TUI" },
              toolContext("ses_notify"),
            )) as { output: { notification: { id: string } } }
            const beforeNotifyAck = changedCount()
            const acked = yield* notifyTool.execute(
              { action: "ack", id: addedNotification.output.notification.id },
              toolContext("ses_notify"),
            )
            expect(acked).toMatchObject({
              output: { action: "ack", notification: { id: addedNotification.output.notification.id } },
            })
            expect(changedCount()).toBeGreaterThan(beforeNotifyAck)

            // 把任务置为 running worker：机械 guard 必须在工具执行前拒绝自批审批。
            const db = openHarnessDbAt(data)
            try {
              const store = createWorkloopStore(db.storage, project)
              const task = yield* Effect.promise(() => Effect.runPromise(store.byCode("T1")))
              yield* Effect.promise(() =>
                Effect.runPromise(store.update(task, { status: "running", sessionID: "ses_worker" })),
              )
            } finally {
              db.close()
            }
            const blocked = yield* Effect.result(
              before!({
                tool: "approval",
                input: { action: "decide", id: "a1", decision: "approve" },
                sessionID: "ses_worker",
                agent: "build",
                messageID: "msg_2",
                id: "call_2",
                codemode: false,
              }),
            )
            expect(Result.isFailure(blocked)).toBe(true)
            if (Result.isFailure(blocked)) {
              expect(String(blocked.failure)).toContain("E_WORKER_SELF_APPROVAL")
            }

            // 工具执行前审批闸门：命中人工闸门必须阻断并复用同一个 pending 审批（不重复创建）。
            const gateCommand = ["git", "push"].join(" ")
            const gateEvent = {
              tool: "shell",
              input: { command: gateCommand },
              sessionID: "ses_user",
              agent: "build",
              messageID: "msg_gate",
              id: "call_gate",
              codemode: false,
            }
            const firstGate = yield* Effect.result(before!(gateEvent))
            expect(Result.isFailure(firstGate)).toBe(true)
            const firstGateMessage = Result.isFailure(firstGate) ? String(firstGate.failure) : ""
            expect(firstGateMessage).toContain("requires approval")
            const firstGateId = firstGateMessage.match(/requires approval ([0-9a-f-]+)/)?.[1]
            expect(firstGateId).toBeDefined()
            const secondGate = yield* Effect.result(before!(gateEvent))
            expect(Result.isFailure(secondGate)).toBe(true)
            const secondGateMessage = Result.isFailure(secondGate) ? String(secondGate.failure) : ""
            expect(secondGateMessage.match(/requires approval ([0-9a-f-]+)/)?.[1]).toBe(firstGateId)

            // 反向样本：edit/write 只是写入静态文本，不执行命令，包含危险关键词也不得触发审批闸门。
            const staticEdit = yield* Effect.result(
              before!({
                tool: "edit",
                input: {
                  path: "/project/example.txt",
                  oldString: "git push origin main && rm -rf build && restore backup.tar",
                  newString: "token=secret npm install left-pad",
                },
                sessionID: "ses_user",
                agent: "build",
                messageID: "msg_gate_edit",
                id: "call_gate_edit",
                codemode: false,
              }),
            )
            expect(Result.isSuccess(staticEdit)).toBe(true)
            const staticWrite = yield* Effect.result(
              before!({
                tool: "write",
                input: {
                  path: "/project/example.sh",
                  content: "#!/bin/sh\ngit push origin main\nrm -rf /tmp/build\npassword=secret\n",
                },
                sessionID: "ses_user",
                agent: "build",
                messageID: "msg_gate_write",
                id: "call_gate_write",
                codemode: false,
              }),
            )
            expect(Result.isSuccess(staticWrite)).toBe(true)

            // 至少跑过一拍：租约已持久化持有、心跳已写入。
            const lease = loopLeaseKey(project)
            yield* waitFor(() => {
              const probe = openHarnessDbAt(data)
              try {
                return probe.leases.inspect(lease) !== undefined
              } finally {
                probe.close()
              }
            })
            const probe = openHarnessDbAt(data)
            try {
              const stored = yield* Effect.promise(() =>
                Effect.runPromise(
                  probe.storage.get(`harness/workloop/${encodeURIComponent(project)}/autonomy/heartbeat`),
                ),
              )
              expect(stored).toBeDefined()
            } finally {
              probe.close()
            }

            // 损坏的自主运行态不能在 RPC 输出 schema 编码时丢失标记，导致 TUI 只看到普通 suspended。
            const corrupt = openHarnessDbAt(data)
            try {
              yield* Effect.promise(() =>
                Effect.runPromise(corrupt.storage.set(autonomyStateKey(project), "{not-json")),
              )
            } finally {
              corrupt.close()
            }
            const rawSnapshot = yield* handlers.snapshot!({})
            const snapshot = Schema.decodeUnknownSync(WorkloopSnapshot)(rawSnapshot)
            expect(snapshot.autonomy).toMatchObject({
              status: "suspended",
              state: { stateCorrupt: true },
            })

            // 工具侧 autonomy reset 写操作同样 emit changed（TUI 不必等 2s 轮询），并清除损坏标记恢复投影。
            const beforeReset = changedCount()
            const reset = yield* workloopTool.execute(
              { action: "autonomy", reset: true },
              toolContext("ses_reset"),
            )
            expect(reset).toMatchObject({ output: { action: "autonomy" } })
            expect(changedCount()).toBeGreaterThan(beforeReset)
            const resetSnapshot = Schema.decodeUnknownSync(WorkloopSnapshot)(yield* handlers.snapshot!({}))
            expect(resetSnapshot.autonomy?.state).toMatchObject({ schemaVersion: 1, noCandidateTicks: 0 })
            expect(resetSnapshot.autonomy?.state.stateCorrupt).toBeUndefined()
          }),
        ).pipe(Effect.provideService(Global.Service, globalService)),
      )

      // 作用域关闭后 finalizer 必须软释放租约（expires_at=0 保留审计轨迹），新实例可立即接管。
      const after = openHarnessDbAt(data)
      try {
        const lease = after.leases.inspect(loopLeaseKey(project))
        expect(lease).toMatchObject({ epoch: 1, expiresAt: 0 })
        expect(
          after.leases.acquire(loopLeaseKey(project), "next-owner", Date.now(), 30_000),
        ).toMatchObject({ acquired: true, lease: { owner: "next-owner", epoch: 2 } })
      } finally {
        after.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("服务重入后 running 任务在原会话断点续作，不新建会话并更新 monitorOwner", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-reentry-"))
    const home = join(root, "home")
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    const capture: Capture = {
      tools: new Map(),
      toolHooks: new Map(),
      rpcEvents: [],
      permissionCalls: [],
    }
    let prompted = ""
    try {
      await mkdir(join(home, ".ai"), { recursive: true })
      await mkdir(project, { recursive: true })
      const seed = openHarnessDbAt(data)
      try {
        const store = createWorkloopStore(seed.storage, project)
        const added = await Effect.runPromise(store.add({ code: "REENTRY", brief: "continue work", maxAttempts: 2 }))
        const claimed = await Effect.runPromise(store.claimNext(Date.now(), 45 * 60_000))
        await Effect.runPromise(
          store.update(claimed ?? added, {
            sessionID: "ses_reentry",
            workerPhase: "active",
            monitorOwner: "old-server-owner",
            lastProgressKey: "1:assistant:4",
            lastProgressAt: Date.now(),
          }),
        )
      } finally {
        seed.close()
      }
      const globalService = Global.Service.of({
        home,
        data,
        cache: join(root, "cache"),
        config: join(root, "config"),
        state,
        tmp: join(root, "tmp"),
        bin: join(root, "bin"),
        log: join(root, "log"),
        repos: join(root, "repos"),
      })
      const base = makeContext(project, capture)
      const baseSession = (base as unknown as { session: Record<string, unknown> }).session
      const context = {
        ...base,
        session: {
          ...baseSession,
          context: () => Effect.succeed([{ type: "assistant" }]),
          prompt: (input: { text: string }) =>
            Effect.sync(() => {
              prompted = input.text
              return {}
            }),
          create: () => Effect.die("reentry must not create a new session"),
        },
      } as unknown as PluginContext

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Plugin.effect(context))
            yield* waitFor(() => prompted.includes("服务重入恢复"), 5_000)
            const probe = openHarnessDbAt(data)
            try {
              const task = Effect.runSync(createWorkloopStore(probe.storage, project).byCode("REENTRY"))
              expect(task.sessionID).toBe("ses_reentry")
              expect(task.workerPhase).toBe("resuming")
              expect(task.lastRecoveryAction).toBe("reentry_resume")
              expect(task.monitorOwner).toBeDefined()
              expect(task.monitorOwner).not.toBe("old-server-owner")
            } finally {
              probe.close()
            }
          }),
        ).pipe(Effect.provideService(Global.Service, globalService)),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 12_000)

  test("服务重启导致 worker 租约过期进入 blocked 的旧任务会自动拉起同会话断点续作", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-lease-reopen-"))
    const home = join(root, "home")
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    const capture: Capture = {
      tools: new Map(),
      toolHooks: new Map(),
      rpcEvents: [],
      permissionCalls: [],
    }
    let prompted = ""
    try {
      await mkdir(join(home, ".ai"), { recursive: true })
      await mkdir(project, { recursive: true })
      const seed = openHarnessDbAt(data)
      try {
        const store = createWorkloopStore(seed.storage, project)
        const added = await Effect.runPromise(store.add({ code: "LEASE", brief: "lease recover", maxAttempts: 2 }))
        const claimed = await Effect.runPromise(store.claimNext(Date.now(), 45 * 60_000))
        const running = await Effect.runPromise(
          store.update(claimed ?? added, {
            sessionID: "ses_lease",
            workerPhase: "active",
            blockedKind: "worker",
          }),
        )
        await Effect.runPromise(
          store.blockTask(running, "worker 租约过期 (deadline=1)", { now: Date.now() }),
        )
      } finally {
        seed.close()
      }
      const globalService = Global.Service.of({
        home,
        data,
        cache: join(root, "cache"),
        config: join(root, "config"),
        state,
        tmp: join(root, "tmp"),
        bin: join(root, "bin"),
        log: join(root, "log"),
        repos: join(root, "repos"),
      })
      const base = makeContext(project, capture)
      const baseSession = (base as unknown as { session: Record<string, unknown> }).session
      const context = {
        ...base,
        session: {
          ...baseSession,
          context: () => Effect.succeed([{ type: "assistant" }]),
          prompt: (input: { text: string }) =>
            Effect.sync(() => {
              prompted = input.text
              return {}
            }),
          create: () => Effect.die("lease reopen must resume the existing session"),
        },
      } as unknown as PluginContext

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Plugin.effect(context))
            yield* waitFor(() => prompted.includes("服务重入恢复"), 5_000)
            const probe = openHarnessDbAt(data)
            try {
              const task = Effect.runSync(createWorkloopStore(probe.storage, project).byCode("LEASE"))
              expect(task.status).toBe("running")
              expect(task.sessionID).toBe("ses_lease")
              expect(task.lastRecoveryAction).toBe("lease_expired_resume")
              expect(task.monitorOwner).toBeDefined()
              expect(task.infraFailures).toBe(1)
            } finally {
              probe.close()
            }
          }),
        ).pipe(Effect.provideService(Global.Service, globalService)),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 12_000)

  test("dispatch prompt 卡死会超时并按失败重排任务，tick 不永久卡在锁内", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-dispatch-timeout-"))
    const home = join(root, "home")
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    const capture: Capture = {
      tools: new Map(),
      toolHooks: new Map(),
      rpcEvents: [],
      permissionCalls: [],
    }
    try {
      await mkdir(join(home, ".ai"), { recursive: true })
      await mkdir(project, { recursive: true })
      const seed = openHarnessDbAt(data)
      try {
        const store = createWorkloopStore(seed.storage, project)
        await Effect.runPromise(store.add({ code: "HANG", brief: "hang", maxAttempts: 2 }))
      } finally {
        seed.close()
      }
      const globalService = Global.Service.of({
        home,
        data,
        cache: join(root, "cache"),
        config: join(root, "config"),
        state,
        tmp: join(root, "tmp"),
        bin: join(root, "bin"),
        log: join(root, "log"),
        repos: join(root, "repos"),
      })
      const base = makeContext(project, capture)
      const baseSession = (base as unknown as { session: Record<string, unknown> }).session
      const context = {
        ...base,
        session: {
          ...baseSession,
          create: () => Effect.succeed({ id: "ses_hang" }),
          prompt: () => Effect.never,
        },
      } as unknown as PluginContext

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Plugin.effect(context))
            yield* waitFor(() => capture.rpcHandlers !== undefined)
            const heartbeatStorageKey = `harness/workloop/${encodeURIComponent(project)}/autonomy/heartbeat`
            yield* waitFor(() => {
              const probe = openHarnessDbAt(data)
              try {
                const task = Effect.runSync(createWorkloopStore(probe.storage, project).list()).find(
                  (item) => item.code === "HANG",
                )
                const heartbeat = Effect.runSync(probe.storage.get(heartbeatStorageKey))
                return (
                  task?.status === "pending" &&
                  task.attempts === 1 &&
                  task.sessionID === undefined &&
                  task.nextAutoAt !== undefined &&
                  heartbeat !== undefined
                )
              } finally {
                probe.close()
              }
            }, 9_000)
            const probe = openHarnessDbAt(data)
            try {
              const task = Effect.runSync(createWorkloopStore(probe.storage, project).byCode("HANG"))
              expect(task.status).toBe("pending")
              expect(task.attempts).toBe(1)
              expect(task.sessionID).toBeUndefined()
              expect(task.nextAutoAt).toBeGreaterThan(Date.now())
              expect(Effect.runSync(probe.storage.get(heartbeatStorageKey))).toBeDefined()
            } finally {
              probe.close()
            }
          }),
        ).pipe(Effect.provideService(Global.Service, globalService)),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 15_000)

  test("tick binds worker session to an isolated task worktree and cancel cleans it", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-harness-worktree-plugin-"))
    const home = join(root, "home")
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    const gitThrow = (args: string[]) => {
      const result = spawnSync("git", args, { cwd: project, encoding: "utf8" })
      if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
      return result.stdout.trim()
    }
    const capture: Capture = {
      tools: new Map(),
      toolHooks: new Map(),
      rpcEvents: [],
      permissionCalls: [],
    }
    try {
      await mkdir(join(home, ".ai"), { recursive: true })
      await mkdir(project, { recursive: true })
      gitThrow(["init"])
      gitThrow(["symbolic-ref", "HEAD", "refs/heads/main"])
      gitThrow(["config", "user.name", "test"])
      gitThrow(["config", "user.email", "test@example.com"])
      await writeFile(join(project, "README.md"), "base\n", "utf8")
      gitThrow(["add", "-A"])
      gitThrow(["commit", "-m", "base"])
      const seed = openHarnessDbAt(data)
      try {
        const store = createWorkloopStore(seed.storage, project)
        // 显式区分优先级，避免同一毫秒 createdAt 下按随机 UUID 打破平局导致认领顺序抖动。
        await Effect.runPromise(store.add({ code: "WTASK", brief: "worktree task", ownership: ["src/**"], priority: 60 }))
        await Effect.runPromise(store.add({ code: "WTASK2", brief: "second task", ownership: ["docs/**"], priority: 50 }))
      } finally {
        seed.close()
      }
      const globalService = Global.Service.of({
        home,
        data,
        cache: join(root, "cache"),
        config: join(root, "config"),
        state,
        tmp: join(root, "tmp"),
        bin: join(root, "bin"),
        log: join(root, "log"),
        repos: join(root, "repos"),
      })
      const createdInputs: Array<Record<string, unknown>> = []
      const base = makeContext(project, capture)
      const baseSession = (base as unknown as { session: Record<string, unknown> }).session
      const context = {
        ...base,
        session: {
          ...baseSession,
          create: (input: Record<string, unknown>) =>
            Effect.sync(() => {
              createdInputs.push(input)
              const location = input.location as { directory?: string } | undefined
              return {
                id: "ses_worktree",
                title: String(input.title ?? ""),
                location: { directory: location?.directory ?? project },
                time: {},
              }
            }),
          prompt: () => Effect.void,
          interrupt: () => Effect.succeed({ interrupted: true }),
        },
      } as unknown as PluginContext

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.forkScoped(Plugin.effect(context))
            yield* waitFor(() => capture.rpcHandlers !== undefined)
            yield* waitFor(() => {
              const probe = openHarnessDbAt(data)
              try {
                const task = Effect.runSync(createWorkloopStore(probe.storage, project).byCode("WTASK"))
                return task.status === "running" && task.worktreeID !== undefined && createdInputs.length > 0
              } finally {
                probe.close()
              }
            }, 9_000)
            const location = createdInputs[0]!.location as { directory?: string }
            const worktreePath = location.directory
            expect(worktreePath).toBeString()
            expect(worktreePath!.startsWith(join(data, "harness", "workloop", "worktrees"))).toBe(true)
            expect(existsSync(join(worktreePath!, "README.md"))).toBe(true)
            expect(existsSync(join(project, "src"))).toBe(false)
            const probe = openHarnessDbAt(data)
            let worktreeId = ""
            try {
              const task = Effect.runSync(createWorkloopStore(probe.storage, project).byCode("WTASK"))
              worktreeId = task.worktreeID!
              const record = probe.worktrees.get(worktreeId)
              expect(record).toMatchObject({ mode: "branch-write", status: "active", taskCode: "WTASK" })
              expect(record?.baseCommit).toBeString()
              expect(record?.ownership).toEqual(["src/**"])
              // 默认项目串行：第一个 worker 尚运行时，第二个未命中 ownership 冲突的任务也不得被并发认领。
              expect(Effect.runSync(createWorkloopStore(probe.storage, project).byCode("WTASK2")).status).toBe(
                "pending",
              )
              expect(createdInputs).toHaveLength(1)
            } finally {
              probe.close()
            }
            const projection = join(projectHarnessRoot(data, project), "workloop", "worktrees.md")
            expect(existsSync(projection)).toBe(true)
            expect(yield* Effect.promise(() => readFile(projection, "utf8"))).toContain("WTASK")
            const before = capture.toolHooks.get("execute.before")!
            const deniedOutside = yield* Effect.result(
              before({
                tool: "write",
                input: { path: join(worktreePath!, "docs", "leak.md"), content: "x" },
                sessionID: "ses_worktree",
                agent: "build",
                messageID: "m_wt_1",
                id: "c_wt_1",
                codemode: false,
              }),
            )
            expect(Result.isFailure(deniedOutside)).toBe(true)
            if (Result.isFailure(deniedOutside)) {
              expect(String(deniedOutside.failure)).toContain("E_WORKTREE_OWNERSHIP")
            }
            const deniedMain = yield* Effect.result(
              before({
                tool: "write",
                input: { path: join(project, "src", "a.ts"), content: "x" },
                sessionID: "ses_worktree",
                agent: "build",
                messageID: "m_wt_2",
                id: "c_wt_2",
                codemode: false,
              }),
            )
            expect(Result.isFailure(deniedMain)).toBe(true)
            if (Result.isFailure(deniedMain)) {
              expect(String(deniedMain.failure)).toContain("E_WORKTREE_PATH_ESCAPE")
            }
            const reviewPath = join(data, "harness", "workloop", "worktrees", "review-hook")
            const reviewClaimed = openHarnessDbAt(data)
            try {
              expect(
                reviewClaimed.worktrees.claim({
                  id: "wt-review-hook",
                  projectDirectory: project,
                  taskId: "review-hook",
                  taskCode: "review-hook",
                  role: "reviewer",
                  mode: "readonly-detached",
                  path: reviewPath,
                  baseCommit: "a".repeat(40),
                  ownership: ["**"],
                  status: "active",
                  sessionId: "ses_review_hook",
                  resourceNamespace: "review-hook",
                  at: Date.now(),
                }).ok,
              ).toBe(true)
            } finally {
              reviewClaimed.close()
            }
            const deniedReview = yield* Effect.result(
              before({
                tool: "write",
                input: { path: join(reviewPath, "src", "a.ts"), content: "x" },
                sessionID: "ses_review_hook",
                agent: "reviewer",
                messageID: "m_rev_1",
                id: "c_rev_1",
                codemode: false,
              }),
            )
            expect(Result.isFailure(deniedReview)).toBe(true)
            if (Result.isFailure(deniedReview)) {
              expect(String(deniedReview.failure)).toContain("E_WORKTREE_READONLY")
            }
            const cancelled = yield* capture.rpcHandlers!.control!({ action: "cancel", code: "WTASK" })
            expect(cancelled).toMatchObject({ ok: true })
            yield* waitFor(() => {
              const after = openHarnessDbAt(data)
              try {
                return after.worktrees.get(worktreeId)?.status === "cleaned" && !existsSync(worktreePath!)
              } finally {
                after.close()
              }
            }, 9_000)
            const after = openHarnessDbAt(data)
            try {
              expect(Effect.runSync(createWorkloopStore(after.storage, project).byCode("WTASK")).status).toBe(
                "cancelled",
              )
              expect(after.worktrees.get(worktreeId)).toMatchObject({ status: "cleaned" })
            } finally {
              after.close()
            }
          }),
        ).pipe(Effect.provideService(Global.Service, globalService)),
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})
