/**
 * workloop worker 会话的机械 guardrails（护栏）。
 *
 * 审计要点（给读代码的大模型/人类审计者）：
 * - 职责：在工具真正执行前（`execute.before`）对运行中的 workloop worker 会话做代码级限制，
 *   防止模型忽略任务 brief 后自批审批或篡改门禁/锚点配置。
 * - 为什么不能只靠 prompt：任务 brief 里的“遵守 human_stop / 不要改 pipeline.toml”只是提示，
 *   模型可能无视；本文件把两类高风险动作变成确定性拒绝，属于最高纪律“能力固化优先于模型自律”。
 * - 边界：这里只覆盖审批自批与受保护配置篡改；代码改动范围、human_stop 的 contract/money/compliance
 *   语义仍要由审批 hook、pipeline 证据与评审流程补充，不能把本文件当作完整沙箱。
 * - 坑点：只按 basename 匹配受保护配置文件名，若未来出现其他同名合法业务文件需要收窄到绝对路径；
 *   子会话（worker spawn 的子 agent）目前不在 task.sessionID 精确匹配内，属于已知待完善点。
 * - 待完善点：接入任务级 allowed_paths / human_stop 结构化校验后，可把 guard 扩展为完整范围门禁。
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

/** 可能修改文件的工具名集合；read/search 类工具不在此集合，避免误伤只读审计。 */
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

/** 不允许 worker 自行改写的门禁/自主锚点配置文件（只按文件名识别，见顶部坑点说明）。 */
const PROTECTED_CONFIG_FILES = new Set(["loop-project.toml", "pipeline.toml"])

const basename = (value: string): string => {
  const normalized = value.replace(/\\/g, "/")
  const parts = normalized.split("/")
  return parts.at(-1) ?? normalized
}

/** 从不同文件工具的入参形状中提取路径字段，兼容 path/file/filePath/target/paths/edits 等常见形态。 */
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
  // 只约束 running 任务所属 worker；已结束任务或普通用户会话不做额外阻断。
  if (input.task.status !== "running") return ALLOWED
  const payload = input.input !== null && typeof input.input === "object" ? (input.input as Record<string, unknown>) : {}

  // 规则 0：~/.ai 同步控制面只允许 worker 只读 status/doctor；sync/resolve/restore 属人类/主会话权限，
  // 防止 worker 改写全局规则/技能或替用户处理冲突。
  if (input.tool === "harness") {
    const action = typeof payload.action === "string" ? payload.action : ""
    if (action !== "status" && action !== "doctor") {
      return {
        allowed: false,
        code: "E_WORKER_PERMISSION",
        reason: `workloop worker ${input.task.code} may only read harness status/doctor; ${action || "unknown"} is a human-session action`,
      }
    }
  }

  // 规则 1：worker 不得调用 approval decide 自批自己触发的闸门；审批必须由非 worker 会话/用户完成。
  if (input.tool === "approval" && payload.action === "decide") {
    return {
      allowed: false,
      code: "E_WORKER_SELF_APPROVAL",
      reason: `workloop worker ${input.task.code} cannot decide approvals; a non-worker session must approve or deny`,
    }
  }

  // 规则 2：worker 不得通过 memory 工具改写自主锚点或流水线配置（否则可把自己变成“永远通过”）。
  if (input.tool === "memory" && (payload.action === "write" || payload.action === "delete")) {
    if (typeof payload.path === "string" && isProtectedConfigPath(payload.path)) {
      return {
        allowed: false,
        code: "E_WORKER_CONFIG_TAMPER",
        reason: `workloop worker ${input.task.code} cannot modify protected harness config ${payload.path}`,
      }
    }
  }

  // 规则 3：文件编辑类工具直接指向受保护配置文件时同样拒绝（覆盖全局记忆目录外的写路径）。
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
