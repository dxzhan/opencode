/** @jsxImportSource @opentui/solid */
import { type TaskDetail } from "@opencode/harness/workloop/api"
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import {
  autonomySummary,
  buildWorkloopDag,
  dagDependencyLabel,
  dagNodeStatus,
  defaultSelection,
  detailSummaryItems,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
  evidenceLabel,
  formatElapsed,
  formatRelative,
  formatTaskMeta,
  hasWorkloopActivity,
  heartbeatLabel,
  latestEvidence,
  pendingApprovals,
  sortTasks,
  statsEntries,
  statusMarker,
  taskActionHint,
  unreadNotifications,
} from "./workloop-data"
import { createWorkloopFeed, type WorkloopFeed } from "./workloop-feed"

type Theme = Plugin.Context["theme"]
type TaskStatus = TaskDetail["status"]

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

function verdictColor(theme: Theme, verdict: TaskDetail["evidence"][number]["verdict"]) {
  if (verdict === "pass") return theme.text.feedback.success.base
  if (verdict === "fail") return theme.text.feedback.error.base
  return theme.text.feedback.warning.base
}

function openWorkloop(context: Plugin.Context) {
  context.keymap.dispatch("workloop.open")
}

/**
 * `/workloop` 交互面板（审计要点）：
 * - 数据来自共享 WorkloopFeed（2s 轮询 + changed 事件），snapshot/detail 与侧边栏/状态栏保持一致；
 *   本地 1s ticker 只用于刷新 elapsed/相对时间显示，不额外请求服务端。
 * - 只读展示 + 显式用户控制：t 重试（blocked/cancelled/skipped）、x 取消（二次确认）、
 *   p 暂停/恢复自主补货、a 确认通知、y/d 审批待处理 gate（若有多个先选再确认）。
 *   每个动作后果都用 toast 明确成功/失败，失败不伪装成功。
 * - 关键状态可见：autonomy 有效状态/configError/heartbeat/SUSPENDED 原因、未读通知、
 *   待审批、blockedKind/自动重试时间、lastProgress 新鲜度、infraFailures。
 * - 测试/兼容：props.pollMs=0 供视图测试关闭轮询；props.feed 可由外部注入共享 feed。
 */
