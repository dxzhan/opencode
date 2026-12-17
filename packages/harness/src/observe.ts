import type { Approval } from "./approval.js"
import type { Notification } from "./notify.js"
import type { WorkloopHeartbeat } from "./workloop/autonomy.js"
import { taskStats } from "./workloop/projection.js"
import type { StageEvidence, Task, TaskStatus } from "./workloop/model.js"

/**
 * workloop 只读观测投影（observe 工具 / 报告 / 外部审计共用）。
 *
 * 审计要点：
 * - 输入全部是已持久化的任务/审批/通知/心跳快照；输出只派生计数、DAG 边、ready、死信、证据缺口、
 *   worker 监控字段与心跳年龄，不写项目目录、不修改任务状态、不自动注入 LLM 上下文。
 * - ready 判据与调度器一致：仅 pending + 未到 nextAutoAt + 所有 dependsOn 都是 done；cancelled/skipped
 *   不再被视为满足，避免 observe 显示可运行但 scheduler 不认。
 * - 缺失值保持缺省或输出“不可得”（如无心跳），MUST NOT 编造默认心跳/阶段。
 * - 坑点：ObserveInput 的 tasks 可以来自测试/in-memory 快照；调用方必须提供真实最近数据，
 *   不要把旧快照当实时状态。worker 可观测字段只是监控证据，不等于任务完成判据。
 */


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
  // worker 监控可观测字段：让审计者/外部工具能判断 worker 是否卡住、是否续作/重派过。
  readonly leaseExpiresAt?: number
  readonly heartbeatAt?: number
  readonly lastProbeAt?: number
  readonly workerPhase?: string
  readonly probeFailures?: number
  readonly recoveryAttempts?: number
  readonly stalledSince?: number
  readonly recoveryInterruptAt?: number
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

export interface ObservationHeartbeat {
  readonly schemaVersion: number
  readonly at: number
  readonly ageMs: number
  readonly tick: number
  readonly ready: number
  readonly pending: number
  readonly running: number
  readonly done: number
  readonly blocked: number
  readonly cancelled: number
  readonly skipped: number
  readonly verdict: string
  readonly owner?: string
  readonly epoch?: number
  readonly phase?: string
  readonly lastCheckAt?: number
  readonly lastCheckExit?: number
  readonly suspendedAt?: number
  readonly suspendedReason?: string
  readonly stateCorrupt?: boolean
}

export interface ObservationReport {
  readonly generatedAt: number
  readonly directory: string
  readonly totals: ReturnType<typeof taskStats>
  readonly ready: number
  readonly running: number
  readonly heartbeat?: ObservationHeartbeat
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
  readonly heartbeat?: WorkloopHeartbeat
  readonly now?: number
}

const latestEvidence = (task: Task): StageEvidence | undefined => task.evidence?.at(-1)

const isReady = (task: Task, byCode: ReadonlyMap<string, Task>, now: number): boolean => {
  if (task.status !== "pending") return false
  if (task.nextAutoAt !== undefined && task.nextAutoAt > now) return false
  return task.dependsOn.every((dep) => {
    const predecessor = byCode.get(dep)
    return predecessor?.status === "done"
  })
}

