import type { Task, TaskStatus } from "./model.js"
import type { TaskDetail, TaskStats, TaskSummary, WorkloopSnapshot } from "./api.js"

/**
 * workloop 纯投影函数（无 IO，TUI/observe/心跳共用，便于单测与审计）。
 *
 * 关键约定：
 * - 状态计数必须覆盖 TaskStatus 所有枚举值，新增状态时这里会类型报错提醒补齐。
 * - `taskElapsedMs`：running 用 now 计算，结束态用 finishedAt（缺失回退 updatedAt），不猜测 startedAt。
 * - 可观测字段（workerPhase/lastProbeAt/probeFailures/stalledSince/recoveryAttempts/...）原样透传，
 *   让 TUI/审计者能区分正常执行、探测失败、续作与重派，不在展示层改语义。
 * - 坑点：projection 只做展示，不执行状态迁移；任何“看起来完成”的字段都不能替代 evidence。
 */

/** 计算 worker 用时：running 用 now，终态用 finishedAt（缺失回退 updatedAt），未开始返回 undefined。 */
export function taskElapsedMs(task: Task, now = Date.now()): number | undefined {
  if (task.startedAt === undefined) return undefined
  const end = task.finishedAt ?? (task.status === "running" ? now : task.updatedAt)
  return Math.max(0, end - task.startedAt)
}

export function taskStats(tasks: ReadonlyArray<Task>): TaskStats {
  const counts: Record<TaskStatus, number> = {
    pending: 0,
    running: 0,
    done: 0,
    blocked: 0,
    cancelled: 0,
    skipped: 0,
  }
  for (const task of tasks) counts[task.status] += 1
  return counts
}

export function projectTaskSummary(task: Task, now = Date.now()): TaskSummary {
  const elapsedMs = taskElapsedMs(task, now)
  return {
    id: task.id,
    code: task.code,
    title: task.title,
    status: task.status,
    priority: task.priority,
    dependsOn: [...task.dependsOn],
    ...(task.ownership === undefined ? {} : { ownership: [...task.ownership] }),
    ...(task.worktreeID === undefined ? {} : { worktreeID: task.worktreeID }),
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    ...(task.nextAutoAt === undefined ? {} : { nextAutoAt: task.nextAutoAt }),
    ...(task.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: task.leaseExpiresAt }),
    ...(task.heartbeatAt === undefined ? {} : { heartbeatAt: task.heartbeatAt }),
    ...(task.workerPhase === undefined ? {} : { workerPhase: task.workerPhase }),
    ...(task.lastProbeAt === undefined ? {} : { lastProbeAt: task.lastProbeAt }),
    ...(task.probeFailures === undefined ? {} : { probeFailures: task.probeFailures }),
    ...(task.stalledSince === undefined ? {} : { stalledSince: task.stalledSince }),
    ...(task.recoveryAttempts === undefined ? {} : { recoveryAttempts: task.recoveryAttempts }),
    ...(task.lastRecoveryAction === undefined ? {} : { lastRecoveryAction: task.lastRecoveryAction }),
    ...(task.lastRecoveryAt === undefined ? {} : { lastRecoveryAt: task.lastRecoveryAt }),
    ...(task.recoveryInterruptAt === undefined ? {} : { recoveryInterruptAt: task.recoveryInterruptAt }),
    ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
    ...(task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason }),
    ...(task.blockedKind === undefined ? {} : { blockedKind: task.blockedKind }),
    ...(task.blockedRetryAt === undefined ? {} : { blockedRetryAt: task.blockedRetryAt }),
    ...(task.infraFailures === undefined ? {} : { infraFailures: task.infraFailures }),
    ...(task.lastProgressAt === undefined ? {} : { lastProgressAt: task.lastProgressAt }),
    ...(task.lastProgressKey === undefined ? {} : { lastProgressKey: task.lastProgressKey }),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
  }
}

export function projectTaskDetail(task: Task, now = Date.now(), worktree?: TaskDetail["worktree"]): TaskDetail {
  const elapsedMs = taskElapsedMs(task, now)
  return {
    id: task.id,
    code: task.code,
    title: task.title,
    brief: task.brief,
    ...(task.origin === undefined ? {} : { origin: task.origin }),
    ...(task.candidate === undefined ? {} : { candidate: task.candidate }),
    directory: task.directory,
    status: task.status,
    priority: task.priority,
    dependsOn: [...task.dependsOn],
    ...(task.agent === undefined ? {} : { agent: task.agent }),
    ...(task.model === undefined ? {} : { model: task.model }),
    ...(task.ownership === undefined ? {} : { ownership: [...task.ownership] }),
    ...(task.worktreeID === undefined ? {} : { worktreeID: task.worktreeID }),
    ...(worktree === undefined ? {} : { worktree }),
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    ...(task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason }),
    ...(task.blockedKind === undefined ? {} : { blockedKind: task.blockedKind }),
    ...(task.blockedRetryAt === undefined ? {} : { blockedRetryAt: task.blockedRetryAt }),
    ...(task.infraFailures === undefined ? {} : { infraFailures: task.infraFailures }),
    ...(task.lastProgressAt === undefined ? {} : { lastProgressAt: task.lastProgressAt }),
    ...(task.lastProgressKey === undefined ? {} : { lastProgressKey: task.lastProgressKey }),
    ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
    ...(task.nextAutoAt === undefined ? {} : { nextAutoAt: task.nextAutoAt }),
    ...(task.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: task.leaseExpiresAt }),
    ...(task.heartbeatAt === undefined ? {} : { heartbeatAt: task.heartbeatAt }),
    ...(task.workerPhase === undefined ? {} : { workerPhase: task.workerPhase }),
    ...(task.monitorOwner === undefined ? {} : { monitorOwner: task.monitorOwner }),
    ...(task.lastProbeAt === undefined ? {} : { lastProbeAt: task.lastProbeAt }),
    ...(task.probeFailures === undefined ? {} : { probeFailures: task.probeFailures }),
    ...(task.stalledSince === undefined ? {} : { stalledSince: task.stalledSince }),
    ...(task.recoveryAttempts === undefined ? {} : { recoveryAttempts: task.recoveryAttempts }),
    ...(task.lastRecoveryAction === undefined ? {} : { lastRecoveryAction: task.lastRecoveryAction }),
    ...(task.lastRecoveryAt === undefined ? {} : { lastRecoveryAt: task.lastRecoveryAt }),
    ...(task.recoveryInterruptAt === undefined ? {} : { recoveryInterruptAt: task.recoveryInterruptAt }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    evidence: [...(task.evidence ?? [])],
  }
}

export function projectSnapshot(
  tasks: ReadonlyArray<Task>,
  directory: string,
  now = Date.now(),
): WorkloopSnapshot {
  return {
    directory,
    generatedAt: now,
    stats: taskStats(tasks),
    tasks: tasks.map((task) => projectTaskSummary(task, now)),
  }
}
