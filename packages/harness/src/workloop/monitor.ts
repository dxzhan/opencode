import type { Task } from "./model.js"
import { isLeaseExpired } from "./lease.js"

/**
 * worker 监控纯决策器（无 IO，便于反向测试与审计）。
 *
 * 职责：
 * - 把“一次 worker 探测结果 + 当前任务状态 + 时间/阈值”机械映射成下一步动作，
 *   避免在 plugin 里堆 if/else，也避免依赖模型自律决定要不要救卡住的 worker。
 *
 * 状态机（running 任务）：
 *   dispatched/running/active ──idle──▶ settle（跑流水线证据结算）
 *   running ──active 且租约未过期──▶ active（刷新 lastProbeAt/heartbeatAt）
 *   running ──probe timeout/unavailable 未达阈值且租约未过期──▶ probe_failed（记 stalledSince）
 *   running ──超时/租约过期/unavailable 达阈值──▶
 *       recoveryAttempts < maxResumes 且会话仍可用 ⇒ resume（同会话中断后继续提示）
 *       否则 ⇒ redispatch（交给 failTask 重排/新会话重新派出，受 attempts/maxAttempts 约束）
 *
 * 关键边界/坑点：
 * - unavailable 表示会话/上下文已经拿不到，不再尝试同会话续作，直接 redispatch，避免对死会话空喊。
 * - idle 优先于超时判断：worker 即使在租约临界点完成，只要最后一次探测看到 idle，也应走证据结算。
 * - 每次 resume 都会重置一轮租约并增加 recoveryAttempts；达到 maxResumes 后必须 redispatch，
 *   不能无限“续作”形成新的假死循环。
 * - 本文件只产出决策，不写 DB、不调用 session；plugin 负责执行动作并在落库前检查 loop lease fence。
 */
export type WorkerProbe =
  | { readonly kind: "idle"; readonly progressKey?: string }
  | { readonly kind: "active"; readonly progressKey?: string }
  | { readonly kind: "timeout"; readonly reason?: string }
  | { readonly kind: "unavailable"; readonly reason: string }

/** 续作态（含重入断点续作）：看门狗窗口应显著短于普通运行，及时发现“没有真正续作”。 */
export function isResumingTask(task: Pick<Task, "workerPhase">): boolean {
  return task.workerPhase === "resuming" || task.workerPhase === "reentry_resuming"
}

/**
 * 重入判定：running 任务记录的监控 owner 不是当前 loop 实例 ⇒ 服务/进程已重入，
 * 原执行链路可能已中断。调用方必须走同会话断点续作流程并继续交给 monitor 看护。
 * 旧数据没有 monitorOwner 时按重入处理（保守恢复而不是直接结算/丢进度）。
 */
export function needsReentryRecovery(task: Pick<Task, "status" | "monitorOwner">, owner: string): boolean {
  return task.status === "running" && task.monitorOwner !== owner
}

/**
 * worker 租约过期导致的历史 blocked（多为服务重启/监控中断）：允许 blocked monitor 自动拉起断点续作。
 * 兼容旧版本把租约过期归因为 blockedKind=task 的记录（历史数据教训），只要不是 environment 且原因明确为租约过期即可。
 */
export function isLeaseExpiredWorkerBlock(
  task: Pick<Task, "status" | "blockedKind" | "blockedReason" | "sessionID">,
): boolean {
  return (
    task.status === "blocked" &&
    task.blockedKind !== "environment" &&
    task.sessionID !== undefined &&
    /租约过期|lease expired/i.test(task.blockedReason ?? "")
  )
}

/**
 * 服务重启/宿主忙时 `session create failed/timeout` 导致的 blocked（无流水线失败证据）：
 * 属于执行环境故障而非任务内容失败，允许 blocked monitor 自动重新排队，不要求人工 retry。
 */
export function isSessionCreateRecoverableBlock(
  task: Pick<Task, "status" | "blockedKind" | "blockedReason">,
): boolean {
  return (
    task.status === "blocked" &&
    task.blockedKind !== "environment" &&
    /session create (?:failed|timeout)/i.test(task.blockedReason ?? "")
  )
}

/** 自动拉起 blocked 任务的最大次数（独立环境计数，避免服务反复重启导致无限重开/刷屏）。 */
export const MAX_LEASE_EXPIRED_REOPENS = 3

export interface WorkerMonitorInput {
  readonly task: Task
  readonly probe: WorkerProbe
  readonly now: number
  /** 连续探测失败多少拍后触发恢复，默认 2（避免偶发一次 RPC 抖动就打断 worker）。 */
  readonly maxProbeFailures?: number
  /** 同一 worker 最多先续作几次，默认 1；再多就重新派出新会话。 */
  readonly maxResumes?: number
  /** 续作/重派时授予的新租约时长；默认沿用任务剩余 lease 或 45 分钟。 */
  readonly leaseMs?: number
  /** 活跃但进度指纹长时间不变时判定僵死的阈值；默认 15 分钟（小于 45m 单轮上限）。 */
  readonly progressStallMs?: number
}

