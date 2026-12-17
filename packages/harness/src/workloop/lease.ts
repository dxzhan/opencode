import type { Task } from "./model.js"

/** Default running-worker deadline. A stuck worker is interrupted and retried or blocked after this. */
export const DEFAULT_WORKER_LEASE_MS = 30 * 60_000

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
