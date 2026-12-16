import { ToolFailure } from "@opencode/ai/effect"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Skill } from "@opencode/schema/skill"
import { Global } from "@opencode/util/global"
import { Cause, Duration, Effect, Schema, Semaphore, Stream } from "effect"
import path from "node:path"
import { ensureHarnessHome, harnessHome } from "./bootstrap.js"
import { extractProjectAiMemory, readProjectMemory, writeProjectMemory } from "./memory.js"
import { readHarnessAgents, readHarnessSkills } from "./registry.js"
import { runTaskStages } from "./workloop/pipeline.js"
import { Task } from "./workloop/model.js"
import { createWorkloopStore } from "./workloop/store.js"

const TICK = Duration.seconds(15)

const Action = Schema.Literals(["add", "list", "show", "ready", "retry", "cancel", "status"])
const Input = Schema.Struct({
  action: Action.annotate({ description: "Workloop task action: add, list, show, ready, retry, cancel or status" }),
  code: Schema.optionalKey(Schema.String).annotate({ description: "Task code (required for show/retry/cancel)" }),
  title: Schema.optionalKey(Schema.String),
  brief: Schema.optionalKey(Schema.String).annotate({ description: "What the worker should do; defaults to title" }),
  origin: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(Schema.Finite).annotate({ description: "Higher runs first; default 50" }),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "Dependency task codes" }),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String).annotate({ description: '"providerID/modelID" or "providerID/modelID#variant"' }),
})
const Output = Schema.Struct({
  action: Schema.String,
  tasks: Schema.optionalKey(Schema.Array(Task)),
  task: Schema.optionalKey(Task),
})

const MemoryInput = Schema.Struct({
  action: Schema.Literals(["read", "write", "path"]),
  path: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
})
const MemoryOutput = Schema.Struct({
  action: Schema.String,
  path: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
})

const failure = (error: unknown) =>
  new ToolFailure({ message: error instanceof Error ? error.message : String(error) })