export const DEFAULT_WORKER_PROGRESS_STALL_MS = 15 * 60_000
/**
 * 内部恢复中断的消费窗口：worker monitor 为“续作/重派”主动中断旧执行时会在任务上写
 * recoveryInterruptAt；随后的 session.execution.interrupted(reason=user) 必须被识别为内部动作，
 * 不能误判成人工打断并把正在恢复的任务永久 blocked。事件若在此窗口内未到达则过期失效，
 * 之后真正的用户中断仍按用户意图阻塞任务（fail-closed）。
 */
export const WORKER_RECOVERY_INTERRUPT_TTL_MS = 60_000

export function isExpectedRecoveryInterrupt(
  task: Pick<Task, "recoveryInterruptAt">,
  now: number,
  ttlMs = WORKER_RECOVERY_INTERRUPT_TTL_MS,
): boolean {
  const at = task.recoveryInterruptAt
  if (at === undefined) return false
  const age = now - at
  return age >= 0 && age <= ttlMs
}

export interface WorkerMonitorNotice {
  readonly level: "info" | "warning" | "error"
  readonly kind: string
  readonly title: string
  readonly body: string
}

export type WorkerMonitorDecision =
  | { readonly action: "settle"; readonly reason: string }
  | { readonly action: "active"; readonly patch: Partial<Task>; readonly notice?: WorkerMonitorNotice }
  | { readonly action: "probe_failed"; readonly patch: Partial<Task>; readonly notice?: WorkerMonitorNotice }
  | { readonly action: "resume"; readonly reason: string; readonly patch: Partial<Task>; readonly notice: WorkerMonitorNotice }
  | {
      readonly action: "redispatch"
      readonly reason: string
      readonly patch: Partial<Task>
      readonly notice: WorkerMonitorNotice
    }

const DEFAULT_MAX_PROBE_FAILURES = 2
const DEFAULT_MAX_RESUMES = 1
// 续作/重派默认租约与 unattended-loop 单轮 45 分钟硬上限一致；plugin 会按 loop-project.toml 的
// round_deadline_ms 显式传入，避免这里成为静默默认值来源。
const DEFAULT_RECOVERY_LEASE_MS = 45 * 60_000

