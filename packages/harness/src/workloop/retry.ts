import type { StageEvidence, Task } from "./model.js"
import type { PipelineConfig } from "./toml.js"

/**
 * 失败重试/退避决策（纯函数，不写库）。
 *
 * 规则与边界：
 * - 同时尊重阶段 `max_attempts` 与任务 `maxAttempts`，任一耗尽立即 blocked，禁止无界重试。
 * - 只看本次运行证据定位失败阶段（currentEvidence 优先），累计证据只用于 stageAttempts 计数；
 *   若本次失败缺证据（例如 prompt 失败、worker 重派）走默认退避，不被历史失败阶段预算误判耗尽。
 * - 坑点：退避来自 pipeline 阶段 backoff_s，改配置会立即影响下一次重试时间；不要把这里的默认值
 *   当作全局预算，真正的总尝试上限仍在任务 attempts/maxAttempts。
 * - 待完善点：当前固定线性退避，没有指数退避与抖动；需要时在保持上界的前提下演进。
 */
export const DEFAULT_RETRY_BACKOFF_MS = 30_000
export const DEFAULT_INFRA_MAX_FAILURES = 3
export const DEFAULT_INFRA_BACKOFF_MS = 15_000
export const DEFAULT_INFRA_BACKOFF_CAP_MS = 30 * 60_000
export const DEFAULT_BLOCKED_ENV_REBASE_MS = 5 * 60_000
export const DEFAULT_BLOCKED_ENV_MAX_RETRY_DELAY_MS = 6 * 60 * 60_000

export type FailureKind = "task" | "environment" | "worker" | "approval" | "unknown"

export interface FailureClassificationInput {
  readonly reason: string
  readonly errorType?: string
  readonly hasFailedEvidence?: boolean
}

/**
 * 失败归因分类（纯函数，供 failTask/blocked monitor 共用）。
 * 关键边界：
 * - 已有流水线失败证据/验证失败 ⇒ task 失败，进入内容 attempts/maxAttempts 有界重试，耗尽才 blocked。
 * - 模型路由/凭据/配额/网络/服务不可用等外部条件 ⇒ environment，使用独立 infraFailures 退避预算，
 *   不消耗任务内容 attempts；达到上限进入 blockedKind=environment，由 blocked monitor 定周期自愈重试。
 * - session/worker 失联、租约过期、prompt/resume 失败（且未命中环境模式）⇒ worker；
 * - 审批拒绝/过期/held 配额 ⇒ approval。
 * - 分类只基于结构化证据与已知错误文本模式；不确定时落 task（保守不无限重试），由人工 retry。
 */
export function classifyFailure(input: FailureClassificationInput): FailureKind {
  const reason = input.reason.trim()
  const text = `${input.errorType ?? ""} ${reason}`
  if (input.hasFailedEvidence === true || /^pipeline:/i.test(reason) || /^dev:|^test:|^doc:/i.test(reason)) {
    return "task"
  }
  if (/approval[_ -]?(denied|expired|cancelled)|held_quota|审批/i.test(text)) return "approval"
  if (
    /OpenCode Go is active|Switch to an OpenCode Go model|FreeLimitGoActiveError|FreeUsageLimitError|GoUsageLimitError|BudgetLimitError|Free usage limit reached|go-active|go-limit|switch to a .* model|model[_ -]?(not|missing|unavailable|not selected)|provider|credential|unauthori[sz]ed|forbidden|api[_ -]?key|rate[_ -]?limit|too many requests|quota|billing|overloaded|service unavailable|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|network|connect.*failed|session create (?:failed|timeout)|请求.*超时/i.test(
      text,
    )
  ) {
    return "environment"
  }
  if (/session unavailable|session lost|session create failed|prompt failed|resume failed|worker lease expired|worker stalled|lease expired/i.test(reason)) {
    return "worker"
  }
  return "task"
}

/** 环境失败未达 blocked 上限前的指数退避（非有限 retryAfterMs 忽略，避免污染 nextAutoAt）。 */
export function infrastructureBackoffMs(infraFailures: number, retryAfterMs?: number): number {
  const base = retryAfterMs !== undefined && Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs) : 0
  const failures = Number.isNaN(infraFailures) ? 1 : Math.max(1, infraFailures)
  const exp = Math.min(DEFAULT_INFRA_BACKOFF_CAP_MS, DEFAULT_INFRA_BACKOFF_MS * 2 ** Math.max(0, failures - 1))
  return Math.max(base, exp)
}

/** environment blocked 后由 blocked monitor 自动重入的延迟（指数退避封顶，不永久死锁）。 */
export function blockedEnvironmentRetryDelayMs(infraFailures: number): number {
  const failures = Number.isNaN(infraFailures) ? DEFAULT_INFRA_MAX_FAILURES : Math.max(DEFAULT_INFRA_MAX_FAILURES, infraFailures)
  const over = Math.max(0, failures - DEFAULT_INFRA_MAX_FAILURES)
  return Math.min(DEFAULT_BLOCKED_ENV_MAX_RETRY_DELAY_MS, DEFAULT_BLOCKED_ENV_REBASE_MS * 2 ** over)
}

export interface FailureRetryInput {
  readonly task: Task
  /** 累计阶段证据历史（供 stage max_attempts 计数与审计）；缺省回退 task.evidence。 */
  readonly evidence?: readonly StageEvidence[]
  /**
   * 本次失败实际产生的证据（可为空数组）。提供时“失败阶段”只从本轮证据定位，
   * 历史失败只用于累计 stageAttempts；这样历史 pipeline 失败不会把后续 worker/prompt
   * 失败误判成旧阶段内容失败或套用旧阶段退避。未提供时保持从 evidence 定位以兼容直接调用。
   */
  readonly currentEvidence?: readonly StageEvidence[]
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
  const failureSource = input.currentEvidence ?? evidence
  const taskAttempts = input.task.attempts
  const taskMaxAttempts = Math.max(1, input.task.maxAttempts)
  const failed = failureSource.findLast((item) => item.verdict !== "pass")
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
