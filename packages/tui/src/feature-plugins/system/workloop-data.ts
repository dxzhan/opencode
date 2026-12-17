import type { AutonomyView, TaskDetail, TaskStats, TaskSummary, WorkloopSnapshot } from "@opencode/harness/workloop/api"

type WorkloopTaskStatus = TaskSummary["status"]
type Evidence = TaskDetail["evidence"][number]
type Notification = NonNullable<WorkloopSnapshot["notifications"]>[number]
type PendingApproval = NonNullable<WorkloopSnapshot["pendingApprovals"]>[number]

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

/** 相对时间：用于 heartbeat/进度/下次重试的“多久之前/之后”，避免只显示难读的 epoch 毫秒。 */
export function formatRelative(target: number | undefined, now = Date.now()): string {
  if (target === undefined || !Number.isFinite(target)) return "—"
  const diff = target - now
  const span = formatElapsed(Math.abs(diff))
  if (span === "—") return "—"
  if (span === "0ms") return "now"
  return diff >= 0 ? `in ${span}` : `${span} ago`
}

/** Running tasks sort first, so the default selection is the active worker when one exists. */
export function formatTaskMeta(task: TaskSummary, now = Date.now()): string {
  const parts = [`p${task.priority}`, `attempt ${task.attempts}/${task.maxAttempts}`]
  if (task.status === "running") {
    if (task.workerPhase) parts.push(task.workerPhase)
    if (task.recoveryAttempts) parts.push(`recover ${task.recoveryAttempts}`)
    if (task.lastProgressAt !== undefined) parts.push(`progress ${formatRelative(task.lastProgressAt, now)}`)
    if (task.sessionID) parts.push(task.sessionID)
    parts.push(formatElapsed(task.elapsedMs))
  }
  if (task.status === "blocked") {
    if (task.blockedKind) parts.push(task.blockedKind)
    if (task.blockedReason) parts.push(task.blockedReason)
    if (task.blockedRetryAt !== undefined)
      parts.push(task.blockedRetryAt > now ? `auto retry ${formatRelative(task.blockedRetryAt, now)}` : "auto retry due")
  }
  if (task.status === "pending" && task.nextAutoAt !== undefined && task.nextAutoAt > now) {
    parts.push(`ready ${formatRelative(task.nextAutoAt, now)}`)
  }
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

export function detailSummaryItems(detail: TaskDetail, now = Date.now()) {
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
    ...(detail.blockedKind === undefined ? [] : [{ label: "blocked kind", value: detail.blockedKind }]),
    ...(detail.infraFailures === undefined || detail.infraFailures === 0
      ? []
      : [{ label: "infra failures", value: String(detail.infraFailures) }]),
    ...(detail.blockedRetryAt === undefined
      ? []
      : [{ label: "auto retry", value: formatRelative(detail.blockedRetryAt, now) }]),
    ...(detail.lastProgressAt === undefined
      ? []
      : [{ label: "last progress", value: formatRelative(detail.lastProgressAt, now) }]),
    ...(detail.heartbeatAt === undefined
      ? []
      : [{ label: "heartbeat", value: formatRelative(detail.heartbeatAt, now) }]),
  ]
}

export interface AutonomySummary {
  readonly status: string
  readonly label: string
  readonly tone: "base" | "muted" | "success" | "warning" | "error"
  readonly reason?: string
}

/** 把 autonomy 投影转成紧凑展示：状态 + 色调 + 原因（挂起原因/配置错误/人工暂停）。 */
export function autonomySummary(autonomy: AutonomyView | undefined): AutonomySummary {
  if (autonomy === undefined) return { status: "not_configured", label: "not configured", tone: "muted" }
  const corrupt = autonomy.state.stateCorrupt === true
  const reason =
    autonomy.configError ??
    autonomy.state.suspendedReason ??
    (corrupt ? "autonomy state corrupt" : undefined) ??
    (autonomy.state.manualPaused === true ? "paused manually" : undefined)
  switch (autonomy.status) {
    case "active":
      return {
        status: "active",
        label: "active",
        tone: "success",
        ...(autonomy.state.safeMode === true ? { reason: "SAFE mode" } : {}),
      }
    case "safe_mode":
      return { status: "safe_mode", label: "safe mode", tone: "warning", ...(reason === undefined ? {} : { reason }) }
    case "paused":
      return {
        status: "paused",
        label: autonomy.state.manualPaused === true ? "paused (manual)" : "paused",
        tone: "warning",
        ...(reason === undefined ? {} : { reason }),
      }
    case "suspended":
      return {
        status: "suspended",
        label: corrupt ? "suspended (state corrupt)" : "suspended",
        tone: "error",
        ...(reason === undefined ? {} : { reason }),
      }
    case "config_error":
      return { status: "config_error", label: "config error", tone: "error", ...(reason === undefined ? {} : { reason }) }
    case "draft":
      return { status: "draft", label: "draft", tone: "muted", ...(reason === undefined ? {} : { reason }) }
    default:
      return {
        status: autonomy.status,
        label: autonomy.status === "not_configured" ? "not configured" : autonomy.status,
        tone: "muted",
        ...(reason === undefined ? {} : { reason }),
      }
  }
}

