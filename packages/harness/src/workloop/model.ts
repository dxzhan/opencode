import { Schema } from "effect"

export const TaskStatus = Schema.Literals(["pending", "running", "done", "blocked", "cancelled"])
export type TaskStatus = typeof TaskStatus.Type

export const Verdict = Schema.Literals(["pass", "fail", "unknown"])
export type Verdict = typeof Verdict.Type

export const StageEvidence = Schema.Struct({
  stage: Schema.String,
  attempt: Schema.Finite,
  verdict: Verdict,
  exitCode: Schema.Finite,
  logPath: Schema.String,
  logSha256: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  at: Schema.Finite,
})
export interface StageEvidence extends Schema.Schema.Type<typeof StageEvidence> {}

export const Task = Schema.Struct({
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
  /** Earliest time a failed task may be claimed again after automatic backoff. */
  nextAutoAt: Schema.optionalKey(Schema.Finite),
  /** Deadline for the running worker lease; expired running tasks are interrupted and recovered. */
  leaseExpiresAt: Schema.optionalKey(Schema.Finite),
  /** Last time the worker was observed while running. */
  heartbeatAt: Schema.optionalKey(Schema.Finite),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  startedAt: Schema.optionalKey(Schema.Finite),
  finishedAt: Schema.optionalKey(Schema.Finite),
  evidence: Schema.optionalKey(Schema.Array(StageEvidence)),
})
export interface Task extends Schema.Schema.Type<typeof Task> {}

export const decodeTask = Schema.decodeUnknownOption(Schema.fromJsonString(Task))
