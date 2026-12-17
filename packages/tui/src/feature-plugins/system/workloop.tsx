/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { readFile } from "node:fs/promises"
import {
  normalizeTimelineMessages,
  type TimelineMessage,
  type TimelineToolCall,
} from "@opencode/harness/service/session-timeline"
import {
  autonomySummary,
  buildWorkloopDag,
  dagNodeStatus,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
  evidenceLabel,
  formatElapsed,
  formatRelative,
  formatTaskMeta,
  hasWorkloopActivity,
  heartbeatLabel,
  pendingApprovals,
  sortTasks,
  statsEntries,
  statusMarker,
  unreadNotifications,
} from "./workloop-data"
import { createWorkloopFeed, type WorkloopFeed } from "./workloop-feed"
import { openWorkloopWeb } from "./workloop-open"

type Theme = Plugin.Context["theme"]
type TaskStatus = "pending" | "running" | "done" | "blocked" | "cancelled" | "skipped"
type ViewTab = "tasks" | "sessions" | "approvals" | "events" | "config"

interface SessionRow {
  readonly id: string
  readonly title: string
  readonly kind: "worker" | "root"
  readonly active: boolean
  readonly model?: string
  readonly agent?: string
  readonly updatedAt?: number
  readonly taskCode?: string
}

interface TaskLike {
  readonly sessionID?: string
  readonly code: string
}

const SESSION_SOURCE = "opencode.harness.workloop"
const LOG_TAIL_BYTES = 32 * 1024

function statusColor(theme: Theme, status: TaskStatus) {
  if (status === "running") return theme.text.feedback.warning.base
  if (status === "done") return theme.text.feedback.success.base
  if (status === "blocked") return theme.text.feedback.error.base
  if (status === "skipped") return theme.text.muted
  if (status === "cancelled") return theme.text.faint
  return theme.text.muted
}

function toneColor(theme: Theme, tone: "base" | "muted" | "success" | "warning" | "error") {
  if (tone === "success") return theme.text.feedback.success.base
  if (tone === "warning") return theme.text.feedback.warning.base
  if (tone === "error") return theme.text.feedback.error.base
  if (tone === "muted") return theme.text.muted
  return theme.text.base
}

function openWorkloop(context: Plugin.Context) {
  context.keymap.dispatch("workloop.open")
}

function formatTime(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—"
  return new Date(value).toLocaleTimeString("zh-CN", { hour12: false })
}

function parseNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function splitCodes(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 读取本地 evidence 日志末尾（只读、有上限；失败返回显式错误文本，不伪装空日志）。 */
async function readEvidenceTail(path: string): Promise<string> {
  try {
    const content = await readFile(path, "utf8")
    return content.length > LOG_TAIL_BYTES ? `…[truncated]\n${content.slice(-LOG_TAIL_BYTES)}` : content
  } catch (error) {
    return `无法读取日志：${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * `/workloop` TUI 主入口（与 Web 管理台功能对等，TUI 为日常主入口）：
 * - Tasks：DAG/列表选择 + 右侧任务详情（brief/元数据/证据/日志）、新建/编辑/重试/取消；
 * - Live：workloop worker 与最近活跃根会话下拉/列表切换 + 类 TUI 实时时间线（消息/推理/工具调用，工具默认折叠，
 *   `m` 展开详情）；直接消费主 opencode client 的 session data store（API + events SSE），实时增量更新；
 * - Approvals：待审批/通知列表选择，批准/拒绝/确认/全部确认；
 * - Events：自主状态/心跳、事件、审计、指标摘要、评估报告列表与查看；
 * - Config：loop-project.toml / pipeline.toml 校验摘要与原始内容；`e` 可编辑（多行编辑建议 Web）。
 *
 * 审计要点：
 * - 所有写操作都是用户显式按键（审批/取消/重置等先经 dialog.confirm），通过 workloop RPC 完成，
 *   结果用 toast 明确成功/失败，不伪装成功。
 * - 会话时间线先用 `normalizeTimelineMessages` 做自动脱敏/截断；不把会话内容复制进 harness.db。
 * - 测试/旧宿主缺少 data.session 或 client.session 时安全降级为空列表 + 提示，不抛异常崩 TUI。
 */
export function WorkloopPage(props: {
  context: Plugin.Context
  onClose: () => void
  pollMs?: number
  feed?: WorkloopFeed
}) {
  const theme = () => props.context.theme
  const feed = props.feed ?? createWorkloopFeed(props.context, { pollMs: props.pollMs })
  const snapshot = feed.snapshot
  const detail = feed.detail
  const error = feed.error
  const loading = feed.loading
  const directory = feed.directory
  const config = feed.config
  const observability = feed.observability
  const evaluation = feed.evaluation
  const [view, setView] = createSignal<"dag" | "list">("dag")
  const [tab, setTab] = createSignal<ViewTab>("tasks")
  const [now, setNow] = createSignal(Date.now())
  const [taskIndex, setTaskIndex] = createSignal(0)
  const [approvalIndex, setApprovalIndex] = createSignal(0)
  const [evaluationIndex, setEvaluationIndex] = createSignal(0)
  const [configIndex, setConfigIndex] = createSignal(0)
  const [sessionIndex, setSessionIndex] = createSignal(0)
  const [sessions, setSessions] = createSignal<SessionRow[]>([])
  const [sessionError, setSessionError] = createSignal<string>()
  const [showToolDetails, setShowToolDetails] = createSignal(false)
  const [logText, setLogText] = createSignal<string>()
  const [logPath, setLogPath] = createSignal<string>()
  const [refreshing, setRefreshing] = createSignal(false)
  const [lastRefreshedAt, setLastRefreshedAt] = createSignal(Date.now())

  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const dag = createMemo(() => buildWorkloopDag(snapshot()?.tasks ?? []))
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const autonomyInfo = createMemo(() => autonomySummary(autonomy()))
  const control = createMemo(() => snapshot()?.autonomy?.control)
  const unread = createMemo(() => unreadNotifications(snapshot()))
  const approvals = createMemo(() => pendingApprovals(snapshot()))
  const notifications = createMemo(() => snapshot()?.notifications ?? [])
  const selectedTask = createMemo(() => tasks()[Math.min(taskIndex(), Math.max(0, tasks().length - 1))])

  const approvalItems = createMemo(() => [
    ...approvals().map((approval) => ({ kind: "approval" as const, id: approval.id, approval })),
    ...notifications().map((notification) => ({ kind: "notification" as const, id: notification.id, notification })),
  ])
  const selectedApprovalItem = createMemo(
    () => approvalItems()[Math.min(approvalIndex(), Math.max(0, approvalItems().length - 1))],
  )
  const evaluations = createMemo(() => observability()?.evaluations ?? [])
  const selectedEvaluation = createMemo(() =>
    evaluations()[Math.min(evaluationIndex(), Math.max(0, evaluations().length - 1))],
  )
  const configViews = createMemo(() => {
    const current = config()
    if (current === undefined) return []
    return [
      { key: "loop-project" as const, view: current.loopProject },
      { key: "pipeline" as const, view: current.pipeline },
    ]
  })
  const selectedConfig = createMemo(() =>
    configViews()[Math.min(configIndex(), Math.max(0, configViews().length - 1))],
  )

  const dataAccess = () =>
    props.context.data as unknown as {
      session?: {
        status?: (id: string) => string
        message?: {
          list?: (id: string) => ReadonlyArray<unknown>
          sync?: (id: string) => Promise<void>
          more?: (id: string) => boolean
          loading?: (id: string) => boolean
          loadMore?: (id: string) => Promise<unknown>
        }
      }
    }
  const clientSessionApi = () =>
    props.context.client as unknown as {
      session?: {
        list?: (input: Record<string, unknown>) => Promise<{
          data?: ReadonlyArray<Record<string, unknown>>
        }>
      }
    }

  /** 合并 worker 会话与最近活跃根会话；按 worker 优先、updatedAt 倒序排列，默认选中活动会话。 */
  const refreshSessions = async () => {
    const api = clientSessionApi().session
    if (api?.list === undefined) return
    setSessionError(undefined)
    try {
      const page = await api.list({
        directory: directory(),
        limit: 50,
        order: "desc",
        parentID: null,
        archived: false,
      })
      const taskList = snapshot()?.tasks ?? []
      const taskBySession = new Map<string, TaskLike>()
      for (const task of taskList) {
        if (task.sessionID !== undefined) taskBySession.set(task.sessionID, task)
      }
      const statusOf = (id: string) => {
        const status = dataAccess().session?.status?.(id)
        if (status === "running") return true
        return false
      }
      const rows: Array<SessionRow & { updatedAt: number }> = []
      for (const raw of page.data ?? []) {
        const id = typeof raw.id === "string" ? raw.id : undefined
        if (id === undefined) continue
        const location = raw.location
        const locDir =
          location !== null && typeof location === "object"
            ? (location as { directory?: unknown }).directory
            : undefined
        if (typeof locDir === "string" && locDir.replace(/[\\/]+$/, "") !== directory().replace(/[\\/]+$/, ""))
          continue
        const metadata = raw.metadata !== null && typeof raw.metadata === "object" ? (raw.metadata as Record<string, unknown>) : {}
        const isWorker = metadata.source === SESSION_SOURCE
        if (!isWorker && typeof raw.parentID === "string") continue
        const time = raw.time !== null && typeof raw.time === "object" ? (raw.time as Record<string, unknown>) : {}
        if (time.archived !== undefined) continue
        const model = raw.model !== null && typeof raw.model === "object" ? (raw.model as Record<string, unknown>) : undefined
        const task = taskBySession.get(id)
        rows.push({
          id,
          title: typeof raw.title === "string" ? raw.title : "",
          kind: isWorker ? "worker" : "root",
          active: statusOf(id),
          ...(model !== undefined && typeof model.providerID === "string" && typeof model.id === "string"
            ? { model: `${model.providerID}/${model.id}` }
            : {}),
          ...(typeof raw.agent === "string" ? { agent: raw.agent } : {}),
          updatedAt: typeof time.updated === "number" ? time.updated : 0,
          ...(task === undefined ? {} : { taskCode: task.code }),
        })
      }
      rows.sort(
        (a, b) =>
          (a.kind === b.kind ? 0 : a.kind === "worker" ? -1 : 1) || b.updatedAt - a.updatedAt,
      )
      setSessions(rows)
      if (rows.length === 0) {
        setSessionIndex(0)
        return
      }
      const current = rows[sessionIndex()]
      if (current === undefined) {
        const preferredIndex = rows.findIndex((row) => row.active)
        setSessionIndex(preferredIndex >= 0 ? preferredIndex : 0)
      }
    } catch (cause) {
      setSessionError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const selectedSession = createMemo(() => {
    const rows = sessions()
    if (rows.length === 0) return undefined
    return rows[Math.min(sessionIndex(), rows.length - 1)]
  })
  const sessionActive = createMemo(() => {
    const row = selectedSession()
    if (row === undefined) return false
    return row.active || dataAccess().session?.status?.(row.id) === "running"
  })
  const timeline = createMemo<TimelineMessage[]>(() => {
    const row = selectedSession()
    if (row === undefined) return []
    const raw = dataAccess().session?.message?.list?.(row.id) ?? []
    return normalizeTimelineMessages(raw)
  })

  let syncedSessionID: string | undefined
  createEffect(() => {
    if (tab() !== "sessions") return
    void refreshSessions()
  })
  createEffect(() => {
    if (tab() !== "sessions") return
    const row = selectedSession()
    if (row === undefined) return
    if (syncedSessionID === row.id) return
    syncedSessionID = row.id
    setSessionError(undefined)
    const messageApi = dataAccess().session?.message
    void messageApi?.sync?.(row.id).catch((cause: unknown) => {
      setSessionError(cause instanceof Error ? cause.message : String(cause))
    })
  })
  createEffect(() => {
    const task = selectedTask()
    if (task === undefined) return
    void feed.loadDetail(task.code)
  })
  createEffect(() => {
    if (tab() !== "events") return
    const evaluationItem = selectedEvaluation()
    if (evaluationItem !== undefined) void feed.loadEvaluation(evaluationItem.name)
  })
  createEffect(() => {
    if (tab() !== "config") return
    void feed.loadConfig()
  })
  createEffect(() => {
    if (tab() !== "events") return
    void feed.loadObservability()
  })

  const toast = (title: string, message: string, variant: "info" | "warning" | "error" | "success" = "info") => {
    props.context.ui.toast.show({ title, message, variant })
  }
  const confirm = async (title: string, message: string): Promise<boolean> => {
    const dialog = props.context.ui.dialog as unknown as { confirm?: (options: { title: string; message: string }) => Promise<boolean | undefined> } | undefined
    if (dialog?.confirm === undefined) return false
    try {
      return (await dialog.confirm({ title, message })) === true
    } catch {
      return false
    }
  }
  const prompt = async (title: string, value?: string): Promise<string | undefined> => {
    const dialog = props.context.ui.dialog as unknown as { prompt?: (options: { title: string; value?: string }) => Promise<string | undefined> } | undefined
    if (dialog?.prompt === undefined) return undefined
    try {
      return await dialog.prompt({ title, ...(value === undefined ? {} : { value }) })
    } catch {
      return undefined
    }
  }

  const openWeb = async () => {
    const result = await openWorkloopWeb()
    toast("Workloop Web 管理台", result.message, result.ok ? "info" : "warning")
  }

  const moveTask = (delta: number) => {
    const count = tasks().length
    if (count === 0) return
    setTaskIndex((current) => (current + delta + count) % count)
  }
  const moveApproval = (delta: number) => {
    const count = approvalItems().length
    if (count === 0) return
    setApprovalIndex((current) => (current + delta + count) % count)
  }
  const moveSession = (delta: number) => {
    const count = sessions().length
    if (count === 0) return
    const next = (sessionIndex() + delta + count) % count
    setSessionIndex(next)
    syncedSessionID = undefined
  }
  const moveEvaluation = (delta: number) => {
    const count = evaluations().length
    if (count === 0) return
    setEvaluationIndex((current) => (current + delta + count) % count)
  }
  const moveConfig = (delta: number) => {
    const count = configViews().length
    if (count === 0) return
    setConfigIndex((current) => (current + delta + count) % count)
  }

  const retrySelected = async () => {
    const task = selectedTask()
    if (task === undefined) return
    if (!(await confirm(`Retry ${task.code}?`, "Resets attempts and re-queues this task."))) return
    const result = await feed.control({ action: "retry", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  const cancelSelected = async () => {
    const task = selectedTask()
    if (task === undefined) return
    if (!(await confirm(`Cancel ${task.code}?`, "Running workers will be interrupted."))) return
    const result = await feed.control({ action: "cancel", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  const createTask = async () => {
    const code = (await prompt("New task code"))?.trim()
    if (!code) return
    const title = (await prompt("Task title", code))?.trim() || code
    const brief = (await prompt("Task brief", title)) ?? title
    const dependsOn = splitCodes(await prompt("Depends on (comma separated)"))
    const priority = parseNumber(await prompt("Priority", "50"), 50)
    const result = await feed.control({
      action: "add_task",
      code,
      title,
      brief,
      priority,
      ...(dependsOn.length === 0 ? {} : { dependsOn }),
    })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  const editSelected = async () => {
    if (tab() === "events") {
      const item = selectedEvaluation()
      if (item === undefined) return
      const loaded = await feed.loadEvaluation(item.name)
      toast("Evaluation", loaded?.ok ? `Loaded ${item.name}` : loaded?.message ?? "Report unavailable", loaded?.ok ? "info" : "warning")
      return
    }
    if (tab() === "config") {
      const item = selectedConfig()
      if (item === undefined) return
      const next = await prompt(`Edit ${item.key}.toml content`, item.view.content)
      if (next === undefined || next === item.view.content) return
      if (!(await confirm(`Save ${item.key}.toml?`, "Validates, backs up the previous file and writes audit."))) return
      const result = await feed.saveConfig({
        file: item.key,
        content: next,
        expectedHash: item.view.sha256,
      })
      toast("Config", result.message, result.ok ? "success" : "error")
      if (result.ok) await feed.loadConfig()
      return
    }
    if (tab() !== "tasks") return
    const task = selectedTask()
    if (task === undefined) return
    const current = detail()?.code === task.code ? detail() : undefined
    const title = await prompt("Task title", current?.title ?? task.title)
    if (title === undefined) return
    const brief = await prompt("Task brief", current?.brief ?? "")
    if (brief === undefined) return
    if (!(await confirm(`Save ${task.code}?`, "Only pending/blocked tasks can be edited."))) return
    const result = await feed.control({
      action: "update_task",
      code: task.code,
      title: title.trim() || task.title,
      brief,
    })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  /** 手动 r 刷新：按当前页签刷新全部相关数据（snapshot/详情/sessions/观测/配置/评估），并给出明确 toast/时间反馈。 */
  const refreshAll = async () => {
    if (refreshing()) return
    setRefreshing(true)
    try {
      await feed.refresh()
      if (tab() === "tasks") {
        const task = selectedTask()
        if (task !== undefined) await feed.loadDetail(task.code)
      } else if (tab() === "sessions") {
        await refreshSessions()
        const row = selectedSession()
        if (row !== undefined) await dataAccess().session?.message?.sync?.(row.id).catch(() => undefined)
      } else if (tab() === "events") {
        await feed.loadObservability()
        const report = selectedEvaluation()
        if (report !== undefined) await feed.loadEvaluation(report.name)
      } else if (tab() === "config") {
        await feed.loadConfig()
      }
      setLastRefreshedAt(Date.now())
      if (error() !== undefined) {
        toast("Workloop 刷新失败", error() ?? "unknown error", "error")
      } else {
        const suffix = tab() === "tasks" && selectedTask() !== undefined ? ` · ${selectedTask()!.code}` : ""
        toast("Workloop 已刷新", `${formatTime(lastRefreshedAt())} · ${tasks().length} 个任务${suffix}`, "info")
      }
    } catch (cause) {
      toast("Workloop 刷新失败", cause instanceof Error ? cause.message : String(cause), "error")
    } finally {
      setRefreshing(false)
    }
  }

  const setWorkloopMode = async (scope: "project" | "global", mode: "enabled" | "paused" | "stopped") => {
    if (
      mode === "stopped" &&
      !(await confirm(
        `Stop ${scope === "global" ? "GLOBAL" : "project"} workloop?`,
        "Running workers in scope will be interrupted and requeued as pending.",
      ))
    )
      return
    const result = await feed.control({ action: "set_control", scope, mode })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }

  const pauseAutonomy = async () => {
    const result = await feed.control({ action: "pause_autonomy" })
    toast("Autonomy", result.message, result.ok ? "success" : "error")
  }
  const resumeAutonomy = async () => {
    const result = await feed.control({ action: "resume_autonomy" })
    toast("Autonomy", result.message, result.ok ? "success" : "error")
  }
  const resetAutonomy = async () => {
    if (!(await confirm("Reset autonomy state?", "Clears suspension/SAFE/counters; config file is not changed."))) return
    const result = await feed.control({ action: "reset_autonomy" })
    toast("Autonomy", result.message, result.ok ? "success" : "error")
  }
  const decideSelectedApproval = async (decision: "approve" | "deny") => {
    const item = selectedApprovalItem()
    if (item?.kind !== "approval") return
    const label = decision === "approve" ? "Approve" : "Deny"
    if (!(await confirm(`${label} ${item.approval.kind}?`, item.approval.reason ?? item.approval.action ?? item.id))) return
    const result = await feed.decideApproval({ id: item.approval.id, decision })
    toast("Approval", result.message, result.ok ? "success" : "error")
  }
  const ackSelected = async () => {
    const item = selectedApprovalItem()
    if (item?.kind !== "notification") return
    const result = await feed.ack({ id: item.notification.id })
    toast("Notification", result.message, result.ok ? "success" : "error")
  }
  const ackAll = async () => {
    if (!(await confirm("Acknowledge all notifications?", "Marks every unread notification as read."))) return
    const result = await feed.ack({ all: true })
    toast("Notification", result.message, result.ok ? "success" : "error")
  }
  const loadSelectedLog = async () => {
    const task = detail()
    const latest = task?.evidence.at(-1)
    if (latest === undefined) {
      toast("Evidence", "No evidence/log recorded for this task yet.", "warning")
      return
    }
    setLogPath(latest.logPath)
    setLogText(await readEvidenceTail(latest.logPath))
  }
  const loadOlderMessages = async () => {
    const row = selectedSession()
    if (row === undefined) return
    const messageApi = dataAccess().session?.message
    if (messageApi?.more?.(row.id) === false) {
      toast("Session", "No older messages to load.", "info")
      return
    }
    try {
      await messageApi?.loadMore?.(row.id)
    } catch (cause) {
      toast("Session", cause instanceof Error ? cause.message : String(cause), "error")
    }
  }

  onMount(() => {
    const release = feed.acquire()
    const ticker = setInterval(() => setNow(Date.now()), 1_000)
    const sessionPoll = setInterval(() => {
      if (tab() === "sessions") void refreshSessions()
    }, 5_000)
    onCleanup(() => {
      clearInterval(ticker)
      clearInterval(sessionPoll)
      release()
    })
  })

  props.context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Workloop", run: props.onClose },
      { bind: "r", title: "Refresh workloop", group: "Workloop", run: () => void refreshAll() },
      { bind: "1", title: "Workloop tasks tab", group: "Workloop", run: () => setTab("tasks") },
      { bind: "2", title: "Workloop live sessions tab", group: "Workloop", run: () => setTab("sessions") },
      { bind: "3", title: "Workloop approvals tab", group: "Workloop", run: () => setTab("approvals") },
      { bind: "4", title: "Workloop events tab", group: "Workloop", run: () => setTab("events") },
      { bind: "5", title: "Workloop config tab", group: "Workloop", run: () => setTab("config") },
      {
        bind: "v",
        title: "Toggle DAG/list view",
        group: "Workloop",
        run: () => setView((current) => (current === "dag" ? "list" : "dag")),
      },
      {
        bind: "j",
        title: "Next workloop item",
        group: "Workloop",
        run: () => {
          if (tab() === "tasks") moveTask(1)
          else if (tab() === "sessions") moveSession(1)
          else if (tab() === "approvals") moveApproval(1)
          else if (tab() === "events") moveEvaluation(1)
          else if (tab() === "config") moveConfig(1)
        },
      },
      {
        bind: "k",
        title: "Previous workloop item",
        group: "Workloop",
        run: () => {
          if (tab() === "tasks") moveTask(-1)
          else if (tab() === "sessions") moveSession(-1)
          else if (tab() === "approvals") moveApproval(-1)
          else if (tab() === "events") moveEvaluation(-1)
          else if (tab() === "config") moveConfig(-1)
        },
      },
      { bind: "t", title: "Retry selected task", group: "Workloop", run: () => void retrySelected() },
      { bind: "x", title: "Cancel selected task", group: "Workloop", run: () => void cancelSelected() },
      { bind: "n", title: "New workloop task", group: "Workloop", run: () => void createTask() },
      { bind: "e", title: "Edit/open selected item", group: "Workloop", run: () => void editSelected() },
      { bind: "l", title: "Load selected evidence log", group: "Workloop", run: () => void loadSelectedLog() },
      { bind: "m", title: "Toggle tool call details", group: "Workloop", run: () => setShowToolDetails((value) => !value) },
      { bind: "g", title: "Load older session messages", group: "Workloop", run: () => void loadOlderMessages() },
      { bind: "p", title: "Pause autonomy", group: "Workloop", run: () => void pauseAutonomy() },
      { bind: "u", title: "Resume autonomy", group: "Workloop", run: () => void resumeAutonomy() },
      { bind: "z", title: "Reset autonomy state", group: "Workloop", run: () => void resetAutonomy() },
      { bind: "a", title: "Approve selected approval", group: "Workloop", run: () => void decideSelectedApproval("approve") },
      { bind: "d", title: "Deny selected approval", group: "Workloop", run: () => void decideSelectedApproval("deny") },
      { bind: "c", title: "Acknowledge selected notification", group: "Workloop", run: () => void ackSelected() },
      { bind: "b", title: "Acknowledge all notifications", group: "Workloop", run: () => void ackAll() },
      { bind: "h", title: "Pause project workloop", group: "Workloop", run: () => void setWorkloopMode("project", "paused") },
      { bind: "s", title: "Stop project workloop", group: "Workloop", run: () => void setWorkloopMode("project", "stopped") },
      { bind: "y", title: "Enable project workloop", group: "Workloop", run: () => void setWorkloopMode("project", "enabled") },
      { bind: "shift+h", title: "Pause global workloop", group: "Workloop", run: () => void setWorkloopMode("global", "paused") },
      { bind: "shift+s", title: "Stop global workloop", group: "Workloop", run: () => void setWorkloopMode("global", "stopped") },
      { bind: "shift+y", title: "Enable global workloop", group: "Workloop", run: () => void setWorkloopMode("global", "enabled") },
      { bind: "o", title: "Open workloop web console", group: "Workloop", run: () => void openWeb() },
    ],
  }))

  const tabLabel = (id: ViewTab, label: string) => (
    <text
      fg={tab() === id ? theme().text.feedback.info.base : theme().text.muted}
      attributes={tab() === id ? TextAttributes.BOLD : undefined}
      wrapMode="none"
    >
      {label}
    </text>
  )

  const renderTaskList = () => (
    <box flexDirection="column" flexGrow={3} minWidth={0} minHeight={0}>
      <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>
        Tasks ({tasks().length}) · {view() === "dag" ? "DAG" : "list"}
      </text>
      <Show when={snapshot() === undefined && error() === undefined}>
        <text fg={theme().text.muted}>Loading workloop tasks…</text>
      </Show>
      <Show when={snapshot() !== undefined && tasks().length === 0}>
        <box flexDirection="column" gap={1} paddingTop={1}>
          <text fg={theme().text.base}>{emptyStateMessage()}</text>
          <text fg={theme().text.muted} wrapMode="word">
            {EMPTY_STATE_HINT}
          </text>
        </box>
      </Show>
      <Show when={tasks().length > 0}>
        <Show
          when={view() === "dag"}
          fallback={
            <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
              <For each={tasks()}>
                {(task) => (
                  <box flexDirection="row" gap={1}>
                    <text fg={selectedTask()?.code === task.code ? theme().text.feedback.info.base : statusColor(theme(), task.status)} flexShrink={0}>
                      {selectedTask()?.code === task.code ? "▶" : statusMarker(task.status)}
                    </text>
                    <box flexGrow={1} flexDirection="column" minWidth={0}>
                      <text
                        fg={task.status === "running" ? theme().text.feedback.warning.base : theme().text.base}
                        attributes={task.status === "running" || selectedTask()?.code === task.code ? TextAttributes.BOLD : undefined}
                        wrapMode="none"
                      >
                        {`${task.code} ${task.title}`}
                      </text>
                      <Show when={task.status === "running" || task.status === "blocked" || task.status === "pending"}>
                        <text fg={theme().text.muted} wrapMode="none">
                          {formatTaskMeta(task, now())}
                        </text>
                      </Show>
                    </box>
                  </box>
                )}
              </For>
            </scrollbox>
          }
        >
          <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
            <box flexDirection="column">
              <text fg={theme().text.muted} wrapMode="word">
                DAG by dependency layer · ● executing · ✗ blocked · ○ not started · ✓ done
              </text>
              <For each={dag().layers}>
                {(layer) => (
                  <box flexDirection="column" paddingTop={1}>
                    <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                      {`L${layer.level} ${layer.level === 0 ? "· roots" : "· depends on earlier"} (${layer.nodes.length})`}
                    </text>
                    <For each={layer.nodes}>
                      {(node) => {
                        const last = () => layer.nodes.at(-1)?.task.code === node.task.code
                        const task = node.task
                        const selected = () => selectedTask()?.code === task.code
                        return (
                          <box flexDirection="column">
                            <text
                              fg={
                                selected()
                                  ? theme().text.feedback.info.base
                                  : task.status === "running"
                                    ? theme().text.feedback.warning.base
                                    : statusColor(theme(), task.status)
                              }
                              attributes={task.status === "running" || selected() ? TextAttributes.BOLD : undefined}
                              wrapMode="word"
                            >
                              {`${last() ? "└─" : "├─"} ${selected() ? "▶" : statusMarker(task.status)} ${task.code} ${task.title}`}
                            </text>
                            <text fg={theme().text.muted} wrapMode="word">
                              {`${last() ? "   " : "│  "}${dagNodeStatus(node, now())}${
                                node.parents.length > 0 ? ` · needs ${node.parents.join(", ")}` : ""
                              }${node.cycle ? " · CYCLE" : ""}`}
                            </text>
                          </box>
                        )
                      }}
                    </For>
                  </box>
                )}
              </For>
              <Show when={dag().cycles.length > 0}>
                <text fg={theme().text.feedback.error.base} wrapMode="word">
                  {`Cycle detected among: ${dag().cycles.join(", ")}`}
                </text>
              </Show>
            </box>
          </scrollbox>
        </Show>
      </Show>
    </box>
  )

  const renderTaskDetail = () => {
    const current = () => (detail() === null || detail() === undefined ? undefined : detail()!)
    return (
      <box
        flexDirection="column"
        flexGrow={2}
        minWidth={0}
        minHeight={0}
        paddingLeft={2}
        border={["left"]}
        borderColor={theme().text.muted}
      >
        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          Task detail
        </text>
        <Show when={current() === undefined}>
          <text fg={theme().text.muted} wrapMode="word">
            Select a task with j/k to inspect brief, evidence and logs.
          </text>
        </Show>
        <Show when={current()}>
          {(task) => (
            <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
              <box flexDirection="column" gap={1}>
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="word">
                  {`${task().code} · ${task().title}`}
                </text>
                <text fg={statusColor(theme(), task().status)} wrapMode="word">
                  {`status ${task().status} · priority ${task().priority} · attempts ${task().attempts}/${task().maxAttempts}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`model ${task().model ?? "inherit"} · agent ${task().agent ?? "default"} · session ${task().sessionID ?? "—"}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`elapsed ${formatElapsed(task().elapsedMs)} · origin ${task().origin ?? "—"}${
                    task().dependsOn.length > 0 ? ` · depends on ${task().dependsOn.join(", ")}` : ""
                  }`}
                </text>
                <Show when={task().blockedReason !== undefined}>
                  <text fg={theme().text.feedback.error.base} wrapMode="word">
                    {`blocked${task().blockedKind === undefined ? "" : ` (${task().blockedKind})`}: ${task().blockedReason}${
                      task().blockedRetryAt === undefined ? "" : ` · retry ${formatRelative(task().blockedRetryAt, now())}`
                    }`}
                  </text>
                </Show>
                <Show when={task().workerPhase !== undefined || task().lastProgressAt !== undefined}>
                  <text fg={theme().text.muted} wrapMode="word">
                    {`worker ${task().workerPhase ?? "—"} · progress ${formatRelative(task().lastProgressAt, now())} · heartbeat ${formatRelative(task().heartbeatAt, now())}`}
                  </text>
                </Show>
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                  Brief
                </text>
                <text fg={theme().text.base} wrapMode="word">
                  {task().brief}
                </text>
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                  {`Evidence (${task().evidence.length})`}
                </text>
                <Show when={task().evidence.length === 0}>
                  <text fg={theme().text.muted} wrapMode="word">
                    No pipeline evidence yet.
                  </text>
                </Show>
                <For each={task().evidence}>
                  {(item) => (
                    <box flexDirection="column">
                      <text fg={item.verdict === "pass" ? theme().text.feedback.success.base : theme().text.feedback.error.base} wrapMode="word">
                        {evidenceLabel(item)}
                      </text>
                      <text fg={theme().text.muted} wrapMode="word">
                        {item.logPath}
                      </text>
                    </box>
                  )}
                </For>
                <Show when={logText() !== undefined}>
                  <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                    {`Log tail · ${logPath() ?? ""}`}
                  </text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {logText()}
                  </text>
                </Show>
                <text fg={theme().text.faint} wrapMode="word">
                  {`l load latest log · e edit (pending/blocked) · t retry · x cancel`}
                </text>
              </box>
            </scrollbox>
          )}
        </Show>
      </box>
    )
  }

  const renderTimelineMessage = (message: TimelineMessage) => (
    <box flexDirection="column" paddingBottom={1}>
      <text fg={theme().text.muted} wrapMode="word">
        {`[${message.role}] ${message.type}${message.at === undefined ? "" : ` · ${formatTime(message.at)}`}${
          message.agent === undefined ? "" : ` · ${message.agent}`
        }${message.model === undefined ? "" : ` · ${message.model}`}${message.status === undefined ? "" : ` · ${message.status}`}${
          message.truncated ? " · truncated" : ""
        }`}
      </text>
      <Show when={message.text !== undefined}>
        <text fg={theme().text.base} wrapMode="word">
          {message.text}
        </text>
      </Show>
      <Show when={message.reasoning !== undefined}>
        <text fg={theme().text.muted} wrapMode="word">
          {`reasoning: ${message.reasoning}`}
        </text>
      </Show>
      <Show when={message.error !== undefined}>
        <text fg={theme().text.feedback.error.base} wrapMode="word">
          {`error: ${message.error}`}
        </text>
      </Show>
      <For each={message.tools ?? []}>
        {(tool: TimelineToolCall) => (
          <box flexDirection="column">
            <text
              fg={tool.status === "error" ? theme().text.feedback.error.base : theme().text.feedback.info.base}
              wrapMode="word"
            >
              {`  ${showToolDetails() ? "▾" : "▸"} ${tool.summary}${tool.truncated ? " · truncated" : ""}`}
            </text>
            <Show when={showToolDetails()}>
              <Show when={tool.input !== undefined}>
                <text fg={theme().text.muted} wrapMode="word">
                  {`    input: ${tool.input}`}
                </text>
              </Show>
              <Show when={tool.output !== undefined}>
                <text fg={theme().text.muted} wrapMode="word">
                  {`    output: ${tool.output}`}
                </text>
              </Show>
              <Show when={tool.error !== undefined}>
                <text fg={theme().text.feedback.error.base} wrapMode="word">
                  {`    error: ${tool.error}`}
                </text>
              </Show>
            </Show>
          </box>
        )}
      </For>
    </box>
  )

  const renderSessionsTab = () => (
    <box flexDirection="row" flexGrow={1} minHeight={0} gap={2}>
      <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {`Sessions (${sessions().length}) · j/k switch · m tools`}
        </text>
        <Show when={sessionError()}>
          {(message) => (
            <text fg={theme().text.feedback.error.base} wrapMode="word">
              {message()}
            </text>
          )}
        </Show>
        <Show when={sessions().length === 0}>
          <text fg={theme().text.muted} wrapMode="word">
            No sessions available yet (main server offline or no workloop/root sessions).
          </text>
        </Show>
        <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
          <For each={sessions()}>
            {(row) => (
              <box flexDirection="column" paddingBottom={1}>
                <text
                  fg={row.id === selectedSession()?.id ? theme().text.feedback.info.base : row.active ? theme().text.feedback.warning.base : theme().text.base}
                  attributes={row.id === selectedSession()?.id || row.active ? TextAttributes.BOLD : undefined}
                  wrapMode="word"
                >
                  {`${row.id === selectedSession()?.id ? "▶" : row.active ? "●" : "○"} [${row.kind}] ${row.title || row.id}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`${row.taskCode === undefined ? "" : `${row.taskCode} · `}${row.id} · ${row.agent ?? "—"} · ${row.model ?? "—"}`}
                </text>
              </box>
            )}
          </For>
        </scrollbox>
      </box>
      <box
        flexDirection="column"
        flexGrow={2}
        minWidth={0}
        minHeight={0}
        paddingLeft={2}
        border={["left"]}
        borderColor={theme().text.muted}
      >
        <Show when={selectedSession() === undefined}>
          <text fg={theme().text.muted}>Select a session with j/k.</text>
        </Show>
        <Show when={selectedSession()}>
          {(row) => (
            <box flexDirection="column" flexGrow={1} minHeight={0}>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="word">
                {`${row().title || row().id} · ${sessionActive() ? "running" : "idle"}`}
              </text>
              <text fg={theme().text.muted} wrapMode="word">
                {`${row().id}${row().model === undefined ? "" : ` · ${row().model}`} · messages ${timeline().length}`}
              </text>
              <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                <box flexDirection="column">
                  <For each={timeline()}>{(message) => renderTimelineMessage(message)}</For>
                  <Show when={timeline().length === 0}>
                    <text fg={theme().text.muted}>No messages loaded yet.</text>
                  </Show>
                </box>
              </scrollbox>
              <text fg={theme().text.faint} wrapMode="none">
                m toggle tool details · g load older messages
              </text>
            </box>
          )}
        </Show>
      </box>
    </box>
  )

  const renderApprovalsTab = () => (
    <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
      <box flexDirection="column" gap={1}>
        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {`Approvals & notifications (${approvalItems().length}) · j/k select · a approve · d deny · c ack · b ack all`}
        </text>
        <Show when={approvalItems().length === 0}>
          <text fg={theme().text.muted}>No pending approvals or notifications.</text>
        </Show>
        <For each={approvalItems()}>
          {(item) => {
            const selected = () => selectedApprovalItem()?.id === item.id && selectedApprovalItem()?.kind === item.kind
            if (item.kind === "approval") {
              return (
                <box flexDirection="column">
                  <text
                    fg={selected() ? theme().text.feedback.info.base : theme().text.feedback.warning.base}
                    wrapMode="word"
                  >
                    {`${selected() ? "▶" : "○"} [approval] ${item.approval.kind} · ${item.approval.id} · expires ${formatRelative(item.approval.expiresAt, now())}`}
                  </text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {`${item.approval.reason ?? item.approval.action ?? ""}${item.approval.taskCode === undefined ? "" : ` · task ${item.approval.taskCode}`}`}
                  </text>
                </box>
              )
            }
            const notification = item.notification
            return (
              <box flexDirection="column">
                <text
                  fg={selected() ? theme().text.feedback.info.base : notification.readAt === undefined ? theme().text.feedback.warning.base : theme().text.muted}
                  wrapMode="word"
                >
                  {`${selected() ? "▶" : notification.readAt === undefined ? "●" : "○"} [${notification.level}] ${notification.title}${notification.readAt === undefined ? " · unread" : ""}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`${notification.body} · ${formatRelative(notification.createdAt, now())}`}
                </text>
              </box>
            )
          }}
        </For>
      </box>
    </scrollbox>
  )

  const renderEventsTab = () => {
    const obs = () => observability()
    const metricsSummary = createMemo(() => {
      const list = obs()?.metrics ?? []
      const latest = new Map<string, number>()
      for (const metric of list) latest.set(metric.name, metric.value)
      return [...latest.entries()].map(([name, value]) => `${name}=${value}`).join(" · ") || "no metric samples"
    })
    return (
      <box flexDirection="row" flexGrow={1} minHeight={0} gap={2}>
        <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
          <box flexDirection="column" flexShrink={0}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              Autonomy & events
            </text>
            <Show when={autonomy()}>
              {(value) => (
                <text fg={theme().text.muted} wrapMode="word">
                  {`${autonomyInfo().label} · ${heartbeatLabel(value(), now())} · noCandidateTicks ${value().state.noCandidateTicks} · lastAuto ${value().state.lastAutoCode ?? "—"} · ${metricsSummary()}`}
                </text>
              )}
            </Show>
            <Show when={control()}>
              {(ctrl) => (
                <text fg={ctrl().effective === "stopped" ? theme().text.feedback.error.base : ctrl().effective === "paused" ? theme().text.feedback.warning.base : theme().text.muted} wrapMode="word">
                  {`control: effective=${ctrl().effective} · global=${ctrl().global.mode} · project=${ctrl().project.mode} · ${ctrl().reason}`}
                </text>
              )}
            </Show>
            <text fg={theme().text.faint} wrapMode="word">
              h pause / s stop / y enable (project) · shift+h/s/y (global) · p/u/z autonomy
            </text>
          </box>
          <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
            <box flexDirection="column" gap={1}>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                {`Events (${obs()?.events.length ?? 0})`}
              </text>
              <Show when={obs() === undefined}>
                <text fg={theme().text.muted}>Loading observability…</text>
              </Show>
              <For each={obs()?.events ?? []}>
                {(event) => (
                  <text fg={event.level === "error" ? theme().text.feedback.error.base : event.level === "warning" ? theme().text.feedback.warning.base : theme().text.muted} wrapMode="word">
                    {`${formatTime(event.at)} [${event.kind}]${event.taskCode === undefined ? "" : ` ${event.taskCode}`} ${event.message}`}
                  </text>
                )}
              </For>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                {`Audits (${obs()?.audits.length ?? 0})`}
              </text>
              <For each={obs()?.audits ?? []}>
                {(audit) => (
                  <text fg={theme().text.muted} wrapMode="word">
                    {`${formatTime(audit.at)} ${audit.actor} ${audit.action} ${audit.result}${audit.target === undefined ? "" : ` · ${audit.target}`}`}
                  </text>
                )}
              </For>
            </box>
          </scrollbox>
        </box>
        <box
          flexDirection="column"
          flexGrow={1}
          minWidth={0}
          minHeight={0}
          paddingLeft={2}
          border={["left"]}
          borderColor={theme().text.muted}
        >
          <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
            {`Evaluations (${evaluations().length}) · j/k select · e view`}
          </text>
          <For each={evaluations()}>
            {(report) => (
              <text
                fg={selectedEvaluation()?.name === report.name ? theme().text.feedback.info.base : theme().text.base}
                wrapMode="word"
              >
                {`${selectedEvaluation()?.name === report.name ? "▶" : "○"} ${report.name} · ${formatRelative(report.generatedAt, now())}`}
              </text>
            )}
          </For>
          <Show when={evaluations().length === 0}>
            <text fg={theme().text.muted} wrapMode="word">
              No evaluation reports yet.
            </text>
          </Show>
          <Show when={evaluation()}>
            {(report) => (
              <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                <text fg={theme().text.base} wrapMode="word">
                  {`${report().name ?? ""}${report().ok ? "" : ` · ${report().message ?? "unavailable"}`}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {report().markdown ?? JSON.stringify(report().json ?? null, null, 2)}
                </text>
              </scrollbox>
            )}
          </Show>
        </box>
      </box>
    )
  }

  const renderConfigTab = () => (
    <box flexDirection="row" flexGrow={1} minHeight={0} gap={2}>
      <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
          {`Configuration (${configViews().length}) · j/k select · e edit/save`}
        </text>
        <Show when={config() === undefined}>
          <text fg={theme().text.muted}>Loading configuration…</text>
        </Show>
        <For each={configViews()}>
          {(item) => {
            const selected = () => selectedConfig()?.key === item.key
            return (
              <box flexDirection="column" paddingBottom={1}>
                <text
                  fg={selected() ? theme().text.feedback.info.base : theme().text.base}
                  attributes={TextAttributes.BOLD}
                  wrapMode="word"
                >
                  {`${selected() ? "▶" : "○"} ${item.key}.toml · ${item.view.valid ? "valid" : "invalid"}${
                    item.view.legacySource ? " · legacy .ai read-only" : ""
                  }`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`source ${item.view.sourcePath} · target ${item.view.targetPath}`}
                </text>
                <Show when={!item.view.valid}>
                  <text fg={theme().text.feedback.error.base} wrapMode="word">
                    {item.view.validationError ?? "validation failed"}
                  </text>
                </Show>
              </box>
            )
          }}
        </For>
        <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
          <Show when={selectedConfig()}>
            {(item) => (
              <box flexDirection="column">
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                  {`${item().key}.toml`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {item().view.content || "(file does not exist yet)"}
                </text>
              </box>
            )}
          </Show>
        </scrollbox>
      </box>
    </box>
  )

  return (
    <box
      width="100%"
      height="100%"
      flexDirection="column"
      backgroundColor={theme().background.base}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
    >
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <box flexDirection="row" gap={1}>
          <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
            workloop
          </text>
          <Show when={autonomy()}>
            <text fg={toneColor(theme(), autonomyInfo().tone)} wrapMode="none">
              {`[${autonomyInfo().label}]`}
            </text>
          </Show>
          <text fg={theme().text.muted} wrapMode="none">
            {`tick ${refreshing() || loading() ? "refreshing…" : "ready"} · ${directory()}`}
          </text>
        </box>
        <text fg={theme().text.muted} wrapMode="none">
          {refreshing()
            ? "refreshing…"
            : `${control()?.effective === "stopped" ? "■" : control()?.effective === "paused" ? "⏸" : "▶"} workloop:${control()?.effective ?? "enabled"} · updated ${formatTime(lastRefreshedAt())} · o web · esc back`}
        </text>
      </box>

      <Show when={autonomy()}>
        {(value) => (
          <text fg={theme().text.muted} wrapMode="none" flexShrink={0}>
            {`${autonomyInfo().label} · ${heartbeatLabel(value(), now())}${
              value().configError === undefined ? "" : ` · config error: ${value().configError}`
            }${value().state.suspendedReason === undefined ? "" : ` · suspended: ${value().state.suspendedReason}`}`}
          </text>
        )}
      </Show>

      <box flexDirection="row" gap={2} flexShrink={0} paddingTop={1}>
        <For each={statsEntries(snapshot()?.stats ?? emptyStats())}>
          {(entry) => (
            <text fg={statusColor(theme(), entry.status)} wrapMode="none">
              <span style={{ fg: theme().text.muted }}>{entry.label} </span>
              {entry.count}
            </text>
          )}
        </For>
        <Show when={unread().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="none">{`unread ${unread().length}`}</text>
        </Show>
        <Show when={approvals().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="none">{`approvals ${approvals().length}`}</text>
        </Show>
      </box>

      <box flexDirection="row" gap={2} flexShrink={0} paddingTop={1}>
        <box onMouseUp={() => setTab("tasks")}>{tabLabel("tasks", `[1] Tasks`)}</box>
        <box onMouseUp={() => setTab("sessions")}>{tabLabel("sessions", `[2] Live`)}</box>
        <box onMouseUp={() => setTab("approvals")}>{tabLabel("approvals", `[3] Approvals`)}</box>
        <box onMouseUp={() => setTab("events")}>{tabLabel("events", `[4] Events`)}</box>
        <box onMouseUp={() => setTab("config")}>{tabLabel("config", `[5] Config`)}</box>
      </box>

      <Show when={error()}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} flexShrink={0} wrapMode="word">
            Could not load workloop: {message()}
          </text>
        )}
      </Show>

      <box flexDirection="column" flexGrow={1} paddingTop={1} minHeight={0}>
        <Show when={tab() === "tasks"}>
          <box flexDirection="row" flexGrow={1} minHeight={0} gap={2}>
            {renderTaskList()}
            {renderTaskDetail()}
          </box>
        </Show>
        <Show when={tab() === "sessions"}>{renderSessionsTab()}</Show>
        <Show when={tab() === "approvals"}>{renderApprovalsTab()}</Show>
        <Show when={tab() === "events"}>{renderEventsTab()}</Show>
        <Show when={tab() === "config"}>{renderConfigTab()}</Show>
      </box>

      <box flexShrink={0} paddingTop={1}>
        <text fg={theme().text.muted} wrapMode="none">
          {`1 tasks · 2 live · 3 approvals · 4 events · 5 config · r refresh · h/s/y project switch · shift+h/s/y global · o web · esc back`}
        </text>
      </box>
    </box>
  )
}

