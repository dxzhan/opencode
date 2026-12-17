/** @jsxImportSource @opentui/solid */
import { Definition, type TaskDetail, type WorkloopSnapshot } from "@opencode/harness/workloop/api"
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { errorMessage } from "../../util/error"
import {
  defaultSelection,
  detailSummaryItems,
  EMPTY_STATE_HINT,
  emptyStateMessage,
  emptyStats,
  evidenceLabel,
  formatTaskMeta,
  latestEvidence,
  sortTasks,
  statsEntries,
  statusMarker,
} from "./workloop-data"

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

function verdictColor(theme: Theme, verdict: TaskDetail["evidence"][number]["verdict"]) {
  if (verdict === "pass") return theme.text.feedback.success.base
  if (verdict === "fail") return theme.text.feedback.error.base
  return theme.text.feedback.warning.base
}

export function WorkloopPage(props: {
  context: Plugin.Context
  onClose: () => void
  pollMs?: number
}) {
  const theme = () => props.context.theme
  const dimensions = useTerminalDimensions()
  const rpc = props.context.client.rpc(Definition)
  const directory = () => props.context.location?.directory ?? props.context.data.location.default().directory
  const [snapshot, setSnapshot] = createSignal<WorkloopSnapshot>()
  const [detail, setDetail] = createSignal<TaskDetail | null>()
  const [selected, setSelected] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  const [loading, setLoading] = createSignal(false)
  const tasks = createMemo(() => sortTasks(snapshot()?.tasks ?? []))
  const selectedTask = createMemo(() => tasks().find((task) => task.code === selected()))
  const selectedIndex = createMemo(() => Math.max(0, tasks().findIndex((task) => task.code === selected())))
  const narrow = () => dimensions().width < 84
  const listWidth = () => (narrow() ? "100%" : "42%")
  let snapshotGeneration = 0
  let detailGeneration = 0
  let timer: ReturnType<typeof setInterval> | undefined

  const loadDetail = async (code: string | undefined) => {
    const generation = ++detailGeneration
    if (code === undefined) {
      setDetail(null)
      return
    }
    try {
      const next = await rpc.detail({ code }, { location: { directory: directory() } })
      if (generation === detailGeneration) setDetail(next)
    } catch {
      if (generation === detailGeneration) setDetail(null)
    }
  }

  const refresh = async (quiet = false) => {
    const generation = ++snapshotGeneration
    if (!quiet) setLoading(true)
    try {
      const next = await rpc.snapshot({}, { location: { directory: directory() } })
      if (generation !== snapshotGeneration) return
      setSnapshot(next)
      setError(undefined)
      const sorted = sortTasks(next.tasks)
      const current = selected()
      const nextSelected =
        current !== undefined && sorted.some((task) => task.code === current)
          ? current
          : defaultSelection(next.tasks)
      setSelected(nextSelected)
      void loadDetail(nextSelected)
    } catch (cause) {
      if (generation === snapshotGeneration) setError(errorMessage(cause))
    } finally {
      if (generation === snapshotGeneration) setLoading(false)
    }
  }

  const select = (code: string) => {
    setSelected(code)
    void loadDetail(code)
  }

  const move = (delta: number) => {
    const list = tasks()
    if (list.length === 0) return
    const next = list[(selectedIndex() + delta + list.length) % list.length]
    if (next) select(next.code)
  }

  onMount(() => {
    void refresh()
    const pollMs = props.pollMs ?? 2_000
    if (pollMs > 0) timer = setInterval(() => void refresh(true), pollMs)
  })
  onCleanup(() => {
    if (timer !== undefined) clearInterval(timer)
    detailGeneration++
  })
  onCleanup(
    rpc.events.on("changed", (event) => {
      if (event.data.directory === directory()) void refresh(true)
    }),
  )

  props.context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Workloop", run: props.onClose },
      { bind: "r", title: "Refresh workloop", group: "Workloop", run: () => void refresh() },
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
        <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
          workloop
        </text>
        <text fg={theme().text.muted} wrapMode="none">
          {directory()}
          {loading() ? " · refreshing…" : ""}
        </text>
      </box>

      <box flexDirection="row" gap={2} flexShrink={0} paddingTop={1}>
        <For each={statsEntries(snapshot()?.stats ?? emptyStats())}>
          {(entry) => (
            <text fg={statusColor(theme(), entry.status)} wrapMode="none">
              <span style={{ fg: theme().text.muted }}>{entry.label} </span>
              {entry.count}
            </text>
          )}
        </For>
      </box>

      <Show when={error()}>
        {(message) => (
          <text fg={theme().text.feedback.error.base} flexShrink={0}>
            Could not load workloop: {message()}
          </text>
        )}
      </Show>

      <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} gap={1} paddingTop={1} minHeight={0}>
        <box width={listWidth()} flexShrink={0} flexDirection="column" minWidth={0}>
          <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
            <text fg={theme().text.base} attributes={TextAttributes.BOLD}>
              Tasks <span style={{ fg: theme().text.muted }}>({tasks().length})</span>
            </text>
            <text fg={theme().text.muted} wrapMode="none">
              r refresh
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
                        <Show when={task.status === "running" || task.status === "blocked"}>
                          <text fg={theme().text.muted} wrapMode="none">
                            {formatTaskMeta(task)}
                          </text>
                        </Show>
                      </box>
                    </box>
                  )
                }}
              </For>
            </scrollbox>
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
                        <For each={detailSummaryItems(current())}>
                          {(item) => (
                            <text
                              fg={item.label === "session" && current().status === "running" ? theme().text.feedback.warning.base : theme().text.base}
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
                            blocked: {reason()}
                          </text>
                        )}
                      </Show>

                      <box flexDirection="column">
                        <text fg={theme().text.muted}>Brief</text>
                        <text fg={theme().text.base} wrapMode="word">
                          {current().brief}
                        </text>
                      </box>

                      <Show when={current().dependsOn.length > 0}>
                        <text fg={theme().text.muted} wrapMode="word">
                          {`Depends on: ${current().dependsOn.join(", ")}`}
                        </text>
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
          r refresh · ↑/↓ select · enter open session · esc back
        </text>
      </box>
    </box>
  )
}

export default Plugin.define({
  id: "opencode.workloop",
  setup(context) {
    const [previous, setPrevious] = createSignal({ ...context.ui.router.current() })
    context.ui.router.register({
      name: "workloop",
      render: () => <WorkloopPage context={context} onClose={() => context.ui.router.navigate(previous())} />,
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
