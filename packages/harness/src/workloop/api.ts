import { Rpc } from "@opencode/schema/rpc"
import { Schema } from "effect"
import { StageEvidence, TaskStatus } from "./model.js"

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
  sessionID: Schema.optionalKey(Schema.String),
  blockedReason: Schema.optionalKey(Schema.String),
  elapsedMs: Schema.optionalKey(Schema.Finite),
}).annotate({ identifier: "Workloop.TaskSummary" })
export type TaskSummary = typeof TaskSummary.Type

export const TaskStats = Schema.Struct({
  pending: Schema.Finite,
  running: Schema.Finite,
  done: Schema.Finite,
  blocked: Schema.Finite,
  cancelled: Schema.Finite,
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
  nextAutoAt: Schema.optionalKey(Schema.Finite),
  leaseExpiresAt: Schema.optionalKey(Schema.Finite),
  heartbeatAt: Schema.optionalKey(Schema.Finite),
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
 * TUI-facing RPC for the native workloop. The server plugin in packages/harness
 * registers it per Location; clients call `snapshot`/`detail` and refresh on `changed`.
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
