/**
 * Mechanical guardrails for workloop worker sessions.
 *
 * The workloop brief is an instruction to a model, not a security boundary.
 * Anything that must hold even when a model ignores its brief is enforced here
 * (and in the pipeline evidence gate / approval tool hook) instead of relying
 * on prompt discipline.
 */
export interface WorkerGuardTask {
  readonly code: string
  readonly status: string
  readonly sessionID?: string
}

export type WorkerGuardDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: string; readonly reason: string }

const ALLOWED: WorkerGuardDecision = { allowed: true }

const WRITE_TOOLS = new Set([
  "write",
  "edit",
  "patch",
  "apply_patch",
  "multiedit",
  "create_file",
  "delete_file",
  "move_file",
])

const PROTECTED_CONFIG_FILES = new Set(["loop-project.toml", "pipeline.toml"])

const basename = (value: string): string => {
  const normalized = value.replace(/\\/g, "/")
  const parts = normalized.split("/")
  return parts.at(-1) ?? normalized
}

function pathsFromInput(input: unknown): string[] {
  if (input === null || typeof input !== "object") return []
  const obj = input as Record<string, unknown>
  const out: string[] = []
  for (const key of ["path", "file", "filePath", "file_path", "target", "destination"]) {
    const value = obj[key]
    if (typeof value === "string") out.push(value)
  }
  if (Array.isArray(obj.paths)) {
    for (const item of obj.paths) if (typeof item === "string") out.push(item)
  }
  if (Array.isArray(obj.edits)) {
    for (const item of obj.edits) {
      if (item !== null && typeof item === "object") {
        const path = (item as Record<string, unknown>).path ?? (item as Record<string, unknown>).filePath
        if (typeof path === "string") out.push(path)
      }
    }
  }
  return out
}

function isProtectedConfigPath(value: string): boolean {
  return PROTECTED_CONFIG_FILES.has(basename(value))
}

export function guardWorkloopToolCall(input: {
  readonly tool: string
  readonly input: unknown
  readonly task: WorkerGuardTask
}): WorkerGuardDecision {
  if (input.task.status !== "running") return ALLOWED
  const payload = input.input !== null && typeof input.input === "object" ? (input.input as Record<string, unknown>) : {}

  if (input.tool === "approval" && payload.action === "decide") {
    return {
      allowed: false,
      code: "E_WORKER_SELF_APPROVAL",
      reason: `workloop worker ${input.task.code} cannot decide approvals; a non-worker session must approve or deny`,
    }
  }

  if (input.tool === "memory" && (payload.action === "write" || payload.action === "delete")) {
    if (typeof payload.path === "string" && isProtectedConfigPath(payload.path)) {
      return {
        allowed: false,
        code: "E_WORKER_CONFIG_TAMPER",
        reason: `workloop worker ${input.task.code} cannot modify protected harness config ${payload.path}`,
      }
    }
  }

  if (WRITE_TOOLS.has(input.tool)) {
    const hit = pathsFromInput(input.input).find(isProtectedConfigPath)
    if (hit !== undefined) {
      return {
        allowed: false,
        code: "E_WORKER_CONFIG_TAMPER",
        reason: `workloop worker ${input.task.code} cannot modify protected harness config ${hit}`,
      }
    }
  }

  return ALLOWED
}
