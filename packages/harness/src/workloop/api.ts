import { Rpc } from "@opencode/schema/rpc"
import { Schema } from "effect"
import { Approval } from "../approval.js"
import { Notification } from "../notify.js"
import { Candidate, StageEvidence, TaskStatus } from "./model.js"

/**
 * TUI 与插件之间的 workloop RPC schema。
 *
 * 审计要点（2026-12-17 可交互/可感知扩展）：
 * - `TaskSummary/TaskDetail/WorkloopSnapshot` 是新字段进入 TUI 的唯一契约；改字段必须同步
 *   projection.ts、TUI workloop-data.ts 与类型测试，避免旧客户端解码失败。
 * - 新增 `control`/`ack`/`decideApproval` 写 RPC：都是用户显式操作（TUI 按键或显式调用），
 *   不自动触发；服务端 handler 用 `ControlResult { ok, message }` 明确回报成功/失败，不伪装成功。
 * - `autonomy`/`notifications`/`pendingApprovals` 是快照的只读投影（暴露当前循环状态、未读通知、
 *   待审批，避免 workloop 成为黑盒）；不包含任何项目目录写操作，不携带敏感正文（通知本身已脱敏）。
 * - 统计新增 `skipped` 后，workloop-data 的 STATS_ORDER/emptyStats 与测试必须一起更新。
 * - 边界：RPC 只从 harness.db 读写投影，不写项目目录；事件 `changed` 只传目录，不携带任务内容，
 *   客户端收到后自行重新 snapshot，避免大 payload 与越权注入。
 * - 待完善点：目前没有版本协商字段，后续若客户端跨版本需增加 projection schemaVersion。
 */

export const WorktreeView = Schema.Struct({
  id: Schema.String,
  taskCode: Schema.String,
  role: Schema.String,
  mode: Schema.Literals(["branch-write", "readonly-detached"]),
  path: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  baseCommit: Schema.String,
  ownership: Schema.Array(Schema.String),
  status: Schema.Literals(["creating", "active", "merging", "merged", "cleaned", "failed"]),
  resourceNamespace: Schema.String,
  preservedRef: Schema.optionalKey(Schema.String),
  preservedPatch: Schema.optionalKey(Schema.String),
  mergeCommit: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  cleanedAt: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "Workloop.WorktreeView" })
export type WorktreeView = typeof WorktreeView.Type

export const TaskSummary = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  title: Schema.String,
  status: TaskStatus,
  priority: Schema.Finite,
  ownership: Schema.optionalKey(Schema.Array(Schema.String)),
  worktreeID: Schema.optionalKey(Schema.String),
  /** DAG 前置任务 code 列表：TUI 按拓扑层展示任务依赖与阻塞/未开始原因所需。 */
  dependsOn: Schema.Array(Schema.String),
  attempts: Schema.Finite,
  maxAttempts: Schema.Finite,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  startedAt: Schema.optionalKey(Schema.Finite),
  finishedAt: Schema.optionalKey(Schema.Finite),
  nextAutoAt: Schema.optionalKey(Schema.Finite),
  leaseExpiresAt: Schema.optionalKey(Schema.Finite),
  heartbeatAt: Schema.optionalKey(Schema.Finite),
  workerPhase: Schema.optionalKey(Schema.String),
  lastProbeAt: Schema.optionalKey(Schema.Finite),
  probeFailures: Schema.optionalKey(Schema.Finite),
  stalledSince: Schema.optionalKey(Schema.Finite),
  recoveryAttempts: Schema.optionalKey(Schema.Finite),
  lastRecoveryAction: Schema.optionalKey(Schema.String),
  lastRecoveryAt: Schema.optionalKey(Schema.Finite),
  recoveryInterruptAt: Schema.optionalKey(Schema.Finite),
  sessionID: Schema.optionalKey(Schema.String),
  blockedReason: Schema.optionalKey(Schema.String),
  blockedKind: Schema.optionalKey(Schema.String),
  blockedRetryAt: Schema.optionalKey(Schema.Finite),
  infraFailures: Schema.optionalKey(Schema.Finite),
  lastProgressAt: Schema.optionalKey(Schema.Finite),
  lastProgressKey: Schema.optionalKey(Schema.String),
  elapsedMs: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "Workloop.TaskSummary" })
export type TaskSummary = typeof TaskSummary.Type

export const TaskStats = Schema.Struct({
  pending: Schema.Finite,
  running: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
  cancelled: Schema.Finite,
  skipped: Schema.Finite,
}).annotate({ identifier: "Workloop.TaskStats" })
export type TaskStats = typeof TaskStats.Type

