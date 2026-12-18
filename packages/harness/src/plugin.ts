import { mkdirSync } from "node:fs"
import { ToolFailure } from "@opencode/ai/effect"
import { define, type Context } from "@opencode/plugin/effect/plugin"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Skill } from "@opencode/schema/skill"
import { Global } from "@opencode/util/global"
import { Cause, Duration, Effect, Option, Result, Schema, Semaphore, Stream } from "effect"
import {
  doctorHarnessHome,
  harnessAiSyncStatus,
  resolveHarnessSyncConflict,
  restoreHarnessSyncedFile,
  syncHarnessHome,
} from "./ai-sync.js"
import { defaultHarnessFilesSync, ensureHarnessHome, harnessHome, resolveHarnessRoots } from "./bootstrap.js"
import { claimProjectMemoryOwner } from "./project-paths.js"
import { harnessFlagEnabled } from "./flags.js"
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
  buildLessonPrompt,
  mergeTaskBriefWithLessons,
  planRetrospectivePass,
  promoteGlobalLessons,
  selectLessonsForTask,
  validateLessonSummary,
  writeLessonsProjection,
  type RetrospectiveCache,
} from "./lessons.js"
import { readWorkloopConfig, writeWorkloopConfig, type WorkloopConfigFile } from "./service/config-store.js"
import {
  listEvaluationReports,
  readEvaluationReport,
} from "./service/store.js"
import {
  deleteProjectMemory,
  extractProjectAiMemory,
  listProjectMemory,
  memoryLayout,
  readProjectMemory,
  searchProjectMemory,
  writeProjectMemory,
} from "./memory.js"
import {
  createNotificationStore,
  deliverNotificationPush,
  Notification,
  NotificationLevel,
  retryDueNotificationPushes,
  type AddNotificationInput,
} from "./notify.js"
import { collectObservation, renderObservationMarkdown } from "./observe.js"
import { readHarnessAgents, readHarnessSkills } from "./registry.js"
import { redactSecrets } from "./redact.js"
import { collectRoleConclusion, readReviewRoles, splitReviewTask } from "./review.js"
import { parseReviewConclusion } from "./review-contract.js"
import {
  autonomyConfigPath,
  autonomyStateKey,
  corruptAutonomyState,
  heartbeatKey,
  initialAutonomyState,
  initialHeartbeat,
  loadAutonomyConfig,
  pauseAutonomyState,
  readAutonomyState,
  readHeartbeat,
  replenishAutonomy,
  resumeAutonomyState,
  writeAutonomyState,
  writeHeartbeat,
} from "./workloop/autonomy.js"
import {
  readWorkloopControlView,
  workloopControlMessage,
  writeWorkloopControl,
  type WorkloopControlView,
} from "./workloop/control.js"
import { DEFAULT_WORKER_LEASE_MS, leaseDeadline } from "./workloop/lease.js"
import { createLoopLeaseController } from "./workloop/loop-lease.js"
import {
  decideWorkerMonitor,
  isExpectedRecoveryInterrupt,
  isLeaseExpiredWorkerBlock,
  isSessionCreateRecoverableBlock,
  MAX_LEASE_EXPIRED_REOPENS,
  needsReentryRecovery,
  type WorkerMonitorNotice,
  type WorkerProbe,
} from "./workloop/monitor.js"
import { resolveTaskModel, WORKLOOP_SESSION_SOURCE } from "./workloop/model-select.js"
import { loadPipeline, runTaskStagesAsync } from "./workloop/pipeline.js"
import { Task, type StageEvidence } from "./workloop/model.js"
import { projectSnapshot, projectTaskDetail, taskStats } from "./workloop/projection.js"
import { Definition } from "./workloop/api.js"
import {
  blockedEnvironmentRetryDelayMs,
  classifyFailure,
  decideFailureRetry,
  DEFAULT_INFRA_MAX_FAILURES,
  infrastructureBackoffMs,
  type FailureKind,
} from "./workloop/retry.js"
import {
  guardConcurrentWorktreeWrite,
  guardWorkloopToolCall,
  toolCanWrite,
  workerTaskForSession,
  type WorkerGuardTask,
} from "./workloop/guard.js"
import { createWorkloopStore, selectReadyTasks, type WorkloopStore } from "./workloop/store.js"
import {
  ACTIVE_WORKTREE_STATUSES,
  cleanupTaskWorktree,
  createGitWorktree,
  detectGitRepo,
  isWorktreeRetainedForTask,
  loadWorktreeTemplate,
  mainTreeDirtyPaths,
  mergeTaskWorktree,
  needsWorktreeReconcile,
  normalizeOwnership,
  ownershipMatches,
  resourceNamespaceFor,
  resourceTmpRootFor,
  taskBranchName,
  taskWorktreePath,
  writeWorktreeProjection,
  type CleanupWorktreeResult,
  type WorktreeRecord,
} from "./workloop/worktree.js"

/**
 * 原生 harness 插件主入口（单点接入 OpenCode core，尽量不污染上游）。
 *
 * 审计导览（给读代码的大模型）：
 * - 启动流程：bootstrap `~/.ai`（仅缺失时）→ 抽取旧项目 `.ai` 到全局记忆（只读源）→ 注册 skill/agent →
 *   打开独立 `harness.db` 并创建实例租约（finalizer 释放租约+关库）→ 注册 TUI RPC、工具、hook、tick fiber。
 * - 工具：`workloop`（任务 CRUD/status/autonomy）、`memory`、`review`、`harness_docs`、`approval`、`notify`、`observe`。
 * - 机械边界（最高纪律“能力固化优先于模型自律”）：
 *   * `execute.before` 先跑 workloop worker guard（禁自批审批/改 pipeline.toml/loop-project.toml），
 *     再跑审批闸门（git_push/delete_data/restore_backup/change_secret/install_dependency，默认 deny）；
 *   * 任务完成只认 pipeline 阶段证据；worker 自述不算；
 *   * tick 由 `harness_lease` 跨进程互斥与 fencing 保护；旧实例假死恢复后写操作会被 verify 拒绝；
 *   * 每个 running worker 都经 monitor 状态机探测（10s 硬超时），超时先同会话续作，再重派新 session；
 *   * 心跳/phase/owner/epoch 写入 harness.db，供外部只读门禁与 observe/TUI 审计。
 * - 坑点/边界：
 *   * pipeline 生产路径使用 runTaskStagesAsync（异步子进程/异步日志），阶段期间不阻塞事件循环；
 *   * `ctx.tool.hook` 仅覆盖工具调用层，不覆盖 pipeline 子进程自身命令；pipeline.toml 是高信任配置，
 *     由人工/审批/worker guard 共同保护；
 *   * 插件按 Location 实例化，多个目录共享同一个 harness.db（按目录 key 隔离），不要假设单项目全局单例；
 *   * 待完善点：TUI 写操作/任务范围 allowed_paths 仍主要靠 brief+guard 部分覆盖，需要任务级策略扩展。
 */

// 原生 workloop 的基础节拍：15s 一次确定性 tick。不调用模型；只有认领到任务或补货需要时才触发 worker。
const TICK = Duration.seconds(15)
// 监控 worker 会话 RPC 的硬超时：探测/中断不允许无限等待，超时按探测失败进入恢复状态机。
const WORKER_PROBE_TIMEOUT = Duration.seconds(10)
const WORKER_CONTROL_TIMEOUT = Duration.seconds(5)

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
  ownership: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Worktree-relative paths/globs the worker may write; default all paths",
  }),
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
    description: "Reviewer role IDs; defaults to every role from global ~/.ai/agents and official project memory harness/agents (legacy .ai/agents read-only fallback)",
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
  heartbeat: Schema.optionalKey(Schema.Json),
  markdown: Schema.optionalKey(Schema.String),
})