/** 侧边栏 Workloop 摘要：保留活动计数/当前运行/阻塞与未读/审批数量。 */
export function WorkloopSidebar(props: { context: Plugin.Context; feed: WorkloopFeed }) {
  const theme = () => props.context.theme
  const snapshot = props.feed.snapshot
  const [now, setNow] = createSignal(Date.now())
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const info = createMemo(() => autonomySummary(autonomy()))
  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const running = createMemo(() => tasks().filter((task) => task.status === "running"))
  const blocked = createMemo(() => tasks().filter((task) => task.status === "blocked"))
  const unread = createMemo(() => unreadNotifications(snapshot()))
  const approvals = createMemo(() => pendingApprovals(snapshot()))
  const visible = createMemo(() => hasWorkloopActivity(snapshot()))

  onMount(() => {
    const release = props.feed.acquire()
    const ticker = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => {
      clearInterval(ticker)
      release()
    })
  })

  return (
    <Show when={visible()}>
      <box flexDirection="column" gap={0} onMouseUp={() => openWorkloop(props.context)} id="sidebar.workloop">
        <box flexDirection="row" justifyContent="space-between" gap={1}>
          <text fg={theme().text.base}>
            <b>Workloop</b>
          </text>
          <text fg={toneColor(theme(), info().tone)} wrapMode="none">
            {info().label}
          </text>
        </box>
        <Show when={autonomy()}>
          {(value) => (
            <text fg={theme().text.muted} wrapMode="none">
              {heartbeatLabel(value(), now())}
            </text>
          )}
        </Show>
        <For each={running().slice(0, 1)}>
          {(task) => (
            <text fg={theme().text.feedback.warning.base} wrapMode="word">
              {`● ${task.code} ${task.title} · ${formatTaskMeta(task, now())}`}
            </text>
          )}
        </For>
        <For each={blocked().slice(0, 2)}>
          {(task) => (
            <text fg={theme().text.feedback.error.base} wrapMode="word">
              {`✗ ${task.code} ${task.blockedKind ? `[${task.blockedKind}] ` : ""}${task.blockedReason ?? "blocked"}${
                task.blockedRetryAt !== undefined ? ` · retry ${formatRelative(task.blockedRetryAt, now())}` : ""
              }`}
            </text>
          )}
        </For>
        <text fg={theme().text.muted} wrapMode="word">
          {`running ${running().length} · blocked ${blocked().length} · pending ${snapshot()?.stats.pending ?? 0} · done ${
            snapshot()?.stats.done ?? 0
          }`}
        </text>
        <Show when={unread().length > 0 || approvals().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="word">
            {[
              unread().length > 0 ? `${unread().length} unread` : undefined,
              approvals().length > 0 ? `${approvals().length} approvals` : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
          </text>
        </Show>
        <text fg={theme().text.faint} wrapMode="none">
          /workloop · o web
        </text>
      </box>
    </Show>
  )
}

/** Prompt 底部状态栏轻量指示：有活动才出现，点击打开 `/workloop`。 */
export function WorkloopFooterStatus(props: { context: Plugin.Context; feed: WorkloopFeed }) {
  const theme = () => props.context.theme
  const snapshot = props.feed.snapshot
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const info = createMemo(() => autonomySummary(autonomy()))
  const tasks = createMemo(() => snapshot()?.tasks ?? [])
  const running = createMemo(() => tasks().filter((task) => task.status === "running"))
  const blocked = createMemo(() => tasks().filter((task) => task.status === "blocked"))
  const pending = createMemo(() => tasks().filter((task) => task.status === "pending"))
  const unread = createMemo(() => unreadNotifications(snapshot()))
  const approvals = createMemo(() => pendingApprovals(snapshot()))
  const visible = createMemo(() => hasWorkloopActivity(snapshot()))

  onMount(() => {
    const release = props.feed.acquire()
    onCleanup(() => release())
  })

  const summary = createMemo(() => {
    const parts: string[] = []
    if (autonomy()?.status === "config_error") parts.push("config error")
    else if (info().tone === "warning" || info().tone === "error") parts.push(info().label)
    if (running().length > 0) {
      const task = running()[0]!
      parts.push(`${task.code} ${formatTaskMeta(task)}`)
    }
    if (blocked().length > 0) parts.push(`${blocked().length} blocked`)
    if (pending().length > 0 && running().length === 0) parts.push(`${pending().length} queued`)
    if (unread().length > 0 || approvals().length > 0)
      parts.push(`${unread().length + approvals().length} attention`)
    if (parts.length === 0) parts.push("idle")
    const marker =
      autonomy()?.status === "config_error"
        ? "⚠"
        : blocked().length > 0
          ? "✗"
          : running().length > 0
            ? "●"
            : info().tone === "warning" || info().tone === "error"
              ? "⏸"
              : "○"
    return `${marker} wl ${parts.join(" · ")}`
  })

  return (
    <Show when={visible()}>
      <box flexShrink={0} onMouseUp={() => openWorkloop(props.context)} id="prompt.footer.workloop">
        <text
          fg={toneColor(
            theme(),
            blocked().length > 0 || autonomy()?.status === "config_error"
              ? "error"
              : running().length > 0
                ? "warning"
                : info().tone,
          )}
          wrapMode="none"
        >
          {summary()}
        </text>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.workloop",
  setup(context) {
    const feed = createWorkloopFeed(context)
    const [previous, setPrevious] = createSignal({ ...context.ui.router.current() })
    context.ui.router.register({
      name: "workloop",
      render: () => (
        <WorkloopPage context={context} feed={feed} onClose={() => context.ui.router.navigate(previous())} />
      ),
    })
    context.ui.slot({
      append: "sidebar.content",
      render: () => <WorkloopSidebar context={context} feed={feed} />,
    })
    context.ui.slot({
      append: "prompt.footer.status",
      render: () => <WorkloopFooterStatus context={context} feed={feed} />,
    })
    context.ui.slot({
      append: "app",
      render() {
        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "workloop.open",
              title: "Workloop tasks",
              group: "System",
              slash: { name: "workloop" },
              palette: true,
              run() {
                const current = context.ui.router.current()
                if (current.type === "plugin" && current.name === "workloop") return
                setPrevious({ ...current })
                context.ui.dialog.clear()
                context.ui.router.navigate({ type: "plugin", name: "workloop" })
              },
            },
            {
              id: "workloop.web",
              title: "Workloop web console",
              group: "System",
              slash: { name: "workloop-web" },
              palette: true,
              async run() {
                const result = await openWorkloopWeb()
                context.ui.toast.show({
                  title: "Workloop Web 管理台",
                  message: result.message,
                  variant: result.ok ? "info" : "warning",
                })
              },
            },
          ],
        }))
        return null
      },
    })
  },
})