/**
 * 自主循环与心跳的可观测投影（TUI 顶部/侧边栏展示用）。
 * `status` 是综合配置、人工暂停、自动挂起与 SAFE 模式后的有效展示状态：
 * not_configured | config_error | draft | active | paused | suspended | safe_mode。
 */
export const AutonomyConfigView = Schema.Struct({
  status: Schema.String,
  selfImprove: Schema.Boolean,
  taskCodePrefix: Schema.String,
  dailyTaskLimit: Schema.Finite,
  checkIntervalMs: Schema.Finite,
  checkCommand: Schema.String,
  noCandidateLimit: Schema.Finite,
  roundDeadlineMs: Schema.Finite,
  maxParallelTasks: Schema.optionalKey(Schema.Finite),
  workerAgent: Schema.optionalKey(Schema.String),
  workerModel: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Workloop.AutonomyConfigView" })
export type AutonomyConfigView = typeof AutonomyConfigView.Type

export const AutonomyStateView = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  noCandidateTicks: Schema.Finite,
  configFingerprint: Schema.optionalKey(Schema.String),
  lastCheckAt: Schema.optionalKey(Schema.Finite),
  lastCheckExit: Schema.optionalKey(Schema.Finite),
  lastCheckFailures: Schema.optionalKey(Schema.Array(Schema.String)),
  lastAutoAt: Schema.optionalKey(Schema.Finite),
  lastAutoCode: Schema.optionalKey(Schema.String),
  lastFocus: Schema.optionalKey(Schema.String),
  safeMode: Schema.optionalKey(Schema.Boolean),
  suspendedAt: Schema.optionalKey(Schema.Finite),
  suspendedReason: Schema.optionalKey(Schema.String),
  manualPaused: Schema.optionalKey(Schema.Boolean),
  manualPausedAt: Schema.optionalKey(Schema.Finite),
  /** 持久化自主运行态损坏/不可读的安全暂停标记；与普通 suspended 区分，需用户显式 resume/reset 才清除。 */
  stateCorrupt: Schema.optionalKey(Schema.Boolean),
  /** 损坏恢复告警是否已发过（一次性通知标记），随运行态投影给 TUI/审计观测。 */
  stateCorruptNotified: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Workloop.AutonomyStateView" })
export type AutonomyStateView = typeof AutonomyStateView.Type

export const AutonomyHeartbeatView = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  at: Schema.Finite,
  tick: Schema.Finite,
  ready: Schema.Finite,
  pending: Schema.Finite,
  running: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
  cancelled: Schema.Finite,
  skipped: Schema.optionalKey(Schema.Finite),
  verdict: Schema.String,
  owner: Schema.optionalKey(Schema.String),
  epoch: Schema.optionalKey(Schema.Finite),
  phase: Schema.optionalKey(Schema.String),
  lastCheckAt: Schema.optionalKey(Schema.Finite),
  lastCheckExit: Schema.optionalKey(Schema.Finite),
  suspendedAt: Schema.optionalKey(Schema.Finite),
  suspendedReason: Schema.optionalKey(Schema.String),
  /** 心跳同步暴露自主运行态损坏标记，避免外部只读门禁把损坏安全暂停误判成普通挂起。 */
  stateCorrupt: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Workloop.AutonomyHeartbeatView" })
export type AutonomyHeartbeatView = typeof AutonomyHeartbeatView.Type

export const WorkloopControlStateView = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  mode: Schema.Literals(["enabled", "paused", "stopped"]),
  updatedAt: Schema.Finite,
  updatedBy: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  invalid: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Workloop.ControlState" })
export type WorkloopControlStateView = typeof WorkloopControlStateView.Type

export const WorkloopControlView = Schema.Struct({
  global: WorkloopControlStateView,
  project: WorkloopControlStateView,
  effective: Schema.Literals(["enabled", "paused", "stopped"]),
  reason: Schema.String,
}).annotate({ identifier: "Workloop.ControlView" })
export type WorkloopControlView = typeof WorkloopControlView.Type

export const AutonomyView = Schema.Struct({
  configured: Schema.Boolean,
  status: Schema.String,
  config: Schema.optionalKey(AutonomyConfigView),
  state: AutonomyStateView,
  heartbeat: Schema.optionalKey(AutonomyHeartbeatView),
  configError: Schema.optionalKey(Schema.String),
  control: Schema.optionalKey(WorkloopControlView),
}).annotate({ identifier: "Workloop.AutonomyView" })
export type AutonomyView = typeof AutonomyView.Type

export const WorkloopSnapshot = Schema.Struct({
  directory: Schema.String,
  generatedAt: Schema.Finite,
  stats: TaskStats,
  tasks: Schema.Array(TaskSummary),
  autonomy: Schema.optionalKey(AutonomyView),
  notifications: Schema.optionalKey(Schema.Array(Notification)),
  unreadNotifications: Schema.optionalKey(Schema.Finite),
  pendingApprovals: Schema.optionalKey(Schema.Array(Approval)),
}).annotate({ identifier: "Workloop.Snapshot" })
export type WorkloopSnapshot = typeof WorkloopSnapshot.Type

export const TaskDetail = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  title: Schema.String,
  brief: Schema.String,
  origin: Schema.optionalKey(Schema.String),
  candidate: Schema.optionalKey(Candidate),
  directory: Schema.String,
  status: TaskStatus,
  priority: Schema.Finite,
  dependsOn: Schema.Array(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  ownership: Schema.optionalKey(Schema.Array(Schema.String)),
  worktreeID: Schema.optionalKey(Schema.String),
  worktree: Schema.optionalKey(WorktreeView),
  attempts: Schema.Finite,
  maxAttempts: Schema.Finite,
  blockedReason: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  blockedKind: Schema.optionalKey(Schema.String),
  blockedRetryAt: Schema.optionalKey(Schema.Finite),
  infraFailures: Schema.optionalKey(Schema.Finite),
  lastProgressAt: Schema.optionalKey(Schema.Finite),
  lastProgressKey: Schema.optionalKey(Schema.String),
  nextAutoAt: Schema.optionalKey(Schema.Finite),
  leaseExpiresAt: Schema.optionalKey(Schema.Finite),
  heartbeatAt: Schema.optionalKey(Schema.Finite),
  workerPhase: Schema.optionalKey(Schema.String),
  monitorOwner: Schema.optionalKey(Schema.String),
  lastProbeAt: Schema.optionalKey(Schema.Finite),
  probeFailures: Schema.optionalKey(Schema.Finite),
  stalledSince: Schema.optionalKey(Schema.Finite),
  recoveryAttempts: Schema.optionalKey(Schema.Finite),
  lastRecoveryAction: Schema.optionalKey(Schema.String),
  lastRecoveryAt: Schema.optionalKey(Schema.Finite),
  recoveryInterruptAt: Schema.optionalKey(Schema.Finite),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  startedAt: Schema.optionalKey(Schema.Finite),
  finishedAt: Schema.optionalKey(Schema.Finite),
  elapsedMs: Schema.optionalKey(Schema.Finite),
  evidence: Schema.Array(StageEvidence),
}).annotate({ identifier: "Workloop.TaskDetail" })
export type TaskDetail = typeof TaskDetail.Type

export const DetailInput = Schema.Struct({
  code: Schema.String,
}).annotate({ identifier: "Workloop.DetailInput" })
export type DetailInput = typeof DetailInput.Type

export const ChangedEvent = Schema.Struct({
  directory: Schema.String,
}).annotate({ identifier: "Workloop.Changed" })
export type ChangedEvent = typeof ChangedEvent.Type

/**
 * 显式用户控制动作（TUI 按键/RPC 调用）：
 * - retry：仅 blocked/cancelled/skipped 任务可重试，重置 attempts 并保留已通过证据；
 * - cancel：pending/running/blocked 任务取消；running 会先中断 worker 会话；
 * - pause_autonomy / resume_autonomy / reset_autonomy：运行时暂停/恢复/重置自主补货状态。
 * 动作不修改 loop-project.toml，不写项目目录；结果以 ControlResult 明确回报。
 */
export const ControlInput = Schema.Struct({
  action: Schema.Literals([
    "retry",
    "cancel",
    "pause_autonomy",
    "resume_autonomy",
    "reset_autonomy",
    "add_task",
    "update_task",
    "set_control",
  ]),
  code: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  brief: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(Schema.Finite),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  ownership: Schema.optionalKey(Schema.Array(Schema.String)),
  maxAttempts: Schema.optionalKey(Schema.Finite),
  scope: Schema.optionalKey(Schema.Literals(["global", "project"])),
  mode: Schema.optionalKey(Schema.Literals(["enabled", "paused", "stopped"])),
  reason: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Workloop.ControlInput" })
export type ControlInput = typeof ControlInput.Type

export const ControlResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
}).annotate({ identifier: "Workloop.ControlResult" })
export type ControlResult = typeof ControlResult.Type

export const AckInput = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  all: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "Workloop.AckInput" })
export type AckInput = typeof AckInput.Type