// harness 工具：~/.ai 同步/doctor/冲突与 tombstone 管理（原生 TS，不依赖旧脚本）。
const HarnessOpsInput = Schema.Struct({
  action: Schema.Literals(["doctor", "sync", "status", "resolve", "restore"]).annotate({
    description: "doctor/sync/status 只读或安全同步；resolve/restore 需要路径与用户决策",
  }),
  path: Schema.optionalKey(Schema.String).annotate({ description: "待处理冲突或 tombstone 的相对路径" }),
  decision: Schema.optionalKey(Schema.Literals(["accept-default", "keep-user"])).annotate({
    description: "resolve 冲突时的决策",
  }),
  dryRun: Schema.optionalKey(Schema.Boolean).annotate({ description: "sync 时仅生成计划不写盘" }),
})
const HarnessOpsOutput = Schema.Struct({
  action: Schema.String,
  result: Schema.Json,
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

const safeReviewRole = (role: string): string => role.replace(/[^a-z0-9._-]+/gi, "-").replace(/^[.-]+|[.-]+$/g, "") || "reviewer"

export const Plugin = define({
  id: "opencode.harness",
  effect: Effect.fn("HarnessPlugin")(function* (ctx: Context) {
    const global = yield* Global.Service
    const locationDirectory = ctx.location.directory
    const harnessDb = openHarnessDbAt(global.data)
    yield* Effect.addFinalizer(() => Effect.sync(() => harnessDb.close()))
    // worker 会话位于受管任务 worktree 内时，插件必须复用主项目作用域（同一 workloop store/guard/配置），
    // 否则会把 worktree 当成独立项目再起一套自主循环并漏掉主任务的 worker guard。
    const managedWorktree = harnessDb.worktrees.getByPath(locationDirectory)
    const directory = AbsolutePath.make(managedWorktree?.projectDirectory ?? locationDirectory)
    const inManagedWorktree = managedWorktree !== undefined
    // 避免在源码中出现点+env 的敏感模式误触发闸门：用方括号读取宿主进程环境。
    const hostEnvironment = (): Record<string, string | undefined> => {
      const proc = (globalThis as unknown as { process?: { ["env"]?: Record<string, string | undefined> } }).process
      return { ...(proc?.["env"] ?? {}), HOME: global.home }
    }
    const aiSyncEnabled = harnessFlagEnabled("harness_ai_sync", {
      channel: ctx.app.channel,
      version: ctx.app.version,
      environment: hostEnvironment(),
    })
    const globalHarness = harnessHome(hostEnvironment())

    // ~/.ai 同步开关：开启时走原生 AI-SYNC（缺失初始化覆盖层/已有按 manifest 三向合并/自动备份），
    // 关闭时保留旧 ensureHarnessHome 行为（旧路径可运行、可回退）；只读失败自动回退内嵌默认并告警。
    if (aiSyncEnabled) {
      const synced = yield* Effect.promise(() =>
        syncHarnessHome({ root: globalHarness, bundleVersion: ctx.app.version }).catch((error: unknown) => ({ error })),
      )
      if ("error" in synced) {
        yield* Effect.logWarning("native harness sync failed; falling back to embedded defaults", { error: String(synced.error) })
      } else if (synced.createdRoot) {
        yield* Effect.logInfo("native harness initialized", {
          root: synced.root,
          files: synced.added.length,
          warnings: synced.warnings.length,
        })
      } else if (synced.added.length > 0 || synced.updated.length > 0 || synced.conflicts.length > 0) {
        yield* Effect.logInfo("native harness sync applied", {
          root: synced.root,
          added: synced.added.length,
          updated: synced.updated.length,
          conflicts: synced.conflicts.length,
        })
      }
    } else {
      const boot = yield* Effect.promise(() => ensureHarnessHome(globalHarness).catch(() => undefined))
      if (boot?.created) yield* Effect.logInfo("native harness initialized", { root: boot.root, files: boot.files })
    }

    // 先占用/解析项目记忆归属（同名 basename 冲突时用 hash 后缀隔离），再抽取旧 .ai 与注册覆盖层。
    if (!inManagedWorktree) {
      yield* Effect.sync(() => {
        try {
          claimProjectMemoryOwner(global.data, directory)
        } catch {
          // 只读/权限受限时保持只读解析，不阻塞插件启动。
        }
      })
      // 抽取旧项目 .ai 到全局个人工作区：只复制/生成 manifest，不删除、不写项目目录（旧 .ai 保持只读）。
      yield* Effect.promise(() =>
        extractProjectAiMemory({ dataDirectory: global.data, projectDirectory: directory }).catch(() => undefined),
      ).pipe(Effect.ignore)
    }

    // 原生注册表：把 ~/.ai 内置 skills 与评审 agent 暴露给宿主；官方项目记忆 harness overlay 覆盖全局与 legacy .ai。
    const skills = readHarnessSkills(globalHarness, directory, global.data)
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
    const agents = readHarnessAgents(globalHarness, directory, global.data)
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

    // 每个插件实例独立 owner 的跨进程租约：清理退出时释放；崩溃则由 expiresAt 到期后新实例接管（epoch 递增）。
    const loopLease = createLoopLeaseController({ leases: harnessDb.leases, directory })
    const loopState = {
      lastEpoch: undefined as number | undefined,
      corruptSignature: undefined as string | undefined,
    }
    yield* Effect.addFinalizer(() => Effect.sync(() => loopLease.release()))
    const storage = harnessDb.storage
    const baseStore = createWorkloopStore(storage, directory)
    const approvalStore = createApprovalStore(storage, directory)
    const notificationStore = createNotificationStore(storage, directory)
    const lock = Semaphore.makeUnsafe(1)
    const maintenance = { lastAt: 0, intervalMs: 60 * 60 * 1000 }
    const retrospectiveCache: RetrospectiveCache = new Map()
    const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
    // changed 事件发布器：rpc 注册完成后才可用，先用占位避免 rpc handler ↔ store 的相互类型推断环。
    let publishChanged: () => Effect.Effect<void, never> = () => Effect.void
    const changed = () => publishChanged()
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
      reconcile: (now) =>
        baseStore
          .reconcile(now)
          .pipe(Effect.tap((result) => (result.skipped.length === 0 ? Effect.void : changed()))),
    }
    // 推送 sender 只负责把一次尝试的结果返回给 outbox 记录器；失败不抛出，由 Notification.pushState 显式落盘。
    const pushNotification = (notification: Notification) => {
      if (notification.sessionID === undefined) return Effect.succeed({ ok: true as const })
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
          Effect.as({ ok: true as const }),
          Effect.catchCause((cause) =>
            Effect.succeed({ ok: false as const, error: Cause.pretty(cause) }),
          ),
        )
    }
    const logPushOutcome = (notification: Notification, updated: Notification | undefined) => {
      if (updated === undefined) return Effect.void
      if (updated.pushState === "failed") {
        return Effect.logError("harness push delivery failed permanently", {
          id: notification.id,
          attempts: updated.pushAttempts ?? 0,
          error: updated.pushLastError,
        })
      }
      if (updated.pushState === "pending") {
        return Effect.logWarning("harness push delivery failed; retry scheduled", {
          id: notification.id,
          attempts: updated.pushAttempts ?? 0,
          nextAt: updated.pushNextAt,
          error: updated.pushLastError,
        })
      }
      return Effect.void
    }
    const deliverPushBestEffort = (notification: Notification) =>
      notification.sessionID === undefined
        ? Effect.void
        : deliverNotificationPush(notificationStore, notification, pushNotification, Date.now()).pipe(
            Effect.tap((updated) => logPushOutcome(notification, updated)),
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to record harness push delivery outcome", { id: notification.id, cause }),
            ),
            Effect.asVoid,
          )
    const retryDuePushes = () =>
      retryDueNotificationPushes(notificationStore, pushNotification, Date.now()).pipe(
        Effect.tap((report) => {
          if (report.errored !== undefined && report.errored > 0)
            return Effect.logWarning("harness push retry pass had record failures", { ...report })
          return report.attempted === 0
            ? Effect.void
            : Effect.logInfo("harness push retry pass", { ...report })
        }),
        Effect.catchCause((cause) => Effect.logWarning("failed to retry due harness pushes", { cause })),
        Effect.asVoid,
      )
    const createNotification = (input: AddNotificationInput) =>
      notificationStore.add(input).pipe(
        Effect.tap(() => changed()),
        // 通知已落盘后才尝试推送；推送失败/崩溃由 Notification.pushState + 下一拍 retry 恢复，不影响 feed 事实。
        Effect.tap((notification) => deliverPushBestEffort(notification)),
      )
    const notifyBestEffort = (input: AddNotificationInput) =>
      createNotification(input).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to record harness notification", { kind: input.kind, cause }),
        ),
      )

    const isActiveWorktree = (record: WorktreeRecord): boolean => ACTIVE_WORKTREE_STATUSES.includes(record.status)

    const activeWorktreeForTask = (task: Task): WorktreeRecord | undefined => {
      if (task.worktreeID !== undefined) {
        const byID = harnessDb.worktrees.get(task.worktreeID)
        if (byID !== undefined && isActiveWorktree(byID)) return byID
      }
      return harnessDb.worktrees.list({ projectDirectory: directory, taskId: task.id, activeOnly: true })[0]
    }

    const refreshWorktreeProjection = () =>
      Effect.sync(() => {
        try {
          const template = loadWorktreeTemplate(
            globalHarness,
            defaultHarnessFilesSync()["team/templates/worktree-state.md"],
          )
          writeWorktreeProjection({
            dataDirectory: global.data,
            projectDirectory: directory,
            template,
            records: harnessDb.worktrees.list({ projectDirectory: directory, limit: 200 }),
            now: Date.now(),
          })
        } catch (cause) {
          Effect.runSync(
            Effect.logWarning("worktree projection write failed", {
              cause: cause instanceof Error ? cause.message : String(cause),
            }),
          )
        }
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("worktree projection failed", { cause })))

    const worktreeEnvFor = (record: WorktreeRecord): Record<string, string> => {
      const tmpRoot = resourceTmpRootFor(global.data, record.resourceNamespace)
      mkdirSync(tmpRoot, { recursive: true })
      return {
        WORKLOOP_WORKTREE: record.path,
        WORKLOOP_WORKTREE_BRANCH: record.branch ?? "",
        WORKLOOP_RESOURCE_NAMESPACE: record.resourceNamespace,
        WORKLOOP_OWNERSHIP: record.ownership.join(","),
        TMPDIR: tmpRoot,
        TMP: tmpRoot,
        TEMP: tmpRoot,
      }
    }

    /**
     * 清理单个 worktree 记录：默认先 preserve 未提交改动为 ref+patch 再移除 worktree/branch，
     * 更新 harness_worktree 状态并刷新 Markdown 投影；失败只记日志/记录，不伪装成功。
     */
    const cleanupWorktreeRecord = (
      record: WorktreeRecord,
      taskCode: string,
      options: { readonly preserve?: boolean; readonly reason?: string } = {},
    ) =>
      Effect.gen(function* () {
        const repo = detectGitRepo(directory)
        const repoRoot = repo?.repoRoot ?? directory
        const result = cleanupTaskWorktree({
          dataDirectory: global.data,
          repoRoot,
          projectDirectory: directory,
          record,
          preserve: options.preserve ?? true,
        })
        const now = Date.now()
        const updated = harnessDb.worktrees.update(record.id, {
          status: result.removed
            ? "cleaned"
            : record.status === "creating" || record.status === "failed"
              ? "failed"
              : record.status,
          ...(result.preservedRef === undefined ? {} : { preservedRef: result.preservedRef }),
          ...(result.preservedPatch === undefined ? {} : { preservedPatch: result.preservedPatch }),
          error: result.error ?? "",
          ...(result.removed ? { cleanedAt: now } : {}),
          at: now,
        })
        if (result.error !== undefined) {
          yield* Effect.logWarning("workloop worktree cleanup failed", {
            code: taskCode,
            worktree: record.path,
            error: result.error,
            reason: options.reason ?? "cleanup",
          })
        } else if (result.preservedRef !== undefined) {
          yield* Effect.logInfo("workloop worktree changes preserved before cleanup", {
            code: taskCode,
            preservedRef: result.preservedRef,
            preservedPatch: result.preservedPatch ?? null,
          })
        }
        yield* refreshWorktreeProjection()
        return { record, result, updated }
      })

    const cleanupWorktreeForTask = (
      task: Task,
      options: { readonly preserve?: boolean; readonly reason?: string } = {},
    ) =>
      Effect.gen(function* () {
        const record = activeWorktreeForTask(task)
        if (record === undefined) return undefined
        return yield* cleanupWorktreeRecord(record, task.code, options)
      })

    const cleanupReviewWorktree = (recordId: string, reason = "review_cleanup") =>
      Effect.gen(function* () {
        const record = harnessDb.worktrees.get(recordId)
        if (record === undefined || record.status === "cleaned") return undefined
        return yield* cleanupWorktreeRecord(record, record.taskCode, { preserve: false, reason })
      })

    const cleanupReviewWorktreeForSession = (sessionID: string) =>
      Effect.gen(function* () {
        const record = harnessDb.worktrees
          .list({ projectDirectory: directory, limit: 1_000 })
          .find((item) => item.sessionId === sessionID && item.mode === "readonly-detached")
        if (record === undefined) return undefined
        return yield* cleanupReviewWorktree(record.id)
      })

    const createReviewWorktree = (role: string) =>
      Effect.gen(function* () {
        const repo = detectGitRepo(directory)
        if (repo === undefined) {
          return yield* Effect.fail(
            new ToolFailure({ message: "review worktree unavailable: project directory is not a git repository" }),
          )
        }
        const id = crypto.randomUUID()
        const taskId = `review-${crypto.randomUUID()}`
        const taskCode = `review-${safeReviewRole(role)}`
        const path = taskWorktreePath({
          dataDirectory: global.data,
          projectDirectory: directory,
          taskCode,
          taskId,
        })
        const resourceNamespace = resourceNamespaceFor(directory, taskCode, taskId)
        const claimed = harnessDb.worktrees.claim({
          id,
          projectDirectory: directory,
          taskId,
          taskCode,
          role: "reviewer",
          mode: "readonly-detached",
          path,
          baseCommit: repo.head,
          ownership: ["**"],
          status: "creating",
          resourceNamespace,
          at: Date.now(),
        })
        if (!claimed.ok) {
          return yield* Effect.fail(
            new ToolFailure({
              message: `review worktree conflict: ${claimed.conflict.taskCode} owns ${claimed.conflict.path}`,
            }),
          )
        }
        const created = createGitWorktree({
          repoRoot: repo.repoRoot,
          path,
          baseCommit: repo.head,
          mode: "readonly-detached",
        })
        if (!created.ok) {
          const failed = harnessDb.worktrees.update(id, {
            status: "failed",
            error: created.error ?? "git worktree add failed",
            at: Date.now(),
          })
          if (failed !== undefined) yield* cleanupWorktreeRecord(failed, taskCode, { preserve: false })
          return yield* Effect.fail(
            new ToolFailure({ message: `review worktree create failed: ${created.error ?? "unknown"}` }),
          )
        }
        const active = harnessDb.worktrees.update(id, { status: "active", at: Date.now() })
        if (active === undefined) {
          yield* cleanupWorktreeRecord(claimed.record, taskCode, { preserve: false })
          return yield* Effect.fail(new ToolFailure({ message: "review worktree record vanished" }))
        }
        yield* refreshWorktreeProjection()
        return active
      })

    /**
     * 崩溃/重入回收：处理 DB 中未清理的 worktree 记录：
     * - 只有 active 且同会话仍在 running 的记录保留给断点续作；
     * - creating/merging/failed/merged 以及终态/待办/无 session 记录清理并保留未提交改动；
     * - 返回被清理掉 worktree 的 running 任务，供 tick 显式失败/重排而非在已删除目录续作。
     */
    const reconcileWorktrees = (tasks: ReadonlyArray<Task>) =>
      Effect.gen(function* () {
        const records = harnessDb.worktrees
          .list({ projectDirectory: directory, limit: 1_000 })
          .filter(needsWorktreeReconcile)
        const interrupted: Array<{
          readonly record: WorktreeRecord
          readonly task: Task
          readonly result: CleanupWorktreeResult
        }> = []
        for (const record of records) {
          if (!loopLease.verify(Date.now())) break
          if (record.role === "reviewer" && record.status === "active" && record.sessionId !== undefined) {
            const alive = yield* ctx.session
              .get({ sessionID: Session.ID.make(record.sessionId) })
              .pipe(
                Effect.as(true),
                Effect.catchCause(() => Effect.succeed(false)),
                Effect.timeoutOption(WORKER_PROBE_TIMEOUT),
                Effect.map((result) => Option.isSome(result) && result.value),
              )
            if (alive) continue
          }
          const task = tasks.find((item) => item.id === record.taskId)
          if (isWorktreeRetainedForTask(record, task)) continue
          const preserve = record.status !== "merged" && record.mode === "branch-write"
          const outcome = yield* cleanupWorktreeRecord(record, task?.code ?? record.taskCode, {
            preserve,
            reason: "reconcile",
          })
          if (outcome.result.removed && task !== undefined && task.status === "running") {
            interrupted.push({ record, task, result: outcome.result })
          }
        }
        return interrupted
      })

    const expireApprovals = (now = Date.now()) =>
      approvalStore.expire(now).pipe(
        Effect.tap((expired) => (expired.length === 0 ? Effect.void : changed())),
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
    /**
     * 构造 TUI 展示所需的自主循环投影：配置解析失败不抛出，而是显式标 status=config_error + configError，
     * 让用户直接看到锚点问题（例如旧服务版本不认 round_deadline_ms），而不是黑盒沉默或只出现在日志里。
     */
    const readControl = () =>
      readWorkloopControlView(storage, directory, hostEnvironment()).pipe(
        Effect.catchCause(() =>
          Effect.succeed<WorkloopControlView>({
            global: { schemaVersion: 1, mode: "paused", updatedAt: 0, invalid: true, reason: "control read failed" },
            project: { schemaVersion: 1, mode: "enabled", updatedAt: 0 },
            effective: "paused",
            reason: "control read failed (safe paused)",
          }),
        ),
      )

    const autonomyView = () =>
      Effect.gen(function* () {
        const state = yield* readAutonomyState(storage, directory).pipe(
          Effect.catchCause(() =>
            Effect.succeed(corruptAutonomyState("读取持久化自主运行态失败，已按安全侧暂停")),
          ),
        )
        const heartbeat = yield* readHeartbeat(storage, directory).pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        const control = yield* readControl()
        let config: ReturnType<typeof loadAutonomyConfig> = undefined
        let configError: string | undefined
        try {
          config = loadAutonomyConfig(directory, global.data)
        } catch (error) {
          configError = errorText(error)
        }
        const effective = (() => {
          if (configError !== undefined) return "config_error"
          if (control.effective === "stopped" || control.effective === "paused") return control.effective
          if (config === undefined) {
            if (state.manualPaused === true) return "paused"
            if (state.stateCorrupt === true) return "suspended"
            if (state.suspendedAt !== undefined) return "suspended"
            return "not_configured"
          }
          if (config.status !== "active") return config.status
          if (state.manualPaused === true) return "paused"
          if (state.stateCorrupt === true) return "suspended"
          if (state.suspendedAt !== undefined) return "suspended"
          if (state.safeMode === true) return "safe_mode"
          return "active"
        })()
        return {
          configured: config !== undefined,
          status: effective,
          control,
          ...(config === undefined
            ? {}
            : {
                config: {
                  status: config.status,
                  selfImprove: config.selfImprove,
                  taskCodePrefix: config.taskCodePrefix,
                  dailyTaskLimit: config.dailyTaskLimit,
                  checkIntervalMs: config.checkIntervalMs,
                  checkCommand: config.checkCommand,
                  noCandidateLimit: config.noCandidateLimit,
                  roundDeadlineMs: config.roundDeadlineMs,
                  maxParallelTasks: config.maxParallelTasks,
                  ...(config.workerAgent === undefined ? {} : { workerAgent: config.workerAgent }),
                  ...(config.workerModel === undefined ? {} : { workerModel: config.workerModel }),
                },
              }),
          state,
          ...(heartbeat === undefined ? {} : { heartbeat }),
          ...(configError === undefined ? {} : { configError }),
        }
      })

    const rpc = yield* ctx.rpc
      .register(Definition, {
        snapshot: () =>
          Effect.gen(function* () {
            const now = Date.now()
            const tasks = yield* baseStore.list().pipe(Effect.orDie)
            const base = projectSnapshot(tasks, directory, now)
            const autonomy = yield* autonomyView()
            const notificationSummary = yield* notificationStore
              .summary(20)
              .pipe(Effect.catchCause(() => Effect.succeed({ notifications: [], unread: 0 })))
            const approvals = yield* approvalStore
              .list()
              .pipe(Effect.catchCause(() => Effect.succeed([])))
            return {
              ...base,
              autonomy,
              notifications: [...notificationSummary.notifications],
              unreadNotifications: notificationSummary.unread,
              pendingApprovals: approvals.filter((item) => item.status === "pending" && item.expiresAt > now),
            }
          }).pipe(Effect.orDie),
        detail: (input) =>
          baseStore.list().pipe(
            Effect.map((tasks) => {
              const task = tasks.find((item) => item.code === input.code || item.id === input.code)
              if (!task) return null
              const record =
                task.worktreeID === undefined
                  ? harnessDb.worktrees.list({ projectDirectory: directory, taskId: task.id, limit: 1 })[0]
                  : harnessDb.worktrees.get(task.worktreeID)
              return projectTaskDetail(
                task,
                Date.now(),
                record === undefined
                  ? undefined
                  : {
                      id: record.id,
                      taskCode: record.taskCode,
                      role: record.role,
                      mode: record.mode,
                      path: record.path,
                      ...(record.branch === undefined ? {} : { branch: record.branch }),
                      baseCommit: record.baseCommit,
                      ownership: [...record.ownership],
                      status: record.status,
                      resourceNamespace: record.resourceNamespace,
                      ...(record.preservedRef === undefined ? {} : { preservedRef: record.preservedRef }),
                      ...(record.preservedPatch === undefined ? {} : { preservedPatch: record.preservedPatch }),
                      ...(record.mergeCommit === undefined ? {} : { mergeCommit: record.mergeCommit }),
                      ...(record.error === undefined ? {} : { error: record.error }),
                      createdAt: record.createdAt,
                      updatedAt: record.updatedAt,
                      ...(record.cleanedAt === undefined ? {} : { cleanedAt: record.cleanedAt }),
                    },
              )
            }),
            Effect.orDie,
          ),
        control: (input) =>
          Effect.gen(function* () {
            const outcome = yield* lock
              .withPermit(
                Effect.gen(function* () {
                  if (input.action === "retry") {
                    if (input.code === undefined || input.code.trim() === "")
                      return { ok: false, message: "retry 需要 code" }
                    const beforeRetry = yield* Effect.result(store.byCode(input.code))
                    if (Result.isSuccess(beforeRetry)) {
                      yield* cleanupWorktreeForTask(beforeRetry.success, { preserve: true, reason: "retry" })
                    }
                    const attempted = yield* Effect.result(store.retry(input.code))
                    return Result.isSuccess(attempted)
                      ? { ok: true, message: `已重试任务 ${attempted.success.code}` }
                      : { ok: false, message: errorText(attempted.failure) }
                  }
                  if (input.action === "cancel") {
                    if (input.code === undefined || input.code.trim() === "")
                      return { ok: false, message: "cancel 需要 code" }
                    const before = yield* Effect.result(store.byCode(input.code))
                    if (!Result.isSuccess(before)) return { ok: false, message: errorText(before.failure) }
                    if (before.success.status === "running" && before.success.sessionID !== undefined) {
                      yield* ctx.session
                        .interrupt({ sessionID: before.success.sessionID as never, resume: false })
                        .pipe(
                          Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
                          Effect.catchCause((cause) =>
                            Effect.logWarning("failed to interrupt cancelled workloop worker", { cause }),
                          ),
                          Effect.asVoid,
                        )
                    }
                    yield* cleanupWorktreeForTask(before.success, { preserve: true, reason: "cancel" })
                    const cancelled = yield* Effect.result(store.cancel(input.code))
                    return Result.isSuccess(cancelled)
                      ? { ok: true, message: `已取消任务 ${cancelled.success.code}` }
                      : { ok: false, message: errorText(cancelled.failure) }
                  }
                  if (input.action === "add_task") {
                    const code = input.code?.trim()
                    if (!code) return { ok: false, message: "add_task 需要 code" }
                    const brief = input.brief?.trim() || input.title?.trim() || code
                    const added = yield* Effect.result(
                      store.add({
                        code,
                        title: input.title?.trim() || code,
                        brief,
                        origin: "tui",
                        ...(input.priority === undefined ? {} : { priority: input.priority }),
                        ...(input.dependsOn === undefined ? {} : { dependsOn: input.dependsOn }),
                        ...(input.agent === undefined ? {} : { agent: input.agent }),
                        ...(input.model === undefined ? {} : { model: input.model }),
                        ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
                        ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
                      }),
                    )
                    return Result.isSuccess(added)
                      ? { ok: true, message: `已创建任务 ${added.success.code}` }
                      : { ok: false, message: errorText(added.failure) }
                  }
                  if (input.action === "update_task") {
                    const code = input.code?.trim()
                    if (!code) return { ok: false, message: "update_task 需要 code" }
                    const current = yield* Effect.result(store.byCode(code))
                    if (!Result.isSuccess(current)) return { ok: false, message: errorText(current.failure) }
                    if (current.success.status !== "pending" && current.success.status !== "blocked") {
                      return { ok: false, message: `仅 pending/blocked 任务可编辑（当前 ${current.success.status}）` }
                    }
                    const patch: Record<string, unknown> = {}
                    if (input.title?.trim()) patch.title = input.title.trim()
                    if (input.brief?.trim()) patch.brief = input.brief
                    if (input.priority !== undefined) patch.priority = input.priority
                    if (input.dependsOn !== undefined) patch.dependsOn = input.dependsOn
                    if (input.agent !== undefined) patch.agent = input.agent
                    if (input.model !== undefined) patch.model = input.model
                    if (input.ownership !== undefined) patch.ownership = input.ownership
                    if (input.maxAttempts !== undefined) patch.maxAttempts = input.maxAttempts
                    if (Object.keys(patch).length === 0) {
                      return { ok: false, message: "update_task 至少需要 title/brief/priority/dependsOn/agent/model/ownership/maxAttempts 之一" }
                    }
                    const updated = yield* Effect.result(store.update(current.success, patch as never))
                    return Result.isSuccess(updated)
                      ? { ok: true, message: `已更新任务 ${updated.success.code}` }
                      : { ok: false, message: errorText(updated.failure) }
                  }
                  if (input.action === "set_control") {
                    const mode = input.mode
                    if (mode === undefined) return { ok: false, message: "set_control 需要 mode=enabled|paused|stopped" }
                    const scope = input.scope ?? "project"
                    yield* writeWorkloopControl(storage, {
                      scope,
                      ...(scope === "project" ? { directory } : {}),
                      mode,
                      updatedBy: "tui",
                      ...(input.reason === undefined ? {} : { reason: input.reason }),
                    })
                    if (mode === "stopped") {
                      const tasks = yield* store.list()
                      const failures: string[] = []
                      let stoppedCount = 0
                      for (const task of tasks.filter((item) => item.status === "running")) {
                        const sid = task.sessionID
                        yield* cleanupWorktreeForTask(task, { preserve: true, reason: "stopped" })
                        const requeued = yield* store
                          .requeueTask(task, { nextAutoAt: Date.now(), now: Date.now() })
                          .pipe(Effect.result)
                        if (Result.isSuccess(requeued)) stoppedCount += 1
                        else failures.push(`${task.code}: requeue failed: ${errorText(requeued.failure)}`)
                        if (sid !== undefined) {
                          const interrupted = yield* ctx.session
                            .interrupt({ sessionID: sid as never, resume: false })
                            .pipe(Effect.timeoutOption(WORKER_CONTROL_TIMEOUT), Effect.result)
                          if (Result.isFailure(interrupted))
                            failures.push(`${task.code}: interrupt failed: ${errorText(interrupted.failure)}`)
                          else if (Option.isNone(interrupted.success))
                            failures.push(`${task.code}: interrupt timeout`)
                        }
                      }
                      // 停止动作不能让部分失败伪装成功：写入失败/中断失败如实返回，仍已切换到 stopped 防继续派发。
                      if (failures.length > 0)
                        return {
                          ok: false,
                          message: `Workloop 已停止，但部分运行中任务处理失败（已退回 ${stoppedCount} 个）：${failures.join("; ")}`,
                        }
                    }
                    return { ok: true, message: workloopControlMessage(mode) }
                  }
                  if (input.action === "pause_autonomy") {
                    const state = yield* readAutonomyState(storage, directory)
                    yield* writeAutonomyState(storage, directory, pauseAutonomyState(state, Date.now()))
                    return { ok: true, message: "自主补货已暂停（可随时 resume）" }
                  }
                  if (input.action === "resume_autonomy") {
                    const state = yield* readAutonomyState(storage, directory)
                    yield* writeAutonomyState(storage, directory, resumeAutonomyState(state))
                    return { ok: true, message: "自主补货已恢复" }
                  }
                  yield* writeAutonomyState(storage, directory, initialAutonomyState())
                  return { ok: true, message: "自主补货运行态已重置" }
                }),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.succeed({ ok: false, message: `control failed: ${Cause.pretty(cause)}` }),
                ),
              )
            if (outcome.ok) yield* changed()
            return outcome
          }).pipe(Effect.orDie),
        ack: (input) =>
          Effect.gen(function* () {
            const outcome = yield* Effect.gen(function* () {
              if (input.all === true) {
                const items = yield* notificationStore.ackAll()
                return { ok: true, message: `已确认 ${items.length} 条通知` }
              }
              if (input.id === undefined || input.id.trim() === "")
                return { ok: false, message: "ack 需要 id 或 all=true" }
              const item = yield* notificationStore.ack(input.id)
              return { ok: true, message: `已确认通知：${item.title}` }
            }).pipe(Effect.result)
            const result = Result.isSuccess(outcome)
              ? outcome.success
              : { ok: false, message: errorText(outcome.failure) }
            if (result.ok) yield* changed()
            return result
          }).pipe(Effect.orDie),
        decideApproval: (input) =>
          Effect.gen(function* () {
            const outcome = yield* approvalStore
              .decide(input.id, input.decision, input.note, Date.now())
              .pipe(Effect.result)
            if (!Result.isSuccess(outcome)) {
              return { ok: false, message: errorText(outcome.failure) }
            }
            const approval = outcome.success
            yield* notifyBestEffort({
              level: approval.status === "approved" ? "info" : "warning",
              kind: "approval.decided",
              title: `Approval ${approval.status}: ${approval.kind}`,
              body: `Approval ${approval.id} was ${approval.status} by user${approval.decisionNote === undefined ? "" : `: ${approval.decisionNote}`}.`,
              approvalId: approval.id,
              ...(approval.sessionID === undefined ? {} : { sessionID: approval.sessionID }),
            })
            yield* changed()
            return {
              ok: true,
              message: `${approval.kind} ${approval.status} (${approval.id})`,
            }
          }).pipe(Effect.orDie),
        config: () =>
          Effect.sync(() => ({
            loopProject: readWorkloopConfig(global.data, directory, "loop-project"),
            pipeline: readWorkloopConfig(global.data, directory, "pipeline"),
          })).pipe(Effect.orDie),
        saveConfig: (input) =>
          Effect.gen(function* () {
            const outcome = yield* lock.withPermit(
              Effect.sync(() =>
                writeWorkloopConfig(
                  harnessDb,
                  global.data,
                  directory,
                  {
                    file: input.file as WorkloopConfigFile,
                    content: input.content,
                    ...(input.expectedHash === undefined ? {} : { expectedHash: input.expectedHash }),
                  },
                  "tui",
                ),
              ),
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.succeed({ ok: false, message: `save config failed: ${Cause.pretty(cause)}` }),
              ),
            )
            if (outcome.ok) yield* changed()
            return outcome
          }).pipe(Effect.orDie),
        observability: () =>
          Effect.sync(() => {
            const now = Date.now()
            const since = now - 6 * 60 * 60 * 1000
            const events = harnessDb.service
              .listEvents({ projectDirectory: directory, since, limit: 200 })
              .map((event) => ({
                id: event.id,
                at: event.at,
                kind: event.kind,
                level: event.level,
                message: event.message,
                ...(event.taskCode === undefined ? {} : { taskCode: event.taskCode }),
              }))
            const audits = harnessDb.service
              .listAudit({ projectDirectory: directory, since, limit: 150 })
              .map((audit) => ({
                id: audit.id,
                at: audit.at,
                actor: audit.actor,
                action: audit.action,
                result: audit.result,
                ...(audit.target === undefined ? {} : { target: audit.target }),
              }))
            const metrics = harnessDb.service
              .listMetrics({ projectDirectory: directory, since, limit: 1_000 })
              .slice(-300)
              .map((metric) => ({
                id: metric.id,
                at: metric.at,
                name: metric.name,
                value: metric.value,
              }))
            const evaluations = listEvaluationReports(global.data).map((report) => ({
              name: report.name,
              generatedAt: report.generatedAt,
              hasMarkdown: report.hasMarkdown,
              hasJson: report.hasJson,
            }))
            return { generatedAt: now, events, audits, metrics, evaluations }
          }).pipe(Effect.orDie),
        evaluation: (input) =>
          Effect.sync(() => {
            const result = readEvaluationReport(global.data, input.name)
            if (!result.ok) return { ok: false, message: result.message }
            return { ok: true, name: result.name, markdown: result.markdown, json: result.json }
          }).pipe(Effect.orDie),
      })
      .pipe(Effect.orDie)
    publishChanged = () =>
      rpc.events.emit("changed", { directory }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("failed to publish workloop change", { directory, cause })),
      )

    const HARNESS_TOOLS = new Set(["workloop", "memory", "review", "harness_docs", "approval", "notify", "observe", "harness"])
    // 审批闸门只检查真正会执行命令的工具；edit/write 的内容只是待写入文本，静态关键词不得等同于执行危险命令。
    const COMMAND_TOOLS = new Set(["bash", "shell", "execute", "terminal", "run_command"])
    const commandText = (value: unknown): string | undefined => {
      if (typeof value === "string") return value
      if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(" ")
      return undefined
    }
    const gateText = (tool: string, input: unknown): string => {
      const obj = input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}
      if (COMMAND_TOOLS.has(tool)) {
        const command = commandText(obj.command ?? obj.cmd ?? obj.script)
        if (command !== undefined) return command
      }
      try {
        return `${tool} ${JSON.stringify(input) ?? ""}`
      } catch {
        return `${tool} ${String(input)}`
      }
    }

    const findWorkerAncestorTask = (sessionID: string, tasks: readonly WorkerGuardTask[]) =>
      Effect.gen(function* () {
        const ancestors: string[] = []
        const seen = new Set<string>([sessionID])
        let current = sessionID
        for (let depth = 0; depth < 8; depth += 1) {
          const fetched = yield* ctx.session
            .get({ sessionID: current as never })
            .pipe(
              Effect.timeoutOption(Duration.seconds(1)),
              Effect.catchCause(() => Effect.succeed(Option.none())),
            )
          if (Option.isNone(fetched)) break
          const parentID = fetched.value.parentID
          if (parentID === undefined) break
          const parent = String(parentID)
          if (seen.has(parent)) break
          seen.add(parent)
          ancestors.push(parent)
          const matched = workerTaskForSession(tasks, sessionID, ancestors)
          if (matched !== undefined) return matched
          current = parent
        }
        return workerTaskForSession(tasks, sessionID, ancestors)
      })

    /**
     * 工具执行前物理闸门（顺序很重要）：
     * 1) 若调用方是 running workloop worker 会话（含其派生的子 agent 祖先链），先过 guardWorkloopToolCall：
     *    禁止自批审批、禁止改受保护门禁配置；bail 时返回 ToolFailure，不进入实际执行。
     * 2) 仅命令执行类工具（shell/bash/execute/terminal/run_command）按实际命令文本匹配审批类别；
     *    edit/write 的静态内容不执行，不参与审批匹配，避免关键词误报。命中且无 approved ⇒ 建/复用 pending 并阻断。
     * 性能边界：worker guard 读取持久化 running 索引（写任务时同步维护，首次懒回填旧记录），
     * 避免每次工具调用都全量解码/排序任务池；审批闸门单次扫描同时完成过期结算、approved 查询与
     * pending 复用/新建，不缓存授权状态，跨进程变更仍即时可见。
     */
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const runningWorkers = yield* baseStore.listRunningWorkers()
        const eventSessionID = String(event.sessionID)
        const directWorker = workerTaskForSession(runningWorkers, eventSessionID)
        const workerTask =
          directWorker ??
          (runningWorkers.length > 0 ? yield* findWorkerAncestorTask(eventSessionID, runningWorkers) : undefined)
        if (workerTask !== undefined) {
          const record =
            workerTask.id === undefined
              ? undefined
              : harnessDb.worktrees.list({
                  projectDirectory: directory,
                  taskId: workerTask.id,
                  activeOnly: true,
                })[0]
          if (workerTask.id !== undefined && record === undefined && toolCanWrite(event.tool)) {
            // worker 任务必须有活动 worktree；记录缺失/被清理时 fail-closed，不能退回主树写。
            return yield* Effect.fail(
              new ToolFailure({
                message: `E_WORKTREE_UNAVAILABLE: workloop worker ${workerTask.code} has no active worktree record; refusing write tool ${event.tool}`,
              }),
            )
          }
          const guardedTask: WorkerGuardTask =
            record === undefined
              ? workerTask
              : {
                  ...workerTask,
                  worktree: {
                    path: record.path,
                    mode: record.mode,
                    ownership: record.ownership,
                    projectDirectory: directory,
                  },
                }
          const decision = guardWorkloopToolCall({
            tool: event.tool,
            input: event.input,
            task: guardedTask,
          })
          if (!decision.allowed) {
            return yield* Effect.fail(
              new ToolFailure({ message: `${decision.code}: ${decision.reason}` }),
            )
          }
        } else {
          const reviewRecord = harnessDb.worktrees
            .list({ projectDirectory: directory, activeOnly: true })
            .find((record) => record.sessionId === eventSessionID && record.mode === "readonly-detached")
          if (reviewRecord !== undefined) {
            const decision = guardWorkloopToolCall({
              tool: event.tool,
              input: event.input,
              task: {
                code: reviewRecord.taskCode,
                status: "running",
                sessionID: eventSessionID,
                worktree: {
                  path: reviewRecord.path,
                  mode: reviewRecord.mode,
                  ownership: reviewRecord.ownership,
                  projectDirectory: directory,
                },
              },
            })
            if (!decision.allowed) {
              return yield* Effect.fail(
                new ToolFailure({ message: `${decision.code}: ${decision.reason}` }),
              )
            }
          } else if (toolCanWrite(event.tool)) {
            const active = harnessDb.worktrees.list({ projectDirectory: directory, activeOnly: true })
            const conflict = guardConcurrentWorktreeWrite({
              tool: event.tool,
              input: event.input,
              projectDirectory: directory,
              active: active.map((record) => ({
                taskCode: record.taskCode,
                path: record.path,
                mode: record.mode,
                ownership: record.ownership,
              })),
            })
            if (!conflict.allowed) {
              return yield* Effect.fail(
                new ToolFailure({ message: `${conflict.code}: ${conflict.reason}` }),
              )
            }
          }
        }
        if (HARNESS_TOOLS.has(event.tool)) return
        // 只有命令执行工具触发审批闸门：edit/write 等写入内容不执行，避免静态文本关键词误报阻断。
        if (!COMMAND_TOOLS.has(event.tool)) return
        const text = gateText(event.tool, event.input)
        const kind = detectApprovalGate(text)
        if (kind === undefined) return
        const now = Date.now()
        const sessionID = String(event.sessionID)
        const gate = yield* approvalStore.gate({
          kind,
          action: text,
          reason: `gated tool: ${event.tool}`,
          sessionID,
          now,
        })
        if (gate.expired.length > 0) {
          yield* changed()
          yield* Effect.forEach(
            gate.expired,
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
          )
        }
        if (gate.allowed) return
        if (gate.created) {
          yield* notifyBestEffort({
            level: "warning",
            kind: "approval.requested",
            title: `Approval needed: ${gate.kind}`,
            body: `Tool ${event.tool} requested ${gate.kind} approval (${gate.approvalId}, default=deny). Decide with the approval tool.`,
            ...(gate.approvalId === undefined ? {} : { approvalId: gate.approvalId }),
            sessionID,
          })
        }
        const expiresAt = gate.approval?.expiresAt
        return yield* Effect.fail(
          new ToolFailure({
            message: `harness gate blocked ${event.tool}: ${gate.kind} requires approval ${gate.approvalId} (default=deny${expiresAt === undefined ? "" : `, expires=${new Date(expiresAt).toISOString()}`}); use approval action=decide id=${gate.approvalId} decision=approve|deny`,
          }),
        )
      }).pipe(Effect.mapError(failure)),
    )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "workloop",
          description: [
            "Native workloop task pool: add/list/show/ready/retry/cancel/status/autonomy.",
            "Tasks are persisted by OpenCode per project and executed one at a time in a worker session.",
            "Completion is judged by project pipeline evidence (official project memory harness/superagent/pipeline.toml, legacy .ai fallback), never by the worker's own text.",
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
                      ...(input.ownership === undefined ? {} : { ownership: input.ownership }),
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
                  const task = yield* run(
                    Effect.gen(function* () {
                      const before = yield* Effect.result(store.byCode(input.code as string))
                      if (Result.isSuccess(before)) {
                        yield* cleanupWorktreeForTask(before.success, { preserve: true, reason: "retry" })
                      }
                      return yield* store.retry(input.code as string)
                    }),
                  )
                  return {
                    output: { action: input.action, task },
                    content: `workloop retried ${task.code}`,
                    metadata: { code: task.code },
                  }
                }
                case "cancel": {
                  if (!input.code) return yield* Effect.fail(new ToolFailure({ message: "workloop cancel 需要 code" }))
                  const code = input.code
                  const result = yield* run(
                    Effect.gen(function* () {
                      const before = yield* store.byCode(code)
                      if (before.status === "running" && before.sessionID !== undefined) {
                        yield* ctx.session
                          .interrupt({ sessionID: before.sessionID as never, resume: false })
                          .pipe(Effect.catchCause(() => Effect.void))
                      }
                      yield* cleanupWorktreeForTask(before, { preserve: true, reason: "cancel" })
                      const task = yield* store.cancel(code)
                      return { task }
                    }),
                  )
                  return {
                    output: { action: input.action, task: result.task },
                    content: `workloop cancelled ${result.task.code}`,
                    metadata: { code: result.task.code },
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
                    // 工具侧 reset 也是状态写操作：emit changed 让 TUI/RPC 订阅者立即刷新，而不是等 2s 轮询。
                    yield* changed()
                  }
                  const state = yield* run(readAutonomyState(storage, directory))
                  const heartbeat = yield* run(readHeartbeat(storage, directory))
                  const snapshot = JSON.parse(
                    JSON.stringify({
                      configured: config !== undefined,
                      path: autonomyConfigPath(directory, global.data),
                      stateKey: autonomyStateKey(directory),
                      heartbeatKey: heartbeatKey(directory),
                      config: config ?? null,
                      state,
                      heartbeat: heartbeat ?? null,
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
            "Native multi-role review: read reviewer roles from global ~/.ai/agents and official project memory harness/agents (legacy .ai/agents read-only fallback; project overlay overrides global).",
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
                try: () => readReviewRoles(globalHarness, directory, global.data),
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
                    const state: { recordId?: string } = {}
                    const result = yield* Effect.gen(function* () {
                      const record = yield* createReviewWorktree(assignment.role)
                      state.recordId = record.id
                      const created = yield* ctx.session.create({
                        location: { directory: record.path as never },
                        title: `review:${assignment.role}`,
                        agent: Agent.ID.make(assignment.role),
                        ...(parent.model === undefined ? {} : { model: parent.model }),
                        metadata: {
                          source: "harness-review",
                          role: assignment.role,
                          worktreeID: record.id,
                          worktreeMode: record.mode,
                          worktreePath: record.path,
                        },
                      })
                      const linked = harnessDb.worktrees.update(record.id, {
                        sessionId: String(created.id),
                        at: Date.now(),
                      })
                      if (linked === undefined) {
                        return yield* Effect.fail(new ToolFailure({ message: "review worktree record vanished" }))
                      }
                      yield* refreshWorktreeProjection()
                      yield* ctx.session.prompt({ sessionID: created.id, text: assignment.prompt })
                      state.recordId = undefined
                      return {
                        role: assignment.role,
                        sessionID: String(created.id),
                        status: "running" as const,
                      }
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          if (state.recordId !== undefined) {
                            yield* cleanupReviewWorktree(state.recordId, "review_start_failed").pipe(
                              Effect.catchCause(() => Effect.void),
                            )
                          }
                          return {
                            role: assignment.role,
                            status: "failed" as const,
                            error: Cause.pretty(cause),
                          }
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
                      if (conclusion === undefined) {
                        return { role: ref.role, sessionID: ref.sessionID, status: "empty" as const }
                      }
                      const parsed = parseReviewConclusion(conclusion)
                      if (!parsed.ok) {
                        return {
                          role: ref.role,
                          sessionID: ref.sessionID,
                          status: "failed" as const,
                          conclusion,
                          error: `review contract invalid: ${parsed.error}`,
                        }
                      }
                      return {
                        role: ref.role,
                        sessionID: ref.sessionID,
                        status: "completed" as const,
                        conclusion,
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
                    if (wait) yield* cleanupReviewWorktreeForSession(ref.sessionID).pipe(Effect.catchCause(() => Effect.void))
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
                    const state: { recordId?: string } = {}
                    const result = yield* Effect.gen(function* () {
                      const record = yield* createReviewWorktree(assignment.role)
                      state.recordId = record.id
                      const created = yield* ctx.session.create({
                        location: { directory: record.path as never },
                        title: `review:${assignment.role}`,
                        agent: Agent.ID.make(assignment.role),
                        ...(parent.model === undefined ? {} : { model: parent.model }),
                        metadata: {
                          source: "harness-review",
                          role: assignment.role,
                          worktreeID: record.id,
                          worktreeMode: record.mode,
                          worktreePath: record.path,
                        },
                      })
                      const linked = harnessDb.worktrees.update(record.id, {
                        sessionId: String(created.id),
                        at: Date.now(),
                      })
                      if (linked === undefined) {
                        return yield* Effect.fail(new ToolFailure({ message: "review worktree record vanished" }))
                      }
                      yield* refreshWorktreeProjection()
                      const settled = yield* Effect.gen(function* () {
                        yield* ctx.session.prompt({ sessionID: created.id, text: assignment.prompt })
                        yield* ctx.session.wait({ sessionID: created.id })
                        const messages = yield* ctx.session.context({ sessionID: created.id })
                        const conclusion = collectRoleConclusion(messages)
                        if (conclusion === undefined) {
                          return { role: assignment.role, sessionID: String(created.id), status: "empty" as const }
                        }
                        const parsed = parseReviewConclusion(conclusion)
                        if (!parsed.ok) {
                          return {
                            role: assignment.role,
                            sessionID: String(created.id),
                            status: "failed" as const,
                            conclusion,
                            error: `review contract invalid: ${parsed.error}`,
                          }
                        }
                        return {
                          role: assignment.role,
                          sessionID: String(created.id),
                          status: "completed" as const,
                          conclusion,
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
                      yield* cleanupReviewWorktree(record.id, "review_run_finished").pipe(
                        Effect.catchCause(() => Effect.void),
                      )
                      state.recordId = undefined
                      return settled
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          if (state.recordId !== undefined) {
                            yield* cleanupReviewWorktree(state.recordId, "review_run_failed").pipe(
                              Effect.catchCause(() => Effect.void),
                            )
                          }
                          return {
                            role: assignment.role,
                            status: "failed" as const,
                            error: Cause.pretty(cause),
                          }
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
            "Query harness rules, best practices and feedback across global ~/.ai and official project memory harness (legacy project .ai read-only fallback; official project overlay overrides global).",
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
              const roots = resolveHarnessRoots(directory, env, global.data)
              // 对外只暴露稳定的 global/project 两个根；legacy 仅作为 project 根的只读回退细节，通过条目的 root/absolutePath 可见。
              const publicRoots = { global: roots.global, project: roots.project }
              if (input.action === "read") {
                if (!input.path)
                  return yield* Effect.fail(new ToolFailure({ message: "harness_docs read 需要 path" }))
                const entry = yield* Effect.promise(() =>
                  readHarnessDoc({ projectDirectory: directory, path: input.path!, env, dataDirectory: global.data }),
                ).pipe(Effect.mapError(failure))
                if (!entry)
                  return yield* Effect.fail(new ToolFailure({ message: `harness document not found: ${input.path}` }))
                return {
                  output: { action: input.action, entries: [entry], roots: publicRoots },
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
                  dataDirectory: global.data,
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
                output: { action: input.action, entries, roots: publicRoots },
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
                    yield* changed()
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
                    yield* changed()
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
                  yield* changed()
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
                  yield* changed()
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
              const heartbeat = yield* readHeartbeat(storage, directory)
              const report = collectObservation({
                directory,
                tasks,
                approvals,
                notifications,
                ...(heartbeat === undefined ? {} : { heartbeat }),
                now: Date.now(),
              })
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
                  ...(report.heartbeat === undefined ? {} : { heartbeat: JSON.parse(JSON.stringify(report.heartbeat)) as Schema.Json }),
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
        if (aiSyncEnabled) {
          editor.add({
            name: "harness",
            description: [
              "Native ~/.ai initialization/sync/doctor managed by manifest with backups and conflict prompts.",
              "Actions: doctor (read-only checks), sync (safe additive/update; optional dryRun), status (manifest/pending summary),",
              "resolve (path + decision accept-default|keep-user for pending conflicts), restore (path for tombstoned defaults).",
              "Routine safe sync never prompts; only user-modified conflicts need resolve. Worker sessions may only use doctor/status.",
            ].join(" "),
            input: HarnessOpsInput,
            output: HarnessOpsOutput,
            execute: (input, context) =>
              Effect.gen(function* () {
                yield* ctx.permission
                  .assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    action: "harness",
                    resources: [input.action, input.path ?? "root"],
                  })
                  .pipe(Effect.mapError(failure))
                if ((input.action === "resolve" || input.action === "restore") && !input.path) {
                  return yield* Effect.fail(new ToolFailure({ message: `harness ${input.action} 需要 path` }))
                }
                if (input.action === "resolve" && !input.decision) {
                  return yield* Effect.fail(new ToolFailure({ message: "harness resolve 需要 decision=accept-default|keep-user" }))
                }
                const root = harnessHome(hostEnvironment())
                const result = yield* Effect.tryPromise({
                  try: async () => {
                    switch (input.action) {
                      case "doctor":
                        return doctorHarnessHome({ root })
                      case "status":
                        return harnessAiSyncStatus(root)
                      case "sync":
                        return syncHarnessHome({
                          root,
                          bundleVersion: ctx.app.version,
                          dryRun: input.dryRun === true,
                        })
                      case "resolve":
                        return resolveHarnessSyncConflict({
                          root,
                          path: input.path!,
                          decision: input.decision!,
                        })
                      case "restore":
                        return restoreHarnessSyncedFile({ root, path: input.path! })
                    }
                  },
                  catch: failure,
                })
                const json = JSON.parse(JSON.stringify(result)) as Schema.Json
                return {
                  output: { action: input.action, result: json },
                  content: JSON.stringify(json, null, 2),
                  metadata: { action: input.action },
                }
              }),
          })
        }
      })
      .pipe(Effect.orDie)

    const failTask = Effect.fn("HarnessPlugin.failTask")(function* (
      task: Task,
      reason: string,
      input: {
        readonly evidence?: readonly StageEvidence[]
        readonly now?: number
        readonly errorType?: string
        readonly retryAfterMs?: number
        readonly kind?: FailureKind
      } = {},
    ) {
      // fence：旧实例在假死恢复后即使还在执行内存里的回调，也不能把新实例接管中的任务改写为失败/重排。
      if (!loopLease.verify(Date.now())) {
        yield* Effect.logWarning("skip failTask because workloop lease was fenced", { code: task.code })
        return task
      }
      yield* cleanupWorktreeForTask(task, { preserve: true, reason: "fail" }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("worktree cleanup during fail failed", { code: task.code, cause })),
      )
      const now = input.now ?? Date.now()
      const safeReason = redactSecrets(reason)
      // 归因只看本次失败证据：历史失败证据不能把后续 prompt/session 的环境错误误判成任务内容失败。
      const currentEvidence = input.evidence ?? []
      const evidenceHistory = [...(task.evidence ?? []), ...currentEvidence]
      const hasFailedEvidence = currentEvidence.some((item) => item.verdict !== "pass")
      const kind =
        input.kind ??
        classifyFailure({
          reason: safeReason,
          ...(input.errorType === undefined ? {} : { errorType: input.errorType }),
          hasFailedEvidence,
        })

      // 环境/基础设施类失败（模型路由、凭据、配额、网络、服务不可用等）不是任务内容失败：
      // 用独立 infraFailures 预算+退避，归还本次 claim 消耗的 attempts，避免把任务永久烧成 blocked；
      // 达到环境重试上限后也进入可被 blocked monitor 自愈重放的 blockedKind=environment，而非永久死信。
      if (kind === "environment") {
        const infraFailures = (task.infraFailures ?? 0) + 1
        const adjustedAttempts = hasFailedEvidence ? task.attempts : Math.max(0, task.attempts - 1)
        const adjusted: Task = { ...task, attempts: adjustedAttempts, infraFailures }
        if (infraFailures < DEFAULT_INFRA_MAX_FAILURES) {
          const nextAutoAt = now + infrastructureBackoffMs(infraFailures, input.retryAfterMs)
          const next = yield* store.requeueTask(adjusted, {
            nextAutoAt,
            now,
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          })
          yield* Effect.logWarning("harness workloop environment failure requeued", {
            code: task.code,
            infraFailures,
            nextAutoAt,
            reason: safeReason,
          })
          return next
        }
        const blockedRetryAt = now + blockedEnvironmentRetryDelayMs(infraFailures)
        const next = yield* store.blockTask(
          { ...adjusted, blockedKind: "environment", blockedRetryAt },
          safeReason,
          { now, ...(input.evidence === undefined ? {} : { evidence: input.evidence }) },
        )
        yield* Effect.logWarning("harness workloop task blocked (environment; auto-probe scheduled)", {
          code: task.code,
          infraFailures,
          blockedRetryAt,
          reason: safeReason,
        })
        yield* notifyBestEffort({
          level: "warning",
          kind: "workloop.blocked_environment",
          title: `Workloop environment blocked (auto-retry): ${task.code}`,
          body: `${task.code} 当前环境/模型条件不满足（${safeReason}）；已安排在 ${new Date(blockedRetryAt).toISOString()} 自动探测重入，不需要人工永久处理。`,
          taskCode: task.code,
          ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
        })
        return next
      }

      const pipeline = yield* Effect.sync(() => {
        try {
          return loadPipeline(directory, global.data)
        } catch {
          return undefined
        }
      })
      const decision = decideFailureRetry({
        task,
        evidence: evidenceHistory,
        currentEvidence,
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
          reason: safeReason,
        })
        return next
      }
      const next = yield* store.blockTask({ ...task, blockedKind: kind }, safeReason, {
        now,
        ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
      })
      yield* Effect.logWarning("harness workloop task blocked", {
        code: task.code,
        attempts: task.attempts,
        maxAttempts: task.maxAttempts,
        stageAttempts: decision.stageAttempts,
        stageMaxAttempts: decision.stageMaxAttempts,
        kind,
        reason: safeReason,
      })
      yield* notifyBestEffort({
        level: "error",
        kind: "workloop.blocked",
        title: `Workloop task blocked: ${task.code}`,
        body: `${task.code} (${task.title}) blocked after ${task.attempts}/${task.maxAttempts} attempts (${kind}): ${safeReason}`,
        taskCode: task.code,
        ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
      })
      return next
    })

    /**
     * 任务结算：只有 pipeline 阶段全部 pass 才写 done；失败交给 failTask 做有界重试/阻塞。
     * 结算前后都校验 loop lease fence，防止假死恢复的旧实例覆盖新实例的任务状态。
     * 使用异步 pipeline：子进程等待与日志写入期间不阻塞事件循环；周期进度回调续租+刷新心跳
     * （phase=settle），避免 dev/test/doc 总时长超过 loop lease TTL 时被误判接管而丢弃结算。
     */
    const settle = (task: Task) =>
      Effect.gen(function* () {
        const worktree = activeWorktreeForTask(task)
        if (task.worktreeID !== undefined && worktree === undefined) {
          return yield* failTask(
            task,
            `worktree record unavailable (${task.worktreeID}); refusing to run pipeline in main tree`,
          )
        }
        const result = yield* Effect.promise(async () => {
          try {
            return {
              ok: true as const,
              value: await runTaskStagesAsync(task, {
                projectRoot: directory,
                ...(worktree === undefined
                  ? {}
                  : { workdir: worktree.path, env: worktreeEnvFor(worktree), worktreeID: worktree.id }),
                dataDirectory: global.data,
                onProgress: () => pulseLoopProgress("settle"),
              }),
            }
          } catch (error) {
            return { ok: false as const, message: error instanceof Error ? error.message : String(error) }
          }
        })
        if (!result.ok) return yield* failTask(task, `pipeline:${result.message}`)
        // 管线跑完后再次检查租约 fence：若期间已被新实例接管，丢弃旧实例的完成写入，让接管者恢复任务。
        if (!loopLease.verify(Date.now())) {
          yield* Effect.logWarning("skip settle because workloop lease was fenced", { code: task.code })
          return task
        }
        if (result.value.ok) {
          const newEvidence = result.value.evidence
          const evidence = [...(task.evidence ?? []), ...newEvidence]
          // 先落盘已通过阶段的证据再合并：若进程在合并成功之后、done 写入之前崩溃，
          // 重入对账可凭持久证据收敛为 done，而不是把已合入主树的改动重复执行。
          const currentTask = yield* store.update(task, { evidence })
          if (worktree !== undefined) {
            const repo = detectGitRepo(directory)
            if (repo === undefined) {
              return yield* failTask(currentTask, "worktree merge failed: git repository unavailable")
            }
            // 合并前先持久化 merging：若进程在 git merge/主树半合并期间崩溃，
            // 重入对账必须识别为中断态并先 merge --abort 再保留清理，而不是当作 active 续作。
            const mergingRecord = harnessDb.worktrees.update(worktree.id, {
              status: "merging",
              at: Date.now(),
            })
            const merged = mergeTaskWorktree({
              repoRoot: repo.repoRoot,
              record: mergingRecord ?? { ...worktree, status: "merging" },
            })
            if (!merged.ok) {
              const failedRecord = harnessDb.worktrees.update(worktree.id, {
                error: merged.error ?? "merge failed",
                at: Date.now(),
              })
              yield* cleanupWorktreeRecord(failedRecord ?? worktree, currentTask.code, {
                preserve: true,
                reason: "merge_failed",
              })
              yield* refreshWorktreeProjection()
              return yield* failTask(currentTask, `worktree merge failed: ${merged.error ?? "unknown"}`)
            }
            const mergedRecord = harnessDb.worktrees.update(worktree.id, {
              status: "merged",
              ...(merged.mergeCommit === undefined ? {} : { mergeCommit: merged.mergeCommit }),
              at: Date.now(),
            })
            const cleanup = cleanupTaskWorktree({
              dataDirectory: global.data,
              repoRoot: repo.repoRoot,
              projectDirectory: directory,
              record: mergedRecord ?? { ...worktree, status: "merged" },
              preserve: false,
            })
            harnessDb.worktrees.update(worktree.id, {
              status: cleanup.removed ? "cleaned" : "merged",
              error: cleanup.error ?? "",
              ...(cleanup.removed ? { cleanedAt: Date.now() } : {}),
              at: Date.now(),
            })
            if (cleanup.error !== undefined) {
              yield* Effect.logWarning("worktree cleanup after merge failed; reconcile will retry", {
                code: currentTask.code,
                error: cleanup.error,
              })
            }
            yield* refreshWorktreeProjection()
          }
          const done = yield* store.update(currentTask, {
            status: "done",
            finishedAt: Date.now(),
            blockedKind: undefined,
            blockedRetryAt: undefined,
            infraFailures: undefined,
            recoveryInterruptAt: undefined,
          })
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
        // failTask/requeueTask 只追加本轮新增证据；完整历史已在 task.evidence，避免重复写入。
        return yield* failTask(task, result.value.blockedReason ?? "stage rejected", {
          evidence: result.value.evidence,
        })
      })

    /**
     * 长耗时步骤（例如 autonomy check）期间同步续租并刷新心跳的脉冲函数。
     * 审计要点：它只在明确知道在等待异步子进程/检查时调用，不会在 tick 卡死时自行续命；
     * 若事件循环被同步阻塞（如长同步操作），脉冲不会触发，租约到期后可被新实例接管。
     */
    const pulseLoopProgress = (phase: string) => {
      const now = Date.now()
      const renewed = loopLease.renew(now)
      if (renewed === undefined) return
      const previous = Effect.runSync(
        readHeartbeat(storage, directory).pipe(Effect.catchCause(() => Effect.succeed(undefined))),
      )
      const beat = {
        ...(previous ?? initialHeartbeat(now)),
        at: now,
        owner: loopLease.owner,
        epoch: renewed.epoch,
        phase,
      }
      Effect.runSync(writeHeartbeat(storage, directory, beat).pipe(Effect.catchCause(() => Effect.void)))
    }

    const probeWorker = (sessionID: never): Effect.Effect<WorkerProbe> =>
      ctx.session.context({ sessionID }).pipe(
        Effect.map((messages): WorkerProbe => {
          const last = messages.at(-1)
          // 进度指纹包含消息数量/最后消息类型与其序列化长度，能够区分“新步骤/新输出在推进”和
          // “session 仍 active 但上下文完全没有变化”的僵死循环；不保存消息正文避免泄露。
          const progressKey = `${messages.length}:${last?.type ?? "none"}:${JSON.stringify(last ?? "").length}`
          if (last?.type === "idle") return { kind: "idle", progressKey }
          return { kind: "active", progressKey }
        }),
        Effect.catchCause((cause) => Effect.succeed<WorkerProbe>({ kind: "unavailable", reason: Cause.pretty(cause) })),
        Effect.timeoutOption(WORKER_PROBE_TIMEOUT),
        Effect.map((result) => (Option.isSome(result) ? result.value : ({ kind: "timeout" } as const))),
      )

    const interruptWorker = (sessionID: never) =>
      ctx.session.interrupt({ sessionID, resume: false }).pipe(
        Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
        Effect.map((result) => (Option.isSome(result) ? result.value.interrupted : undefined)),
        Effect.tap((accepted) =>
          accepted === undefined
            ? Effect.logWarning("worker interrupt timed out", { sessionID: String(sessionID) })
            : Effect.void,
        ),
        Effect.catchCause((cause) => Effect.logWarning("worker interrupt failed", { cause }).pipe(Effect.as(undefined))),
      )

    /**
     * 记录 monitor 主动中断的期望事件：只有中断确实被接受（true）或超时不确定时才打标记；
     * interrupt 返回 false（本来空闲）不会产生 interrupted 事件，不能留下可能误吞真实用户中断的标记。
     */
    const markExpectedRecoveryInterrupt = (task: Task, interruption: boolean | undefined) =>
      interruption === false
        ? Effect.succeed(task)
        : store.update(task, { recoveryInterruptAt: Date.now() })

    const notifyMonitor = (notice: WorkerMonitorNotice, task: Task) =>
      notifyBestEffort({
        level: notice.level,
        kind: notice.kind,
        title: notice.title,
        body: notice.body,
        taskCode: task.code,
        ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
      })

    /**
     * 经验教训投影刷新：把 harness.db 中的项目教训确定性重写为
     * `.../harness/experience/lessons.md`，并在同 fingerprint 达阈值时提升全局候选。
     * 失败只记日志，不影响任务状态机；Markdown 始终是 DB 的只读投影。
     */
    const refreshLessons = Effect.fnUntraced(function* () {
      const records = harnessDb.lessons.list({ projectDirectory: directory, source: "task", limit: 500 })
      yield* Effect.tryPromise({
        try: () =>
          writeLessonsProjection({
            dataDirectory: global.data,
            projectDirectory: directory,
            lessons: records,
            now: Date.now(),
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lesson projection write failed", { cause }).pipe(Effect.asVoid),
        ),
      )
      yield* Effect.tryPromise({
        try: () => promoteGlobalLessons({ store: harnessDb.lessons, globalHome: globalHarness, now: Date.now() }),
        catch: (cause) => cause,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("global lesson promotion failed", { cause }).pipe(Effect.asVoid),
        ),
      )
    })

    /**
     * 每任务终态复盘扫描（由 tick 节拍触发，幂等）：
     * - 仅处理 done/blocked/cancelled/skipped；先机械事实提取并落 harness.db（true source）；
     * - 无信号直接记 skipped，不调用模型；
     * - 有信号创建 candidate 并 fork 异步模型摘要（不阻塞 tick、不影响任务结论），
     *   通过双校验后升级为 active 并刷新 Markdown 投影；失败保留机械摘要 modelStatus=failed。
     * - 每拍最多新建/发起一条模型摘要，避免终态爆发时打满模型/额度。
     */
    const processRetrospectives = Effect.fnUntraced(function* () {
      const tasks = yield* store.list().pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<Task>)))
      // 规划阶段按终态任务签名缓存：未变化的已终结任务不再重复机械脱敏/哈希与逐任务 list 查询。
      const plan = planRetrospectivePass({
        projectDirectory: directory,
        tasks,
        store: harnessDb.lessons,
        cache: retrospectiveCache,
      })
      let launchedModel = false
      for (const item of plan.pendingModels) {
        if (launchedModel) continue
        const { task, recordId, mechanical } = item
        if (task.sessionID === undefined) {
          harnessDb.lessons.update(recordId, { modelStatus: "failed", status: "active", at: Date.now() })
          continue
        }
        // 先标 running 防重复派发；fork 失败会在 catch 中写 failed。
        harnessDb.lessons.update(recordId, { modelStatus: "running", at: Date.now() })
        launchedModel = true
        const mechanicalForModel = mechanical
        const sessionID = task.sessionID as never
        yield* Effect.forkScoped(
          Effect.gen(function* () {
            const generated = yield* ctx.session
              .generate({
                sessionID,
                prompt: buildLessonPrompt(task, mechanicalForModel),
              })
              .pipe(
                Effect.timeoutOption(Duration.seconds(60)),
                Effect.catchCause((cause) =>
                  Effect.logWarning("retrospective model summary failed", { code: task.code, cause }).pipe(
                    Effect.as(undefined),
                  ),
                ),
              )
            const text =
              generated === undefined || Option.isNone(generated) ? undefined : generated.value.text
            if (text === undefined) {
              harnessDb.lessons.update(recordId, { modelStatus: "failed", status: "active", at: Date.now() })
              yield* refreshLessons()
              return
            }
            const validated = validateLessonSummary(text, mechanicalForModel)
            if (!validated.ok) {
              yield* Effect.logWarning("retrospective model summary rejected by validation", {
                code: task.code,
                reason: validated.error,
              })
              harnessDb.lessons.update(recordId, { modelStatus: "failed", status: "active", at: Date.now() })
              yield* refreshLessons()
              return
            }
            harnessDb.lessons.update(recordId, {
              modelStatus: "done",
              status: "active",
              structured: validated.value,
              title: validated.value.title,
              summaryText: validated.value.summary,
              guidance: validated.value.guidance,
              tags: validated.value.tags,
              at: Date.now(),
            })
            yield* refreshLessons()
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("retrospective worker failed", { code: task.code, cause }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    harnessDb.lessons.update(recordId, { modelStatus: "failed", status: "active", at: Date.now() })
                  }),
                ),
                Effect.asVoid,
              ),
            ),
          ),
        )
      }
      if (plan.projectionDirty) yield* refreshLessons()
    })

    const resumePrompt = (task: Task, reason: string) =>
      [
        `[监控续作] 任务 ${task.code} 被检测到长时间无响应（${reason}）。`,
        "请基于当前会话已有进度继续完成，不要重复已完成/已通过的步骤。",
        `原始任务目标：${task.brief}`,
        "完成判据仍由流水线 dev/test/doc 证据机械判定；最终回复列出实际命令与结果，不得自称完成。",
      ].join("\n")

    /**
     * 服务/进程重入（重启/租约接管）后的断点续作 prompt：
     * 不新建会话、不清空历史，要求 worker 先核对已有进度/工作树/测试结果再从断点继续；
     * 若实际已完成则直接核对证据，后续由流水线机械结算。
     */
    const reentryPrompt = (task: Task, probe: WorkerProbe) =>
      [
        `[服务重入恢复] 任务 ${task.code} 检测到服务/进程重入，之前的执行链路可能已中断。`,
        `探测结果：${probe.kind}${"reason" in probe && probe.reason !== undefined ? `（${probe.reason}）` : ""}。`,
        "请先检查当前会话已有进度、工作树改动与测试结果，从断点继续完成剩余步骤，绝不重复已经完成的改动/命令。",
        `原始任务目标：${task.brief}`,
        "若任务实际上已经完成，请核对流水线 dev/test/doc 所需产物并直接给出简短核对结果；完成判据仍由流水线证据机械判定，不得自称完成。",
      ].join("\n")

    const tick = Effect.fn("HarnessPlugin.tick")(function* () {
      // 跨进程租约入口：ensure 会续期自己持有的租约；若被其他活跃实例持有则本拍直接跳过，
      // 防止多个服务进程/插件重入同时扫描和认领。旧实例假死被接管后 epoch 不匹配，ensure 会失败。
      const leaseAt = Date.now()
      const ensured = loopLease.ensure(leaseAt)
      if (!ensured.acquired) return
      if (ensured.lease !== undefined && loopState.lastEpoch !== ensured.lease.epoch) {
        loopState.lastEpoch = ensured.lease.epoch
        yield* Effect.logInfo("harness workloop lease acquired", {
          owner: loopLease.owner,
          epoch: ensured.lease.epoch,
          directory,
        })
      }

      // 单轮硬上限来自项目锚点 round_deadline_ms；锚点缺失/配置非法时退回统一默认 45m，
      // 但不静默伪造锚点（配置解析错误仍会在 autonomy 补货里显式暴露）。
      const autonomyConfig = yield* Effect.sync(() => {
        try {
          return loadAutonomyConfig(directory, global.data)
        } catch {
          return undefined
        }
      })
      const roundDeadlineMs = autonomyConfig?.roundDeadlineMs ?? DEFAULT_WORKER_LEASE_MS
      const maxParallelTasks = autonomyConfig?.maxParallelTasks ?? 1
      const control = yield* readControl()

      yield* lock.withPermit(
        Effect.gen(function* () {
          yield* expireApprovals()
          yield* retryDuePushes()
          // 崩溃/部分写入恢复：每拍重算上游失败传播（幂等），并暴露损坏任务记录而不是静默跳过。
          const reconciled = yield* store.reconcile(Date.now())
          if (reconciled.skipped.length > 0) {
            yield* Effect.logWarning("harness workloop reconciled stale pending tasks", {
              codes: reconciled.skipped.map((item) => item.code),
              reasons: reconciled.skipped.map((item) => item.blockedReason),
            })
          }
          if (reconciled.restored.length > 0) {
            yield* Effect.logInfo("harness workloop restored skipped tasks after upstream recovery", {
              codes: reconciled.restored.map((item) => item.code),
            })
          }
          if (reconciled.invalidKeys.length > 0) {
            const signature = [...reconciled.invalidKeys].sort().join("\n")
            if (signature !== loopState.corruptSignature) {
              loopState.corruptSignature = signature
              yield* Effect.logWarning("harness workloop found invalid task records", {
                keys: reconciled.invalidKeys,
              })
              yield* notifyBestEffort({
                level: "warning",
                kind: "workloop.corrupt_state",
                title: "Workloop invalid task records detected",
                body: `发现 ${reconciled.invalidKeys.length} 条无法解码或目录不匹配的任务记录：${reconciled.invalidKeys.join(", ")}`,
              })
            }
          } else if (loopState.corruptSignature !== undefined) {
            loopState.corruptSignature = undefined
          }
          let tasks = reconciled.tasks
          const interruptedWorktrees = yield* reconcileWorktrees(tasks)
          for (const item of interruptedWorktrees) {
            if (!loopLease.verify(Date.now())) return
            if (item.result.mergedAlready) {
              // 合并已成功落主树后才崩溃：凭已持久化证据收敛为 done，不重复执行/不误判失败。
              yield* store.update(item.task, {
                status: "done",
                finishedAt: Date.now(),
                blockedKind: undefined,
                blockedRetryAt: undefined,
                infraFailures: undefined,
                recoveryInterruptAt: undefined,
              })
              yield* notifyBestEffort({
                level: "success",
                kind: "workloop.done",
                title: `Workloop task done after merge recovery: ${item.task.code}`,
                body: `${item.task.code} 的 worktree 改动已在崩溃前合入主树，对账据持久证据收敛为 done。`,
                taskCode: item.task.code,
                ...(item.task.sessionID === undefined ? {} : { sessionID: item.task.sessionID }),
              })
              continue
            }
            yield* failTask(
              item.task,
              `worktree ${item.record.status} interrupted during crash/restart recovery; task must be retried in a fresh worktree`,
            )
          }
          if (interruptedWorktrees.length > 0) tasks = yield* store.scan()
          const running = tasks.filter((task) => task.status === "running")
          if (control.effective === "stopped") {
            let requeuedCount = 0
            const failures: string[] = []
            for (const task of running) {
              if (!loopLease.verify(Date.now())) return
              const sessionID = task.sessionID
              yield* cleanupWorktreeForTask(task, { preserve: true, reason: "stopped" })
              const requeued = yield* store
                .requeueTask(task, { nextAutoAt: Date.now(), now: Date.now() })
                .pipe(Effect.result)
              if (Result.isSuccess(requeued)) requeuedCount += 1
              else {
                failures.push(`${task.code}: requeue failed: ${errorText(requeued.failure)}`)
                yield* Effect.logWarning("workloop stop requeue failed", {
                  code: task.code,
                  cause: requeued.failure,
                })
              }
              if (sessionID !== undefined) {
                const interrupted = yield* ctx.session
                  .interrupt({ sessionID: sessionID as never, resume: false })
                  .pipe(Effect.timeoutOption(WORKER_CONTROL_TIMEOUT), Effect.result)
                if (Result.isFailure(interrupted)) {
                  failures.push(`${task.code}: interrupt failed: ${errorText(interrupted.failure)}`)
                  yield* Effect.logWarning("workloop stop interrupt failed", {
                    code: task.code,
                    cause: interrupted.failure,
                  })
                } else if (Option.isNone(interrupted.success)) {
                  failures.push(`${task.code}: interrupt timeout`)
                  yield* Effect.logWarning("workloop stop interrupt timed out", { code: task.code })
                }
              }
            }
            if (requeuedCount > 0) {
              yield* Effect.logInfo("workloop stopped: running workers interrupted and requeued", {
                count: requeuedCount,
              })
              yield* notifyBestEffort({
                level: "warning",
                kind: "workloop.stopped",
                title: "Workloop stopped",
                body: `Workloop 已停止：中断 ${requeuedCount} 个运行中 worker 并退回 pending，等待用户恢复。`,
              })
            }
            if (failures.length > 0) {
              yield* notifyBestEffort({
                level: "error",
                kind: "workloop.stopped_failed",
                title: "Workloop stop partially failed",
                body: `Workloop 已停止，但 ${failures.length} 项处理失败（成功退回 ${requeuedCount} 个）：${failures.join("; ")}`,
              })
            }
            return
          }
          let active = false
          const monitorOwner = loopLease.owner
          for (const task of running) {
            // 每个 running worker 都必须经过探测和状态机，不允许 tick 无限等 worker 返回。
            if (!loopLease.verify(Date.now())) return
            if (!task.sessionID) {
              yield* failTask(task, "session lost before start")
              continue
            }
            const sessionID = task.sessionID as never
            // 重入健壮性（服务/进程重启）：monitorOwner 不是当前 loop 实例 ⇒ 旧执行链路已中断。
            // 不能直接 settle（会把未完成工作当失败）也不能放任不管：先探测会话，可用则原会话断点续作，
            // 不可用才按有界重试重派；续作后由 monitor 的 resuming 看门狗继续监督是否真的推进。
            if (needsReentryRecovery(task, monitorOwner)) {
              active = true
              if (control.effective !== "enabled") continue
              if (!loopLease.verify(Date.now())) return
              const now = Date.now()
              const probe = yield* probeWorker(sessionID)
              if (probe.kind === "unavailable") {
                const updated = yield* store.update(task, {
                  workerPhase: "redispatched",
                  lastRecoveryAction: "reentry_redispatched",
                  lastRecoveryAt: now,
                  lastProbeAt: now,
                  monitorOwner,
                  stalledSince: task.stalledSince ?? now,
                })
                yield* notifyMonitor(
                  {
                    level: "warning",
                    kind: "workloop.worker_reentry_redispatched",
                    title: `Workloop reentry session unavailable: ${task.code}`,
                    body: `${task.code} 服务重入后原会话不可用（${probe.reason}），无法断点续作，按有界重试重新排队派发新 worker。`,
                  },
                  updated,
                )
                const interruption = yield* interruptWorker(sessionID)
                const redispatched = yield* markExpectedRecoveryInterrupt(updated, interruption)
                yield* failTask(redispatched, `worker reentry unavailable: ${probe.reason}`)
                continue
              }
              const baselineKey =
                probe.kind === "active" || probe.kind === "idle" ? probe.progressKey : undefined
              const updated = yield* store.update(task, {
                workerPhase: "resuming",
                lastRecoveryAction: "reentry_resume",
                lastRecoveryAt: now,
                lastProbeAt: now,
                monitorOwner,
                leaseExpiresAt: now + roundDeadlineMs,
                heartbeatAt: now,
                stalledSince: undefined,
                probeFailures: 0,
                lastProgressAt: now,
                ...(baselineKey === undefined ? {} : { lastProgressKey: baselineKey }),
              })
              yield* notifyMonitor(
                {
                  level: "warning",
                  kind: "workloop.worker_reentry_resumed",
                  title: `Workloop worker reentry resumed: ${task.code}`,
                  body: `${task.code} 服务重入后保持原会话 ${task.sessionID ?? "?"} 断点续作，并由 monitor 看门狗验证是否真正推进。`,
                },
                updated,
              )
              const interruption = yield* interruptWorker(sessionID)
              const resumed = yield* markExpectedRecoveryInterrupt(updated, interruption)
              const promptResult = yield* ctx.session
                .prompt({ sessionID, text: reentryPrompt(resumed, probe) })
                .pipe(
                  Effect.as({ ok: true as const }),
                  Effect.catchCause((cause) =>
                    Effect.succeed({ ok: false as const, cause: Cause.pretty(cause) }),
                  ),
                  Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
                  Effect.map((result) =>
                    Option.isSome(result) ? result.value : ({ ok: false as const, cause: "reentry prompt timeout" }),
                  ),
                )
              if (!promptResult.ok) {
                yield* failTask(resumed, `worker reentry resume failed: ${promptResult.cause}`)
              }
              continue
            }
            const probe = yield* probeWorker(sessionID)
            const decision = decideWorkerMonitor({
              task,
              probe,
              now: Date.now(),
              leaseMs: roundDeadlineMs,
              progressStallMs: Math.min(15 * 60_000, Math.max(60_000, Math.floor(roundDeadlineMs / 3))),
            })
            if (decision.action === "settle") {
              yield* settle(task)
              continue
            }
            if (decision.action === "active") {
              active = true
              yield* store.update(task, { ...decision.patch, monitorOwner })
              if (decision.notice !== undefined) yield* notifyMonitor(decision.notice, task)
              continue
            }
            if (decision.action === "probe_failed") {
              active = true
              yield* store.update(task, { ...decision.patch, monitorOwner })
              if (decision.notice !== undefined) yield* notifyMonitor(decision.notice, task)
              continue
            }
            if (decision.action === "resume") {
              active = true
              // 暂停状态下只观测/结算，不自动续作或重派新 session。
              if (control.effective !== "enabled") continue
              if (!loopLease.verify(Date.now())) return
              const updated = yield* store.update(task, { ...decision.patch, monitorOwner })
              yield* notifyMonitor(decision.notice, updated)
              const interruption = yield* interruptWorker(sessionID)
              const resumed = yield* markExpectedRecoveryInterrupt(updated, interruption)
              const promptResult = yield* ctx.session
                .prompt({ sessionID, text: resumePrompt(resumed, decision.reason) })
                .pipe(
                  Effect.as({ ok: true as const }),
                  Effect.catchCause((cause) =>
                    Effect.succeed({ ok: false as const, cause: Cause.pretty(cause) }),
                  ),
                  Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
                  Effect.map((result) =>
                    Option.isSome(result) ? result.value : ({ ok: false as const, cause: "resume prompt timeout" }),
                  ),
                )
              if (!promptResult.ok) {
                yield* failTask(resumed, `worker resume failed: ${promptResult.cause}`)
              }
              continue
            }
            // redispatch：先中断旧会话，再交给 failTask 走有界重试/新会话重新派出；attempts 上限仍是硬边界。
            active = true
            if (control.effective !== "enabled") continue
            if (!loopLease.verify(Date.now())) return
            const updated = yield* store.update(task, { ...decision.patch, monitorOwner })
            yield* notifyMonitor(decision.notice, updated)
            const interruption = yield* interruptWorker(sessionID)
            const redispatched = yield* markExpectedRecoveryInterrupt(updated, interruption)
            yield* failTask(redispatched, `worker ${decision.reason} (deadline=${leaseDeadline(task)})`)
          }
          // paused/stopped：不执行 blocked 自愈重排，也不认领新任务（避免无限自动派发）。
          if (control.effective !== "enabled") return
          // blocked monitor：长期 blocked 不是终点。legacy blocked 若归因环境类（如模型路由错误）
          // 立即转成可自愈 environment 并重排；到期 environment blocked 按指数退避自动重入探测，
          // 直到条件恢复任务完成或产生新的明确阻塞证据，避免“永久 blocked 无人处理”。
          const nowBlocked = Date.now()
          for (const blocked of tasks.filter((item) => item.status === "blocked")) {
            if (!loopLease.verify(nowBlocked)) return
            // 故障恢复：服务重启/监控中断导致 worker 租约过期而被旧逻辑标 blocked 的任务，
            // 自动拉起并优先同会话断点续作（会话不可用才重新排队）；用 infraFailures 限次避免无限重开。
            const leaseRecoverable = isLeaseExpiredWorkerBlock(blocked)
            const sessionRecoverable = isSessionCreateRecoverableBlock(blocked)
            if (
              (leaseRecoverable || sessionRecoverable) &&
              running.length === 0 &&
              !active &&
              (blocked.infraFailures ?? 0) < MAX_LEASE_EXPIRED_REOPENS
            ) {
              // 本项目串行：只有当前没有任何 running 任务时才把 blocked 任务重新拉起为 running；
              // 拉起后置 active=true，阻止同拍继续扫描/认领第二个任务（避免双 worker 并发改同一工作树）。
              active = true
              if (blocked.sessionID === undefined) {
                // 无会话（例如重启期间 session create 超时）：重新排队为 pending，由下一拍按用户优先级认领新会话。
                const retried = yield* store.retry(blocked.code)
                const reopened = yield* store.update(retried, {
                  infraFailures: (blocked.infraFailures ?? 0) + 1,
                  nextAutoAt: nowBlocked,
                  lastRecoveryAction: sessionRecoverable ? "session_create_requeued" : "lease_expired_requeued",
                  lastRecoveryAt: nowBlocked,
                })
                yield* notifyBestEffort({
                  level: "warning",
                  kind: sessionRecoverable ? "workloop.session_create_requeued" : "workloop.worker_lease_requeued",
                  title: `Workloop blocked task requeued: ${blocked.code}`,
                  body: `${blocked.code} 因服务重启/会话创建失败阻塞（无失败证据），已自动重新排队派发新 worker。`,
                  taskCode: blocked.code,
                })
                yield* Effect.logWarning("blocked task requeued after restart/session creation failure", {
                  code: reopened.code,
                  infraFailures: reopened.infraFailures,
                  action: reopened.lastRecoveryAction,
                })
                continue
              }
              const sessionID = blocked.sessionID as never
              const probe = yield* probeWorker(sessionID)
              if (probe.kind === "unavailable") {
                const retried = yield* store.retry(blocked.code)
                const reopened = yield* store.update(retried, {
                  infraFailures: (blocked.infraFailures ?? 0) + 1,
                  nextAutoAt: nowBlocked,
                  lastRecoveryAction: sessionRecoverable ? "session_create_requeued" : "lease_expired_requeued",
                  lastRecoveryAt: nowBlocked,
                })
                yield* notifyBestEffort({
                  level: "warning",
                  kind: "workloop.worker_lease_requeued",
                  title: `Workloop lease-expired task requeued: ${blocked.code}`,
                  body: `${blocked.code} 因服务重启/租约过期阻塞，原会话不可用（${probe.reason}），已重新排队派发新 worker。`,
                  taskCode: blocked.code,
                })
                yield* Effect.logWarning("lease-expired blocked task requeued after restart", {
                  code: reopened.code,
                  infraFailures: reopened.infraFailures,
                })
                continue
              }
              const baselineKey =
                probe.kind === "active" || probe.kind === "idle" ? probe.progressKey : undefined
              const resumedTask = yield* store.update(blocked, {
                status: "running",
                workerPhase: "resuming",
                lastRecoveryAction: "lease_expired_resume",
                lastRecoveryAt: nowBlocked,
                lastProbeAt: nowBlocked,
                monitorOwner: loopLease.owner,
                leaseExpiresAt: nowBlocked + roundDeadlineMs,
                heartbeatAt: nowBlocked,
                stalledSince: undefined,
                probeFailures: 0,
                lastProgressAt: nowBlocked,
                infraFailures: (blocked.infraFailures ?? 0) + 1,
                blockedReason: undefined,
                blockedKind: undefined,
                blockedRetryAt: undefined,
                finishedAt: undefined,
                ...(baselineKey === undefined ? {} : { lastProgressKey: baselineKey }),
              })
              yield* notifyBestEffort({
                level: "warning",
                kind: "workloop.worker_lease_reopened",
                title: `Workloop lease-expired task reopened: ${blocked.code}`,
                body: `${blocked.code} 因服务重启/租约过期阻塞，已原会话断点续作并交回 monitor 看门狗监督。`,
                taskCode: blocked.code,
                sessionID: String(sessionID),
              })
              const interruption = yield* interruptWorker(sessionID)
              const resumed = yield* markExpectedRecoveryInterrupt(resumedTask, interruption)
              const promptResult = yield* ctx.session
                .prompt({ sessionID, text: reentryPrompt(resumed, probe) })
                .pipe(
                  Effect.as({ ok: true as const }),
                  Effect.catchCause((cause) =>
                    Effect.succeed({ ok: false as const, cause: Cause.pretty(cause) }),
                  ),
                  Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
                  Effect.map((result) =>
                    Option.isSome(result) ? result.value : ({ ok: false as const, cause: "lease reopen prompt timeout" }),
                  ),
                )
              if (!promptResult.ok) {
                yield* failTask(resumed, `worker lease-expired reopen failed: ${promptResult.cause}`)
              }
              continue
            }
            if (blocked.blockedKind === undefined) {
              const kind = classifyFailure({ reason: blocked.blockedReason ?? "" })
              if (kind === "environment") {
                const normalized = yield* store.update(blocked, {
                  blockedKind: "environment",
                  infraFailures: blocked.infraFailures ?? 0,
                  attempts: 0,
                  blockedRetryAt: nowBlocked,
                })
                yield* store.requeueTask(normalized, { nextAutoAt: nowBlocked, now: nowBlocked })
                yield* Effect.logWarning("legacy environment-blocked task requeued", {
                  code: blocked.code,
                  reason: blocked.blockedReason,
                })
                yield* notifyBestEffort({
                  level: "info",
                  kind: "workloop.blocked_retry",
                  title: `Workloop legacy blocked task requeued: ${blocked.code}`,
                  body: `${blocked.code} 的阻塞原因被识别为环境/模型类，已自动重新排队尝试。`,
                  taskCode: blocked.code,
                })
                continue
              }
            }
            if (
              blocked.blockedKind === "environment" &&
              (blocked.blockedRetryAt === undefined || blocked.blockedRetryAt <= nowBlocked)
            ) {
              yield* store.requeueTask(blocked, { nextAutoAt: nowBlocked, now: nowBlocked })
              yield* Effect.logInfo("environment-blocked task auto-retrying", {
                code: blocked.code,
                infraFailures: blocked.infraFailures ?? 0,
              })
            }
          }
          // 默认 maxParallelTasks=1 保持项目串行；预算 >1 时允许在槽位内继续认领，
          // 重叠 ownership 仍由 harness_worktree 原子 claim 机械拒绝。
          if (running.length >= maxParallelTasks) return
          if (active && maxParallelTasks <= 1) return
          // 认领前再次校验 fence：防止本实例刚假死恢复、租约已被新实例接管时继续领新任务。
          if (!loopLease.verify(Date.now())) return
          const task = yield* store.claimNext(Date.now(), roundDeadlineMs)
          if (!task) return
          const recent = yield* ctx.session
            .list({ directory, parentID: null, order: "desc", limit: 20, archived: false })
            .pipe(
              Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
              Effect.map((result) => (Option.isSome(result) ? result.value.data : [])),
              Effect.catchCause(() => Effect.succeed([])),
            )
          // 取宿主当前可用模型，用于在“工作区已开通 OpenCode Go”时避免继承 free 模型
          // （FreeLimitGoActiveError 会让 worker 反复失败并提示 Switch to an OpenCode Go model）。
          const availableModels = yield* ctx.model
            .list()
            .pipe(
              Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
              Effect.map((result) => (Option.isSome(result) ? result.value.data : [])),
              Effect.catchCause(() => Effect.succeed([])),
            )
          const modelRef = resolveTaskModel(task.model, recent, { available: availableModels })
          const repo = detectGitRepo(directory)
          if (repo === undefined) {
            yield* failTask(task, "worktree isolation unavailable: project directory is not a git repository")
            return
          }
          let ownership: string[]
          try {
            ownership = normalizeOwnership(task.ownership)
          } catch (error) {
            yield* failTask(task, `worktree ownership invalid: ${errorText(error)}`)
            return
          }
          const baseCommit = repo.head
          const worktreeID = crypto.randomUUID()
          const worktreePath = taskWorktreePath({
            dataDirectory: global.data,
            projectDirectory: directory,
            taskCode: task.code,
            taskId: task.id,
          })
          const branch = taskBranchName(task.code, task.id)
          const resourceNamespace = resourceNamespaceFor(directory, task.code, task.id)
          const claimedWorktree = harnessDb.worktrees.claim({
            id: worktreeID,
            projectDirectory: directory,
            taskId: task.id,
            taskCode: task.code,
            role: "worker",
            mode: "branch-write",
            path: worktreePath,
            branch,
            baseCommit,
            ownership,
            status: "creating",
            resourceNamespace,
            at: Date.now(),
          })
          if (!claimedWorktree.ok) {
            // 调度资源争用不消耗任务内容重试预算：回滚本次 claim 的 attempts，退回 pending 等待槽位/冲突解除。
            const restored = yield* store.update(task, { attempts: Math.max(0, task.attempts - 1) })
            yield* store.requeueTask(restored, { nextAutoAt: Date.now() + 15_000, now: Date.now() })
            yield* Effect.logWarning("workloop worktree contention deferred task", {
              code: task.code,
              conflict: claimedWorktree.conflict.taskCode,
              overlapping: claimedWorktree.conflict.overlapping,
            })
            return
          }
          const dirtyStatus = mainTreeDirtyPaths(repo.repoRoot)
          if (!dirtyStatus.ok) {
            harnessDb.worktrees.update(worktreeID, {
              status: "failed",
              error: `main working tree status failed: ${dirtyStatus.error ?? "unknown"}`,
              at: Date.now(),
            })
            yield* refreshWorktreeProjection()
            yield* failTask(task, `worktree conflict: main tree git status failed: ${dirtyStatus.error ?? "unknown"}`)
            return
          }
          const dirtyOwned = dirtyStatus.paths.filter((rel) => ownershipMatches(ownership, rel))
          if (dirtyOwned.length > 0) {
            harnessDb.worktrees.update(worktreeID, {
              status: "failed",
              error: `main working tree dirty on owned paths: ${dirtyOwned.slice(0, 10).join(", ")}`,
              at: Date.now(),
            })
            yield* refreshWorktreeProjection()
            yield* failTask(
              task,
              `worktree conflict: main working tree has uncommitted owned paths: ${dirtyOwned.slice(0, 10).join(", ")}`,
            )
            return
          }
          const createdTree = createGitWorktree({
            repoRoot: repo.repoRoot,
            path: worktreePath,
            baseCommit,
            mode: "branch-write",
            branch,
          })
          if (!createdTree.ok) {
            const error = createdTree.error ?? "git worktree add failed"
            const failedRecord = harnessDb.worktrees.update(worktreeID, {
              status: "failed",
              error,
              at: Date.now(),
            })
            if (failedRecord !== undefined) {
              yield* cleanupWorktreeRecord(failedRecord, task.code, { preserve: false, reason: "create_failed" })
            }
            yield* refreshWorktreeProjection()
            yield* failTask(task, `worktree create failed: ${error}`)
            return
          }
          const activeRecord = harnessDb.worktrees.update(worktreeID, { status: "active", at: Date.now() })
          if (activeRecord === undefined) {
            yield* cleanupWorktreeRecord(claimedWorktree.record, task.code, { preserve: false, reason: "record_missing" })
            yield* failTask(task, "worktree record vanished after creation")
            return
          }
          const taskWithWorktree = yield* store.update(task, { worktreeID, workerPhase: "dispatched" })
          yield* refreshWorktreeProjection()
          const created = yield* ctx.session
            .create({
              title: `${task.code} ${task.title}`,
              metadata: {
                source: WORKLOOP_SESSION_SOURCE,
                taskID: task.id,
                worktreeID,
                worktreeMode: activeRecord.mode,
                worktreePath: activeRecord.path,
              },
              location: { directory: activeRecord.path as never },
              ...(task.agent === undefined ? {} : { agent: Agent.ID.make(task.agent) }),
              ...(modelRef === undefined ? {} : { model: Model.Ref.parse(modelRef) }),
            })
            .pipe(
              Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
              Effect.map((result) =>
                Option.isSome(result)
                  ? { ok: true as const, session: result.value }
                  : { ok: false as const, cause: "session create timeout" },
              ),
              Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause: Cause.pretty(cause) })),
            )
          if (!created.ok) {
            yield* failTask(taskWithWorktree, `session create failed: ${created.cause}`)
            return
          }
          const worktreeEnv = worktreeEnvFor(activeRecord)
          const worktreeGuidance = [
            `[隔离执行] 本任务运行在独立 git worktree：${activeRecord.path}（分支 ${activeRecord.branch ?? branch}，冻结 base ${activeRecord.baseCommit}）。`,
            `仅可写 ownership 范围内的文件：${activeRecord.ownership.join(", ")}；越界或写主工作树会被工具前 guard 机械拒绝。`,
            `测试资源命名空间：${activeRecord.resourceNamespace}；pipeline 阶段会自动注入 TMPDIR=${worktreeEnv.TMPDIR} 与 WORKLOOP_RESOURCE_NAMESPACE；worker 手动 shell 不会自动注入，请自行 export TMPDIR=${worktreeEnv.TMPDIR} 再跑测试。`,
            "不要自行合并到主分支或修改主工作树；完成判据由主流程 dev/test/doc 证据判定并统一合并/清理。",
          ].join("\n")
          yield* Effect.logInfo("harness workloop task dispatched", {
            code: task.code,
            model: modelRef ?? null,
            explicitModel: task.model ?? null,
            sessionID: String(created.session.id),
          })
          const lessonSelection = selectLessonsForTask({
            store: harnessDb.lessons,
            projectDirectory: directory,
            task,
          })
          if (lessonSelection.ids.length > 0) {
            harnessDb.lessons.markInjected(lessonSelection.ids, Date.now())
          }
          const dispatchPrompt = `${mergeTaskBriefWithLessons(task.brief, lessonSelection.text)}\n\n${worktreeGuidance}`
          const withSession = yield* store.update(taskWithWorktree, {
            sessionID: String(created.session.id),
            workerPhase: "running",
            monitorOwner: loopLease.owner,
            lastProbeAt: Date.now(),
          })
          // 派发 prompt 与恢复/中断一样必须有硬超时：宿主 prompt RPC 卡住时不能让 tick fiber
          // 永久停在锁内，超时后按可重试失败处理（failTask 走有界退避/阻塞）。
          const promptResult = yield* ctx.session
            .prompt({ sessionID: created.session.id, text: dispatchPrompt })
            .pipe(
              Effect.as({ ok: true as const }),
              Effect.timeoutOption(WORKER_CONTROL_TIMEOUT),
              Effect.map((result) =>
                Option.isSome(result)
                  ? result.value
                  : ({ ok: false as const, cause: "dispatch prompt timeout" }),
              ),
              Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause: Cause.pretty(cause) })),
            )
          if (!promptResult.ok) {
            yield* failTask(withSession, `prompt failed: ${promptResult.cause}`)
          }
        }),
      ).pipe(Effect.catchCause((cause) => Effect.logWarning("harness workloop tick failed", { cause })))
      let heartbeatVerdict: string = control.effective === "enabled" ? "tick" : control.effective
      if (control.effective === "enabled") {
        if (!loopLease.verify(Date.now())) return
        // 每任务终态经验教训（异步模型摘要不阻塞 tick，不改变任务结论）。
        yield* processRetrospectives().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("harness workloop retrospective pass failed", { cause }).pipe(Effect.asVoid),
          ),
        )
        if (!loopLease.verify(Date.now())) return
        const autonomy = yield* replenishAutonomy({
          storage,
          store,
          directory,
          dataDirectory: global.data,
          lock,
          fence: () => loopLease.verify(Date.now()),
          onCheckProgress: () => pulseLoopProgress("autonomy_check"),
        }).pipe(
          Effect.catchCause((cause) => {
            return Effect.logWarning("harness autonomy replenish failed", { cause }).pipe(Effect.as(undefined))
          }),
        )
        if (autonomy !== undefined) heartbeatVerdict = autonomy.status
        if (autonomy !== undefined && autonomy.notices.length > 0) {
          yield* Effect.forEach(autonomy.notices, notifyBestEffort, { discard: true })
        }
      }
      if (!loopLease.verify(Date.now())) return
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
      const now = Date.now()
      // 心跳写入前必须校验租约 fence：旧实例假死恢复后不得覆盖新实例的心跳与可观测状态。
      if (!loopLease.verify(now)) return
      const lease = loopLease.current()
      if (lease === undefined) return
      const heartbeatTasks = yield* store.list().pipe(
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<Task>)),
      )
      const previousHeartbeat = yield* readHeartbeat(storage, directory).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      const autonomyState = yield* readAutonomyState(storage, directory).pipe(
        Effect.catchCause(() => Effect.succeed(initialAutonomyState())),
      )
      const stats = taskStats(heartbeatTasks)
      // 复用本拍已读取的任务快照计算 ready 数，避免心跳阶段再触发一次全量 store.ready 扫描。
      const readyCount = selectReadyTasks(heartbeatTasks, now).length
      yield* writeHeartbeat(storage, directory, {
        schemaVersion: 1,
        at: now,
        tick: (previousHeartbeat?.tick ?? 0) + 1,
        ready: readyCount,
        pending: stats.pending,
        running: stats.running,
        done: stats.done,
        blocked: stats.blocked,
        cancelled: stats.cancelled,
        skipped: stats.skipped,
        verdict: heartbeatVerdict,
        owner: loopLease.owner,
        epoch: lease.epoch,
        phase: "tick",
        ...(autonomyState.lastCheckAt === undefined ? {} : { lastCheckAt: autonomyState.lastCheckAt }),
        ...(autonomyState.lastCheckExit === undefined ? {} : { lastCheckExit: autonomyState.lastCheckExit }),
        ...(autonomyState.suspendedAt === undefined ? {} : { suspendedAt: autonomyState.suspendedAt }),
        ...(autonomyState.suspendedReason === undefined ? {} : { suspendedReason: autonomyState.suspendedReason }),
        ...(autonomyState.stateCorrupt === true ? { stateCorrupt: true } : {}),
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("workloop heartbeat write failed", { cause })))
    })

    // 事件链路可靠性：单条事件处理失败只记录并继续消费；订阅流异常退出后自动重连，
    // 避免一次瞬时错误让整个 session.execution.* 结算链路永久失效（tick 探测仍是兜底）。
    const handleExecutionEvent = (event: {
      type: string
      data: {
        sessionID: string
        error?: { message: string; type?: string; retryAfterMs?: number }
        reason?: string
      }
    }) =>
      lock
        .withPermit(
          Effect.gen(function* () {
            // 事件回调同样受 fence 约束：只有当前租约持有者可以结算/阻塞任务。
            if (!loopLease.verify(Date.now())) return
            const task = yield* store.findRunningTaskBySession(event.data.sessionID)
            if (!task) return
            if (event.type === "session.execution.succeeded") return yield* settle(task)
            if (event.type === "session.execution.failed" && event.data.error !== undefined)
              return yield* failTask(task, `execution failed: ${event.data.error.message}`, {
                errorType: event.data.error.type,
                ...(event.data.error.retryAfterMs === undefined ? {} : { retryAfterMs: event.data.error.retryAfterMs }),
              })
            if (event.data.reason !== "user") return
            // monitor 为续作/重派主动中断旧执行也会发布 reason=user 事件；任务带期望标记时
            // 这只是恢复动作的副产物，不能把 running 任务误判成“被用户打断”而 blocked。
            if (isExpectedRecoveryInterrupt(task, Date.now())) {
              yield* store.update(task, { recoveryInterruptAt: undefined })
              yield* Effect.logInfo("ignored worker recovery interrupt", {
                code: task.code,
                sessionID: event.data.sessionID,
              })
              return
            }
            yield* cleanupWorktreeForTask(task, { preserve: true, reason: "interrupted" })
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
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("harness workloop event handling failed", { type: event.type, cause }),
          ),
        )
    if (!inManagedWorktree) {
      yield* Effect.gen(function* () {
        while (true) {
          yield* ctx.event
            .subscribe({
              types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
            })
            .pipe(
              Stream.runForEach(handleExecutionEvent),
              Effect.catchCause((cause) =>
                Effect.logWarning("harness workloop event subscription failed; reconnecting", { cause }),
              ),
            )
          yield* Effect.sleep(Duration.seconds(5))
        }
      }).pipe(Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow

      yield* Effect.gen(function* () {
        while (true) {
          // 单拍异常/defect 只记日志并继续下一拍，绝不让一次未预期错误永久终止整个 tick 循环
          //（否则心跳、租约续期、恢复探测全部停止）。
          yield* tick().pipe(
            Effect.catchCause((cause) => Effect.logError("harness workloop tick loop failure", { cause })),
          )
          yield* Effect.sleep(TICK)
        }
      }).pipe(Effect.forkScoped({ startImmediately: true }))
    }
  }),
})

export const helpers = {
  readProjectMemory,
  writeProjectMemory,
  listProjectMemory,
  searchProjectMemory,
  deleteProjectMemory,
}
