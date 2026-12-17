export const WORKLOOP_SESSION_SOURCE = "opencode.harness.workloop"

export interface ModelRefLike {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

export interface SessionModelCandidate {
  readonly model?: ModelRefLike
  readonly metadata?: Readonly<Record<string, unknown>>
}

/**
 * 可用模型的最小投影（来自宿主 ctx.model.list().data），用于判断“工作区已有 OpenCode Go 时，
 * 不应把 free 模型继承给无人值守 worker”。字段可选以兼容测试替身/旧宿主。
 */
export interface AvailableModelLike {
  readonly providerID: string
  readonly id: string
  readonly enabled?: boolean
  readonly status?: string
  readonly capabilities?: {
    readonly input?: ReadonlyArray<string>
    readonly output?: ReadonlyArray<string>
  }
  readonly variants?: ReadonlyArray<{ readonly id: string }>
}

export interface ResolveTaskModelOptions {
  readonly available?: ReadonlyArray<AvailableModelLike>
}

export function formatModelRef(model: ModelRefLike): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

/** opencode 提供的免费模型（例如 opencode/deepseek-v4.1-flash-free）；工作区启用 Go 时会被网关拒绝。 */
export function isOpenCodeFreeModel(model: ModelRefLike): boolean {
  return model.providerID === "opencode" && model.id.endsWith("-free")
}

function supportsText(model: AvailableModelLike): boolean {
  const input = model.capabilities?.input
  const output = model.capabilities?.output
  if (input === undefined || output === undefined) return true
  return input.some((item) => item.startsWith("text")) && output.some((item) => item.startsWith("text"))
}

function usable(model: AvailableModelLike): boolean {
  return model.enabled !== false && model.status !== "deprecated" && supportsText(model)
}

/**
 * 为 free 模型寻找同一工作区可用的 OpenCode Go 对应模型。
 *
 * 背景：Console 在“工作区已开通 OpenCode Go”时会用 `FreeLimitGoActiveError` 拒绝 free 模型请求。
 * 用户当前会话已切到 Go，但无人值守 worker/旧会话可能继承到历史的 free 模型，于是反复失败并提示
 * “Switch to an OpenCode Go model”。这里做确定性映射（去掉 `-free` 后在 opencode-go 中查找等价模型），
 * 不靠 Worker 自愈或用户手动反复切模型。边界：
 * - 只在 provider 为 `opencode` 且 id 以 `-free` 结尾时尝试，不影响其他 provider 的免费模型；
 * - 只有当对应 Go 模型 enabled 且非 deprecated 才升级；
 * - variant 仅在对应 Go 模型声明支持时保留，避免 ResolveRef 因 variant 不存在而失败。
 */
export function upgradeFreeModelForGo(
  model: ModelRefLike,
  available?: ReadonlyArray<AvailableModelLike>,
): string | undefined {
  if (!isOpenCodeFreeModel(model)) return undefined
  if (available === undefined || available.length === 0) return undefined
  const base = model.id.slice(0, -"-free".length)
  const match = available.find(
    (item) => item.providerID === "opencode-go" && item.id === base && usable(item),
  )
  if (!match) return undefined
  const variantSupported =
    model.variant !== undefined &&
    (match.variants === undefined ||
      match.variants.length === 0 ||
      match.variants.some((variant) => variant.id === model.variant))
  return formatModelRef({
    providerID: match.providerID,
    id: match.id,
    ...(variantSupported && model.variant !== undefined ? { variant: model.variant } : {}),
  })
}

function isGoProviderAvailable(available?: ReadonlyArray<AvailableModelLike>): boolean {
  return available?.some((item) => item.providerID === "opencode-go" && usable(item)) === true
}

function fallbackGoModel(available?: ReadonlyArray<AvailableModelLike>): string | undefined {
  if (available === undefined) return undefined
  const match = available.find((item) => item.providerID === "opencode-go" && usable(item))
  return match === undefined ? undefined : formatModelRef({ providerID: match.providerID, id: match.id })
}

/**
 * 在按时间倒序的会话列表里取最近一条非 workloop worker 会话的模型引用。
 *
 * 当传入 `available`（宿主可用模型）时增加“工作区有 Go 就不继承 free 模型”的防呆：
 * 1. 找最近一个非 free 模型会话；
 * 2. 若最近会话是 opencode free 模型且有 Go 等价模型，直接升级为 Go 等价模型；
 * 3. 若全部都是 free 且没有等价模型但 opencode-go 可用，则回退到第一个可用 Go 文本模型，
 *    避免 worker 每次都被 `FreeLimitGoActiveError` 拒绝。
 * 不传 `available` 时保持旧语义（兼容已有调用与测试）。
 */
export function pickRecentSessionModel(
  sessions: ReadonlyArray<SessionModelCandidate>,
  options: ResolveTaskModelOptions = {},
): string | undefined {
  const available = options.available
  let freeCandidate: ModelRefLike | undefined
  for (const session of sessions) {
    if (session.metadata?.source === WORKLOOP_SESSION_SOURCE) continue
    if (session.model === undefined) continue
    const model = session.model
    if (isOpenCodeFreeModel(model)) {
      const upgraded = upgradeFreeModelForGo(model, available)
      if (upgraded !== undefined) return upgraded
      freeCandidate ??= model
      if (options.available === undefined) return formatModelRef(model)
      continue
    }
    return formatModelRef(model)
  }
  if (freeCandidate !== undefined) {
    if (isGoProviderAvailable(available)) {
      const fallback = fallbackGoModel(available)
      if (fallback !== undefined) return fallback
    }
    return formatModelRef(freeCandidate)
  }
  return undefined
}

/**
 * 显式 task.model 永远优先；未指定时继承项目最近普通会话模型（并在可用模型信息下避开 free/Go 冲突）；
 * 都没有则返回 undefined 让宿主回退。
 */
export function resolveTaskModel(
  taskModel: string | undefined,
  sessions: ReadonlyArray<SessionModelCandidate>,
  options: ResolveTaskModelOptions = {},
): string | undefined {
  if (taskModel !== undefined && taskModel.trim() !== "") return taskModel.trim()
  return pickRecentSessionModel(sessions, options)
}
