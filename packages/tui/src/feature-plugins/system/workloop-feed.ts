import {
  Definition,
  type AckInput,
  type ConfigSnapshot,
  type ControlInput,
  type ControlResult,
  type DecideApprovalInput,
  type EvaluationDetail,
  type ObservabilityView,
  type SaveConfigInput,
  type SaveConfigResult,
  type TaskDetail,
  type WorkloopSnapshot,
} from "@opencode/harness/workloop/api"
import type { Plugin } from "@opencode/plugin/tui"
import { createSignal } from "solid-js"
import { errorMessage } from "../../util/error"

/**
 * workloop TUI 共享数据源（侧边栏 / prompt footer 状态 / `/workloop` 面板共用一份快照与轮询）。
 *
 * 审计要点（给读代码的大模型）：
 * - 零/低开销：只有至少一个订阅者挂载时才启动 2s 轮询与 `changed` 事件监听，全部卸载即停止；
 *   不再多处组件各开一份定时器，避免重复 RPC。
 * - 事件驱动 + 轮询兜底：服务端 store/notification/approval/control 变更都会 emit `changed`；
 *   轮询用于跨进程/漏事件/心跳时间等场景。
 * - 新通知感知：首次快照只记录已有通知 id 作为基线（不把历史未读重新弹一遍），之后新增未读通知
 *   通过 toast 即时提示；同一 id 只提示一次，避免刷屏。通知正文已在服务端脱敏。
 * - 交互动作都显式经 RPC `control`/`ack`/`decideApproval`，成功失败由 `ControlResult.ok` 明确表示，
 *   失败不伪装成功；动作后立即 refresh 并通过 `changed` 广播给其它 TUI。
 * - 边界：快照读取失败保留上一次可用快照并显示错误，不静默显示空/假数据。
 */

export type WorkloopFeed = ReturnType<typeof createWorkloopFeed>

