import { readHarnessAgents, type HarnessAgent } from "./registry.js"

export type ReviewRole = HarnessAgent

export interface ReviewAssignment {
  readonly role: string
  readonly name: string
  readonly description?: string
  readonly mode: ReviewRole["mode"]
  readonly scope: ReviewRole["scope"]
  readonly path: string
  readonly system: string
  readonly prompt: string
}

export interface SplitReviewTaskInput {
  readonly roles: readonly ReviewRole[]
  readonly task: string
  readonly focus?: string
  readonly context?: string
  readonly selected?: readonly string[]
}

export interface ReviewMessagePart {
  readonly type: string
  readonly text?: string
}

export interface ReviewMessageLike {
  readonly type: string
  readonly content?: ReadonlyArray<ReviewMessagePart>
}

/**
 * Reviewer roles from global `~/.ai/agents`、官方项目记忆 harness/agents 和只读 legacy `.ai/agents`，
 * 官方项目 overlay 覆盖 legacy 与 global；未传 `dataDirectory` 时保持旧两层行为供兼容调用。
 */
export function readReviewRoles(
  globalHome: string,
  projectDirectory: string,
  dataDirectory?: string,
): ReviewRole[] {
  return readHarnessAgents(globalHome, projectDirectory, dataDirectory)
}

function selectRoles(roles: readonly ReviewRole[], selected: readonly string[] | undefined): ReviewRole[] {
  if (selected === undefined || selected.length === 0) {
    if (roles.length === 0) throw new Error("no review roles found in ~/.ai/agents or project harness/agents")
    return [...roles]
  }
  const byId = new Map(roles.map((role) => [role.id, role] as const))
  const out: ReviewRole[] = []
  const seen = new Set<string>()
  for (const id of selected) {
    if (seen.has(id)) continue
    seen.add(id)
    const role = byId.get(id)
    if (!role) throw new Error(`unknown review role: ${id}`)
    out.push(role)
  }
  return out
}

function buildPrompt(role: ReviewRole, input: Pick<SplitReviewTaskInput, "task" | "focus" | "context">): string {
  const sections = [
    `你是评审角色「${role.name}」(${role.id})，角色定义来自 ${role.scope} 层：${role.path}`,
    "请严格按该角色职责独立完成本轮评审；未明确要求时不要修改任何文件。",
    "",
    "## 评审任务",
    input.task.trim(),
  ]
  if (input.focus?.trim()) sections.push("", "## 重点关注", input.focus.trim())
  if (input.context?.trim()) sections.push("", "## 补充上下文", input.context.trim())
  sections.push(
    "",
    "## 输出要求",
    "- 按严重度编号列出发现；每条包含位置（文件:行号或文档章节）、问题、全局影响、建议修法。",
    "- 有判据的发现附可复验命令或证据；没有发现时明确写「无发现」。",
    "- 不得报告已修复的问题，不得虚构问题凑数。",
  )
  return sections.join("\n")
}

/** Split one review task into one role-specific assignment per selected (or all) reviewer role. */
export function splitReviewTask(input: SplitReviewTaskInput): ReviewAssignment[] {
  const task = input.task.trim()
  if (!task) throw new Error("review task must not be empty")
  const roles = selectRoles(input.roles, input.selected)
  return roles.map((role) => ({
    role: role.id,
    name: role.name,
    ...(role.description === undefined ? {} : { description: role.description }),
    mode: role.mode,
    scope: role.scope,
    path: role.path,
    system: role.system,
    prompt: buildPrompt(role, { task, ...(input.focus === undefined ? {} : { focus: input.focus }), ...(input.context === undefined ? {} : { context: input.context }) }),
  }))
}

/** Extract the last non-empty assistant text conclusion from a session transcript. */
export function collectRoleConclusion(messages: readonly ReviewMessageLike[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.type !== "assistant" || !Array.isArray(message.content)) continue
    const text = message.content
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("\n")
      .trim()
    if (text) return text
  }
  return undefined
}