export const Plugin = define({
  id: "opencode.harness",
  effect: Effect.fn("HarnessPlugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const directory = ctx.location.directory

    // Native bootstrap: materialize ~/.ai from built-in defaults only when absent.
    const boot = yield* Effect.promise(() =>
      ensureHarnessHome(harnessHome({ ...process.env, HOME: global.home })).catch((error: unknown) => {
        return undefined
      }),
    )
    if (boot?.created) yield* Effect.logInfo("native harness initialized", { root: boot.root, files: boot.files })

    // Extract legacy per-project AI memory into the global personal workspace (copy only, no project writes).
    yield* Effect.promise(() =>
      extractProjectAiMemory({ dataDirectory: global.data, projectDirectory: directory }).catch(() => undefined),
    ).pipe(Effect.ignore)

    // Native registry: expose built-in ~/.ai skills and reviewer agents (project .ai overrides global).
    const globalHarness = harnessHome({ ...process.env, HOME: global.home })
    const skills = readHarnessSkills(globalHarness, directory)
    if (skills.length > 0) {
      yield* ctx.skill
        .transform((editor) => {
          for (const skill of skills) {
            editor.add(
              Schema.decodeUnknownSync(Skill.Info)({
                id: skill.id,
                name: skill.name,
                ...(skill.description === undefined ? {} : { description: skill.description }),
                path: skill.path,
                content: skill.content,
              }),
            )
          }
        })
        .pipe(Effect.orDie)
    }
    const agents = readHarnessAgents(globalHarness, directory)
    if (agents.length > 0) {
      yield* ctx.agent
        .transform((editor) => {
          for (const agent of agents) {
            const info = Schema.decodeUnknownSync(Agent.Info)({
              id: agent.id,
              name: agent.name,
              ...(agent.description === undefined ? {} : { description: agent.description }),
              mode: agent.mode,
              hidden: false,
              system: agent.system,
              request: { settings: {}, headers: {}, body: {} },
              permissions: [
                { action: "*", resource: "*", effect: "allow" },
                { action: "read", resource: "*.env", effect: "ask" },
                { action: "read", resource: "*.env.*", effect: "ask" },
                { action: "read", resource: "*.env.example", effect: "allow" },
              ],
            })
            editor.update(agent.id, (current) => Object.assign(current, info))
          }
        })
        .pipe(Effect.orDie)
    }

    const store = createWorkloopStore(ctx.storage, directory)
    const lock = Semaphore.makeUnsafe(1)

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "workloop",
          description: [
            "Native workloop task pool: add/list/show/ready/retry/cancel/status.",
            "Tasks are persisted by OpenCode per project and executed one at a time in a worker session.",
            "Completion is judged by project pipeline evidence (.ai/superagent/pipeline.toml), never by the worker's own text.",
          ].join(" "),
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "workloop",
                  resources: [input.code ?? input.action],
                })
                .pipe(Effect.mapError(failure))
              const run = <A>(effect: Effect.Effect<A, unknown>) =>
                lock.withPermit(effect).pipe(Effect.mapError(failure))
              switch (input.action) {
                case "add": {
                  const code = input.code?.trim()
                  if (!code) return yield* Effect.fail(new ToolFailure({ message: "workloop add 需要 code" }))
                  const task = yield* run(
                    store.add({
                      code,
                      ...(input.title === undefined ? {} : { title: input.title }),
                      brief: input.brief ?? input.title ?? code,
                      ...(input.origin === undefined ? {} : { origin: input.origin }),
                      ...(input.priority === undefined ? {} : { priority: input.priority }),
                      ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
                      ...(input.agent === undefined ? {} : { agent: input.agent }),
                      ...(input.model === undefined ? {} : { model: input.model }),
                    }),
                  )
                  return {
                    output: { action: input.action, task },
                    content: `workloop added ${task.code} (${task.id})`,
                    metadata: { code: task.code, id: task.id },
                  }
                }
                case "list": {
                  const tasks = yield* run(store.list())
                  return {
                    output: { action: input.action, tasks },
                    content: tasks.length
                      ? tasks.map((task) => `${task.code}\t${task.status}\t${task.title}`).join("\n")
                      : "workloop pool is empty",
                    metadata: { count: tasks.length },
                  }
                }
                case "ready": {
                  const tasks = yield* run(store.ready())
                  return {
                    output: { action: input.action, tasks },
                    content: tasks.length
                      ? tasks.map((task) => `${task.code}\tpriority=${task.priority}`).join("\n")
                      : "workloop has no ready tasks",
                    metadata: { count: tasks.length },
                  }
                }
                case "show": {
                  if (!input.code) return yield* Effect.fail(new ToolFailure({ message: "workloop show 需要 code" }))
                  const task = yield* run(store.byCode(input.code))
                  return {
                    output: { action: input.action, task },
                    content: JSON.stringify(task, null, 2),
                    metadata: { code: task.code },
                  }
                }
                case "retry": {
                  if (!input.code) return yield* Effect.fail(new ToolFailure({ message: "workloop retry 需要 code" }))
                  const task = yield* run(store.retry(input.code))
                  return {
                    output: { action: input.action, task },
                    content: `workloop retried ${task.code}`,
                    metadata: { code: task.code },
                  }
                }
                case "cancel": {
                  if (!input.code) return yield* Effect.fail(new ToolFailure({ message: "workloop cancel 需要 code" }))
                  const task = yield* run(store.cancel(input.code))
                  return {
                    output: { action: input.action, task },
                    content: `workloop cancelled ${task.code}`,
                    metadata: { code: task.code },
                  }
                }
                case "status": {
                  const tasks = yield* run(store.list())
                  const counts = tasks.reduce<Record<string, number>>((all, task) => {
                    all[task.status] = (all[task.status] ?? 0) + 1
                    return all
                  }, {})
                  return {
                    output: { action: input.action, tasks },
                    content: JSON.stringify({ directory, total: tasks.length, counts }, null, 2),
                    metadata: { counts },
                  }
                }
              }
            }),
        })
        editor.add({
          name: "memory",
          description:
            "Read/write native per-project AI memory in the global OpenCode workspace (never inside the project directory).",
          input: MemoryInput,
          output: MemoryOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "memory",
                  resources: [input.path ?? input.action],
                })
                .pipe(Effect.mapError(failure))
              if (input.action === "path") {
                const root = path.join(global.data, "files", "memory", "projects")
                return {
                  output: { action: input.action, path: root },
                  content: root,
                  metadata: { path: root },
                }
              }
              if (!input.path) return yield* Effect.fail(new ToolFailure({ message: "memory 需要 path" }))
              if (input.action === "read") {
                const content = yield* Effect.promise(() =>
                  readProjectMemory({
                    dataDirectory: global.data,
                    projectDirectory: directory,
                    relativePath: input.path!,
                  }),
                ).pipe(Effect.mapError(failure))
                if (content === undefined) return yield* Effect.fail(new ToolFailure({ message: `memory not found: ${input.path}` }))
                return {
                  output: { action: input.action, path: input.path, content },
                  content,
                  metadata: { path: input.path },
                }
              }
              if (input.content === undefined)
                return yield* Effect.fail(new ToolFailure({ message: "memory write 需要 content" }))
              const target = yield* Effect.promise(() =>
                writeProjectMemory({
                  dataDirectory: global.data,
                  projectDirectory: directory,
                  relativePath: input.path!,
                  content: input.content!,
                }),
              ).pipe(Effect.mapError(failure))
              return {
                output: { action: input.action, path: target },
                content: `wrote ${target}`,
                metadata: { path: target },
              }
            }),
        })
      })
      .pipe(Effect.orDie)

    const block = (task: Task, reason: string) =>
      store.update(task, { status: "blocked", blockedReason: reason, finishedAt: Date.now() })

    const settle = (task: Task) =>
      Effect.gen(function* () {
        const result = yield* Effect.sync(() => {
          try {
            return {
              ok: true as const,
              value: runTaskStages(task, { projectRoot: directory, dataDirectory: global.data }),
            }
          } catch (error) {
            return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
          }
        })
        if (!result.ok) return yield* block(task, `pipeline:${result.message}`)
        const evidence = [...(task.evidence ?? []), ...result.value.evidence]
        if (result.value.ok)
          return yield* store.update(task, { status: "done", evidence, finishedAt: Date.now() })
        return yield* store.update(task, {
          status: "blocked",
          evidence,
          blockedReason: result.value.blockedReason ?? "stage rejected",
          finishedAt: Date.now(),
        })
      })

    const tick = Effect.fn("HarnessPlugin.tick")(function* () {
      yield* lock.withPermit(
        Effect.gen(function* () {
          const tasks = yield* store.list()
          const running = tasks.find((task) => task.status === "running")
          if (running) {
            if (!running.sessionID) {
              yield* block(running, "session lost before start")
              return
            }
            const state = yield* ctx.session
              .context({ sessionID: running.sessionID as never })
              .pipe(
                Effect.map((messages) => ({ ok: true as const, last: messages.at(-1)?.type })),
                Effect.catchCause(() => Effect.succeed({ ok: false as const, last: undefined })),
              )
            if (!state.ok) return yield* block(running, "session unavailable")
            if (state.last === "idle") return yield* settle(running)
            return
          }
          const task = yield* store.claimNext()
          if (!task) return
          const created = yield* ctx.session
            .create({
              title: `${task.code} ${task.title}`,
              ...(task.agent === undefined ? {} : { agent: Agent.ID.make(task.agent) }),
              ...(task.model === undefined ? {} : { model: Model.Ref.parse(task.model) }),
            })
            .pipe(
              Effect.map((session) => ({ ok: true as const, session })),
              Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause })),
            )
          if (!created.ok) {
            yield* block(task, `session create failed: ${Cause.pretty(created.cause)}`)
            return
          }
          const withSession = yield* store.update(task, { sessionID: String(created.session.id) })
          yield* ctx.session.prompt({ sessionID: created.session.id, text: task.brief }).pipe(
            Effect.catchCause((cause) => block(withSession, `prompt failed: ${Cause.pretty(cause)}`).pipe(Effect.asVoid)),
          )
        }),
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("harness workloop tick failed", { cause })))
    })

    yield* ctx.event
      .subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      })
      .pipe(
        Stream.runForEach((event) =>
          lock.withPermit(
            Effect.gen(function* () {
              const tasks = yield* store.list()
              const task = tasks.find(
                (item) => item.status === "running" && item.sessionID === event.data.sessionID,
              )
              if (!task) return
              if (event.type === "session.execution.succeeded") return yield* settle(task)
              if (event.type === "session.execution.failed")
                return yield* block(task, `execution failed: ${event.data.error.message}`)
              if (event.data.reason !== "user") return
              yield* block(task, "interrupted by the user")
            }),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )
    yield* Effect.yieldNow

    yield* Effect.gen(function* () {
      while (true) {
        yield* tick()
        yield* Effect.sleep(TICK)
      }
    }).pipe(Effect.forkScoped({ startImmediately: true }))
  }),
})

export const helpers = { readProjectMemory, writeProjectMemory }