/** 心跳新鲜度：超过 60s 未刷新视为 stale（tick 是 15s 节拍，可快速暴露循环卡死）。 */
export function heartbeatLabel(autonomy: AutonomyView | undefined, now = Date.now()): string {
  const heartbeat = autonomy?.heartbeat
  if (heartbeat === undefined) return "no heartbeat"
  const age = now - heartbeat.at
  const stale = age > 60_000 ? " · STALE" : ""
  return `tick #${heartbeat.tick} · ${formatRelative(heartbeat.at, now)}${stale}`
}

export function unreadNotifications(snapshot: WorkloopSnapshot | undefined): Notification[] {
  return (snapshot?.notifications ?? []).filter((item) => item.readAt === undefined)
}

export function pendingApprovals(snapshot: WorkloopSnapshot | undefined): ReadonlyArray<PendingApproval> {
  return snapshot?.pendingApprovals ?? []
}

/** 是否有需要展示的 workloop 活动；没有时侧边栏/状态栏保持隐藏，避免无任务项目被噪音占据。 */
export function hasWorkloopActivity(snapshot: WorkloopSnapshot | undefined): boolean {
  if (snapshot === undefined) return false
  if (snapshot.tasks.length > 0) return true
  if ((snapshot.notifications ?? []).some((item) => item.readAt === undefined)) return true
  if ((snapshot.pendingApprovals ?? []).length > 0) return true
  if (snapshot.autonomy !== undefined && snapshot.autonomy.status !== "not_configured") return true
  return false
}

export function taskActionHint(task: TaskSummary | undefined): string {
  if (task === undefined) return ""
  if (task.status === "blocked" || task.status === "cancelled" || task.status === "skipped") return "t retry"
  if (task.status === "pending" || task.status === "running") return "x cancel"
  return ""
}

/**
 * DAG 展示投影（给 TUI 的拓扑列表，纯函数便于单测/审计）。
 *
 * 关键语义：
 * - `level`：任务在依赖 DAG 中的拓扑层（无依赖为 L0；有依赖为所有前置层最大值 + 1）；
 *   缺失的前置依赖按 L0 处理并保留在 `waitingOn` 中显式暴露，不静默忽略数据损坏。
 * - 环保护：异常数据出现环时使用 visiting 集合中断递归，记录到 `cycles`，仍输出有限层，
 *   确保 TUI 不会栈溢出/死循环；正常 store 写入已拒绝环。
 * - `waitingOn`：pending 任务尚未 done 的前置 code（含缺失依赖），用于区分
 *   “等待上游（未开始）”与“依赖已满足（ready，可被调度）”；
 * - `downstream`：直接依赖它的后继 code，详情面板展示“blocks/unlocks”关系。
 * - 层内排序复用 `sortTasks`（running 优先、priority/createdAt），保证选中与 TODO 顺序一致。
 */
export interface WorkloopDagNode {
  readonly task: TaskSummary
  readonly level: number
  readonly parents: ReadonlyArray<string>
  readonly children: ReadonlyArray<string>
  readonly waitingOn: ReadonlyArray<string>
  readonly cycle: boolean
}

export interface WorkloopDagLayer {
  readonly level: number
  readonly nodes: ReadonlyArray<WorkloopDagNode>
}

export interface WorkloopDag {
  readonly layers: ReadonlyArray<WorkloopDagLayer>
  readonly nodes: ReadonlyArray<WorkloopDagNode>
  readonly byCode: ReadonlyMap<string, WorkloopDagNode>
  readonly cycles: ReadonlyArray<string>
  readonly maxLevel: number
}

