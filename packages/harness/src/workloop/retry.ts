import type { StageEvidence, Task } from "./model.js"
import type { PipelineConfig } from "./toml.js"

/**
 * 失败重试/退避决策（纯函数，不写库）。
 *
 * 规则与边界：
 * - 同时尊重阶段 `max_attempts` 与任务 `maxAttempts`，任一耗尽立即 blocked，禁止无界重试。
 * - 只看最后一次非 pass 的证据定位失败阶段；若缺证据（例如 prompt 失败、worker 重派）走默认退避。
 * - 坑点：退避来自 pipeline 阶段 backoff_s，改配置会立即影响下一次重试时间；不要把这里的默认值
 *   当作全局预算，真正的总尝试上限仍在任务 attempts/maxAttempts。
 * - 待完善点：当前固定线性退避，没有指数退避与抖动；需要时在保持上界的前提下演进。
 */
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
 * 判定失败任务应带退避回到 pending，还是达到上限进入 blocked。
 * 阶段 max_attempts 与任务 maxAttempts 都是硬上限；两者任一耗尽即 blocked，绝不无限重试。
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
