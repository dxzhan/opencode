/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import {
  autonomySummary,
  buildWorkloopDag,
  dagNodeStatus,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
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

/**
 * `/workloop` TUI 极简面板（详细观测/日志/写操作已迁移到 workloop Web 管理台）。
 *
 * 设计边界（用户确认）：
 * - TUI 只保留摘要状态 + 极简 DAG/任务列表（执行中/阻塞/未开始/完成），不再展示 brief/证据/日志/审批详情/写操作；
 * - 按 `o` 打开本机 Web 管理台（地址来自 workloop-service.json，由 opencode service 托管的子进程提供）；
 * - 按 `v` 切换 DAG/列表；`r` 刷新；`esc` 返回；不在此处自动触发任何评估/后台任务。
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
  const error = feed.error
  const loading = feed.loading
  const directory = feed.directory
  const [view, setView] = createSignal<"dag" | "list">("dag")
  const [now, setNow] = createSignal(Date.now())
  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const dag = createMemo(() => buildWorkloopDag(snapshot()?.tasks ?? []))
  const autonomy = createMemo(() => snapshot()?.autonomy)
  const autonomyInfo = createMemo(() => autonomySummary(autonomy()))
  const unread = createMemo(() => unreadNotifications(snapshot()))
  const approvals = createMemo(() => pendingApprovals(snapshot()))

  const openWeb = async () => {
    const result = await openWorkloopWeb()
    props.context.ui.toast.show({
      title: "Workloop Web 管理台",
      message: result.ok ? result.message : result.message,
      variant: result.ok ? "info" : "warning",
    })
  }

  onMount(() => {
    const release = feed.acquire()
    const ticker = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => {
      clearInterval(ticker)
      release()
    })
  })

  props.context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Workloop", run: props.onClose },
      { bind: "r", title: "Refresh workloop", group: "Workloop", run: () => void feed.refresh() },
      {
        bind: "v",
        title: "Toggle DAG/list view",
        group: "Workloop",
        run: () => setView((current) => (current === "dag" ? "list" : "dag")),
      },
      { bind: "o", title: "Open workloop web console", group: "Workloop", run: () => void openWeb() },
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
            <text fg={toneColor(theme(), autonomyInfo().tone)} wrapMode="none">
              {`[${autonomyInfo().label}]`}
            </text>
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

      <Show when={error()}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} flexShrink={0} wrapMode="word">
            Could not load workloop: {message()}
          </text>
        )}
      </Show>

      <box flexDirection="column" flexGrow={1} paddingTop={1} minHeight={0}>
        <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
          <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
            Tasks <span style={{ fg: theme().text.muted }}>({tasks().length})</span>
            <span style={{ fg: theme().text.muted }}>{` · ${view() === "dag" ? "DAG" : "list"}`}</span>
          </text>
          <text fg={theme().text.muted} wrapMode="none">
            v view · o web · r refresh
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
                  {(task) => (
                    <box flexDirection="row" gap={1}>
                      <text fg={statusColor(theme(), task.status)} flexShrink={0}>
                        {statusMarker(task.status)}
                      </text>
                      <box flexGrow={1} flexDirection="column" minWidth={0}>
                        <text
                          fg={task.status === "running" ? theme().text.feedback.warning.base : theme().text.base}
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
                  )}
                </For>
              </scrollbox>
            }
          >
            <scrollbox flexGrow={1} contentOptions={{ minHeight: 0 }}>
              <box flexDirection="column">
                <text fg={theme().text.muted} wrapMode="word">
                  DAG by dependency layer · ● executing · ✗ blocked · ○ not started · ✓ done · 详细日志/操作请按 o 打开 Web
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
                          return (
                            <box flexDirection="column">
                              <text
                                fg={
                                  task.status === "running"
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
                    {`Cycle detected among: ${dag().cycles.join(", ")}`}
                  </text>
                </Show>
              </box>
            </scrollbox>
          </Show>
        </Show>
      </box>

      <box flexShrink={0} paddingTop={1}>
        <text fg={theme().text.muted} wrapMode="none">
          {`o open web console · v ${view() === "dag" ? "list" : "DAG"} · r refresh · esc back · 详细证据/日志/操作请使用 Web 管理台`}
        </text>
      </box>
    </box>
  )
}

/** 侧边栏 Workloop 摘要：仅保留活动计数/当前运行/阻塞与未读/审批数量，详细内容去 Web。 */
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

/** Prompt 底部状态栏轻量指示：有活动才出现，点击打开 `/workloop`，按 o 打开 Web。 */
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
