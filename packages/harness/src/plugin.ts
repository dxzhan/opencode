import { ToolFailure } from "@opencode/ai/effect"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Session } from "@opencode/schema/session"
import { Skill } from "@opencode/schema/skill"
import { Global } from "@opencode/util/global"
import { Cause, Duration, Effect, Schema, Semaphore, Stream } from "effect"
import { ensureHarnessHome, harnessHome, resolveHarnessRoots } from "./bootstrap.js"
import {
  Approval,
  ApprovalDecision,
  APPROVAL_POLICIES,
  createApprovalStore,
  detectGate as detectApprovalGate,
  type ApprovalScope,
} from "./approval.js"
import { maintainHarnessDb, openHarnessDbAt } from "./db.js"
import { listHarnessDocs, readHarnessDoc } from "./docs.js"
import {
  deleteProjectMemory,
  extractProjectAiMemory,
  listProjectMemory,
  memoryLayout,
  readProjectMemory,
  searchProjectMemory,
  writeProjectMemory,
} from "./memory.js"
import { createNotificationStore, Notification, NotificationLevel, type AddNotificationInput } from "./notify.js"
import { collectObservation, renderObservationMarkdown } from "./observe.js"
import { readHarnessAgents, readHarnessSkills } from "./registry.js"
import { collectRoleConclusion, readReviewRoles, splitReviewTask } from "./review.js"
import {
  autonomyConfigPath,
  autonomyStateKey,
  initialAutonomyState,
  loadAutonomyConfig,
  readAutonomyState,
  replenishAutonomy,
  writeAutonomyState,
} from "./workloop/autonomy.js"
import { isLeaseExpired, leaseDeadline } from "./workloop/lease.js"
import { resolveTaskModel, WORKLOOP_SESSION_SOURCE } from "./workloop/model-select.js"
import { loadPipeline, runTaskStages } from "./workloop/pipeline.js"
import { Task, type StageEvidence } from "./workloop/model.js"
import { projectSnapshot, projectTaskDetail } from "./workloop/projection.js"
import { Definition } from "./workloop/api.js"
import { decideFailureRetry } from "./workloop/retry.js"
import { guardWorkloopToolCall } from "./workloop/guard.js"
import { createWorkloopStore, type WorkloopStore } from "./workloop/store.js"

const TICK = Duration.seconds(15)

const Action = Schema.Literals(["add", "list", "show", "ready", "retry", "cancel", "status", "autonomy"])
const Input = Schema.Struct({
  action: Action.annotate({ description: "Workloop action: add, list, show, ready, retry, cancel, status or autonomy" }),
  code: Schema.optionalKey(Schema.String).annotate({ description: "Task code (required for show/retry/cancel)" }),
  title: Schema.optionalKey(Schema.String),
  brief: Schema.optionalKey(Schema.String).annotate({ description: "What the worker should do; defaults to title" }),
  origin: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(Schema.Finite).annotate({ description: "Higher runs first; default 50" }),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: "Dependency task codes" }),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String).annotate({ description: '"providerID/modelID" or "providerID/modelID#variant"' }),
  maxAttempts: Schema.optionalKey(Schema.Finite).annotate({
    description: "Maximum automatic attempts before blocking; default 2",
  }),
  reset: Schema.optionalKey(Schema.Boolean).annotate({
    description: "For autonomy: clear runtime autonomy state (suspension and counters)",
  }),
})
const Output = Schema.Struct({
  action: Schema.String,
  tasks: Schema.optionalKey(Schema.Array(Task)),
  task: Schema.optionalKey(Task),
  autonomy: Schema.optionalKey(Schema.Json),
})

const MemoryInput = Schema.Struct({
  action: Schema.Literals(["read", "write", "list", "search", "delete", "path"]),
  path: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String).annotate({ description: "Case-insensitive search terms for search" }),
})
const MemoryEntryOutput = Schema.Struct({
  path: Schema.String,
  source: Schema.Literals(["global", "legacy"]),
  absolutePath: Schema.String,
  size: Schema.Finite,
  updatedAt: Schema.String,
})
const MemoryMatchOutput = Schema.Struct({
  path: Schema.String,
  source: Schema.Literals(["global", "legacy"]),
  absolutePath: Schema.String,
  line: Schema.Finite,
  snippet: Schema.String,
})
const MemoryOutput = Schema.Struct({
  action: Schema.String,
  path: Schema.optionalKey(Schema.String),
  content: Schema.optionalKey(Schema.String),
  query: Schema.optionalKey(Schema.String),
  entries: Schema.optionalKey(Schema.Array(MemoryEntryOutput)),
  matches: Schema.optionalKey(Schema.Array(MemoryMatchOutput)),
  deleted: Schema.optionalKey(Schema.Boolean),
})

const ReviewRoleOutput = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  mode: Schema.Literals(["subagent", "primary", "all"]),
  scope: Schema.Literals(["global", "project"]),
  path: Schema.String,
  system: Schema.String,
})
const ReviewAssignmentOutput = Schema.Struct({
  role: Schema.String,
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  mode: Schema.Literals(["subagent", "primary", "all"]),
  scope: Schema.Literals(["global", "project"]),
  path: Schema.String,
  system: Schema.String,
  prompt: Schema.String,
})
const ReviewSessionRef = Schema.Struct({ role: Schema.String, sessionID: Schema.String })
const ReviewResultOutput = Schema.Struct({
  role: Schema.String,
  sessionID: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["running", "completed", "empty", "failed"]),
  conclusion: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
})
const ReviewInput = Schema.Struct({
  action: Schema.Literals(["roles", "split", "start", "collect", "run"]),
  task: Schema.optionalKey(Schema.String).annotate({ description: "Review task or target description" }),
  roles: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Reviewer role IDs; defaults to every role from global ~/.ai/agents and project .ai/agents",
  }),
  focus: Schema.optionalKey(Schema.String).annotate({ description: "Optional focus area shared with every role" }),
  context: Schema.optionalKey(Schema.String).annotate({ description: "Optional shared context appended to every role prompt" }),
  sessions: Schema.optionalKey(Schema.Array(ReviewSessionRef)).annotate({
    description: "Role sessions to collect for the collect action",
  }),
  wait: Schema.optionalKey(Schema.Boolean).annotate({
    description: "For collect, wait for each session to go idle before reading its conclusion; default true",
  }),
})
const ReviewOutput = Schema.Struct({
  action: Schema.String,
  roles: Schema.optionalKey(Schema.Array(ReviewRoleOutput)),
  assignments: Schema.optionalKey(Schema.Array(ReviewAssignmentOutput)),
  sessions: Schema.optionalKey(Schema.Array(ReviewResultOutput)),
  count: Schema.optionalKey(Schema.Finite),
})