/**
 * 从快照构造只读观测报告。
 * 关键派生：
 * - ready：与 store.isReady 同口径（前置必须 done）；
 * - deadletter：仅 blocked 任务（skipped 属于上游失败的传播结果，可在任务表看到但不混入死信）；
 * - evidenceGaps：running 尚无证据或最后 verdict=unknown，提示“别把无证据当完成”；
 * - heartbeat：透传 tick 新鲜度与 verdict，缺记录则不输出该字段（报告中显示“不可得”）。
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
      ...(task.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: task.leaseExpiresAt }),
      ...(task.heartbeatAt === undefined ? {} : { heartbeatAt: task.heartbeatAt }),
      ...(task.lastProbeAt === undefined ? {} : { lastProbeAt: task.lastProbeAt }),
      ...(task.workerPhase === undefined ? {} : { workerPhase: task.workerPhase }),
      ...(task.probeFailures === undefined ? {} : { probeFailures: task.probeFailures }),
      ...(task.recoveryAttempts === undefined ? {} : { recoveryAttempts: task.recoveryAttempts }),
      ...(task.stalledSince === undefined ? {} : { stalledSince: task.stalledSince }),
      ...(task.recoveryInterruptAt === undefined ? {} : { recoveryInterruptAt: task.recoveryInterruptAt }),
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
        unsatisfied: fromStatus !== "done",
      }
    }),
  )
  const deadletter = taskRows.filter((task) => task.status === "blocked").map((task) => task.code)
  const evidenceGaps = taskRows
    .filter((task) => (task.status === "running" && !task.hasEvidence) || task.verdict === "unknown")
    .map((task) => `${task.code}/${task.stage ?? "-"}`)
  const ready = tasks.filter((task) => isReady(task, byCode, now)).length
  const running = tasks.filter((task) => task.status === "running").length
  const heartbeat: ObservationHeartbeat | undefined =
    input.heartbeat === undefined
      ? undefined
      : {
          schemaVersion: input.heartbeat.schemaVersion,
          at: input.heartbeat.at,
          ageMs: Math.max(0, now - input.heartbeat.at),
          tick: input.heartbeat.tick,
          ready: input.heartbeat.ready,
          pending: input.heartbeat.pending,
          running: input.heartbeat.running,
          done: input.heartbeat.done,
          blocked: input.heartbeat.blocked,
          cancelled: input.heartbeat.cancelled,
          skipped: input.heartbeat.skipped ?? 0,
          verdict: input.heartbeat.verdict,
          ...(input.heartbeat.owner === undefined ? {} : { owner: input.heartbeat.owner }),
          ...(input.heartbeat.epoch === undefined ? {} : { epoch: input.heartbeat.epoch }),
          ...(input.heartbeat.phase === undefined ? {} : { phase: input.heartbeat.phase }),
          ...(input.heartbeat.lastCheckAt === undefined ? {} : { lastCheckAt: input.heartbeat.lastCheckAt }),
          ...(input.heartbeat.lastCheckExit === undefined ? {} : { lastCheckExit: input.heartbeat.lastCheckExit }),
          ...(input.heartbeat.suspendedAt === undefined ? {} : { suspendedAt: input.heartbeat.suspendedAt }),
          ...(input.heartbeat.suspendedReason === undefined
            ? {}
            : { suspendedReason: input.heartbeat.suspendedReason }),
          ...(input.heartbeat.stateCorrupt === true ? { stateCorrupt: true } : {}),
        }
  return {
    generatedAt: now,
    directory: input.directory,
    totals: taskStats(tasks),
    ready,
    running,
    ...(heartbeat === undefined ? {} : { heartbeat }),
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
    ...(report.heartbeat === undefined
      ? ["心跳：不可得（尚无 tick 记录）", ""]
      : [
          `心跳：at=${iso(report.heartbeat.at)} age=${report.heartbeat.ageMs}ms tick=${report.heartbeat.tick} verdict=${report.heartbeat.verdict} phase=${report.heartbeat.phase ?? "-"} owner=${report.heartbeat.owner ?? "-"} epoch=${report.heartbeat.epoch ?? "-"}${report.heartbeat.stateCorrupt === true ? " stateCorrupt=true" : ""}`,
          `心跳计数：ready=${report.heartbeat.ready} pending=${report.heartbeat.pending} running=${report.heartbeat.running} done=${report.heartbeat.done} blocked=${report.heartbeat.blocked} cancelled=${report.heartbeat.cancelled} skipped=${report.heartbeat.skipped}`,
          "",
        ]),
    `任务统计：pending=${report.totals.pending} running=${report.totals.running} done=${report.totals.done} blocked=${report.totals.blocked} cancelled=${report.totals.cancelled} skipped=${report.totals.skipped} ready=${report.ready}`,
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
    `## Worker 监控（${report.tasks.filter((task) => task.status === "running" || task.workerPhase !== undefined).length}）`,
    "",
    "| code | 状态 | phase | session | 最近探测 | 租约截止 | 探测失败 | 恢复次数 | 停滞起始 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.tasks
      .filter((task) => task.status === "running" || task.workerPhase !== undefined)
      .map(
        (task) =>
          `| ${task.code} | ${task.status} | ${task.workerPhase ?? "-"} | ${task.sessionID ?? "-"} | ${iso(task.lastProbeAt)} | ${iso(task.leaseExpiresAt)} | ${task.probeFailures ?? 0} | ${task.recoveryAttempts ?? 0} | ${iso(task.stalledSince)} |`,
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
          .map((item) => {
            const push =
              item.pushState === "failed"
                ? `（推送失败：${item.pushLastError ?? "unknown"}）`
                : item.pushState === "pending"
                  ? `（推送待重试 attempts=${item.pushAttempts ?? 0}）`
                  : ""
            return `- [${item.level}] ${item.kind}: ${item.title}${push}${item.readAt === undefined ? "" : "（已读）"}`
          })
          .join("\n"),
    "",
  ]
  return lines.join("\n")
}
