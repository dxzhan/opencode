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

export function formatModelRef(model: ModelRefLike): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

/** 在按时间倒序的会话列表里取最近一条非 workloop worker 会话的模型引用。 */
export function pickRecentSessionModel(sessions: ReadonlyArray<SessionModelCandidate>): string | undefined {
  for (const session of sessions) {
    if (session.metadata?.source === WORKLOOP_SESSION_SOURCE) continue
    if (session.model !== undefined) return formatModelRef(session.model)
  }
  return undefined
}

/** 显式 task.model 永远优先；未指定时继承项目最近普通会话模型；都没有则返回 undefined 让宿主回退。 */
export function resolveTaskModel(
  taskModel: string | undefined,
  sessions: ReadonlyArray<SessionModelCandidate>,
): string | undefined {
  if (taskModel !== undefined && taskModel.trim() !== "") return taskModel
  return pickRecentSessionModel(sessions)
}
