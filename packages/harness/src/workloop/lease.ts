import type { Task } from "./model.js"

/**
 * 默认单轮 worker 硬上限（45 分钟），对齐 ~/.ai unattended-loop 的 round_deadline。
 * 注意：租约到期不是“直接判失败”，worker monitor 会先尝试同会话续作，次数耗尽再重新派出；
 * 真正硬边界由任务的 attempts/maxAttempts 与 pipeline 证据共同兜底。
 */
export const DEFAULT_WORKER_LEASE_MS = 45 * 60_000

export function leaseDeadline(task: Task, fallbackMs = DEFAULT_WORKER_LEASE_MS): number | undefined {
  if (task.status !== "running") return undefined
  if (task.leaseExpiresAt !== undefined) return task.leaseExpiresAt
  const started = task.startedAt ?? task.updatedAt
  return started + fallbackMs
}

export function isLeaseExpired(task: Task, now = Date.now(), fallbackMs = DEFAULT_WORKER_LEASE_MS): boolean {
  if (task.status !== "running") return false
  const deadline = leaseDeadline(task, fallbackMs)
  return deadline !== undefined && now >= deadline
}