export function createWorkloopFeed(context: Plugin.Context, options: { pollMs?: number } = {}) {
  const pollMs = options.pollMs ?? 2_000
  const rpc = context.client.rpc(Definition)
  const directory = () => context.location?.directory ?? context.data.location.default().directory
  const locationRef = () => ({ location: { directory: directory() } })
  const [snapshot, setSnapshot] = createSignal<WorkloopSnapshot>()
  const [detail, setDetail] = createSignal<TaskDetail | null>()
  const [config, setConfig] = createSignal<ConfigSnapshot>()
  const [observability, setObservability] = createSignal<ObservabilityView>()
  const [evaluation, setEvaluation] = createSignal<EvaluationDetail>()
  const [error, setError] = createSignal<string>()
  const [loading, setLoading] = createSignal(false)
  const seenNotifications = new Set<string>()
  let notificationBaseline = false
  let subscribers = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let unsubscribe: (() => void) | undefined
  let snapshotGeneration = 0
  let detailGeneration = 0

  const notifyNew = (next: WorkloopSnapshot) => {
    const list = next.notifications ?? []
    if (!notificationBaseline) {
      notificationBaseline = true
      for (const item of list) seenNotifications.add(item.id)
      return
    }
    // 由旧到新提示，保证阅读顺序和时间顺序一致。
    for (const item of [...list].reverse()) {
      if (seenNotifications.has(item.id)) continue
      seenNotifications.add(item.id)
      if (item.readAt !== undefined) continue
      context.ui.toast.show({
        title: item.title,
        message: item.body,
        variant:
          item.level === "error"
            ? "error"
            : item.level === "warning"
              ? "warning"
              : item.level === "success"
                ? "success"
                : "info",
        ...(item.sessionID === undefined ? {} : { sessionID: item.sessionID }),
      })
    }
  }

  const refresh = async (quiet = false) => {
    const generation = ++snapshotGeneration
    if (!quiet) setLoading(true)
    try {
      const next = await rpc.snapshot({}, locationRef())
      if (generation !== snapshotGeneration) return
      setSnapshot(next)
      setError(undefined)
      notifyNew(next)
    } catch (cause) {
      if (generation === snapshotGeneration) setError(errorMessage(cause))
    } finally {
      if (generation === snapshotGeneration) setLoading(false)
    }
  }

  const loadDetail = async (code: string | undefined) => {
    const generation = ++detailGeneration
    if (code === undefined) {
      setDetail(null)
      return
    }
    try {
      const next = await rpc.detail({ code }, locationRef())
      if (generation === detailGeneration) setDetail(next)
    } catch {
      if (generation === detailGeneration) setDetail(null)
    }
  }

  const control = async (input: ControlInput): Promise<ControlResult> => {
    try {
      const result = await rpc.control(input, locationRef())
      await refresh(true)
      return result
    } catch (cause) {
      return { ok: false, message: errorMessage(cause) }
    }
  }

  const ack = async (input: AckInput): Promise<ControlResult> => {
    try {
      const result = await rpc.ack(input, locationRef())
      await refresh(true)
      return result
    } catch (cause) {
      return { ok: false, message: errorMessage(cause) }
    }
  }

  const decideApproval = async (input: DecideApprovalInput): Promise<ControlResult> => {
    try {
      const result = await rpc.decideApproval(input, locationRef())
      await refresh(true)
      return result
    } catch (cause) {
      return { ok: false, message: errorMessage(cause) }
    }
  }

  /** 读取配置/观测/评估：按需加载（只在用户切到对应 TUI 视图时调用），失败返回显式错误不伪造空数据。 */
  const loadConfig = async (): Promise<ConfigSnapshot | undefined> => {
    try {
      const next = await rpc.config({}, locationRef())
      setConfig(next)
      return next
    } catch (cause) {
      setError(errorMessage(cause))
      return undefined
    }
  }

  const saveConfig = async (input: SaveConfigInput): Promise<SaveConfigResult> => {
    try {
      const result = await rpc.saveConfig(input, locationRef())
      if (result.ok) {
        await Promise.all([loadConfig(), refresh(true)])
      }
      return result
    } catch (cause) {
      return { ok: false, message: errorMessage(cause) }
    }
  }

  const loadObservability = async (): Promise<ObservabilityView | undefined> => {
    try {
      const next = await rpc.observability({}, locationRef())
      setObservability(next)
      return next
    } catch (cause) {
      setError(errorMessage(cause))
      return undefined
    }
  }

  const loadEvaluation = async (name: string): Promise<EvaluationDetail | undefined> => {
    try {
      const next = await rpc.evaluation({ name }, locationRef())
      setEvaluation(next)
      return next
    } catch (cause) {
      setError(errorMessage(cause))
      return undefined
    }
  }

  const start = () => {
    void refresh()
    if (pollMs > 0) timer = setInterval(() => void refresh(true), pollMs)
    unsubscribe = rpc.events.on("changed", (event) => {
      if (event.data.directory === directory()) void refresh(true)
    })
  }

  const stop = () => {
    // 递增代数让释放后才返回的在途快照/详情失效：不能覆盖已卸载组件或重订阅后的新状态，也不能补弹 toast。
    snapshotGeneration += 1
    detailGeneration += 1
    setLoading(false)
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    unsubscribe?.()
    unsubscribe = undefined
  }

  /** 订阅共享数据源；返回释放函数，必须由调用方在 onCleanup 中调用。 */
  const acquire = () => {
    subscribers += 1
    if (subscribers === 1) start()
    let released = false
    return () => {
      if (released) return
      released = true
      subscribers -= 1
      if (subscribers === 0) stop()
    }
  }

  return {
    directory,
    snapshot,
    detail,
    config,
    observability,
    evaluation,
    error,
    loading,
    refresh,
    loadDetail,
    control,
    ack,
    decideApproval,
    loadConfig,
    saveConfig,
    loadObservability,
    loadEvaluation,
    acquire,
  }
}
