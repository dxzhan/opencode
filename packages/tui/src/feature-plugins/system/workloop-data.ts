import type { TaskDetail, TaskStats, TaskSummary } from "@opencode/harness/workloop/api"

type WorkloopTaskStatus = TaskSummary["status"]
type Evidence = TaskDetail["evidence"][number]

export const STATS_ORDER: readonly WorkloopTaskStatus[] = ["running", "pending", "blocked", "done", "skipped", "cancelled"]

const STATUS_LABEL: Record<WorkloopTaskStatus, string> = {
  pending: "pending",
  running: "running",
  done: "done",
  blocked: "blocked",
  cancelled: "cancelled",
  skipped: "skipped",
}

const STATUS_RANK: Record<WorkloopTaskStatus, number> = {
  running: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  skipped: 4,
  cancelled: 5,
}

export function statusLabel(status: WorkloopTaskStatus): string {
  return STATUS_LABEL[status]
}

export function statusMarker(status: WorkloopTaskStatus): string {
  if (status === "running") return "●"
  if (status === "pending") return "○"
  if (status === "done") return "✓"
  if (status === "blocked") return "✗"
  if (status === "skipped") return "↷"
  return "–"
}

export function emptyStats(): TaskStats {
  return { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0, skipped: 0 }
}

export function statsEntries(stats: TaskStats) {
  return STATS_ORDER.map((status) => ({
    status,
    label: statusLabel(status),
    count: stats[status],
  }))
}

export function formatStats(stats: TaskStats): string {
  return statsEntries(stats)
    .map((entry) => `${entry.label} ${entry.count}`)
    .join(" · ")
}

export function sortTasks(tasks: ReadonlyArray<TaskSummary>): TaskSummary[] {
  return [...tasks].sort(
    (a, b) =>
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      b.priority - a.priority ||
      a.createdAt - b.createdAt ||
      a.code.localeCompare(b.code),
  )
}

export function defaultSelection(tasks: ReadonlyArray<TaskSummary>): string | undefined {
  return sortTasks(tasks)[0]?.code
}

/** Running tasks sort first, so the default selection is the active worker when one exists. */
export function formatTaskMeta(task: TaskSummary): string {
  const parts = [`p${task.priority}`, `attempt ${task.attempts}/${task.maxAttempts}`]
  if (task.status === "running") {
    if (task.workerPhase) parts.push(task.workerPhase)
    if (task.recoveryAttempts) parts.push(`recover ${task.recoveryAttempts}`)
    if (task.sessionID) parts.push(task.sessionID)
    parts.push(formatElapsed(task.elapsedMs))
  }
  if (task.status === "blocked" && task.blockedReason) parts.push(task.blockedReason)
  return parts.join(" · ")
}

export function formatElapsed(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "—"
  if (ms < 1_000) return `${Math.max(0, Math.floor(ms))}ms`
  const seconds = Math.floor(ms / 1_000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`
}

export function emptyStateMessage(): string {
  return "No workloop tasks in this project yet."
}

export const EMPTY_STATE_HINT = "Add work with the workloop tool (action: add) or let the agent plan the pool."

export function evidenceLabel(evidence: Evidence): string {
  return `${evidence.stage} #${evidence.attempt} · ${evidence.verdict} · exit ${evidence.exitCode}`
}

export function latestEvidence(detail: TaskDetail | undefined): Evidence | undefined {
  return detail?.evidence.at(-1)
}

export function detailSummaryItems(detail: TaskDetail) {
  return [
    { label: "status", value: statusLabel(detail.status) },
    { label: "priority", value: String(detail.priority) },
    { label: "attempts", value: `${detail.attempts}/${detail.maxAttempts}` },
    { label: "session", value: detail.sessionID ?? "—" },
    { label: "elapsed", value: formatElapsed(detail.elapsedMs) },
    { label: "origin", value: detail.origin ?? "—" },
    ...(detail.workerPhase === undefined ? [] : [{ label: "worker", value: detail.workerPhase }]),
    ...(detail.recoveryAttempts === undefined
      ? []
      : [
          {
            label: "recovery",
            value: `${detail.recoveryAttempts}${detail.lastRecoveryAction === undefined ? "" : ` (${detail.lastRecoveryAction})`}`,
          },
        ]),
    ...(detail.probeFailures === undefined || detail.probeFailures === 0
      ? []
      : [{ label: "probe failures", value: String(detail.probeFailures) }]),
    ...(detail.agent === undefined ? [] : [{ label: "agent", value: detail.agent }]),
    ...(detail.model === undefined ? [] : [{ label: "model", value: detail.model }]),
  ]
}
