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
import type { Locale } from "@opencode/harness/i18n"
import { workloopGuide, workloopGuideCloseHint, workloopGuideTitle } from "@opencode/harness/workloop/guide"
import {
  autonomySummary,
  buildWorkloopDag,
  dagNodeStatus,
  emptyStateHint,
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
  statusLabel,
  statusMarker,
  unreadNotifications,
} from "./workloop-data"
import { createWorkloopFeed, type WorkloopFeed } from "./workloop-feed"
import { currentWorkloopLocale, workloopTuiText, type WorkloopTuiKey } from "./workloop-i18n"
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

function formatTime(value: number | undefined, locale: Locale): string {
  if (value === undefined || !Number.isFinite(value)) return "—"
  return new Date(value).toLocaleTimeString(locale, { hour12: false })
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
async function readEvidenceTail(path: string, locale: Locale): Promise<string> {
  try {
    const content = await readFile(path, "utf8")
    return content.length > LOG_TAIL_BYTES
      ? `${workloopTuiText(locale, "log.truncated")}\n${content.slice(-LOG_TAIL_BYTES)}`
      : content
  } catch (error) {
    return workloopTuiText(locale, "log.readFailed", {
      error: error instanceof Error ? error.message : String(error),
    })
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
  locale?: Locale
}) {
  const locale = currentWorkloopLocale(props.locale)
  const tr = (key: WorkloopTuiKey, params?: Parameters<typeof workloopTuiText>[2]) =>
    workloopTuiText(locale, key, params)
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
  const [showHelp, setShowHelp] = createSignal(false)
  const [logText, setLogText] = createSignal<string>()
  const [logPath, setLogPath] = createSignal<string>()
  const [refreshing, setRefreshing] = createSignal(false)
  const [lastRefreshedAt, setLastRefreshedAt] = createSignal(Date.now())

  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const dag = createMemo(() => buildWorkloopDag(snapshot()?.tasks ?? []))
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const autonomyInfo = createMemo(() => autonomySummary(autonomy(), locale))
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

  const controlModeLabel = (mode: string): string => {
    if (mode === "enabled") return tr("control.enabled")
    if (mode === "paused") return tr("control.paused")
    if (mode === "stopped") return tr("control.stopped")
    return mode
  }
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
    const result = await openWorkloopWeb({ locale })
    toast(tr("toast.webTitle"), result.message, result.ok ? "info" : "warning")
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
    if (!(await confirm(tr("confirm.retryTitle", { code: task.code }), tr("confirm.retryMessage")))) return
    const result = await feed.control({ action: "retry", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  const cancelSelected = async () => {
    const task = selectedTask()
    if (task === undefined) return
    if (!(await confirm(tr("confirm.cancelTitle", { code: task.code }), tr("confirm.cancelMessage")))) return
    const result = await feed.control({ action: "cancel", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }
  const createTask = async () => {
    const code = (await prompt(tr("prompt.newTaskCode")))?.trim()
    if (!code) return
    const title = (await prompt(tr("prompt.taskTitle"), code))?.trim() || code
    const brief = (await prompt(tr("prompt.taskBrief"), title)) ?? title
    const dependsOn = splitCodes(await prompt(tr("prompt.dependsOn")))
    const priority = parseNumber(await prompt(tr("prompt.priority"), "50"), 50)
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
      toast(
        tr("toast.evaluation"),
        loaded?.ok ? tr("toast.loaded", { name: item.name }) : loaded?.message ?? tr("toast.reportUnavailable"),
        loaded?.ok ? "info" : "warning",
      )
      return
    }
    if (tab() === "config") {
      const item = selectedConfig()
      if (item === undefined) return
      const next = await prompt(tr("prompt.editConfig", { key: item.key }), item.view.content)
      if (next === undefined || next === item.view.content) return
      if (!(await confirm(tr("confirm.editConfigTitle", { key: item.key }), tr("confirm.editConfigMessage")))) return
      const result = await feed.saveConfig({
        file: item.key,
        content: next,
        expectedHash: item.view.sha256,
      })
      toast(tr("toast.config"), result.message, result.ok ? "success" : "error")
      if (result.ok) await feed.loadConfig()
      return
    }
    if (tab() !== "tasks") return
    const task = selectedTask()
    if (task === undefined) return
    const current = detail()?.code === task.code ? detail() : undefined
    const title = await prompt(tr("prompt.taskTitle"), current?.title ?? task.title)
    if (title === undefined) return
    const brief = await prompt(tr("prompt.taskBrief"), current?.brief ?? "")
    if (brief === undefined) return
    if (!(await confirm(tr("confirm.saveTaskTitle", { code: task.code }), tr("confirm.saveTaskMessage")))) return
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
        toast(tr("toast.refreshFailed"), error() ?? tr("toast.unknownError"), "error")
      } else {
        const suffix = tab() === "tasks" && selectedTask() !== undefined ? ` · ${selectedTask()!.code}` : ""
        toast(
          tr("toast.refreshed"),
          tr("toast.refreshedMessage", {
            time: formatTime(lastRefreshedAt(), locale),
            count: tasks().length,
            suffix,
          }),
          "info",
        )
      }
    } catch (cause) {
      toast(tr("toast.refreshFailed"), cause instanceof Error ? cause.message : String(cause), "error")
    } finally {
      setRefreshing(false)
    }
  }

  const setWorkloopMode = async (scope: "project" | "global", mode: "enabled" | "paused" | "stopped") => {
    if (
      mode === "stopped" &&
      !(await confirm(
        tr(scope === "global" ? "confirm.stopGlobal" : "confirm.stopProject"),
        tr("confirm.stopMessage"),
      ))
    )
      return
    const result = await feed.control({ action: "set_control", scope, mode })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }

  const pauseAutonomy = async () => {
    const result = await feed.control({ action: "pause_autonomy" })
    toast(tr("toast.autonomy"), result.message, result.ok ? "success" : "error")
  }
  const resumeAutonomy = async () => {
    const result = await feed.control({ action: "resume_autonomy" })
    toast(tr("toast.autonomy"), result.message, result.ok ? "success" : "error")
  }
  const resetAutonomy = async () => {
    if (!(await confirm(tr("confirm.resetAutonomyTitle"), tr("confirm.resetAutonomyMessage")))) return
    const result = await feed.control({ action: "reset_autonomy" })
    toast(tr("toast.autonomy"), result.message, result.ok ? "success" : "error")
  }
  const decideSelectedApproval = async (decision: "approve" | "deny") => {
    const item = selectedApprovalItem()
    if (item?.kind !== "approval") return
    if (
      !(await confirm(
        tr(decision === "approve" ? "confirm.approve" : "confirm.deny", { target: item.approval.kind }),
        item.approval.reason ?? item.approval.action ?? item.id,
      ))
    )
      return
    const result = await feed.decideApproval({ id: item.approval.id, decision })
    toast(tr("toast.approval"), result.message, result.ok ? "success" : "error")
  }
  const ackSelected = async () => {
    const item = selectedApprovalItem()
    if (item?.kind !== "notification") return
    const result = await feed.ack({ id: item.notification.id })
    toast(tr("toast.notification"), result.message, result.ok ? "success" : "error")
  }
  const ackAll = async () => {
    if (!(await confirm(tr("confirm.ackAllTitle"), tr("confirm.ackAllMessage")))) return
    const result = await feed.ack({ all: true })
    toast(tr("toast.notification"), result.message, result.ok ? "success" : "error")
  }
  const loadSelectedLog = async () => {
    const task = detail()
    const latest = task?.evidence.at(-1)
    if (latest === undefined) {
      toast(tr("toast.evidence"), tr("toast.evidenceMissing"), "warning")
      return
    }
    setLogPath(latest.logPath)
    setLogText(await readEvidenceTail(latest.logPath, locale))
  }
  const loadOlderMessages = async () => {
    const row = selectedSession()
    if (row === undefined) return
    const messageApi = dataAccess().session?.message
    if (messageApi?.more?.(row.id) === false) {
      toast(tr("toast.session"), tr("toast.noOlder"), "info")
      return
    }
    try {
      await messageApi?.loadMore?.(row.id)
    } catch (cause) {
      toast(tr("toast.session"), cause instanceof Error ? cause.message : String(cause), "error")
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
      {
        bind: "escape",
        title: tr("keymap.back"),
        group: "Workloop",
        run: () => {
          if (showHelp()) {
            setShowHelp(false)
            return
          }
          props.onClose()
        },
      },
      {
        bind: "?,shift+?,shift+/",
        title: tr("keymap.help"),
        group: "Workloop",
        run: () => setShowHelp((value) => !value),
      },
      { bind: "r", title: tr("keymap.refresh"), group: "Workloop", run: () => void refreshAll() },
      { bind: "1", title: tr("keymap.tabTasks"), group: "Workloop", run: () => setTab("tasks") },
      { bind: "2", title: tr("keymap.tabSessions"), group: "Workloop", run: () => setTab("sessions") },
      { bind: "3", title: tr("keymap.tabApprovals"), group: "Workloop", run: () => setTab("approvals") },
      { bind: "4", title: tr("keymap.tabEvents"), group: "Workloop", run: () => setTab("events") },
      { bind: "5", title: tr("keymap.tabConfig"), group: "Workloop", run: () => setTab("config") },
      {
        bind: "v",
        title: tr("keymap.toggleView"),
        group: "Workloop",
        run: () => setView((current) => (current === "dag" ? "list" : "dag")),
      },
      {
        bind: "j",
        title: tr("keymap.nextItem"),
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
        title: tr("keymap.prevItem"),
        group: "Workloop",
        run: () => {
          if (tab() === "tasks") moveTask(-1)
          else if (tab() === "sessions") moveSession(-1)
          else if (tab() === "approvals") moveApproval(-1)
          else if (tab() === "events") moveEvaluation(-1)
          else if (tab() === "config") moveConfig(-1)
        },
      },
      { bind: "t", title: tr("keymap.retry"), group: "Workloop", run: () => void retrySelected() },
      { bind: "x", title: tr("keymap.cancel"), group: "Workloop", run: () => void cancelSelected() },
      { bind: "n", title: tr("keymap.newTask"), group: "Workloop", run: () => void createTask() },
      { bind: "e", title: tr("keymap.edit"), group: "Workloop", run: () => void editSelected() },
      { bind: "l", title: tr("keymap.loadEvidence"), group: "Workloop", run: () => void loadSelectedLog() },
      { bind: "m", title: tr("keymap.toggleTools"), group: "Workloop", run: () => setShowToolDetails((value) => !value) },
      { bind: "g", title: tr("keymap.loadOlder"), group: "Workloop", run: () => void loadOlderMessages() },
      { bind: "p", title: tr("keymap.pauseAutonomy"), group: "Workloop", run: () => void pauseAutonomy() },
      { bind: "u", title: tr("keymap.resumeAutonomy"), group: "Workloop", run: () => void resumeAutonomy() },
      { bind: "z", title: tr("keymap.resetAutonomy"), group: "Workloop", run: () => void resetAutonomy() },
      { bind: "a", title: tr("keymap.approve"), group: "Workloop", run: () => void decideSelectedApproval("approve") },
      { bind: "d", title: tr("keymap.deny"), group: "Workloop", run: () => void decideSelectedApproval("deny") },
      { bind: "c", title: tr("keymap.ack"), group: "Workloop", run: () => void ackSelected() },
      { bind: "b", title: tr("keymap.ackAll"), group: "Workloop", run: () => void ackAll() },
      { bind: "h", title: tr("keymap.pauseProject"), group: "Workloop", run: () => void setWorkloopMode("project", "paused") },
      { bind: "s", title: tr("keymap.stopProject"), group: "Workloop", run: () => void setWorkloopMode("project", "stopped") },
      { bind: "y", title: tr("keymap.enableProject"), group: "Workloop", run: () => void setWorkloopMode("project", "enabled") },
      { bind: "shift+h", title: tr("keymap.pauseGlobal"), group: "Workloop", run: () => void setWorkloopMode("global", "paused") },
      { bind: "shift+s", title: tr("keymap.stopGlobal"), group: "Workloop", run: () => void setWorkloopMode("global", "stopped") },
      { bind: "shift+y", title: tr("keymap.enableGlobal"), group: "Workloop", run: () => void setWorkloopMode("global", "enabled") },
      { bind: "o", title: tr("keymap.openWeb"), group: "Workloop", run: () => void openWeb() },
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
        {tr("tasks.heading", { count: tasks().length, view: tr(view() === "dag" ? "view.dag" : "view.list") })}
      </text>
      <Show when={snapshot() === undefined && error() === undefined}>
        <text fg={theme().text.muted}>{tr("tasks.loading")}</text>
      </Show>
      <Show when={snapshot() !== undefined && tasks().length === 0}>
        <box flexDirection="column" gap={1} paddingTop={1}>
          <text fg={theme().text.base}>{emptyStateMessage(locale)}</text>
          <text fg={theme().text.muted} wrapMode="word">
            {emptyStateHint(locale)}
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
                          {formatTaskMeta(task, now(), locale)}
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
                {tr("dag.legend")}
              </text>
              <For each={dag().layers}>
                {(layer) => (
                  <box flexDirection="column" paddingTop={1}>
                    <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                      {tr("dag.layer", {
                        level: layer.level,
                        label: tr(layer.level === 0 ? "dag.layerRoots" : "dag.layerDepends"),
                        count: layer.nodes.length,
                      })}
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
                              {`${last() ? "   " : "│  "}${dagNodeStatus(node, now(), locale)}${
                                node.parents.length > 0
                                  ? ` · ${tr("dag.needs", { parents: node.parents.join(", ") })}`
                                  : ""
                              }${node.cycle ? ` · ${tr("dag.cycle")}` : ""}`}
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
                  {tr("dag.cycles", { codes: dag().cycles.join(", ") })}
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
          {tr("detail.title")}
        </text>
        <Show when={current() === undefined}>
          <text fg={theme().text.muted} wrapMode="word">
            {tr("detail.selectHint")}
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
                  {tr("detail.summary", {
                    status: tr("detail.status"),
                    value: statusLabel(task().status, locale),
                    priority: task().priority,
                    attempts: task().attempts,
                    maxAttempts: task().maxAttempts,
                  })}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {tr("detail.routing", {
                    model: task().model ?? tr("detail.inherit"),
                    agent: task().agent ?? tr("detail.default"),
                    session: task().sessionID ?? "—",
                  })}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {tr("detail.elapsedOrigin", {
                    elapsed: formatElapsed(task().elapsedMs),
                    origin: task().origin ?? "—",
                    depends:
                      task().dependsOn.length > 0
                        ? tr("detail.dependsOn", { codes: task().dependsOn.join(", ") })
                        : "",
                  })}
                </text>
                <Show when={task().blockedReason !== undefined}>
                  <text fg={theme().text.feedback.error.base} wrapMode="word">
                    {tr("detail.blocked", {
                      kind: task().blockedKind === undefined ? "" : ` (${task().blockedKind})`,
                      reason: task().blockedReason,
                      retry:
                        task().blockedRetryAt === undefined
                          ? ""
                          : tr("detail.blockedRetry", {
                              relative: formatRelative(task().blockedRetryAt, now(), locale),
                            }),
                    })}
                  </text>
                </Show>
                <Show when={task().workerPhase !== undefined || task().lastProgressAt !== undefined}>
                  <text fg={theme().text.muted} wrapMode="word">
                    {tr("detail.workerLine", {
                      phase: task().workerPhase ?? "—",
                      progress: formatRelative(task().lastProgressAt, now(), locale),
                      heartbeat: formatRelative(task().heartbeatAt, now(), locale),
                    })}
                  </text>
                </Show>
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                  {tr("detail.brief")}
                </text>
                <text fg={theme().text.base} wrapMode="word">
                  {task().brief}
                </text>
                <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                  {tr("detail.evidence", { count: task().evidence.length })}
                </text>
                <Show when={task().evidence.length === 0}>
                  <text fg={theme().text.muted} wrapMode="word">
                    {tr("detail.noEvidence")}
                  </text>
                </Show>
                <For each={task().evidence}>
                  {(item) => (
                    <box flexDirection="column">
                      <text fg={item.verdict === "pass" ? theme().text.feedback.success.base : theme().text.feedback.error.base} wrapMode="word">
                        {evidenceLabel(item, locale)}
                      </text>
                      <text fg={theme().text.muted} wrapMode="word">
                        {item.logPath}
                      </text>
                    </box>
                  )}
                </For>
                <Show when={logText() !== undefined}>
                  <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                    {tr("detail.logTail", { path: logPath() ?? "" })}
                  </text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {logText()}
                  </text>
                </Show>
                <text fg={theme().text.faint} wrapMode="word">
                  {tr("detail.keyHint")}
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
        {`[${message.role}] ${message.type}${message.at === undefined ? "" : ` · ${formatTime(message.at, locale)}`}${
          message.agent === undefined ? "" : ` · ${message.agent}`
        }${message.model === undefined ? "" : ` · ${message.model}`}${message.status === undefined ? "" : ` · ${message.status}`}${
          message.truncated ? tr("timeline.truncated") : ""
        }`}
      </text>
      <Show when={message.text !== undefined}>
        <text fg={theme().text.base} wrapMode="word">
          {message.text}
        </text>
      </Show>
      <Show when={message.reasoning !== undefined}>
        <text fg={theme().text.muted} wrapMode="word">
          {tr("timeline.reasoning", { text: message.reasoning })}
        </text>
      </Show>
      <Show when={message.error !== undefined}>
        <text fg={theme().text.feedback.error.base} wrapMode="word">
          {tr("timeline.error", { text: message.error })}
        </text>
      </Show>
      <For each={message.tools ?? []}>
        {(tool: TimelineToolCall) => (
          <box flexDirection="column">
            <text
              fg={tool.status === "error" ? theme().text.feedback.error.base : theme().text.feedback.info.base}
              wrapMode="word"
            >
              {`  ${showToolDetails() ? "▾" : "▸"} ${tool.summary}${tool.truncated ? tr("timeline.truncated") : ""}`}
            </text>
            <Show when={showToolDetails()}>
              <Show when={tool.input !== undefined}>
                <text fg={theme().text.muted} wrapMode="word">
                  {tr("timeline.input", { text: tool.input })}
                </text>
              </Show>
              <Show when={tool.output !== undefined}>
                <text fg={theme().text.muted} wrapMode="word">
                  {tr("timeline.output", { text: tool.output })}
                </text>
              </Show>
              <Show when={tool.error !== undefined}>
                <text fg={theme().text.feedback.error.base} wrapMode="word">
                  {tr("timeline.errorDetail", { text: tool.error })}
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
          {tr("sessions.heading", { count: sessions().length })}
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
            {tr("sessions.empty")}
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
          <text fg={theme().text.muted}>{tr("sessions.select")}</text>
        </Show>
        <Show when={selectedSession()}>
          {(row) => (
            <box flexDirection="column" flexGrow={1} minHeight={0}>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="word">
                {`${row().title || row().id} · ${tr(sessionActive() ? "sessions.running" : "sessions.idle")}`}
              </text>
              <text fg={theme().text.muted} wrapMode="word">
                {`${row().id}${row().model === undefined ? "" : ` · ${row().model}`} · ${tr("sessions.messages", { count: timeline().length })}`}
              </text>
              <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                <box flexDirection="column">
                  <For each={timeline()}>{(message) => renderTimelineMessage(message)}</For>
                  <Show when={timeline().length === 0}>
                    <text fg={theme().text.muted}>{tr("sessions.noMessages")}</text>
                  </Show>
                </box>
              </scrollbox>
              <text fg={theme().text.faint} wrapMode="none">
                {tr("sessions.keyHint")}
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
          {tr("approvals.heading", { count: approvalItems().length })}
        </text>
        <Show when={approvalItems().length === 0}>
          <text fg={theme().text.muted}>{tr("approvals.empty")}</text>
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
                    {`${selected() ? "▶" : "○"} [${tr("approvals.tag")}] ${item.approval.kind} · ${item.approval.id} · ${tr("approvals.expires", { relative: formatRelative(item.approval.expiresAt, now(), locale) })}`}
                  </text>
                  <text fg={theme().text.muted} wrapMode="word">
                    {`${item.approval.reason ?? item.approval.action ?? ""}${item.approval.taskCode === undefined ? "" : tr("approvals.task", { code: item.approval.taskCode })}`}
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
                  {`${selected() ? "▶" : notification.readAt === undefined ? "●" : "○"} [${notification.level}] ${notification.title}${notification.readAt === undefined ? tr("approvals.unread") : ""}`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {`${notification.body} · ${formatRelative(notification.createdAt, now(), locale)}`}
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
      return [...latest.entries()].map(([name, value]) => `${name}=${value}`).join(" · ") || tr("events.noMetrics")
    })
    return (
      <box flexDirection="row" flexGrow={1} minHeight={0} gap={2}>
        <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
          <box flexDirection="column" flexShrink={0}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
              {tr("events.heading")}
            </text>
            <Show when={autonomy()}>
              {(value) => (
                <text fg={theme().text.muted} wrapMode="word">
                  {`${autonomyInfo().label} · ${heartbeatLabel(value(), now(), locale)} · noCandidateTicks ${value().state.noCandidateTicks} · lastAuto ${value().state.lastAutoCode ?? "—"} · ${metricsSummary()}`}
                </text>
              )}
            </Show>
            <Show when={control()}>
              {(ctrl) => (
                <text fg={ctrl().effective === "stopped" ? theme().text.feedback.error.base : ctrl().effective === "paused" ? theme().text.feedback.warning.base : theme().text.muted} wrapMode="word">
                  {tr("events.control", {
                    effective: controlModeLabel(ctrl().effective),
                    global: controlModeLabel(ctrl().global.mode),
                    project: controlModeLabel(ctrl().project.mode),
                    reason: controlModeLabel(ctrl().reason),
                  })}
                </text>
              )}
            </Show>
            <text fg={theme().text.faint} wrapMode="word">
              {tr("events.keyHint")}
            </text>
          </box>
          <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
            <box flexDirection="column" gap={1}>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                {tr("events.events", { count: obs()?.events.length ?? 0 })}
              </text>
              <Show when={obs() === undefined}>
                <text fg={theme().text.muted}>{tr("events.loading")}</text>
              </Show>
              <For each={obs()?.events ?? []}>
                {(event) => (
                  <text fg={event.level === "error" ? theme().text.feedback.error.base : event.level === "warning" ? theme().text.feedback.warning.base : theme().text.muted} wrapMode="word">
                    {`${formatTime(event.at, locale)} [${event.kind}]${event.taskCode === undefined ? "" : ` ${event.taskCode}`} ${event.message}`}
                  </text>
                )}
              </For>
              <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                {tr("events.audits", { count: obs()?.audits.length ?? 0 })}
              </text>
              <For each={obs()?.audits ?? []}>
                {(audit) => (
                  <text fg={theme().text.muted} wrapMode="word">
                    {`${formatTime(audit.at, locale)} ${audit.actor} ${audit.action} ${audit.result}${audit.target === undefined ? "" : ` · ${audit.target}`}`}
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
            {tr("events.evaluations", { count: evaluations().length })}
          </text>
          <For each={evaluations()}>
            {(report) => (
              <text
                fg={selectedEvaluation()?.name === report.name ? theme().text.feedback.info.base : theme().text.base}
                wrapMode="word"
              >
                {`${selectedEvaluation()?.name === report.name ? "▶" : "○"} ${report.name} · ${formatRelative(report.generatedAt, now(), locale)}`}
              </text>
            )}
          </For>
          <Show when={evaluations().length === 0}>
            <text fg={theme().text.muted} wrapMode="word">
              {tr("events.noEvaluations")}
            </text>
          </Show>
          <Show when={evaluation()}>
            {(report) => (
              <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                <text fg={theme().text.base} wrapMode="word">
                  {`${report().name ?? ""}${report().ok ? "" : ` · ${report().message ?? tr("events.unavailable")}`}`}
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
          {tr("config.heading", { count: configViews().length })}
        </text>
        <Show when={config() === undefined}>
          <text fg={theme().text.muted}>{tr("config.loading")}</text>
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
                  {`${selected() ? "▶" : "○"} ${item.key}.toml · ${tr(item.view.valid ? "config.valid" : "config.invalid")}${
                    item.view.legacySource ? tr("config.legacy") : ""
                  }`}
                </text>
                <text fg={theme().text.muted} wrapMode="word">
                  {tr("config.paths", { source: item.view.sourcePath, target: item.view.targetPath })}
                </text>
                <Show when={!item.view.valid}>
                  <text fg={theme().text.feedback.error.base} wrapMode="word">
                    {item.view.validationError ?? tr("config.validationFailed")}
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
                  {item().view.content || tr("config.missingFile")}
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
            {`${tr("header.tick", { state: tr(refreshing() || loading() ? "header.refreshing" : "header.ready") })} · ${directory()}`}
          </text>
        </box>
        <text fg={theme().text.muted} wrapMode="none">
          {refreshing()
            ? tr("header.refreshing")
            : tr("header.status", {
                marker: control()?.effective === "stopped" ? "■" : control()?.effective === "paused" ? "⏸" : "▶",
                effective: controlModeLabel(control()?.effective ?? "enabled"),
                time: formatTime(lastRefreshedAt(), locale),
              })}
        </text>
      </box>

      <Show when={autonomy()}>
        {(value) => (
          <text fg={theme().text.muted} wrapMode="none" flexShrink={0}>
            {tr("header.autonomy", {
              label: autonomyInfo().label,
              heartbeat: heartbeatLabel(value(), now(), locale),
              configError:
                value().configError === undefined
                  ? ""
                  : tr("header.configError", { error: value().configError }),
              suspended:
                value().state.suspendedReason === undefined
                  ? ""
                  : tr("header.suspended", { reason: value().state.suspendedReason }),
            })}
          </text>
        )}
      </Show>

      <box flexDirection="row" gap={2} flexShrink={0} paddingTop={1}>
        <For each={statsEntries(snapshot()?.stats ?? emptyStats(), locale)}>
          {(entry) => (
            <text fg={statusColor(theme(), entry.status)} wrapMode="none">
              <span style={{ fg: theme().text.muted }}>{entry.label} </span>
              {entry.count}
            </text>
          )}
        </For>
        <Show when={unread().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="none">{tr("header.unread", { count: unread().length })}</text>
        </Show>
        <Show when={approvals().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="none">{tr("header.approvals", { count: approvals().length })}</text>
        </Show>
      </box>

      <box flexDirection="row" gap={2} flexShrink={0} paddingTop={1}>
        <box onMouseUp={() => setTab("tasks")}>{tabLabel("tasks", tr("header.tabTasks"))}</box>
        <box onMouseUp={() => setTab("sessions")}>{tabLabel("sessions", tr("header.tabSessions"))}</box>
        <box onMouseUp={() => setTab("approvals")}>{tabLabel("approvals", tr("header.tabApprovals"))}</box>
        <box onMouseUp={() => setTab("events")}>{tabLabel("events", tr("header.tabEvents"))}</box>
        <box onMouseUp={() => setTab("config")}>{tabLabel("config", tr("header.tabConfig"))}</box>
      </box>

      <Show when={error()}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} flexShrink={0} wrapMode="word">
            {tr("header.loadError", { message: message() })}
          </text>
        )}
      </Show>

      <Show when={showHelp()}>
        <box flexDirection="column" flexGrow={1} paddingTop={1} minHeight={0}>
          <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none" flexShrink={0}>
            {workloopGuideTitle(locale)}
          </text>
          <scrollbox flexGrow={1} minHeight={0} paddingTop={1}>
            <For each={workloopGuide(locale)}>
              {(section) => (
                <box flexDirection="column" marginBottom={1}>
                  <text fg={theme().text.feedback.info.base} attributes={TextAttributes.BOLD} wrapMode="word">
                    {section.title}
                  </text>
                  <For each={section.lines}>
                    {(line) => (
                      <text fg={theme().text.base} wrapMode="word">
                        {`  · ${line}`}
                      </text>
                    )}
                  </For>
                </box>
              )}
            </For>
            <text fg={theme().text.muted} wrapMode="none">
              {workloopGuideCloseHint(locale)}
            </text>
          </scrollbox>
        </box>
      </Show>

      <Show when={!showHelp()}>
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
      </Show>

      <box flexShrink={0} paddingTop={1}>
        <text fg={theme().text.muted} wrapMode="none">
          {tr("header.keyHint")}
        </text>
      </box>
    </box>
  )
}

/** 侧边栏 Workloop 摘要：保留活动计数/当前运行/阻塞与未读/审批数量。 */
export function WorkloopSidebar(props: { context: Plugin.Context; feed: WorkloopFeed; locale?: Locale }) {
  const locale = currentWorkloopLocale(props.locale)
  const tr = (key: WorkloopTuiKey, params?: Parameters<typeof workloopTuiText>[2]) =>
    workloopTuiText(locale, key, params)
  const theme = () => props.context.theme
  const snapshot = props.feed.snapshot
  const [now, setNow] = createSignal(Date.now())
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const info = createMemo(() => autonomySummary(autonomy(), locale))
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
              {heartbeatLabel(value(), now(), locale)}
            </text>
          )}
        </Show>
        <For each={running().slice(0, 1)}>
          {(task) => (
            <text fg={theme().text.feedback.warning.base} wrapMode="word">
              {`● ${task.code} ${task.title} · ${formatTaskMeta(task, now(), locale)}`}
            </text>
          )}
        </For>
        <For each={blocked().slice(0, 2)}>
          {(task) => (
            <text fg={theme().text.feedback.error.base} wrapMode="word">
              {`✗ ${task.code} ${task.blockedKind ? `[${task.blockedKind}] ` : ""}${task.blockedReason ?? tr("sidebar.blocked")}${
                task.blockedRetryAt !== undefined
                  ? tr("sidebar.retry", { relative: formatRelative(task.blockedRetryAt, now(), locale) })
                  : ""
              }`}
            </text>
          )}
        </For>
        <text fg={theme().text.muted} wrapMode="word">
          {tr("sidebar.summary", {
            running: running().length,
            blocked: blocked().length,
            pending: snapshot()?.stats.pending ?? 0,
            done: snapshot()?.stats.done ?? 0,
          })}
        </text>
        <Show when={unread().length > 0 || approvals().length > 0}>
          <text fg={theme().text.feedback.warning.base} wrapMode="word">
            {[
              unread().length > 0 ? tr("sidebar.unread", { count: unread().length }) : undefined,
              approvals().length > 0 ? tr("sidebar.approvals", { count: approvals().length }) : undefined,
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
export function WorkloopFooterStatus(props: { context: Plugin.Context; feed: WorkloopFeed; locale?: Locale }) {
  const locale = currentWorkloopLocale(props.locale)
  const tr = (key: WorkloopTuiKey, params?: Parameters<typeof workloopTuiText>[2]) =>
    workloopTuiText(locale, key, params)
  const theme = () => props.context.theme
  const snapshot = props.feed.snapshot
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const info = createMemo(() => autonomySummary(autonomy(), locale))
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
    if (autonomy()?.status === "config_error") parts.push(tr("footer.configError"))
    else if (info().tone === "warning" || info().tone === "error") parts.push(info().label)
    if (running().length > 0) {
      const task = running()[0]!
      parts.push(`${task.code} ${formatTaskMeta(task, Date.now(), locale)}`)
    }
    if (blocked().length > 0) parts.push(tr("footer.blocked", { count: blocked().length }))
    if (pending().length > 0 && running().length === 0) parts.push(tr("footer.queued", { count: pending().length }))
    if (unread().length > 0 || approvals().length > 0)
      parts.push(tr("footer.attention", { count: unread().length + approvals().length }))
    if (parts.length === 0) parts.push(tr("footer.idle"))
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
    const locale = currentWorkloopLocale()
    const tr = (key: WorkloopTuiKey, params?: Readonly<Record<string, string | number>>) =>
      workloopTuiText(locale, key, params)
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
              title: tr("command.tasks"),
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
              title: tr("command.web"),
              group: "System",
              slash: { name: "workloop-web" },
              palette: true,
              async run() {
                const result = await openWorkloopWeb({ locale })
                context.ui.toast.show({
                  title: tr("toast.webTitle"),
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
