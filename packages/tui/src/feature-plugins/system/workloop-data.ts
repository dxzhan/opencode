import type { AutonomyView, TaskDetail, TaskStats, TaskSummary, WorkloopSnapshot } from "@opencode/harness/workloop/api"
import type { Locale } from "@opencode/harness/i18n"
import { currentWorkloopLocale, workloopTuiText } from "./workloop-i18n"

type WorkloopTaskStatus = TaskSummary["status"]
type Evidence = TaskDetail["evidence"][number]
type Notification = NonNullable<WorkloopSnapshot["notifications"]>[number]
type PendingApproval = NonNullable<WorkloopSnapshot["pendingApprovals"]>[number]

export const STATS_ORDER: readonly WorkloopTaskStatus[] = ["running", "pending", "blocked", "done", "skipped", "cancelled"]

const STATUS_RANK: Record<WorkloopTaskStatus, number> = {
  running: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  skipped: 4,
  cancelled: 5,
}

export function statusLabel(status: WorkloopTaskStatus, locale: Locale = currentWorkloopLocale()): string {
  return workloopTuiText(locale, `status.${status}`)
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

export function statsEntries(stats: TaskStats, locale: Locale = currentWorkloopLocale()) {
  return STATS_ORDER.map((status) => ({
    status,
    label: statusLabel(status, locale),
    count: stats[status],
  }))
}

export function formatStats(stats: TaskStats, locale: Locale = currentWorkloopLocale()): string {
  return statsEntries(stats, locale)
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
export function formatRelative(target: number | undefined, now = Date.now(), locale: Locale = currentWorkloopLocale()): string {
  if (target === undefined || !Number.isFinite(target)) return "—"
  const diff = target - now
  const span = formatElapsed(Math.abs(diff))
  if (span === "—") return "—"
  if (span === "0ms") return workloopTuiText(locale, "relative.now")
  return workloopTuiText(locale, diff >= 0 ? "relative.in" : "relative.ago", { span })
}

/** Running tasks sort first, so the default selection is the active worker when one exists. */
export function formatTaskMeta(task: TaskSummary, now = Date.now(), locale: Locale = currentWorkloopLocale()): string {
  const parts = [
    `p${task.priority}`,
    workloopTuiText(locale, "meta.attempt", { attempts: task.attempts, maxAttempts: task.maxAttempts }),
  ]
  if (task.status === "running") {
    if (task.workerPhase) parts.push(task.workerPhase)
    if (task.recoveryAttempts) parts.push(workloopTuiText(locale, "meta.recover", { count: task.recoveryAttempts }))
    if (task.lastProgressAt !== undefined)
      parts.push(workloopTuiText(locale, "meta.progress", { relative: formatRelative(task.lastProgressAt, now, locale) }))
    if (task.sessionID) parts.push(task.sessionID)
    parts.push(formatElapsed(task.elapsedMs))
  }
  if (task.status === "blocked") {
    if (task.blockedKind) parts.push(task.blockedKind)
    if (task.blockedReason) parts.push(task.blockedReason)
    if (task.blockedRetryAt !== undefined)
      parts.push(
        task.blockedRetryAt > now
          ? workloopTuiText(locale, "meta.autoRetryIn", { relative: formatRelative(task.blockedRetryAt, now, locale) })
          : workloopTuiText(locale, "meta.autoRetryDue"),
      )
  }
  if (task.status === "pending" && task.nextAutoAt !== undefined && task.nextAutoAt > now) {
    parts.push(workloopTuiText(locale, "meta.ready", { relative: formatRelative(task.nextAutoAt, now, locale) }))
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

export function emptyStateMessage(locale: Locale = currentWorkloopLocale()): string {
  return workloopTuiText(locale, "empty.message")
}

export function emptyStateHint(locale: Locale = currentWorkloopLocale()): string {
  return workloopTuiText(locale, "empty.hint")
}

export function evidenceLabel(evidence: Evidence, locale: Locale = currentWorkloopLocale()): string {
  return workloopTuiText(locale, "evidence.label", {
    stage: evidence.stage,
    attempt: evidence.attempt,
    verdict: evidence.verdict,
    exitCode: evidence.exitCode,
  })
}

export function latestEvidence(detail: TaskDetail | undefined): Evidence | undefined {
  return detail?.evidence.at(-1)
}

export function detailSummaryItems(detail: TaskDetail, now = Date.now(), locale: Locale = currentWorkloopLocale()) {
  return [
    { label: workloopTuiText(locale, "detail.status"), value: statusLabel(detail.status, locale) },
    { label: workloopTuiText(locale, "detail.priority"), value: String(detail.priority) },
    { label: workloopTuiText(locale, "detail.attempts"), value: `${detail.attempts}/${detail.maxAttempts}` },
    { label: workloopTuiText(locale, "detail.session"), value: detail.sessionID ?? "—" },
    { label: workloopTuiText(locale, "detail.elapsed"), value: formatElapsed(detail.elapsedMs) },
    { label: workloopTuiText(locale, "detail.origin"), value: detail.origin ?? "—" },
    ...(detail.workerPhase === undefined
      ? []
      : [{ label: workloopTuiText(locale, "detail.worker"), value: detail.workerPhase }]),
    ...(detail.recoveryAttempts === undefined
      ? []
      : [
          {
            label: workloopTuiText(locale, "detail.recovery"),
            value: `${detail.recoveryAttempts}${detail.lastRecoveryAction === undefined ? "" : ` (${detail.lastRecoveryAction})`}`,
          },
        ]),
    ...(detail.probeFailures === undefined || detail.probeFailures === 0
      ? []
      : [{ label: workloopTuiText(locale, "detail.probeFailures"), value: String(detail.probeFailures) }]),
    ...(detail.agent === undefined ? [] : [{ label: workloopTuiText(locale, "detail.agent"), value: detail.agent }]),
    ...(detail.model === undefined ? [] : [{ label: workloopTuiText(locale, "detail.model"), value: detail.model }]),
    ...(detail.blockedKind === undefined
      ? []
      : [{ label: workloopTuiText(locale, "detail.blockedKind"), value: detail.blockedKind }]),
    ...(detail.infraFailures === undefined || detail.infraFailures === 0
      ? []
      : [{ label: workloopTuiText(locale, "detail.infraFailures"), value: String(detail.infraFailures) }]),
    ...(detail.blockedRetryAt === undefined
      ? []
      : [
          {
            label: workloopTuiText(locale, "detail.autoRetry"),
            value: formatRelative(detail.blockedRetryAt, now, locale),
          },
        ]),
    ...(detail.lastProgressAt === undefined
      ? []
      : [
          {
            label: workloopTuiText(locale, "detail.lastProgress"),
            value: formatRelative(detail.lastProgressAt, now, locale),
          },
        ]),
    ...(detail.heartbeatAt === undefined
      ? []
      : [
          {
            label: workloopTuiText(locale, "detail.heartbeat"),
            value: formatRelative(detail.heartbeatAt, now, locale),
          },
        ]),
  ]
}

export interface AutonomySummary {
  readonly status: string
  readonly label: string
  readonly tone: "base" | "muted" | "success" | "warning" | "error"
  readonly reason?: string
}

/** 把 autonomy 投影转成紧凑展示：状态 + 色调 + 原因（挂起原因/配置错误/人工暂停）。 */
export function autonomySummary(
  autonomy: AutonomyView | undefined,
  locale: Locale = currentWorkloopLocale(),
): AutonomySummary {
  if (autonomy === undefined)
    return { status: "not_configured", label: workloopTuiText(locale, "autonomy.notConfigured"), tone: "muted" }
  const corrupt = autonomy.state.stateCorrupt === true
  const reason =
    autonomy.configError ??
    autonomy.state.suspendedReason ??
    (corrupt ? workloopTuiText(locale, "autonomy.reasonCorrupt") : undefined) ??
    (autonomy.state.manualPaused === true ? workloopTuiText(locale, "autonomy.reasonManualPaused") : undefined)
  switch (autonomy.status) {
    case "active":
      return {
        status: "active",
        label: workloopTuiText(locale, "autonomy.active"),
        tone: "success",
        ...(autonomy.state.safeMode === true ? { reason: workloopTuiText(locale, "autonomy.reasonSafe") } : {}),
      }
    case "safe_mode":
      return {
        status: "safe_mode",
        label: workloopTuiText(locale, "autonomy.safeMode"),
        tone: "warning",
        ...(reason === undefined ? {} : { reason }),
      }
    case "paused":
      return {
        status: "paused",
        label: workloopTuiText(locale, autonomy.state.manualPaused === true ? "autonomy.pausedManual" : "autonomy.paused"),
        tone: "warning",
        ...(reason === undefined ? {} : { reason }),
      }
    case "suspended":
      return {
        status: "suspended",
        label: workloopTuiText(locale, corrupt ? "autonomy.suspendedCorrupt" : "autonomy.suspended"),
        tone: "error",
        ...(reason === undefined ? {} : { reason }),
      }
    case "config_error":
      return {
        status: "config_error",
        label: workloopTuiText(locale, "autonomy.configError"),
        tone: "error",
        ...(reason === undefined ? {} : { reason }),
      }
    case "draft":
      return {
        status: "draft",
        label: workloopTuiText(locale, "autonomy.draft"),
        tone: "muted",
        ...(reason === undefined ? {} : { reason }),
      }
    default:
      return {
        status: autonomy.status,
        label:
          autonomy.status === "not_configured"
            ? workloopTuiText(locale, "autonomy.notConfigured")
            : autonomy.status,
        tone: "muted",
        ...(reason === undefined ? {} : { reason }),
      }
  }
}

/** 心跳新鲜度：超过 60s 未刷新视为 stale（tick 是 15s 节拍，可快速暴露循环卡死）。 */
export function heartbeatLabel(
  autonomy: AutonomyView | undefined,
  now = Date.now(),
  locale: Locale = currentWorkloopLocale(),
): string {
  const heartbeat = autonomy?.heartbeat
  if (heartbeat === undefined) return workloopTuiText(locale, "heartbeat.none")
  const age = now - heartbeat.at
  const stale = age > 60_000 ? workloopTuiText(locale, "heartbeat.stale") : ""
  return workloopTuiText(locale, "heartbeat.tick", {
    tick: heartbeat.tick,
    relative: formatRelative(heartbeat.at, now, locale),
    stale,
  })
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

export function taskActionHint(task: TaskSummary | undefined, locale: Locale = currentWorkloopLocale()): string {
  if (task === undefined) return ""
  if (task.status === "blocked" || task.status === "cancelled" || task.status === "skipped")
    return workloopTuiText(locale, "hint.retry")
  if (task.status === "pending" || task.status === "running") return workloopTuiText(locale, "hint.cancel")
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
export function dagNodeStatus(
  node: WorkloopDagNode,
  now = Date.now(),
  locale: Locale = currentWorkloopLocale(),
): string {
  const task = node.task
  if (task.status === "running") {
    const phase = task.workerPhase ?? statusLabel("running", locale)
    const elapsed = task.elapsedMs === undefined ? "" : ` · ${formatElapsed(task.elapsedMs)}`
    return `${workloopTuiText(locale, "dag.executing", { phase })}${elapsed}`
  }
  if (task.status === "blocked") {
    const kind = task.blockedKind === undefined ? "" : ` (${task.blockedKind})`
    const reason =
      task.blockedReason === undefined
        ? ""
        : workloopTuiText(locale, "dag.blockedReason", { reason: task.blockedReason })
    const retry =
      task.blockedRetryAt === undefined
        ? ""
        : workloopTuiText(locale, "dag.retry", { relative: formatRelative(task.blockedRetryAt, now, locale) })
    return workloopTuiText(locale, "dag.blocked", { kind, reason, retry })
  }
  if (task.status === "pending") {
    if (node.waitingOn.length > 0)
      return workloopTuiText(locale, "dag.waitingOn", { codes: node.waitingOn.join(", ") })
    if (task.nextAutoAt !== undefined && task.nextAutoAt > now)
      return workloopTuiText(locale, "dag.queued", { relative: formatRelative(task.nextAutoAt, now, locale) })
    return workloopTuiText(locale, "dag.ready")
  }
  if (task.status === "done") {
    return task.finishedAt === undefined
      ? workloopTuiText(locale, "dag.done")
      : `${workloopTuiText(locale, "dag.done")} · ${formatElapsed(task.elapsedMs)}`
  }
  if (task.status === "skipped") {
    return task.blockedReason === undefined
      ? workloopTuiText(locale, "dag.skipped")
      : `${workloopTuiText(locale, "dag.skipped")} · ${task.blockedReason}`
  }
  return statusLabel(task.status, locale)
}

export function dagDependencyLabel(
  node: WorkloopDagNode,
  byCode: ReadonlyMap<string, WorkloopDagNode>,
  locale: Locale = currentWorkloopLocale(),
): string {
  if (node.parents.length === 0) return workloopTuiText(locale, "dag.rootNoDeps")
  return node.parents
    .map((dep) => {
      const parent = byCode.get(dep)
      return parent === undefined
        ? workloopTuiText(locale, "dag.missing", { dep })
        : `${dep} [${parent.task.status}]`
    })
    .join(", ")
}