export function WorkloopPage(props: {
  context: Plugin.Context
  onClose: () => void
  pollMs?: number
  feed?: WorkloopFeed
}) {
  const theme = () => props.context.theme
  const dimensions = useTerminalDimensions()
  const feed = props.feed ?? createWorkloopFeed(props.context, { pollMs: props.pollMs })
  const snapshot = feed.snapshot
  const detail = feed.detail
  const error = feed.error
  const loading = feed.loading
  const directory = feed.directory
  const [selected, setSelected] = createSignal<string>()
  const [view, setView] = createSignal<"dag" | "list">("dag")
  const [now, setNow] = createSignal(Date.now())
  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const dag = createMemo(() => buildWorkloopDag(snapshot()?.tasks ?? []))
  const selectedTask = createMemo(() => tasks().find((task) => task.code === selected()))
  const selectedNode = createMemo(() => {
    const task = selectedTask()
    return task === undefined ? undefined : dag().byCode.get(task.code)
  })
  const selectedIndex = createMemo(() => Math.max(0, tasks().findIndex((task) => task.code === selected())))
  const narrow = () => dimensions().width < 84
  const listWidth = () => (narrow() ? "100%" : "42%")
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const autonomyInfo = createMemo(() => autonomySummary(autonomy()))
  const unread = createMemo(() => unreadNotifications(snapshot()))
  const approvals = createMemo(() => pendingApprovals(snapshot()))

  const toast = (title: string, message: string, variant: "info" | "success" | "warning" | "error") =>
    props.context.ui.toast.show({ title, message, variant })

  const select = (code: string) => {
    setSelected(code)
    void feed.loadDetail(code)
  }

  const move = (delta: number) => {
    const list = tasks()
    if (list.length === 0) return
    const next = list[(selectedIndex() + delta + list.length) % list.length]
    if (next) select(next.code)
  }

  const syncSelection = () => {
    const list = tasks()
    const current = selected()
    const nextSelected =
      current !== undefined && list.some((task) => task.code === current) ? current : defaultSelection(list)
    if (nextSelected !== current) setSelected(nextSelected)
    void feed.loadDetail(nextSelected)
  }

  const refresh = () => void feed.refresh()

  const retrySelected = async () => {
    const task = selectedTask()
    if (task === undefined) return
    const result = await feed.control({ action: "retry", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
    if (result.ok) void feed.loadDetail(task.code)
  }

  const cancelSelected = async () => {
    const task = selectedTask()
    if (task === undefined) return
    const confirmed = await props.context.ui.dialog.confirm({
      title: `Cancel ${task.code}?`,
      message:
        task.status === "running"
          ? `Cancel ${task.code} (${task.title}) and interrupt its worker session?`
          : `Cancel ${task.code} (${task.title})?`,
      label: { confirm: "Cancel task", cancel: "Keep task" },
    })
    if (confirmed !== true) return
    const result = await feed.control({ action: "cancel", code: task.code })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }

  const toggleAutonomy = async () => {
    const current = autonomy()
    if (current === undefined || current.status === "not_configured") {
      toast("Workloop autonomy", "No autonomy anchor is configured for this project.", "warning")
      return
    }
    if (current.status === "config_error") {
      toast("Workloop autonomy", current.configError ?? "Autonomy config is invalid.", "error")
      return
    }
    if (current.status === "draft" || (current.config?.status !== undefined && current.config.status !== "active" && current.state.manualPaused !== true)) {
      toast(
        "Workloop autonomy",
        `loop-project.toml status is "${current.config?.status ?? "not active"}"; edit the anchor to activate it.`,
        "warning",
      )
      return
    }
    const resume =
      current.state.manualPaused === true ||
      current.status === "suspended" ||
      current.status === "safe_mode" ||
      current.status === "paused"
    const result = await feed.control({ action: resume ? "resume_autonomy" : "pause_autonomy" })
    toast("Workloop autonomy", result.message, result.ok ? "success" : "error")
  }

  const ackNotifications = async () => {
    if (unread().length === 0) {
      toast("Workloop", "No unread workloop notifications.", "info")
      return
    }
    const result = await feed.ack({ all: true })
    toast("Workloop", result.message, result.ok ? "success" : "error")
  }

  const decideApproval = async (decision: "approve" | "deny") => {
    const list = approvals()
    if (list.length === 0) {
      toast("Approvals", "No pending approvals.", "info")
      return
    }
    const picked =
      list.length === 1
        ? list[0]
        : await props.context.ui.dialog.select({
            title: `Pending approvals (${decision})`,
            options: list.map((item) => ({
              title: `${item.kind}`,
              value: item.id,
              description: `${item.reason ?? item.action ?? "no reason"}${item.taskCode ? ` · ${item.taskCode}` : ""}`,
              footer: `expires ${formatRelative(item.expiresAt, now())}`,
            })),
          })
    if (picked === undefined) return
    const chosen = typeof picked === "string" ? list.find((item) => item.id === picked) : picked
    if (chosen === undefined) return
    const confirmed = await props.context.ui.dialog.confirm({
      title: `${decision === "approve" ? "Approve" : "Deny"} ${chosen.kind}?`,
      message: `${chosen.reason ?? chosen.action ?? chosen.kind}${chosen.taskCode ? ` (task ${chosen.taskCode})` : ""}`,
      label: { confirm: decision === "approve" ? "Approve" : "Deny", cancel: "Back" },
    })
    if (confirmed !== true) return
    const result = await feed.decideApproval({ id: chosen.id, decision })
    toast("Approvals", result.message, result.ok ? "success" : "error")
  }

  onMount(() => {
    const release = feed.acquire()
    const ticker = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => {
      clearInterval(ticker)
      release()
    })
  })
  createEffect(on(snapshot, () => syncSelection(), { defer: false }))

  props.context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Workloop", run: props.onClose },
      { bind: "r", title: "Refresh workloop", group: "Workloop", run: refresh },
      { bind: "v", title: "Toggle DAG/list view", group: "Workloop", run: () => setView((current) => (current === "dag" ? "list" : "dag")) },
      { bind: "up,k", title: "Previous task", group: "Workloop", run: () => move(-1) },
      { bind: "down,j", title: "Next task", group: "Workloop", run: () => move(1) },
      {
        bind: "return",
        title: "Open worker session",
        group: "Workloop",
        enabled: () => selectedTask()?.sessionID !== undefined,
        run: () => {
          const sessionID = selectedTask()?.sessionID
          if (sessionID) props.context.ui.router.navigate({ type: "session", sessionID })
        },
      },
      {
        bind: "t",
        title: "Retry task",
        group: "Workloop",
        enabled: () => {
          const status = selectedTask()?.status
          return status === "blocked" || status === "cancelled" || status === "skipped"
        },
        run: () => void retrySelected(),
      },
      {
        bind: "x",
        title: "Cancel task",
        group: "Workloop",
        enabled: () => {
          const status = selectedTask()?.status
          return status !== undefined && status !== "done" && status !== "cancelled"
        },
        run: () => void cancelSelected(),
      },
      {
        bind: "p",
        title: "Pause/resume autonomy",
        group: "Workloop",
        enabled: () => autonomy() !== undefined && autonomy()?.status !== "not_configured",
        run: () => void toggleAutonomy(),
      },
      { bind: "a", title: "Acknowledge notifications", group: "Workloop", run: () => void ackNotifications() },
      {
        bind: "y",
        title: "Approve pending gate",
        group: "Workloop",
        enabled: () => approvals().length > 0,
        run: () => void decideApproval("approve"),
      },
      {
        bind: "d",
        title: "Deny pending gate",
        group: "Workloop",
        enabled: () => approvals().length > 0,
        run: () => void decideApproval("deny"),
      },
    ],
  }))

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
            {(value) => (
              <text fg={toneColor(theme(), autonomyInfo().tone)} wrapMode="none">
                {`[${autonomyInfo().label}]`}
                <Show when={value().configured}>
                  <span style={{ fg: theme().text.muted }}>{` · ${autonomyInfo().label === "active" ? "autonomy" : value().status}`}</span>
                </Show>
              </text>
            )}
          </Show>
        </box>
        <text fg={theme().text.muted} wrapMode="none">
          {directory()}
          {loading() ? " · refreshing…" : ""}
        </text>
      </box>

      <Show when={autonomy()}>
        {(value) => (
          <text fg={theme().text.muted} wrapMode="none" flexShrink={0}>
            {`${autonomyInfo().label} · ${heartbeatLabel(value(), now())}${
              value().state.lastAutoCode === undefined ? "" : ` · last auto ${value().state.lastAutoCode}`
            }${value().state.lastFocus === undefined ? "" : ` (${value().state.lastFocus})`}`}
          </text>
        )}
      </Show>

      <Show when={autonomy()?.configError}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} wrapMode="word" flexShrink={0}>
            {`Autonomy config error: ${message()}`}
          </text>
        )}
      </Show>

      <Show when={autonomy()?.state.suspendedReason}>
        {(reason) => (
          <text fg={theme().text.feedback.warning.base} wrapMode="word" flexShrink={0}>
            {`Autonomy suspended: ${reason()} · press p to resume`}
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

      <Show when={approvals().length > 0}>
        <box
          flexDirection="column"
          flexShrink={0}
          backgroundColor={theme().background.raised.base}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={theme().text.feedback.warning.base} attributes={TextAttributes.BOLD}>
            Pending approvals (press y to approve, d to deny)
          </text>
          <For each={approvals().slice(0, 2)}>
            {(item) => (
              <text fg={theme().text.feedback.warning.base} wrapMode="word">
                {`${item.kind}${item.taskCode ? ` · ${item.taskCode}` : ""} · ${item.reason ?? item.action ?? "no reason"} · expires ${formatRelative(item.expiresAt, now())}`}
              </text>
            )}
          </For>
        </box>
      </Show>

      <Show when={unread().length > 0}>
        <box
          flexDirection="column"
          flexShrink={0}
          backgroundColor={theme().background.raised.base}
          paddingLeft={1}
          paddingRight={1}
        >
          <text fg={theme().text.feedback.warning.base} attributes={TextAttributes.BOLD}>
            {`Unread notifications (${unread().length}) · press a to acknowledge all`}
          </text>
          <For each={unread().slice(0, 2)}>
            {(item) => (
              <text fg={item.level === "error" ? theme().text.feedback.error.base : theme().text.muted} wrapMode="word">
                {`${formatRelative(item.createdAt, now())} · ${item.title}: ${item.body}`}
              </text>
            )}
          </For>
        </box>
      </Show>

      <Show when={error()}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} flexShrink={0} wrapMode="word">
            Could not load workloop: {message()}
          </text>
        )}
      </Show>

      <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} gap={1} paddingTop={1} minHeight={0}>
        <box width={listWidth()} flexShrink={0} flexDirection="column" minWidth={0}>
          <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
              Tasks <span style={{ fg: theme().text.muted }}>({tasks().length})</span>
              <span style={{ fg: theme().text.muted }}>{` · ${view() === "dag" ? "DAG" : "list"}`}</span>
            </text>
            <text fg={theme().text.muted} wrapMode="none">
              v view · r refresh
            </text>
          </box>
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
                    {(task) => {
                      const active = () => task.code === selected()
                      return (
                        <box
                          flexDirection="row"
                          gap={1}
                          backgroundColor={active() ? theme().background.raised.high : undefined}
                          onMouseUp={() => select(task.code)}
                        >
                          <text fg={statusColor(theme(), task.status)} flexShrink={0}>
                            {statusMarker(task.status)}
                          </text>
                          <box flexGrow={1} flexDirection="column" minWidth={0}>
                            <text
                              fg={
                                active()
                                  ? theme().text.base
                                  : task.status === "running"
                                    ? theme().text.feedback.warning.base
                                    : theme().text.base
                              }
                              attributes={task.status === "running" ? TextAttributes.BOLD : undefined}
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
                      )
                    }}
                  </For>
                </scrollbox>
              }
            >
              <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                <box flexDirection="column">
                  <text fg={theme().text.muted} wrapMode="word">
                    DAG by dependency layer · ● executing · ✗ blocked · ○ not started · ✓ done · ↷ skipped
                  </text>
                  <For each={dag().layers}>
                    {(layer) => (
                      <box flexDirection="column" paddingTop={1}>
                        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="none">
                          {`L${layer.level} ${layer.level === 0 ? "· roots" : "· depends on earlier"} (${layer.nodes.length})`}
                        </text>
                        <For each={layer.nodes}>
                          {(node) => {
                            const active = () => node.task.code === selected()
                            const last = () => layer.nodes.at(-1)?.task.code === node.task.code
                            const task = node.task
                            return (
                              <box
                                flexDirection="column"
                                backgroundColor={active() ? theme().background.raised.high : undefined}
                                onMouseUp={() => select(task.code)}
                              >
                                <text
                                  fg={
                                    active()
                                      ? theme().text.base
                                      : task.status === "running"
                                        ? theme().text.feedback.warning.base
                                        : statusColor(theme(), task.status)
                                  }
                                  attributes={task.status === "running" ? TextAttributes.BOLD : undefined}
                                  wrapMode="word"
                                >
                                  {`${last() ? "└─" : "├─"} ${statusMarker(task.status)} ${task.code} ${task.title}`}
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
                      {`Cycle detected among: ${dag().cycles.join(", ")} (DAG layering is best-effort; use list view)`}
                    </text>
                  </Show>
                </box>
              </scrollbox>
            </Show>
          </Show>
        </box>

        <box flexGrow={1} flexDirection="column" minWidth={0} minHeight={0}>
          <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
              Task detail
            </text>
            <text fg={theme().text.muted} wrapMode="none">
              {selectedTask() ? `${selectedIndex() + 1}/${tasks().length}` : "none selected"}
            </text>
          </box>
          <Show
            when={selectedTask()}
            fallback={
              <text fg={theme().text.muted} wrapMode="word">
                Select a task to inspect its brief, session, elapsed time and pipeline evidence.
              </text>
            }
          >
            {(task) => (
              <Show
                when={detail()?.code === task().code ? detail() : undefined}
                fallback={<text fg={theme().text.muted}>Loading task detail…</text>}
              >
                {(current) => (
                  <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
                    <box flexDirection="column" gap={1}>
                      <box flexDirection="column">
                        <text fg={theme().text.base} attributes={TextAttributes.BOLD} wrapMode="word">
                          {`${current().code} · ${current().title}`}
                        </text>
                        <text fg={statusColor(theme(), current().status)}>
                          {`${statusMarker(current().status)} ${current().status}`}
                        </text>
                      </box>

                      <box flexDirection="row" flexWrap="wrap" columnGap={2} rowGap={0}>
                        <For each={detailSummaryItems(current(), now())}>
                          {(item) => (
                            <text
                              fg={
                                item.label === "session" && current().status === "running"
                                  ? theme().text.feedback.warning.base
                                  : theme().text.base
                              }
                              wrapMode="none"
                            >
                              <span style={{ fg: theme().text.muted }}>{`${item.label} `}</span>
                              {item.value}
                            </text>
                          )}
                        </For>
                      </box>

                      <Show when={current().blockedReason}>
                        {(reason) => (
                          <text fg={theme().text.feedback.error.base} wrapMode="word">
                            {`${current().blockedKind === "environment" ? "environment blocked" : "blocked"}: ${reason()}`}
                          </text>
                        )}
                      </Show>

                      <box flexDirection="column">
                        <text fg={theme().text.muted}>Brief</text>
                        <text fg={theme().text.base} wrapMode="word">
                          {current().brief}
                        </text>
                      </box>

                      <Show when={selectedNode()}>
                        {(node) => (
                          <box flexDirection="column" gap={0}>
                            <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                              {`DAG · layer ${node().level}/${dag().maxLevel} · ${dagNodeStatus(node(), now())}`}
                            </text>
                            <text fg={theme().text.muted} wrapMode="word">
                              {`Depends on: ${dagDependencyLabel(node(), dag().byCode)}`}
                            </text>
                            <Show when={node().children.length > 0}>
                              <text fg={theme().text.muted} wrapMode="word">
                                {`Unlocks: ${node()
                                  .children.map((code) => {
                                    const child = dag().byCode.get(code)
                                    return `${code} [${child?.task.status ?? "missing"}]`
                                  })
                                  .join(", ")}`}
                              </text>
                            </Show>
                          </box>
                        )}
                      </Show>

                      <Show when={current().candidate}>
                        {(candidate) => (
                          <box flexDirection="column">
                            <text fg={theme().text.muted}>Candidate</text>
                            <text fg={theme().text.muted} wrapMode="word">
                              {`evidence: ${candidate().evidence}`}
                            </text>
                            <text fg={theme().text.muted} wrapMode="word">
                              {`acceptance: ${candidate().acceptance}`}
                            </text>
                          </box>
                        )}
                      </Show>

                      <box flexDirection="column" gap={1}>
                        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
                          {`Evidence (${current().evidence.length})`}
                        </text>
                        <Show when={latestEvidence(current())}>
                          {(evidence) => (
                            <box
                              flexDirection="column"
                              backgroundColor={theme().background.raised.base}
                              paddingLeft={1}
                              paddingRight={1}
                            >
                              <text fg={theme().text.feedback.warning.base} attributes={TextAttributes.BOLD}>
                                Current evidence
                              </text>
                              <text fg={verdictColor(theme(), evidence().verdict)} wrapMode="word">
                                {evidenceLabel(evidence())}
                              </text>
                              <text fg={theme().text.muted} wrapMode="word">
                                {evidence().logPath}
                              </text>
                            </box>
                          )}
                        </Show>
                        <Show when={current().evidence.length === 0}>
                          <text fg={theme().text.muted}>No pipeline evidence yet.</text>
                        </Show>
                        <Show when={current().evidence.length > 1}>
                          <box flexDirection="column">
                            <text fg={theme().text.muted}>Earlier attempts</text>
                            <For each={current().evidence.slice(0, -1)}>
                              {(evidence) => (
                                <box flexDirection="column">
                                  <text fg={verdictColor(theme(), evidence.verdict)} wrapMode="word">
                                    {evidenceLabel(evidence)}
                                  </text>
                                  <text fg={theme().text.muted} wrapMode="word">
                                    {evidence.logPath}
                                  </text>
                                </box>
                              )}
                            </For>
                          </box>
                        </Show>
                      </box>
                    </box>
                  </scrollbox>
                )}
              </Show>
            )}
          </Show>
        </box>
      </box>

      <box flexShrink={0} paddingTop={1}>
        <text fg={theme().text.muted} wrapMode="none">
          {`r refresh · v ${view() === "dag" ? "list" : "DAG"} · ↑/↓ select · enter session${taskActionHint(selectedTask()) ? ` · ${taskActionHint(selectedTask())}` : ""} · p pause/resume · a ack notifications${approvals().length > 0 ? " · y/d approve/deny" : ""} · esc back`}
        </text>
      </box>
    </box>
  )
}

/** 侧边栏 Workloop 区块：活跃/阻塞/待处理/通知在任意会话页都可见，点击打开 `/workloop`。 */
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
      <box
        flexDirection="column"
        gap={0}
        onMouseUp={() => openWorkloop(props.context)}
        id="sidebar.workloop"
      >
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
        <Show when={autonomy()?.configError}>
          {(message) => (
            <text fg={theme().text.feedback.error.base} wrapMode="word">
              {`config: ${message()}`}
            </text>
          )}
        </Show>
        <Show when={autonomy()?.state.suspendedReason}>
          {(reason) => (
            <text fg={theme().text.feedback.warning.base} wrapMode="word">
              {`suspended: ${reason()}`}
            </text>
          )}
        </Show>
        <For each={running().slice(0, 2)}>
          {(task) => (
            <text fg={theme().text.feedback.warning.base} wrapMode="word">
              {`● ${task.code} ${task.title}`}
            </text>
          )}
        </For>
        <For each={running().slice(0, 1)}>
          {(task) => (
            <text fg={theme().text.muted} wrapMode="word">
              {formatTaskMeta(task, now())}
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
        <Show when={unread()[0]}>
          {(item) => (
            <text fg={theme().text.muted} wrapMode="word">
              {`${formatRelative(item().createdAt, now())} · ${item().title}`}
            </text>
          )}
        </Show>
        <text fg={theme().text.faint} wrapMode="none">
          /workloop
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
      parts.push(`${task.code} ${formatElapsed(task.elapsedMs)}`)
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
        <text fg={toneColor(theme(), blocked().length > 0 || autonomy()?.status === "config_error" ? "error" : running().length > 0 ? "warning" : info().tone)} wrapMode="none">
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
      render: (props) => <WorkloopSidebar context={context} feed={feed} />,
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
          ],
        }))
        return null
      },
    })
  },
})