const HarnessDocsInput = Schema.Struct({
  action: Schema.Literals(["list", "read", "search"]),
  kind: Schema.optionalKey(Schema.Literals(["rules", "best-practices", "feedback", "all"])).annotate({
    description: "Document category; default all",
  }),
  path: Schema.optionalKey(Schema.String).annotate({
    description: "Harness-relative path for read, e.g. harness/core-rules.md or memory/feedback/root-cause-only.md",
  }),
  query: Schema.optionalKey(Schema.String).annotate({ description: "Case-insensitive search terms matched against path and content" }),
  includeContent: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include full document content in list/search results; default false",
  }),
})
const HarnessDocOutput = Schema.Struct({
  kind: Schema.String,
  path: Schema.String,
  scope: Schema.Literals(["global", "project"]),
  source: Schema.Literals(["global", "project"]),
  root: Schema.String,
  absolutePath: Schema.String,
  content: Schema.optionalKey(Schema.String),
  snippet: Schema.optionalKey(Schema.String),
})
const HarnessDocsOutput = Schema.Struct({
  action: Schema.String,
  entries: Schema.Array(HarnessDocOutput),
  roots: Schema.Struct({ global: Schema.String, project: Schema.String }),
})

const ApprovalPolicyOutput = Schema.Struct({
  kind: Schema.String,
  defaultAction: Schema.Literal("deny"),
  ttlMs: Schema.Finite,
})
const ApprovalInput = Schema.Struct({
  action: Schema.Literals(["policies", "check", "request", "list", "decide", "expire"]),
  kind: Schema.optionalKey(Schema.String).annotate({ description: "Gate kind (git_push/delete_data/restore_backup/change_secret/install_dependency)" }),
  command: Schema.optionalKey(Schema.String).annotate({ description: "Command text to classify for check" }),
  id: Schema.optionalKey(Schema.String).annotate({ description: "Approval id for decide" }),
  decision: Schema.optionalKey(ApprovalDecision).annotate({ description: "approve or deny" }),
  note: Schema.optionalKey(Schema.String).annotate({ description: "Optional decision note" }),
  reason: Schema.optionalKey(Schema.String).annotate({ description: "Why approval is requested" }),
  taskCode: Schema.optionalKey(Schema.String).annotate({ description: "Optional workloop task code scope" }),
  ttlMs: Schema.optionalKey(Schema.Finite).annotate({ description: "Optional TTL override in milliseconds" }),
})
const ApprovalToolOutput = Schema.Struct({
  action: Schema.String,
  policies: Schema.optionalKey(Schema.Array(ApprovalPolicyOutput)),
  approval: Schema.optionalKey(Approval),
  approvals: Schema.optionalKey(Schema.Array(Approval)),
  allowed: Schema.optionalKey(Schema.Boolean),
  kind: Schema.optionalKey(Schema.String),
  created: Schema.optionalKey(Schema.Boolean),
  expired: Schema.optionalKey(Schema.Array(Approval)),
})

const NotifyInput = Schema.Struct({
  action: Schema.Literals(["list", "ack", "add"]),
  id: Schema.optionalKey(Schema.String).annotate({ description: "Notification id for ack" }),
  level: Schema.optionalKey(NotificationLevel).annotate({ description: "Notification level; default info" }),
  kind: Schema.optionalKey(Schema.String).annotate({ description: "Notification kind, e.g. workloop.blocked" }),
  title: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  taskCode: Schema.optionalKey(Schema.String).annotate({ description: "Optional workloop task code" }),
  unreadOnly: Schema.optionalKey(Schema.Boolean).annotate({ description: "List only unread notifications" }),
  limit: Schema.optionalKey(Schema.Finite).annotate({ description: "Maximum notifications to return" }),
})
const NotifyToolOutput = Schema.Struct({
  action: Schema.String,
  notification: Schema.optionalKey(Notification),
  notifications: Schema.optionalKey(Schema.Array(Notification)),
  count: Schema.optionalKey(Schema.Finite),
})

const ObserveInput = Schema.Struct({
  action: Schema.Literals(["snapshot", "report"]).annotate({ description: "snapshot returns JSON; report returns markdown" }),
})
const ObserveToolOutput = Schema.Struct({
  action: Schema.String,
  generatedAt: Schema.Finite,
  directory: Schema.String,
  tasks: Schema.Finite,
  ready: Schema.Finite,
  running: Schema.Finite,
  blocked: Schema.Finite,
  pendingApprovals: Schema.Finite,
  evidenceGaps: Schema.Array(Schema.String),
  deadletter: Schema.Array(Schema.String),
  markdown: Schema.optionalKey(Schema.String),
})

type ReviewResult = {
  readonly role: string
  readonly sessionID?: string
  readonly status: "running" | "completed" | "empty" | "failed"
  readonly conclusion?: string
  readonly error?: string
}

