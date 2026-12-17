import type { StageEvidence, Task } from "./model.js"
import type { PipelineConfig } from "./toml.js"

export const DEFAULT_RETRY_BACKOFF_MS = 30_000

export interface FailureRetryInput {
  readonly task: Task
  readonly evidence?: readonly StageEvidence[]
  readonly pipeline?: PipelineConfig
  readonly now?: number
  readonly defaultBackoffMs?: number
}

export interface FailureRetryDecision {
  readonly retry: boolean
  readonly nextAutoAt?: number
  readonly backoffMs?: number
  readonly stage?: string
  readonly stageAttempts?: number
  readonly stageMaxAttempts?: number
  readonly taskAttempts: number
  readonly taskMaxAttempts: number
}

/**
 * Decide whether a failed task returns to pending with backoff or blocks.
 * Both the failing stage's `max_attempts`/`backoff_s` and the task's
 * `maxAttempts` are hard limits, so retries can never loop forever.
 */
export function decideFailureRetry(input: FailureRetryInput): FailureRetryDecision {
  const now = input.now ?? Date.now()
  const evidence = input.evidence ?? input.task.evidence ?? []
  const taskAttempts = input.task.attempts
  const taskMaxAttempts = Math.max(1, input.task.maxAttempts)
  const failed = evidence.findLast((item) => item.verdict !== "pass")
  const stage = failed ? input.pipeline?.stages.find((item) => item.code === failed.stage) : undefined
  const stageAttempts = failed ? evidence.filter((item) => item.stage === failed.stage).length : undefined
  const stageMaxAttempts = stage ? Math.max(1, stage.max_attempts) : undefined
  const backoffMs = stage ? Math.max(0, stage.backoff_s * 1000) : (input.defaultBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS)
  const base = {
    ...(failed === undefined ? {} : { stage: failed.stage }),
    ...(stageAttempts === undefined ? {} : { stageAttempts }),
    ...(stageMaxAttempts === undefined ? {} : { stageMaxAttempts }),
    taskAttempts,
    taskMaxAttempts,
  }
  const stageExhausted = stageMaxAttempts !== undefined && stageAttempts !== undefined && stageAttempts >= stageMaxAttempts
  const taskExhausted = taskAttempts >= taskMaxAttempts
  if (stageExhausted || taskExhausted) return { ...base, retry: false, backoffMs }
  return { ...base, retry: true, nextAutoAt: now + backoffMs, backoffMs }
}