export function decideWorkerMonitor(input: WorkerMonitorInput): WorkerMonitorDecision {
  const { task, probe: rawProbe, now } = input
  if (task.status !== "running") return { action: "settle", reason: "task is not running" }

  // 先看最终状态：worker 已经 idle 说明本轮已结束，必须进入证据结算，不能误判为卡死。
  // 例外：刚发起续作（resuming/reentry_resuming）后会话仍停在完全相同的进度指纹（没有产生任何新消息），
  // 说明续作 prompt 没有真正驱动执行，不能直接结算（会跑流水线失败并丢掉断点），要交给恢复看门狗及时干预。
  if (rawProbe.kind === "idle") {
    const noResumeProgress =
      isResumingTask(task) &&
      rawProbe.progressKey !== undefined &&
      task.lastProgressKey !== undefined &&
      rawProbe.progressKey === task.lastProgressKey
    if (!noResumeProgress) return { action: "settle", reason: "worker session idle" }
  }

  const maxProbeFailures = Math.max(1, input.maxProbeFailures ?? DEFAULT_MAX_PROBE_FAILURES)
  const maxResumes = Math.max(0, input.maxResumes ?? DEFAULT_MAX_RESUMES)
  const leaseMs = Math.max(1, input.leaseMs ?? DEFAULT_RECOVERY_LEASE_MS)
  const progressStallMs = Math.max(1, input.progressStallMs ?? DEFAULT_WORKER_PROGRESS_STALL_MS)
  const resuming = isResumingTask(task)
  // 续作看门狗：续作/重入续作后必须在较短窗口内出现实质进度，否则及时进入 stalled/再干预，
  // 而不是沿用普通运行的 15 分钟阈值让断点续作静默卡住。
  const effectiveStallMs = resuming ? Math.min(progressStallMs, 60_000) : progressStallMs
  const leaseExpired = isLeaseExpired(task, now, leaseMs)
  const previousFailures = task.probeFailures ?? 0
  const recoveryAttempts = task.recoveryAttempts ?? 0

  // 僵死探针：session 仍“active”不代表在推进；用消息上下文进度指纹判断是否长时间无实质变化。
  // 坑点：首次 active 没有基线则建立基线；只有重复相同指纹超过 progressStallMs 才判 timeout，
  // 避免单次 RPC 抖动或新会话初始阶段误杀正常执行。
  let probe: WorkerProbe = rawProbe
  let progressPatch: Partial<Task> | undefined
  if (rawProbe.kind === "idle") {
    // 只有“续作后仍停留在旧进度指纹”才会走到这里；按无进展超时进入恢复状态机。
    probe = { kind: "timeout", reason: "resume produced no progress" }
  }
  if (rawProbe.kind === "active") {
    const key = rawProbe.progressKey ?? "active"
    const progressed = task.lastProgressKey !== key
    const lastProgressAt = progressed ? now : (task.lastProgressAt ?? task.startedAt ?? now)
    progressPatch = { lastProgressAt, lastProgressKey: key }
    if (!progressed && now - lastProgressAt >= effectiveStallMs && !leaseExpired) {
      probe = { kind: "timeout", reason: `no progress for ${Math.round((now - lastProgressAt) / 1000)}s` }
    }
  }

  const probeFailed = probe.kind === "timeout" || probe.kind === "unavailable"
  // unavailable 代表会话已丢失，继续观察/等待不会自愈，立即进入恢复（且 canResume=false ⇒ 重派）。
  const shouldRecover = leaseExpired || probe.kind === "unavailable" || (probeFailed && previousFailures + 1 >= maxProbeFailures)
  if (!shouldRecover) {
    if (probeFailed) {
      const failures = previousFailures + 1
      const firstStall = task.workerPhase !== "stalled" && task.stalledSince === undefined
      const detail = "reason" in probe ? probe.reason : "探测超时"
      return {
        action: "probe_failed",
        patch: {
          ...progressPatch,
          workerPhase: "stalled",
          lastProbeAt: now,
          probeFailures: failures,
          stalledSince: task.stalledSince ?? now,
        },
        ...(firstStall
          ? {
              notice: {
                level: "warning",
                kind: "workloop.worker_stalled",
                title: `Workloop worker stalled: ${task.code}`,
                body: `${task.code} 第 ${failures}/${maxProbeFailures} 次探测失败（${detail}），继续观察。`,
              },
            }
          : {}),
      }
    }
    // active 且租约未过期：刷新探测/心跳，恢复时清掉 stalledSince 并通知审计。
    const wasStalled = task.stalledSince !== undefined || task.workerPhase === "stalled" || task.workerPhase === "resuming"
    return {
      action: "active",
      patch: {
        ...progressPatch,
        workerPhase: "active",
        lastProbeAt: now,
        probeFailures: 0,
        heartbeatAt: now,
        stalledSince: undefined,
      },
      ...(wasStalled
        ? {
            notice: {
              level: "info",
              kind: "workloop.worker_recovered",
              title: `Workloop worker recovered: ${task.code}`,
              body: `${task.code} worker 恢复响应，继续运行。`,
            },
          }
        : {}),
    }
  }

  const detail =
    probe.kind === "unavailable"
      ? `会话不可用：${probe.reason}`
      : probe.kind === "timeout"
        ? `探测超时${probe.reason === undefined ? "" : `（${probe.reason}）`}`
        : "worker 租约过期"
  const canResume = probe.kind !== "unavailable" && recoveryAttempts < maxResumes
  const basePatch: Partial<Task> = {
    ...progressPatch,
    lastProbeAt: now,
    probeFailures: previousFailures + (probeFailed ? 1 : 0),
    stalledSince: task.stalledSince ?? now,
    recoveryAttempts: recoveryAttempts + 1,
    lastRecoveryAt: now,
  }

  if (canResume) {
    return {
      action: "resume",
      reason: detail,
      patch: {
        ...basePatch,
        workerPhase: "resuming",
        lastRecoveryAction: "resume",
        leaseExpiresAt: now + leaseMs,
        heartbeatAt: now,
      },
      notice: {
        level: "warning",
        kind: "workloop.worker_resumed",
        title: `Workloop worker resumed: ${task.code}`,
        body: `${task.code} ${detail}，第 ${recoveryAttempts + 1}/${maxResumes + 1} 次恢复：中断当前执行并在原会话续作。`,
      },
    }
  }

  return {
    action: "redispatch",
    reason: detail,
    patch: {
      ...basePatch,
      workerPhase: "redispatched",
      lastRecoveryAction: "redispatched",
    },
    notice: {
      level: "warning",
      kind: "workloop.worker_redispatched",
      title: `Workloop worker redispatched: ${task.code}`,
      body: `${task.code} ${detail}，续作不可用或已达上限，将中断旧会话并重新排队派发新 worker。`,
    },
  }
}
