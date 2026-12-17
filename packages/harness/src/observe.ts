import type { Approval } from "./approval.js"
import type { Notification } from "./notify.js"
import { taskStats } from "./workloop/projection.js"
import type { StageEvidence, Task, TaskStatus } from "./workloop/model.js"

export interface ObservationTask {
  readonly code: string
  readonly title: string
  readonly status: TaskStatus
  readonly attempts: number
  readonly maxAttempts: number
  readonly stage?: string
  readonly attempt?: number
  readonly verdict?: StageEvidence["verdict"]
  readonly hasEvidence: boolean
  readonly nextAutoAt?: number
  readonly blockedReason?: string
  readonly sessionID?: string
}

export interface ObservationApproval {
  readonly id: string
  readonly kind: string
  readonly status: Approval["status"]
  readonly sessionID?: string
  readonly taskCode?: string
  readonly expiresAt: number
  readonly remainingMs: number
  readonly defaultAction: Approval["defaultAction"]
}

export interface ObservationEdge {
  readonly from: string
  readonly to: string
  readonly fromStatus: TaskStatus | "missing"
  readonly unsatisfied: boolean
}

export interface ObservationReport {
  readonly generatedAt: number
  readonly directory: string
  readonly totals: ReturnType<typeof taskStats>
  readonly ready: number
  readonly running: number
  readonly tasks: ReadonlyArray<ObservationTask>
  readonly approvals: ReadonlyArray<ObservationApproval>
  readonly deadletter: ReadonlyArray<string>
  readonly evidenceGaps: ReadonlyArray<string>
  readonly edges: ReadonlyArray<ObservationEdge>
  readonly unreadNotifications: number
  readonly notifications: ReadonlyArray<Notification>
}

export interface ObserveInput {
  readonly directory: string
  readonly tasks: ReadonlyArray<Task>
  readonly approvals: ReadonlyArray<Approval>
  readonly notifications?: ReadonlyArray<Notification>
  readonly now?: number
}

const latestEvidence = (task: Task): StageEvidence | undefined => task.evidence?.at(-1)

const isReady = (task: Task, byCode: ReadonlyMap<string, Task>, now: number): boolean => {
  if (task.status !== "pending") return false
  if (task.nextAutoAt !== undefined && task.nextAutoAt > now) return false
  return task.dependsOn.every((dep) => {
    const predecessor = byCode.get(dep)
    return predecessor?.status === "done" || predecessor?.status === "cancelled"
  })
}

/**
 * Read-only observation projection over harness.db state. Every derived field
 * points back to a stored task/approval/notification; missing facts stay absent
 * instead of being guessed.
 */
export function collectObservation(input: ObserveInput): ObservationReport {
  const now = input.now ?? Date.now()
  const tasks = [...input.tasks].sort((a, b) => a.createdAt - b.createdAt || a.code.localeCompare(b.code))
  const byCode = new Map(tasks.map((task) => [task.code, task] as const))
  const notifications = [...(input.notifications ?? [])].sort(
    (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id),
  )
  const taskRows: ObservationTask[] = tasks.map((task) => {
    const latest = latestEvidence(task)
    return {
      code: task.code,
      title: task.title,
      status: task.status,
      attempts: task.attempts,
      maxAttempts: task.maxAttempts,
      ...(latest === undefined
        ? {}
        : { stage: latest.stage, attempt: latest.attempt, verdict: latest.verdict }),
      hasEvidence: latest !== undefined,
      ...(task.nextAutoAt === undefined ? {} : { nextAutoAt: task.nextAutoAt }),
      ...(task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason }),
      ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
    }
  })
  const approvals: ObservationApproval[] = input.approvals
    .filter((item) => item.status === "pending")
    .sort((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id))
    .map((item) => ({
      id: item.id,
      kind: item.kind,
      status: item.status,
      ...(item.sessionID === undefined ? {} : { sessionID: item.sessionID }),
      ...(item.taskCode === undefined ? {} : { taskCode: item.taskCode }),
      expiresAt: item.expiresAt,
      remainingMs: item.expiresAt - now,
      defaultAction: item.defaultAction,
    }))
  const edges: ObservationEdge[] = tasks.flatMap((task) =>
    task.dependsOn.map((dep) => {
      const predecessor = byCode.get(dep)
      const fromStatus = predecessor?.status ?? "missing"
      return {
        from: dep,
        to: task.code,
        fromStatus,
        unsatisfied: fromStatus !== "done" && fromStatus !== "cancelled",
      }
    }),
  )
  const deadletter = taskRows.filter((task) => task.status === "blocked").map((task) => task.code)
  const evidenceGaps = taskRows
    .filter((task) => (task.status === "running" && !task.hasEvidence) || task.verdict === "unknown")
    .map((task) => `${task.code}/${task.stage ?? "-"}`)
  const ready = tasks.filter((task) => isReady(task, byCode, now)).length
  const running = tasks.filter((task) => task.status === "running").length
  return {
    generatedAt: now,
    directory: input.directory,
    totals: taskStats(tasks),
    ready,
    running,
    tasks: taskRows,
    approvals,
    deadletter,
    evidenceGaps,
    edges,
    unreadNotifications: notifications.filter((item) => item.readAt === undefined).length,
    notifications,
  }
}