export const DecideApprovalInput = Schema.Struct({
  id: Schema.String,
  decision: Schema.Literals(["approve", "deny"]),
  note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Workloop.DecideApprovalInput" })
export type DecideApprovalInput = typeof DecideApprovalInput.Type

/** TUI 配置/观测/评估读模型：与 Web 管理台共享同一套 service 数据源，TUI 不再只读极简摘要。 */
export const ConfigView = Schema.Struct({
  file: Schema.Literals(["loop-project", "pipeline"]),
  exists: Schema.Boolean,
  sourcePath: Schema.String,
  targetPath: Schema.String,
  legacySource: Schema.Boolean,
  content: Schema.String,
  sha256: Schema.String,
  valid: Schema.Boolean,
  validationError: Schema.optionalKey(Schema.String),
  parsed: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "Workloop.ConfigView" })
export type ConfigView = typeof ConfigView.Type

export const ConfigSnapshot = Schema.Struct({
  loopProject: ConfigView,
  pipeline: ConfigView,
}).annotate({ identifier: "Workloop.ConfigSnapshot" })
export type ConfigSnapshot = typeof ConfigSnapshot.Type

export const SaveConfigInput = Schema.Struct({
  file: Schema.Literals(["loop-project", "pipeline"]),
  content: Schema.String,
  expectedHash: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Workloop.SaveConfigInput" })
export type SaveConfigInput = typeof SaveConfigInput.Type

export const SaveConfigResult = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  backupPath: Schema.optionalKey(Schema.String),
  sourcePath: Schema.optionalKey(Schema.String),
  targetPath: Schema.optionalKey(Schema.String),
  sha256: Schema.optionalKey(Schema.String),
  validationError: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "Workloop.SaveConfigResult" })
export type SaveConfigResult = typeof SaveConfigResult.Type

export const ObservabilityView = Schema.Struct({
  generatedAt: Schema.Finite,
  events: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      at: Schema.Finite,
      kind: Schema.String,
      level: Schema.String,
      message: Schema.String,
      taskCode: Schema.optionalKey(Schema.String),
    }),
  ),
  audits: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      at: Schema.Finite,
      actor: Schema.String,
      action: Schema.String,
      result: Schema.String,
      target: Schema.optionalKey(Schema.String),
    }),
  ),
  metrics: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      at: Schema.Finite,
      name: Schema.String,
      value: Schema.Finite,
    }),
  ),
  evaluations: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      generatedAt: Schema.Finite,
      hasMarkdown: Schema.Boolean,
      hasJson: Schema.Boolean,
    }),
  ),
}).annotate({ identifier: "Workloop.ObservabilityView" })
export type ObservabilityView = typeof ObservabilityView.Type

