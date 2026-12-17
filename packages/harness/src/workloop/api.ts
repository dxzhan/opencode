import { Rpc } from "@opencode/schema/rpc"
import { Schema } from "effect"
import { Candidate, StageEvidence, TaskStatus } from "./model.js"

/**
 * TUI 与插件之间的 workloop RPC schema（只读投影，不暴露写能力）。
 *
 * 审计要点：
 * - `TaskSummary/TaskDetail/WorkloopSnapshot` 是新字段进入 TUI 的唯一契约；改字段必须同步
 *   projection.ts、TUI workloop-data.ts 与类型测试，避免旧客户端解码失败。
 * - 统计新增 `skipped` 后，workloop-data 的 STATS_ORDER/emptyStats 与测试必须一起更新。
 * - 边界：RPC 只从 harness.db 读取投影，不写项目目录；事件 `changed` 只传目录，不携带任务内容，
 *   客户端收到后自行重新 snapshot，避免大 payload 与越权注入。
 * - 待完善点：目前没有版本协商字段，后续若客户端跨版本需增加 projection schemaVersion。
 */

export const TaskSummary = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  title: Schema.String,
  status: TaskStatus,
  priority: Schema.Finite,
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

export const WorkloopSnapshot = Schema.Struct({
  directory: Schema.String,
  generatedAt: Schema.Finite,
  stats: TaskStats,
  tasks: Schema.Array(TaskSummary),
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
  lastProbeAt: Schema.optionalKey(Schema.Finite),
  probeFailures: Schema.optionalKey(Schema.Finite),
  stalledSince: Schema.optionalKey(Schema.Finite),
  recoveryAttempts: Schema.optionalKey(Schema.Finite),
  lastRecoveryAction: Schema.optionalKey(Schema.String),
  lastRecoveryAt: Schema.optionalKey(Schema.Finite),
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
 * TUI 读取的原生 workloop RPC 定义：服务端插件按 Location 注册，客户端调用
 * `snapshot`/`detail` 并在 `changed` 事件到达后刷新。只读投影，不提供写任务 RPC。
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
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(ChangedEvent),
    },
  },
})