export function buildWorkloopDag(tasks: ReadonlyArray<TaskSummary>): WorkloopDag {
  const byTaskCode = new Map(tasks.map((task) => [task.code, task]))
  const children = new Map<string, string[]>()
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      const list = children.get(dep) ?? []
      if (!list.includes(task.code)) list.push(task.code)
      children.set(dep, list)
    }
  }
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const cycles = new Set<string>()
  const cycleNodes = new Set<string>()
  const levelOf = (code: string): number => {
    const cached = memo.get(code)
    if (cached !== undefined) return cached
    if (visiting.has(code)) {
      cycles.add(code)
      cycleNodes.add(code)
      return 0
    }
    const task = byTaskCode.get(code)
    if (task === undefined) {
      memo.set(code, 0)
      return 0
    }
    visiting.add(code)
    let level = 0
    for (const dep of task.dependsOn) {
      if (!byTaskCode.has(dep)) continue
      const parentLevel = levelOf(dep)
      if (parentLevel + 1 > level) level = parentLevel + 1
    }
    visiting.delete(code)
    memo.set(code, level)
    return level
  }
  const nodes: WorkloopDagNode[] = tasks.map((task) => {
    const level = levelOf(task.code)
    const waitingOn = task.dependsOn.filter((dep) => byTaskCode.get(dep)?.status !== "done")
    return {
      task,
      level,
      parents: [...task.dependsOn],
      children: [...new Set(children.get(task.code) ?? [])].sort(),
      waitingOn,
      cycle: cycleNodes.has(task.code) || cycles.has(task.code),
    }
  })
  const grouped = new Map<number, WorkloopDagNode[]>()
  for (const node of nodes) {
    const list = grouped.get(node.level) ?? []
    list.push(node)
    grouped.set(node.level, list)
  }
  const layers: WorkloopDagLayer[] = [...grouped.entries()]
    .sort(([a], [b]) => a - b)
    .map(([level, items]) => ({
      level,
      nodes: sortTasks(items.map((item) => item.task)).map((task) => nodes.find((n) => n.task.code === task.code)!),
    }))
  const byCode = new Map(nodes.map((node) => [node.task.code, node]))
  return {
    layers,
    nodes,
    byCode,
    cycles: [...cycles],
    maxLevel: layers.at(-1)?.level ?? 0,
  }
}

/** DAG 节点的人类可读状态：明确区分 executing / blocked / not started（ready 或等待上游）/ 终态。 */
export function dagNodeStatus(node: WorkloopDagNode, now = Date.now()): string {
  const task = node.task
  if (task.status === "running") {
    const phase = task.workerPhase ?? "running"
    return `executing · ${phase}${task.elapsedMs === undefined ? "" : ` · ${formatElapsed(task.elapsedMs)}`}`
  }
  if (task.status === "blocked") {
    return `blocked${task.blockedKind === undefined ? "" : ` (${task.blockedKind})`}${
      task.blockedReason === undefined ? "" : ` · ${task.blockedReason}`
    }${task.blockedRetryAt === undefined ? "" : ` · retry ${formatRelative(task.blockedRetryAt, now)}`}`
  }
  if (task.status === "pending") {
    if (node.waitingOn.length > 0) return `not started · waiting on ${node.waitingOn.join(", ")}`
    if (task.nextAutoAt !== undefined && task.nextAutoAt > now)
      return `not started · queued ${formatRelative(task.nextAutoAt, now)}`
    return "not started · ready"
  }
  if (task.status === "done") return `done${task.finishedAt === undefined ? "" : ` · ${formatElapsed(task.elapsedMs)}`}`
  if (task.status === "skipped") return `skipped${task.blockedReason === undefined ? "" : ` · ${task.blockedReason}`}`
  return task.status
}

export function dagDependencyLabel(node: WorkloopDagNode, byCode: ReadonlyMap<string, WorkloopDagNode>): string {
  if (node.parents.length === 0) return "root (no dependencies)"
  return node.parents
    .map((dep) => {
      const parent = byCode.get(dep)
      return parent === undefined ? `${dep} (missing)` : `${dep} [${parent.task.status}]`
    })
    .join(", ")
}