const iso = (ms: number | undefined): string => (ms === undefined ? "-" : new Date(ms).toISOString())

export function renderObservationMarkdown(report: ObservationReport): string {
  const lines: string[] = [
    "# Harness 观测报告",
    "",
    `项目：${report.directory}`,
    "",
    `生成时间：${iso(report.generatedAt)}`,
    "",
    `任务统计：pending=${report.totals.pending} running=${report.totals.running} done=${report.totals.done} blocked=${report.totals.blocked} cancelled=${report.totals.cancelled} ready=${report.ready}`,
    "",
    `## 待办（${report.tasks.length}）`,
    "",
    "| code | 状态 | 阶段 | attempt | 判定 | 证据 | 下次自动 | 阻塞原因 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.tasks.map(
      (task) =>
        `| ${task.code} | ${task.status} | ${task.stage ?? "-"} | ${task.attempt ?? "-"} | ${task.verdict ?? "-"} | ${task.hasEvidence ? "有" : "无"} | ${iso(task.nextAutoAt)} | ${task.blockedReason ?? "-"} |`,
    ),
    "",
    `## 未决审批（${report.approvals.length}）`,
    "",
    "| id | 闸门 | 会话/任务 | 剩余(ms) | 到期默认 |",
    "| --- | --- | --- | --- | --- |",
    ...report.approvals.map(
      (approval) =>
        `| ${approval.id} | ${approval.kind} | ${approval.sessionID ?? approval.taskCode ?? "project"} | ${approval.remainingMs} | ${approval.defaultAction} |`,
    ),
    "",
    `## 死信 / 需人（${report.deadletter.length}）`,
    "",
    report.deadletter.length === 0 ? "无" : report.deadletter.map((code) => `- ${code}`).join("\n"),
    "",
    `## 证据缺口（${report.evidenceGaps.length}）`,
    "",
    report.evidenceGaps.length === 0 ? "无" : report.evidenceGaps.map((code) => `- ${code}`).join("\n"),
    "",
    `## DAG 前置（${report.edges.length} 条边）`,
    "",
    report.edges.length === 0
      ? "无（未声明 dependsOn 依赖）"
      : report.edges
          .map((edge) => `- ${edge.from} → ${edge.to}：${edge.fromStatus}${edge.unsatisfied ? "（未满足）" : ""}`)
          .join("\n"),
    "",
    `## 未读通知（${report.unreadNotifications}）`,
    "",
    report.notifications.length === 0
      ? "无"
      : report.notifications
          .slice(0, 10)
          .map((item) => `- [${item.level}] ${item.kind}: ${item.title}${item.readAt === undefined ? "" : "（已读）"}`)
          .join("\n"),
    "",
  ]
  return lines.join("\n")
}
