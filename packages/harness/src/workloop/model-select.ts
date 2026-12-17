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

/** Pick the model of the newest non-workloop session in a newest-first page. */
export function pickRecentSessionModel(sessions: ReadonlyArray<SessionModelCandidate>): string | undefined {
  for (const session of sessions) {
    if (session.metadata?.source === WORKLOOP_SESSION_SOURCE) continue
    if (session.model !== undefined) return formatModelRef(session.model)
  }
  return undefined
}

/** Explicit task model always wins; otherwise inherit from the project's most recent session. */
export function resolveTaskModel(
  taskModel: string | undefined,
  sessions: ReadonlyArray<SessionModelCandidate>,
): string | undefined {
  if (taskModel !== undefined && taskModel.trim() !== "") return taskModel
  return pickRecentSessionModel(sessions)
}
