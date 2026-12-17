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
 * - 防绕过：受保护配置匹配做大小写/反斜杠/点段归一化；覆盖 memory/文件写入/补丁文本/移动源与目标；
 *   shell/execute 类工具只要命令文本提及受保护配置名即拒绝（无法可靠静态解析任意脚本，取 fail-closed）。
 * - 子会话：`execute.before` 通过父会话链把 worker 派生出的子 agent 也映射回 worker 任务（见 workerTaskForSession），
 *   避免子会话绕过自批审批与配置保护。
 * - 控制面：worker 只被允许 `workloop add` 追加后续任务与只读查询；`retry`/`cancel` 与
 *   `autonomy reset` 属人类/主会话控制动作，避免 worker 解除 SAFE/暂停或绕过人工重排。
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
  "write_file",
  "edit",
  "edit_file",
  "patch",
  "apply_patch",
  "multiedit",
  "str_replace_editor",
  "create_file",
  "delete_file",
  "remove_file",
  "move_file",
  "rename_file",
  "copy_file",
])

const PATCH_TOOLS = new Set(["patch", "apply_patch", "multiedit"])
const SHELL_TOOLS = new Set(["bash", "shell", "execute", "terminal", "run_command"])

/** 不允许 worker 自行改写的门禁/自主锚点配置文件（归一化后小写匹配）。 */
const PROTECTED_CONFIG_FILES = new Set(["loop-project.toml", "pipeline.toml"])

const PATH_KEYS = [
  "path",
  "file",
  "filePath",
  "file_path",
  "target",
  "destination",
  "source",
  "src",
  "from",
  "to",
  "oldPath",
  "newPath",
  "old_path",
  "new_path",
  "movePath",
] as const

/** 归一化路径：统一斜杠、去掉空白/点段，避免 `./`、`..`、反斜杠等绕过 basename 检查。 */
function normalizePath(value: string): string {
  const normalized = value.trim().replace(/\\/g, "/")
  const parts: string[] = []
  for (const part of normalized.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/")
}

function isProtectedConfigPath(value: string): boolean {
  const parts = normalizePath(value).split("/")
  const base = (parts.at(-1) ?? "").toLowerCase()
  return PROTECTED_CONFIG_FILES.has(base)
}

function collectPathValues(input: unknown, out: string[], depth = 0): void {
  if (depth > 6 || out.length >= 500) return
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") out.push(item)
      else collectPathValues(item, out, depth + 1)
      if (out.length >= 500) return
    }
    return
  }
  if (input === null || typeof input !== "object") return
  const obj = input as Record<string, unknown>
  for (const key of PATH_KEYS) {
    const value = obj[key]
    if (typeof value === "string") out.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string") out.push(item)
    }
  }
  for (const key of ["paths", "files", "edits", "changes"]) {
    const value = obj[key]
    if (Array.isArray(value) || (value !== null && typeof value === "object")) collectPathValues(value, out, depth + 1)
  }
}

function pathsFromPatchText(text: string): string[] {
  const out: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    for (const prefix of ["*** Update File:", "*** Add File:", "*** Delete File:", "*** Move to:"]) {
      if (trimmed.startsWith(prefix)) out.push(trimmed.slice(prefix.length).trim())
    }
    if (trimmed.startsWith("+++ ") || trimmed.startsWith("--- ")) {
      let target = trimmed.slice(4).split("\t")[0]?.trim() ?? ""
      if (target.startsWith('"') && target.endsWith('"')) target = target.slice(1, -1)
      if (target === "/dev/null") continue
      if (target.startsWith("a/") || target.startsWith("b/")) target = target.slice(2)
      if (target) out.push(target)
    }
  }
  return out
}

/** 从不同文件工具的入参形状中提取路径字段，兼容 path/file/filePath/target/paths/edits/patch 等常见形态。 */
function pathsFromInput(input: unknown, tool: string): string[] {
  if (typeof input === "string") return PATCH_TOOLS.has(tool) ? pathsFromPatchText(input) : []
  const out: string[] = []
  collectPathValues(input, out)
  if (input !== null && typeof input === "object") {
    const obj = input as Record<string, unknown>
    const patchKeys = PATCH_TOOLS.has(tool)
      ? ["patch", "patchText", "diff", "text", "content"]
      : ["patch", "patchText", "diff"]
    for (const key of patchKeys) {
      const value = obj[key]
      if (typeof value === "string") out.push(...pathsFromPatchText(value))
    }
  }
  return out
}

function shellText(input: unknown): string {
  if (typeof input === "string") return input
  if (input === null || typeof input !== "object") return ""
  const obj = input as Record<string, unknown>
  const parts: string[] = []
  for (const key of ["command", "cmd", "script"]) {
    const value = obj[key]
    if (typeof value === "string") parts.push(value)
    else if (Array.isArray(value)) {
      parts.push(value.filter((item): item is string => typeof item === "string").join(" "))
    }
  }
  for (const key of ["args", "argv"]) {
    const value = obj[key]
    if (Array.isArray(value)) {
      parts.push(value.filter((item): item is string => typeof item === "string").join(" "))
    }
  }
  return parts.join("\n")
}

function protectedConfigMentionedInShell(text: string): string | undefined {
  if (text === "") return undefined
  const normalized = text.toLowerCase().replace(/["'`\\]/g, "")
  for (const file of PROTECTED_CONFIG_FILES) {
    if (normalized.includes(file)) return file
  }
  return undefined
}

/** 把当前会话（含 worker 派生的子会话祖先链）映射回运行中的 worker 任务。 */
export function workerTaskForSession<T extends WorkerGuardTask>(
  tasks: readonly T[],
  sessionID: string | undefined,
  ancestors: readonly string[] = [],
): T | undefined {
  if (sessionID === undefined) return undefined
  const lineage = new Set<string>([sessionID, ...ancestors])
  return tasks.find(
    (task) => task.status === "running" && task.sessionID !== undefined && lineage.has(task.sessionID),
  )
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

  // 规则 1b：workloop 控制面动作只允许人类/主会话；worker 可 add 后续任务（任务合同明确允许），
  // 但不得 retry/cancel 他人任务或 reset 自主状态（否则可绕过 SAFE/suspended/人工重排闸门）。
  if (input.tool === "workloop") {
    const action = typeof payload.action === "string" ? payload.action.trim() : ""
    const resetRequested = payload.reset !== undefined && payload.reset !== false
    if (action === "cancel" || action === "retry" || (action === "autonomy" && resetRequested)) {
      return {
        allowed: false,
        code: "E_WORKER_PERMISSION",
        reason: `workloop worker ${input.task.code} cannot ${action === "autonomy" ? "reset autonomy state" : `${action} tasks`}; ask the human/main session instead`,
      }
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

  // 规则 3：shell/execute 命令文本提及受保护配置即拒绝；静态解析任意脚本不可靠，取 fail-closed。
  if (SHELL_TOOLS.has(input.tool)) {
    const hit = protectedConfigMentionedInShell(shellText(input.input))
    if (hit !== undefined) {
      return {
        allowed: false,
        code: "E_WORKER_CONFIG_TAMPER",
        reason: `workloop worker ${input.task.code} cannot modify protected harness config ${hit} via shell tool`,
      }
    }
  }

  // 规则 4：文件编辑/补丁/移动工具直接指向受保护配置文件时同样拒绝（覆盖全局记忆目录外的写路径）。
  if (WRITE_TOOLS.has(input.tool)) {
    const hit = pathsFromInput(input.input, input.tool).find(isProtectedConfigPath)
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