const renderReviewSessions = (sessions: readonly ReviewResult[]) =>
  sessions
    .map((item) => {
      const head = `${item.role}\t${item.status}${item.sessionID ? `\t${item.sessionID}` : ""}`
      if (item.error) return `${head}\t${item.error}`
      if (item.conclusion) return `${head}\n${item.conclusion}`
      return head
    })
    .join("\n\n")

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

    const harnessDb = openHarnessDbAt(global.data)
    yield* Effect.addFinalizer(() => Effect.sync(() => harnessDb.close()))
    const storage = harnessDb.storage
    const baseStore = createWorkloopStore(storage, directory)
    const approvalStore = createApprovalStore(storage, directory)
    const notificationStore = createNotificationStore(storage, directory)
    const lock = Semaphore.makeUnsafe(1)
    const maintenance = { lastAt: 0, intervalMs: 60 * 60 * 1000 }
    const rpc = yield* ctx.rpc
      .register(Definition, {
        snapshot: () =>
          baseStore.list().pipe(
            Effect.map((tasks) => projectSnapshot(tasks, directory, Date.now())),
            Effect.orDie,
          ),
        detail: (input) =>
          baseStore.list().pipe(
            Effect.map((tasks) => {
              const task = tasks.find((item) => item.code === input.code || item.id === input.code)
              return task ? projectTaskDetail(task, Date.now()) : null
            }),
            Effect.orDie,
          ),
      })
      .pipe(Effect.orDie)
    const changed = () =>
      rpc.events.emit("changed", { directory }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("failed to publish workloop change", { directory, cause })),
      )
    const withChanged = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.tap(() => changed()))
    const store: WorkloopStore = {
      ...baseStore,
      add: (input) => withChanged(baseStore.add(input)),
      update: (task, patch) => withChanged(baseStore.update(task, patch)),
      retry: (code) => withChanged(baseStore.retry(code)),
      cancel: (code) => withChanged(baseStore.cancel(code)),
      setStatus: (code, status, patch) => withChanged(baseStore.setStatus(code, status, patch)),
      requeueTask: (task, input) => withChanged(baseStore.requeueTask(task, input)),
      blockTask: (task, reason, input) => withChanged(baseStore.blockTask(task, reason, input)),
      claimNext: (now, leaseMs) =>
        baseStore
          .claimNext(now, leaseMs)
          .pipe(Effect.tap((task) => (task === undefined ? Effect.void : changed()))),
    }

    const pushNotification = (notification: Notification) => {
      if (notification.sessionID === undefined) return Effect.void
      const sessionID = Session.ID.make(notification.sessionID)
      return ctx.experimental.push
        .send({
          id: `harness:${notification.id}`,
          sessionID,
          title: notification.title,
          body: notification.body,
          attention: notification.level === "error" || notification.kind.startsWith("approval."),
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("failed to send harness push notification", { id: notification.id, cause }),
          ),
        )
    }
    const createNotification = (input: AddNotificationInput) =>
      notificationStore.add(input).pipe(Effect.tap((notification) => pushNotification(notification)))
    const notifyBestEffort = (input: AddNotificationInput) =>
      createNotification(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to record harness notification", { kind: input.kind, cause }),
        ),
      )
    const expireApprovals = (now = Date.now()) =>
      approvalStore.expire(now).pipe(
        Effect.tap((expired) =>
          Effect.forEach(
            expired,
            (item) =>
              notifyBestEffort({
                level: "warning",
                kind: "approval.expired",
                title: `Approval expired: ${item.kind}`,
                body: `Approval ${item.id} expired with default=${item.defaultAction} (${item.status}).`,
                approvalId: item.id,
                ...(item.sessionID === undefined ? {} : { sessionID: item.sessionID }),
              }),
            { discard: true },
          ),
        ),
      )

    const HARNESS_TOOLS = new Set(["workloop", "memory", "review", "harness_docs", "approval", "notify", "observe"])
    const gateText = (tool: string, input: unknown): string => {
      const obj = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}
      if (tool === "bash" || tool === "shell" || tool === "execute") {
        const command = obj.command ?? obj.cmd
        if (typeof command === "string") return command
      }
      try {
        return `${tool} ${JSON.stringify(input) ?? ""}`
      } catch {
        return `${tool} ${String(input)}`
      }
    }

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const tasks = yield* baseStore.list()
        const workerTask = tasks.find(
          (task) => task.status === "running" && task.sessionID === String(event.sessionID),
        )
        if (workerTask !== undefined) {
          const decision = guardWorkloopToolCall({
            tool: event.tool,
            input: event.input,
            task: workerTask,
          })
          if (!decision.allowed) {
            return yield* Effect.fail(
              new ToolFailure({ message: `${decision.code}: ${decision.reason}` }),
            )
          }
        }
        if (HARNESS_TOOLS.has(event.tool)) return
        const text = gateText(event.tool, event.input)
        const kind = detectApprovalGate(text)
        if (kind === undefined) return
        const now = Date.now()
        const sessionID = String(event.sessionID)
        yield* expireApprovals(now)
        const scope: ApprovalScope = { sessionID }
        const approved = yield* approvalStore.findApproved(kind, scope)
        if (approved) return
        const existing = yield* approvalStore.findPending(kind, scope, now)
        const result =
          existing === undefined
            ? yield* approvalStore.request({
                kind,
                action: text,
                reason: `gated tool: ${event.tool}`,
                sessionID,
                now,
              })
            : { approval: existing, created: false }
        if (result.created) {
          yield* notifyBestEffort({
            level: "warning",
            kind: "approval.requested",
            title: `Approval needed: ${kind}`,
            body: `Tool ${event.tool} requested ${kind} approval (${result.approval.id}, default=deny). Decide with the approval tool.`,
            approvalId: result.approval.id,
            sessionID,
          })
        }
        return yield* Effect.fail(
          new ToolFailure({
            message: `harness gate blocked ${event.tool}: ${kind} requires approval ${result.approval.id} (default=deny, expires=${new Date(result.approval.expiresAt).toISOString()}); use approval action=decide id=${result.approval.id} decision=approve|deny`,
          }),
        )
      }).pipe(Effect.mapError(failure)),
    )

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
                      ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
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
                case "autonomy": {
                  const config = yield* run(
                    Effect.try({
                      try: () => loadAutonomyConfig(directory, global.data),
                      catch: failure,
                    }),
                  )
                  if (input.reset) {
                    yield* run(writeAutonomyState(storage, directory, initialAutonomyState()))
                  }
                  const state = yield* run(readAutonomyState(storage, directory))
                  const snapshot = JSON.parse(
                    JSON.stringify({
                      configured: config !== undefined,
                      path: autonomyConfigPath(directory, global.data),
                      stateKey: autonomyStateKey(directory),
                      config: config ?? null,
                      state,
                    }),
                  ) as Schema.Json
                  return {
                    output: { action: input.action, autonomy: snapshot },
                    content: JSON.stringify(snapshot, null, 2),
                    metadata: { configured: config !== undefined, reset: input.reset === true },
                  }
                }
              }
            }),
        })
        editor.add({
          name: "memory",
          description: [
            "Native per-project AI memory in the global OpenCode workspace (never inside the project directory).",
            "Actions: read/write/list/search/delete by relative path, or path to show the global project memory folder.",
            "Reads prefer global memory and fall back to legacy project .ai; list/search label each entry's source.",
            "Write/delete stay inside global storage, reject path escapes, and preserve the extracted .import.json manifest.",
          ].join(" "),
          input: MemoryInput,
          output: MemoryOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "memory",
                  resources: [input.path ?? input.query ?? input.action],
                })
                .pipe(Effect.mapError(failure))
              const layout = memoryLayout(global.data, directory)
              if (input.action === "path") {
                return {
                  output: { action: input.action, path: layout.projectMemory },
                  content: layout.projectMemory,
                  metadata: { path: layout.projectMemory },
                }
              }
              if (input.action === "list") {
                const entries = yield* Effect.promise(() =>
                  listProjectMemory({
                    dataDirectory: global.data,
                    projectDirectory: directory,
                    ...(input.path === undefined ? {} : { path: input.path }),
                  }),
                ).pipe(Effect.mapError(failure))
                return {
                  output: { action: input.action, path: layout.projectMemory, entries },
                  content: entries.length
                    ? entries.map((entry) => `${entry.source}\t${entry.path}`).join("\n")
                    : "no memory entries",
                  metadata: { path: layout.projectMemory, count: entries.length },
                }
              }
              if (input.action === "search") {
                if (!input.query?.trim())
                  return yield* Effect.fail(new ToolFailure({ message: "memory search 需要 query" }))
                const matches = yield* Effect.promise(() =>
                  searchProjectMemory({
                    dataDirectory: global.data,
                    projectDirectory: directory,
                    query: input.query!,
                    ...(input.path === undefined ? {} : { path: input.path }),
                  }),
                ).pipe(Effect.mapError(failure))
                return {
                  output: { action: input.action, path: layout.projectMemory, query: input.query, matches },
                  content: matches.length
                    ? matches
                        .map((match) => `${match.source}\t${match.path}:${match.line}\n${match.snippet}`)
                        .join("\n\n")
                    : "no matching memory",
                  metadata: { path: layout.projectMemory, count: matches.length },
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
              if (input.action === "delete") {
                const target = yield* Effect.promise(() =>
                  deleteProjectMemory({
                    dataDirectory: global.data,
                    projectDirectory: directory,
                    relativePath: input.path!,
                  }),
                ).pipe(Effect.mapError(failure))
                return {
                  output: { action: input.action, path: target, deleted: true },
                  content: `deleted ${target}`,
                  metadata: { path: target, deleted: true },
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
        editor.add({
          name: "review",
          description: [
            "Native multi-role review: read reviewer roles from global ~/.ai/agents and project .ai/agents (project overrides global).",
            "Actions: roles lists roles; split builds one role prompt per role; start runs role sessions in the background;",
            "collect reads/wait for role sessions and returns each assistant conclusion; run executes roles serially and collects conclusions.",
            "Does not depend on .opencode/plugins/superagent.",
          ].join(" "),
          input: ReviewInput,
          output: ReviewOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "review",
                  resources: [input.action, ...(input.roles ?? [])],
                })
                .pipe(Effect.mapError(failure))
              const roles = yield* Effect.try({
                try: () => readReviewRoles(globalHarness, directory),
                catch: failure,
              })
              const split = () =>
                Effect.try({
                  try: () =>
                    splitReviewTask({
                      roles,
                      task: input.task ?? "",
                      ...(input.focus === undefined ? {} : { focus: input.focus }),
                      ...(input.context === undefined ? {} : { context: input.context }),
                      ...(input.roles === undefined ? {} : { selected: input.roles }),
                    }),
                  catch: failure,
                })
              switch (input.action) {
                case "roles":
                  return {
                    output: { action: input.action, roles, count: roles.length },
                    content: roles.length
                      ? roles.map((role) => `${role.id}\t${role.scope}\t${role.path}`).join("\n")
                      : "no review roles found",
                    metadata: { count: roles.length },
                  }
                case "split": {
                  if (!input.task?.trim()) return yield* Effect.fail(new ToolFailure({ message: "review split 需要 task" }))
                  const assignments = yield* split()
                  return {
                    output: { action: input.action, assignments, count: assignments.length },
                    content: assignments.map((item) => `${item.role}\t${item.path}`).join("\n"),
                    metadata: { count: assignments.length },
                  }
                }
                case "start": {
                  if (!input.task?.trim()) return yield* Effect.fail(new ToolFailure({ message: "review start 需要 task" }))
                  const assignments = yield* split()
                  const parent = yield* ctx.session
                    .get({ sessionID: context.sessionID })
                    .pipe(Effect.mapError(failure))
                  const sessions: ReviewResult[] = []
                  for (const assignment of assignments) {
                    const result = yield* Effect.gen(function* () {
                      const created = yield* ctx.session.create({
                        parentID: context.sessionID,
                        title: `review:${assignment.role}`,
                        agent: Agent.ID.make(assignment.role),
                        ...(parent.model === undefined ? {} : { model: parent.model }),
                        metadata: { source: "harness-review", role: assignment.role },
                      })
                      yield* ctx.session.prompt({ sessionID: created.id, text: assignment.prompt })
                      return {
                        role: assignment.role,
                        sessionID: String(created.id),
                        status: "running" as const,
                      }
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.succeed({
                          role: assignment.role,
                          status: "failed" as const,
                          error: Cause.pretty(cause),
                        }),
                      ),
                    )
                    sessions.push(result)
                  }
                  return {
                    output: { action: input.action, sessions, count: sessions.length },
                    content: renderReviewSessions(sessions),
                    metadata: { count: sessions.length },
                  }
                }
                case "collect": {
                  const refs = input.sessions ?? []
                  if (refs.length === 0)
                    return yield* Effect.fail(new ToolFailure({ message: "review collect 需要 sessions" }))
                  const wait = input.wait ?? true
                  const sessions: ReviewResult[] = []
                  for (const ref of refs) {
                    const result = yield* Effect.gen(function* () {
                      const sessionID = Session.ID.make(ref.sessionID)
                      if (wait) yield* ctx.session.wait({ sessionID })
                      const messages = yield* ctx.session.context({ sessionID })
                      const conclusion = collectRoleConclusion(messages)
                      return {
                        role: ref.role,
                        sessionID: ref.sessionID,
                        status: conclusion === undefined ? ("empty" as const) : ("completed" as const),
                        ...(conclusion === undefined ? {} : { conclusion }),
                      }
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.succeed({
                          role: ref.role,
                          sessionID: ref.sessionID,
                          status: "failed" as const,
                          error: Cause.pretty(cause),
                        }),
                      ),
                    )
                    sessions.push(result)
                  }
                  return {
                    output: { action: input.action, sessions, count: sessions.length },
                    content: renderReviewSessions(sessions),
                    metadata: { count: sessions.length },
                  }
                }
                case "run": {
                  if (!input.task?.trim()) return yield* Effect.fail(new ToolFailure({ message: "review run 需要 task" }))
                  const assignments = yield* split()
                  const parent = yield* ctx.session
                    .get({ sessionID: context.sessionID })
                    .pipe(Effect.mapError(failure))
                  const sessions: ReviewResult[] = []
                  for (const assignment of assignments) {
                    const result = yield* Effect.gen(function* () {
                      const created = yield* ctx.session.create({
                        parentID: context.sessionID,
                        title: `review:${assignment.role}`,
                        agent: Agent.ID.make(assignment.role),
                        ...(parent.model === undefined ? {} : { model: parent.model }),
                        metadata: { source: "harness-review", role: assignment.role },
                      })
                      const settled = yield* Effect.gen(function* () {
                        yield* ctx.session.prompt({ sessionID: created.id, text: assignment.prompt })
                        yield* ctx.session.wait({ sessionID: created.id })
                        const messages = yield* ctx.session.context({ sessionID: created.id })
                        const conclusion = collectRoleConclusion(messages)
                        return {
                          role: assignment.role,
                          sessionID: String(created.id),
                          status: conclusion === undefined ? ("empty" as const) : ("completed" as const),
                          ...(conclusion === undefined ? {} : { conclusion }),
                        }
                      }).pipe(
                        Effect.catchCause((cause) =>
                          Effect.succeed({
                            role: assignment.role,
                            sessionID: String(created.id),
                            status: "failed" as const,
                            error: Cause.pretty(cause),
                          }),
                        ),
                      )
                      return settled
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.succeed({
                          role: assignment.role,
                          status: "failed" as const,
                          error: Cause.pretty(cause),
                        }),
                      ),
                    )
                    sessions.push(result)
                  }
                  return {
                    output: { action: input.action, sessions, count: sessions.length },
                    content: renderReviewSessions(sessions),
                    metadata: { count: sessions.length },
                  }
                }
              }
            }),
        })
        editor.add({
          name: "harness_docs",
          description: [
            "Query harness rules, best practices and feedback across global ~/.ai and project .ai (project overrides global).",
            "Actions: list filters by kind rules/best-practices/feedback and optional query; read returns one document by relative path;",
            "search matches query terms against paths and content. Every entry reports its source scope, relative path and absolute path.",
          ].join(" "),
          input: HarnessDocsInput,
          output: HarnessDocsOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "harness_docs",
                  resources: [input.action, input.kind ?? "all", input.path ?? input.query ?? "all"],
                })
                .pipe(Effect.mapError(failure))
              const env = { ...process.env, HOME: global.home }
              const roots = resolveHarnessRoots(directory, env)
              if (input.action === "read") {
                if (!input.path)
                  return yield* Effect.fail(new ToolFailure({ message: "harness_docs read 需要 path" }))
                const entry = yield* Effect.promise(() =>
                  readHarnessDoc({ projectDirectory: directory, path: input.path!, env }),
                ).pipe(Effect.mapError(failure))
                if (!entry)
                  return yield* Effect.fail(new ToolFailure({ message: `harness document not found: ${input.path}` }))
                return {
                  output: { action: input.action, entries: [entry], roots },
                  content: `[${entry.source}] ${entry.path}\n${entry.absolutePath}\n\n${entry.content ?? ""}`,
                  metadata: { count: 1, scope: entry.scope, path: entry.path },
                }
              }
              if (input.action === "search" && !input.query?.trim())
                return yield* Effect.fail(new ToolFailure({ message: "harness_docs search 需要 query" }))
              const entries = yield* Effect.promise(() =>
                listHarnessDocs({
                  projectDirectory: directory,
                  ...(input.kind === undefined ? {} : { kind: input.kind }),
                  ...(input.query === undefined ? {} : { query: input.query }),
                  includeContent: input.includeContent ?? false,
                  env,
                }),
              ).pipe(Effect.mapError(failure))
              const content = entries.length
                ? entries
                    .map((entry) => {
                      const head = `[${entry.source}] ${entry.path} (${entry.kind}) -> ${entry.absolutePath}`
                      if (entry.content) return `${head}\n${entry.content}`
                      if (entry.snippet) return `${head}\n${entry.snippet}`
                      return head
                    })
                    .join("\n\n")
                : "no matching harness documents"
              return {
                output: { action: input.action, entries, roots },
                content,
                metadata: { count: entries.length },
              }
            }),
        })
        editor.add({
          name: "approval",
          description: [
            "Native human-gate approvals stored per project in harness.db (separate from the official database).",
            "Actions: policies lists gate kinds with default deny TTL; check classifies a command and passes on an approved record or creates/reuses a pending request;",
            "request creates a pending approval; list shows pending/decided records; decide approves/denies; expire applies the default action to expired requests.",
          ].join(" "),
          input: ApprovalInput,
          output: ApprovalToolOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "approval",
                  resources: [input.kind ?? input.id ?? input.action],
                })
                .pipe(Effect.mapError(failure))
              const sessionID = String(context.sessionID)
              const scope: ApprovalScope = {
                sessionID,
                ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
              }
              switch (input.action) {
                case "policies": {
                  const policies = APPROVAL_POLICIES.map((policy) => ({
                    kind: policy.kind,
                    defaultAction: policy.defaultAction,
                    ttlMs: policy.ttlMs,
                  }))
                  return {
                    output: { action: input.action, policies },
                    content: policies
                      .map((policy) => `${policy.kind}\tdefault=${policy.defaultAction}\tttlMs=${policy.ttlMs}`)
                      .join("\n"),
                    metadata: { count: policies.length },
                  }
                }
                case "check": {
                  const kind = input.kind ?? (input.command === undefined ? undefined : detectApprovalGate(input.command))
                  if (kind === undefined) {
                    return {
                      output: { action: input.action, allowed: true },
                      content: "no approval gate matched this command",
                      metadata: { allowed: true },
                    }
                  }
                  const result = yield* approvalStore
                    .check({
                      kind,
                      ...(input.command === undefined ? {} : { action: input.command }),
                      ...(input.reason === undefined ? {} : { reason: input.reason }),
                      ...scope,
                    })
                    .pipe(Effect.mapError(failure))
                  if (result.created) {
                    yield* notifyBestEffort({
                      level: "warning",
                      kind: "approval.requested",
                      title: `Approval needed: ${result.kind}`,
                      body: `Approval ${result.approvalId} requested (${input.command ?? result.kind}, default=deny).`,
                      ...(result.approvalId === undefined ? {} : { approvalId: result.approvalId }),
                      sessionID,
                    })
                  }
                  return {
                    output: {
                      action: input.action,
                      allowed: result.allowed,
                      kind: result.kind,
                      ...(result.approval === undefined ? {} : { approval: result.approval }),
                      created: result.created,
                    },
                    content: result.allowed
                      ? `allowed: ${result.kind} approved (${result.approvalId ?? "-"})`
                      : `blocked: ${result.kind} requires approval ${result.approvalId ?? "-"}`,
                    metadata: {
                      allowed: result.allowed,
                      kind: result.kind,
                      ...(result.approvalId === undefined ? {} : { approvalId: result.approvalId }),
                    },
                  }
                }
                case "request": {
                  if (!input.kind)
                    return yield* Effect.fail(new ToolFailure({ message: "approval request 需要 kind" }))
                  const result = yield* approvalStore
                    .request({
                      kind: input.kind,
                      ...(input.command === undefined ? {} : { action: input.command }),
                      ...(input.reason === undefined ? {} : { reason: input.reason }),
                      ...(input.ttlMs === undefined ? {} : { ttlMs: input.ttlMs }),
                      ...scope,
                    })
                    .pipe(Effect.mapError(failure))
                  if (result.created) {
                    yield* notifyBestEffort({
                      level: "warning",
                      kind: "approval.requested",
                      title: `Approval needed: ${result.approval.kind}`,
                      body: `Approval ${result.approval.id} requested (${input.reason ?? result.approval.kind}, default=deny).`,
                      approvalId: result.approval.id,
                      sessionID,
                    })
                  }
                  return {
                    output: { action: input.action, approval: result.approval, created: result.created },
                    content: `${result.created ? "requested" : "existing"} approval ${result.approval.id} (${result.approval.kind}, expires=${new Date(result.approval.expiresAt).toISOString()})`,
                    metadata: { id: result.approval.id, kind: result.approval.kind, created: result.created },
                  }
                }
                case "list": {
                  yield* expireApprovals()
                  const approvals = yield* approvalStore.list().pipe(Effect.mapError(failure))
                  return {
                    output: { action: input.action, approvals },
                    content: approvals.length
                      ? approvals
                          .map(
                            (item) =>
                              `${item.id}\t${item.kind}\t${item.status}\texpires=${new Date(item.expiresAt).toISOString()}`,
                          )
                          .join("\n")
                      : "no approvals",
                    metadata: { count: approvals.length },
                  }
                }
                case "decide": {
                  if (!input.id)
                    return yield* Effect.fail(new ToolFailure({ message: "approval decide 需要 id" }))
                  if (!input.decision)
                    return yield* Effect.fail(new ToolFailure({ message: "approval decide 需要 decision=approve|deny" }))
                  const approval = yield* approvalStore
                    .decide(input.id, input.decision, input.note)
                    .pipe(Effect.mapError(failure))
                  yield* notifyBestEffort({
                    level: approval.status === "approved" ? "info" : "warning",
                    kind: "approval.decided",
                    title: `Approval ${approval.status}: ${approval.kind}`,
                    body: `Approval ${approval.id} was ${approval.status} by user${approval.decisionNote === undefined ? "" : `: ${approval.decisionNote}`}.`,
                    approvalId: approval.id,
                    sessionID,
                  })
                  return {
                    output: { action: input.action, approval },
                    content: `${approval.kind} ${approval.status} (${approval.id})`,
                    metadata: { id: approval.id, status: approval.status },
                  }
                }
                case "expire": {
                  const expired = yield* expireApprovals().pipe(Effect.mapError(failure))
                  return {
                    output: { action: input.action, expired },
                    content: expired.length ? expired.map((item) => `${item.id}\t${item.kind}\t${item.status}`).join("\n") : "no expired approvals",
                    metadata: { count: expired.length },
                  }
                }
              }
            }),
        })
        editor.add({
          name: "notify",
          description: [
            "Native per-project notification feed stored in harness.db, with best-effort push delivery when a session id is known.",
            "Actions: list (optionally unreadOnly/limit), ack (mark read by id), add (record a project notification with level/kind/title/body).",
          ].join(" "),
          input: NotifyInput,
          output: NotifyToolOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "notify",
                  resources: [input.id ?? input.kind ?? input.action],
                })
                .pipe(Effect.mapError(failure))
              switch (input.action) {
                case "list": {
                  const notifications = yield* notificationStore
                    .list({
                      ...(input.unreadOnly === undefined ? {} : { unreadOnly: input.unreadOnly }),
                      ...(input.limit === undefined ? {} : { limit: input.limit }),
                    })
                    .pipe(Effect.mapError(failure))
                  return {
                    output: { action: input.action, notifications, count: notifications.length },
                    content: notifications.length
                      ? notifications
                          .map(
                            (item) =>
                              `${item.id}\t${item.level}\t${item.kind}\t${item.readAt === undefined ? "unread" : "read"}\t${item.title}`,
                          )
                          .join("\n")
                      : "no notifications",
                    metadata: { count: notifications.length },
                  }
                }
                case "ack": {
                  if (!input.id) return yield* Effect.fail(new ToolFailure({ message: "notify ack 需要 id" }))
                  const notification = yield* notificationStore.ack(input.id).pipe(Effect.mapError(failure))
                  return {
                    output: { action: input.action, notification, count: 1 },
                    content: `read ${notification.id}`,
                    metadata: { id: notification.id },
                  }
                }
                case "add": {
                  if (!input.kind || !input.title || !input.body)
                    return yield* Effect.fail(new ToolFailure({ message: "notify add 需要 kind/title/body" }))
                  const notification = yield* createNotification({
                    ...(input.level === undefined ? {} : { level: input.level }),
                    kind: input.kind,
                    title: input.title,
                    body: input.body,
                    ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
                    sessionID: String(context.sessionID),
                  }).pipe(Effect.mapError(failure))
                  return {
                    output: { action: input.action, notification, count: 1 },
                    content: `${notification.id}\t${notification.level}\t${notification.kind}`,
                    metadata: { id: notification.id, kind: notification.kind },
                  }
                }
              }
            }),
        })
        editor.add({
          name: "observe",
          description: [
            "Read-only native observation over workloop tasks, approvals and notifications (no project writes, no custom database).",
            "Actions: snapshot returns the structured observation projection; report renders the same facts as markdown.",
          ].join(" "),
          input: ObserveInput,
          output: ObserveToolOutput,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* ctx.permission
                .assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  action: "observe",
                  resources: [input.action],
                })
                .pipe(Effect.mapError(failure))
              const tasks = yield* store.list().pipe(Effect.mapError(failure))
              const approvals = yield* approvalStore.list().pipe(Effect.mapError(failure))
              const notifications = yield* notificationStore.list().pipe(Effect.mapError(failure))
              const report = collectObservation({ directory, tasks, approvals, notifications, now: Date.now() })
              const markdown = input.action === "report" ? renderObservationMarkdown(report) : undefined
              return {
                output: {
                  action: input.action,
                  generatedAt: report.generatedAt,
                  directory,
                  tasks: report.tasks.length,
                  ready: report.ready,
                  running: report.running,
                  blocked: report.totals.blocked,
                  pendingApprovals: report.approvals.length,
                  evidenceGaps: [...report.evidenceGaps],
                  deadletter: [...report.deadletter],
                  ...(markdown === undefined ? {} : { markdown }),
                },
                content: markdown ?? JSON.stringify(report, null, 2),
                metadata: {
                  tasks: report.tasks.length,
                  ready: report.ready,
                  blocked: report.totals.blocked,
                  pendingApprovals: report.approvals.length,
                },
              }
            }),
        })
      })
      .pipe(Effect.orDie)

    const failTask = Effect.fn("HarnessPlugin.failTask")(function* (
      task: Task,
      reason: string,
      input: { readonly evidence?: readonly StageEvidence[]; readonly now?: number } = {},
    ) {
      const now = input.now ?? Date.now()
      const pipeline = yield* Effect.sync(() => {
        try {
          return loadPipeline(directory, global.data)
        } catch {
          return undefined
        }
      })
      const decision = decideFailureRetry({
        task,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        ...(pipeline === undefined ? {} : { pipeline }),
        now,
      })
      if (decision.retry && decision.nextAutoAt !== undefined) {
        const next = yield* store.requeueTask(task, {
          nextAutoAt: decision.nextAutoAt,
          now,
          ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        })
        yield* Effect.logWarning("harness workloop task requeued", {
          code: task.code,
          attempts: task.attempts,
          maxAttempts: task.maxAttempts,
          nextAutoAt: decision.nextAutoAt,
          backoffMs: decision.backoffMs,
          reason,
        })
        return next
      }
      const next = yield* store.blockTask(task, reason, {
        now,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
      })
      yield* Effect.logWarning("harness workloop task blocked", {
        code: task.code,
        attempts: task.attempts,
        maxAttempts: task.maxAttempts,
        stageAttempts: decision.stageAttempts,
        stageMaxAttempts: decision.stageMaxAttempts,
        reason,
      })
      yield* notifyBestEffort({
        level: "error",
        kind: "workloop.blocked",
        title: `Workloop task blocked: ${task.code}`,
        body: `${task.code} (${task.title}) blocked after ${task.attempts}/${task.maxAttempts} attempts: ${reason}`,
        taskCode: task.code,
        ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
      })
      return next
    })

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
        if (!result.ok) return yield* failTask(task, `pipeline:${result.message}`)
        const evidence = [...(task.evidence ?? []), ...result.value.evidence]
        if (result.value.ok) {
          const done = yield* store.update(task, { status: "done", evidence, finishedAt: Date.now() })
          yield* notifyBestEffort({
            level: "success",
            kind: "workloop.done",
            title: `Workloop task done: ${task.code}`,
            body: `${task.code} (${task.title}) passed all pipeline stages.`,
            taskCode: task.code,
            ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
          })
          return done
        }
        return yield* failTask(task, result.value.blockedReason ?? "stage rejected", { evidence })
      })

    const tick = Effect.fn("HarnessPlugin.tick")(function* () {
      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* expireApprovals()
          const tasks = yield* store.list()
          const running = tasks.filter((task) => task.status === "running")
          let active = false
          for (const task of running) {
            if (!task.sessionID) {
              yield* failTask(task, "session lost before start")
              continue
            }
            const sessionID = task.sessionID as never
            if (isLeaseExpired(task, Date.now())) {
              yield* ctx.session.interrupt({ sessionID, resume: false }).pipe(
                Effect.catchCause(() => Effect.void),
              )
              yield* failTask(task, `worker lease expired (deadline=${leaseDeadline(task)})`)
              continue
            }
            const state = yield* ctx.session
              .context({ sessionID })
              .pipe(
                Effect.map((messages) => ({ ok: true as const, last: messages.at(-1)?.type })),
                Effect.catchCause(() => Effect.succeed({ ok: false as const, last: undefined })),
              )
            if (!state.ok) {
              yield* failTask(task, "session unavailable")
              continue
            }
            if (state.last === "idle") {
              yield* settle(task)
              continue
            }
            active = true
            yield* store.update(task, { heartbeatAt: Date.now() })
          }
          if (active) return
          const task = yield* store.claimNext()
          if (!task) return
          const recent = yield* ctx.session
            .list({ directory, parentID: null, order: "desc", limit: 20, archived: false })
            .pipe(
              Effect.map((page) => page.data),
              Effect.catchCause(() => Effect.succeed([])),
            )
          const modelRef = resolveTaskModel(task.model, recent)
          const created = yield* ctx.session
            .create({
              title: `${task.code} ${task.title}`,
              metadata: { source: WORKLOOP_SESSION_SOURCE, taskID: task.id },
              ...(task.agent === undefined ? {} : { agent: Agent.ID.make(task.agent) }),
              ...(modelRef === undefined ? {} : { model: Model.Ref.parse(modelRef) }),
            })
            .pipe(
              Effect.map((session) => ({ ok: true as const, session })),
              Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause })),
            )
          if (!created.ok) {
            yield* failTask(task, `session create failed: ${Cause.pretty(created.cause)}`)
            return
          }
          const withSession = yield* store.update(task, { sessionID: String(created.session.id) })
          yield* ctx.session.prompt({ sessionID: created.session.id, text: task.brief }).pipe(
            Effect.catchCause((cause) => failTask(withSession, `prompt failed: ${Cause.pretty(cause)}`).pipe(Effect.asVoid)),
          )
        }),
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("harness workloop tick failed", { cause })))
      const autonomy = yield* replenishAutonomy({
        storage,
        store,
        directory,
        dataDirectory: global.data,
        lock,
      }).pipe(
        Effect.catchCause((cause) => {
          return Effect.logWarning("harness autonomy replenish failed", { cause }).pipe(Effect.as(undefined))
        }),
      )
      if (autonomy !== undefined && autonomy.notices.length > 0) {
        yield* Effect.forEach(autonomy.notices, notifyBestEffort, { discard: true })
      }
      if (Date.now() - maintenance.lastAt >= maintenance.intervalMs) {
        const report = yield* maintainHarnessDb({ db: harnessDb, storage, now: Date.now() }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              maintenance.lastAt = Date.now()
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("harness.db maintenance failed", { cause }).pipe(Effect.as(undefined)),
          ),
        )
        if (report !== undefined) {
          if (report.errors.length > 0) {
            yield* Effect.logWarning("harness.db maintenance partial failure", { errors: report.errors })
            yield* notifyBestEffort({
              level: "warning",
              kind: "harness.db.maintenance_failed",
              title: "Harness DB maintenance failed",
              body: report.errors.join("; "),
            })
          }
          if (
            report.backupPath !== undefined ||
            report.pruned.total > 0 ||
            report.cleanup.total > 0 ||
            report.vacuumed
          ) {
            yield* Effect.logInfo("harness.db maintenance", {
              backupPath: report.backupPath,
              pruned: report.pruned,
              cleanup: report.cleanup,
              vacuumed: report.vacuumed,
            })
          }
        }
      }
      const dbEvents = harnessDb.drainEvents()
      for (const event of dbEvents) {
        const body = `${event.message}${event.path === undefined ? "" : `（${event.path}）`}`
        if (event.level === "info") {
          yield* Effect.logInfo("harness.db event", { kind: event.kind, message: event.message })
          continue
        }
        yield* Effect.logWarning("harness.db event", { kind: event.kind, message: event.message })
        yield* notifyBestEffort({
          level: event.level === "warning" ? "warning" : "error",
          kind: event.kind,
          title: `Harness DB: ${event.kind}`,
          body,
        })
      }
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
                return yield* failTask(task, `execution failed: ${event.data.error.message}`)
              if (event.data.reason !== "user") return
              yield* store.blockTask(task, "interrupted by the user")
              yield* notifyBestEffort({
                level: "warning",
                kind: "workloop.blocked",
                title: `Workloop task blocked: ${task.code}`,
                body: `${task.code} was interrupted by the user.`,
                taskCode: task.code,
                ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
              })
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

export const helpers = {
  readProjectMemory,
  writeProjectMemory,
  listProjectMemory,
  searchProjectMemory,
  deleteProjectMemory,
}