export const EvaluationInput = Schema.Struct({
  name: Schema.String,
}).annotate({ identifier: "Workloop.EvaluationInput" })
export type EvaluationInput = typeof EvaluationInput.Type

export const EvaluationDetail = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  markdown: Schema.optionalKey(Schema.NullOr(Schema.String)),
  json: Schema.optionalKey(Schema.Unknown),
}).annotate({ identifier: "Workloop.EvaluationDetail" })
export type EvaluationDetail = typeof EvaluationDetail.Type

/**
 * TUI 读取/交互的原生 workloop RPC 定义：服务端插件按 Location 注册。
 * 读取方法 snapshot/detail 为只读投影；control/ack/decideApproval 对应用户显式操作，
 * 每次变更后服务端 emit `changed` 让所有 TUI 实例刷新（仍保留周期轮询兜底）。
 */
export const Definition = Rpc.define({
  id: "opencode.harness.workloop",
  methods: {
    snapshot: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(WorkloopSnapshot),
    },
    detail: {
      input: Schema.toStandardSchemaV1(DetailInput),
      output: Schema.toStandardSchemaV1(Schema.NullOr(TaskDetail)),
    },
    control: {
      input: Schema.toStandardSchemaV1(ControlInput),
      output: Schema.toStandardSchemaV1(ControlResult),
    },
    ack: {
      input: Schema.toStandardSchemaV1(AckInput),
      output: Schema.toStandardSchemaV1(ControlResult),
    },
    decideApproval: {
      input: Schema.toStandardSchemaV1(DecideApprovalInput),
      output: Schema.toStandardSchemaV1(ControlResult),
    },
    config: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(ConfigSnapshot),
    },
    saveConfig: {
      input: Schema.toStandardSchemaV1(SaveConfigInput),
      output: Schema.toStandardSchemaV1(SaveConfigResult),
    },
    observability: {
      input: Schema.toStandardSchemaV1(Schema.Struct({})),
      output: Schema.toStandardSchemaV1(ObservabilityView),
    },
    evaluation: {
      input: Schema.toStandardSchemaV1(EvaluationInput),
      output: Schema.toStandardSchemaV1(EvaluationDetail),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(ChangedEvent),
    },
  },
})
