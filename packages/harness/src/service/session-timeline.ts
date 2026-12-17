import { redactSecrets, redactUnknown } from "../redact.js"

/**
 * Workloop 管理台实时会话时间线的纯归一化层（Web/TUI 共用同一投影口径）。
 *
 * 审计要点（给读代码的大模型）：
 * - 数据源只读主 opencode server 的 `/api/session/:id/message` 与 `/api/event`，绝不复制写入
 *   harness.db；这里只做内存中的脱敏、截断与结构投影。
 * - 默认永远先脱敏再截断：`redactSecrets`/`redactUnknown` 覆盖 Bearer/token/私钥/复合键名；
 *   工具 input 走 `redactUnknown` 后 JSON 序列化，避免 `api_key` 之类字段漏出。
 * - 截断是展示优化，不伪装完整：返回 `truncated: true` 并保留原长度，客户端可提示并调用
 *   `/api/session/raw`（本机二次确认）查看原文；不在此层改写原文。
 * - 未识别的消息/事件类型不丢弃：降级成紧凑摘要，避免升级后管理台静默空白。
 * - 实时增量事件只投影必要字段（delta/text/summary 等），不转发 provider 原始凭证或 native 载荷。
 */

export const TIMELINE_LIMITS = {
  text: 6_000,
  reasoning: 3_000,
  toolSummary: 220,
  toolInput: 4_000,
  toolOutput: 6_000,
  delta: 2_000,
  eventText: 4_000,
} as const

export interface TimelineText {
  readonly text: string
  readonly truncated: boolean
  readonly originalLength: number
}

export interface TimelineToolCall {
  readonly id: string
  readonly name: string
  readonly status: "streaming" | "running" | "completed" | "error" | "unknown"
  readonly summary: string
  readonly input?: string
  readonly output?: string
  readonly error?: string
  readonly truncated: boolean
}

export interface TimelineMessage {
  readonly id: string
  readonly type: "user" | "assistant" | "shell" | "system" | "synthetic" | "skill" | "compaction" | "idle" | "event"
  readonly rawType: string
  readonly at?: number
  readonly role: "user" | "assistant" | "system" | "tool"
  readonly agent?: string
  readonly model?: string
  readonly text?: string
  readonly reasoning?: string
  readonly tools?: readonly TimelineToolCall[]
  readonly status?: string
  readonly truncated: boolean
  /** 原始消息状态：有 error/retry 等需要提示时保留紧凑摘要。 */
  readonly error?: string
}

export interface TimelineLiveEvent {
  readonly type: string
  readonly sessionID: string
  readonly created?: number
  readonly assistantMessageID?: string
  readonly messageID?: string
  readonly toolID?: string
  readonly name?: string
  readonly ordinal?: number
  readonly delta?: string
  readonly text?: string
  readonly status?: string
  readonly summary?: string
  readonly truncated?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function clip(value: string, max: number): TimelineText {
  const redacted = redactSecrets(value)
  if (redacted.length <= max) return { text: redacted, truncated: false, originalLength: redacted.length }
  return {
    text: `${redacted.slice(0, max)}\n…[truncated ${redacted.length - max} chars]`,
    truncated: true,
    originalLength: redacted.length,
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(redactUnknown(value), null, 2) ?? ""
  } catch {
    return String(value)
  }
}

function stringifyInput(input: unknown): string {
  if (typeof input === "string") return input
  if (input === undefined) return ""
  return safeJson(input)
}

function toolContentLines(content: unknown): string {
  if (!Array.isArray(content)) return ""
  const lines: string[] = []
  for (const item of content) {
    if (typeof item === "string") {
      lines.push(item)
      continue
    }
    if (!isRecord(item)) {
      lines.push(safeJson(item))
      continue
    }
    if (item.type === "text" && typeof item.text === "string") {
      lines.push(item.text)
      continue
    }
    if (item.type === "image") lines.push("[image]")
    else if (item.type === "file" && typeof item.name === "string") lines.push(`[file ${item.name}]`)
    else lines.push(safeJson(item))
  }
  return lines.join("\n")
}

function errorText(error: unknown): string | undefined {
  if (typeof error === "string") return error
  if (!isRecord(error)) return undefined
  const message =
    typeof error.message === "string"
      ? error.message
      : typeof error.error === "string"
        ? error.error
        : typeof error.type === "string"
          ? error.type
          : undefined
  return message ?? safeJson(error)
}

function bestSummaryInput(input: Record<string, unknown>): string {
  for (const key of ["command", "cmd", "path", "filePath", "file_path", "query", "pattern", "url", "description", "title"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim() !== "") return value
  }
  const entries = Object.entries(input).slice(0, 3)
  return entries.map(([key, value]) => `${key}=${typeof value === "string" ? value : safeJson(value)}`).join(" ")
}

function summarizeTool(name: string, input: unknown, status: string): string {
  const raw =
    typeof input === "string"
      ? input
      : isRecord(input)
        ? bestSummaryInput(input)
        : input === undefined
          ? ""
          : safeJson(input)
  const compact = raw.replace(/\s+/g, " ").trim()
  const body = clip(compact, TIMELINE_LIMITS.toolSummary)
  return `${name}${body.text === "" ? "" : ` · ${body.text}`}${body.truncated ? "…" : ""} [${status}]`
}

function normalizeToolState(state: unknown): {
  status: TimelineToolCall["status"]
  input?: unknown
  content?: unknown
  error?: unknown
  metadata?: unknown
} {
  if (!isRecord(state)) return { status: "unknown" }
  const status =
    state.status === "streaming" ||
    state.status === "running" ||
    state.status === "completed" ||
    state.status === "error"
      ? state.status
      : "unknown"
  return {
    status,
    ...(state.input === undefined ? {} : { input: state.input }),
    ...(state.content === undefined ? {} : { content: state.content }),
    ...(state.error === undefined ? {} : { error: state.error }),
    ...(state.metadata === undefined ? {} : { metadata: state.metadata }),
  }
}

function normalizeAssistantPart(part: unknown): {
  text?: string
  reasoning?: string
  tool?: TimelineToolCall
  truncated: boolean
} {
  if (!isRecord(part)) return { truncated: false }
  if (part.type === "text" && typeof part.text === "string") {
    const clipped = clip(part.text, TIMELINE_LIMITS.text)
    return { text: clipped.text, truncated: clipped.truncated }
  }
  if (part.type === "reasoning" && typeof part.text === "string") {
    const clipped = clip(part.text, TIMELINE_LIMITS.reasoning)
    return { reasoning: clipped.text, truncated: clipped.truncated }
  }
  if (part.type === "tool") {
    const id = typeof part.id === "string" ? part.id : ""
    const name = typeof part.name === "string" ? part.name : "tool"
    const parsed = normalizeToolState(part.state)
    const inputText =
      parsed.input === undefined
        ? undefined
        : clip(
            typeof parsed.input === "string" ? parsed.input : stringifyInput(parsed.input),
            TIMELINE_LIMITS.toolInput,
          )
    const outputRaw = parsed.content === undefined ? "" : toolContentLines(parsed.content)
    const output = outputRaw === "" ? undefined : clip(outputRaw, TIMELINE_LIMITS.toolOutput)
    const err = parsed.error === undefined ? undefined : clip(errorText(parsed.error) ?? "", TIMELINE_LIMITS.toolOutput)
    const meta = parsed.metadata === undefined ? undefined : clip(safeJson(parsed.metadata), TIMELINE_LIMITS.toolInput)
    const truncated = Boolean(inputText?.truncated || output?.truncated || err?.truncated || meta?.truncated)
    const tool: TimelineToolCall = {
      id,
      name,
      status: parsed.status,
      summary: summarizeTool(name, parsed.input, parsed.status),
      ...(inputText === undefined ? {} : { input: inputText.text }),
      ...(output === undefined && meta === undefined
        ? {}
        : { output: [output?.text, meta?.text === undefined ? undefined : `metadata:\n${meta.text}`].filter(Boolean).join("\n") }),
      ...(err === undefined ? {} : { error: err.text }),
      truncated,
    }
    return { tool, truncated }
  }
  if (typeof part.type === "string") {
    const clipped = clip(safeJson(part), TIMELINE_LIMITS.toolInput)
    return { text: `[${part.type}] ${clipped.text}`, truncated: clipped.truncated }
  }
  return { truncated: false }
}

function modelLabel(model: unknown): string | undefined {
  if (!isRecord(model)) return undefined
  const providerID = typeof model.providerID === "string" ? model.providerID : undefined
  const id = typeof model.id === "string" ? model.id : undefined
  if (providerID === undefined || id === undefined) return undefined
  const variant = typeof model.variant === "string" ? model.variant : undefined
  return `${providerID}/${id}${variant === undefined ? "" : `#${variant}`}`
}

/** 把主 server 的 PublicSessionMessage 归一化成脱敏、可截断的时间线消息。 */
export function normalizeTimelineMessage(raw: unknown): TimelineMessage | undefined {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.type !== "string") return undefined
  const rawType = raw.type
  const at = isRecord(raw.time) && typeof raw.time.created === "number" ? raw.time.created : undefined
  const base = {
    id: raw.id,
    rawType,
    ...(at === undefined ? {} : { at }),
  }

  if (rawType === "user") {
    const text = typeof raw.text === "string" ? clip(raw.text, TIMELINE_LIMITS.text) : undefined
    const files = Array.isArray(raw.files) ? raw.files.length : 0
    return {
      ...base,
      type: "user",
      role: "user",
      ...(text === undefined ? {} : { text: text.text }),
      truncated: Boolean(text?.truncated),
      ...(files > 0 ? { status: `${files} file(s)` } : {}),
    }
  }

  if (rawType === "assistant") {
    const texts: string[] = []
    const reasonings: string[] = []
    const tools: TimelineToolCall[] = []
    let truncated = false
    if (Array.isArray(raw.content)) {
      for (const part of raw.content) {
        const normalized = normalizeAssistantPart(part)
        if (normalized.text !== undefined) texts.push(normalized.text)
        if (normalized.reasoning !== undefined) reasonings.push(normalized.reasoning)
        if (normalized.tool !== undefined) tools.push(normalized.tool)
        if (normalized.truncated) truncated = true
      }
    }
    const model = modelLabel(raw.model)
    const agent = typeof raw.agent === "string" ? raw.agent : undefined
    const finish = typeof raw.finish === "string" ? raw.finish : undefined
    const error = raw.error === undefined ? undefined : clip(errorText(raw.error) ?? "error", TIMELINE_LIMITS.toolInput)
    if (error?.truncated) truncated = true
    return {
      ...base,
      type: "assistant",
      role: "assistant",
      ...(agent === undefined ? {} : { agent }),
      ...(model === undefined ? {} : { model }),
      ...(texts.length === 0 ? {} : { text: texts.join("\n\n") }),
      ...(reasonings.length === 0 ? {} : { reasoning: reasonings.join("\n\n") }),
      ...(tools.length === 0 ? {} : { tools }),
      ...(finish === undefined ? {} : { status: finish }),
      ...(error === undefined ? {} : { error: error.text }),
      truncated,
    }
  }

  if (rawType === "shell") {
    const command = typeof raw.command === "string" ? clip(raw.command, TIMELINE_LIMITS.toolInput) : undefined
    const outputValue = raw.output
    const outputText =
      typeof outputValue === "string"
        ? outputValue
        : isRecord(outputValue) && typeof outputValue.text === "string"
          ? outputValue.text
          : outputValue === undefined
            ? ""
            : safeJson(outputValue)
    const output = clip(outputText, TIMELINE_LIMITS.toolOutput)
    const status = typeof raw.status === "string" ? raw.status : "unknown"
    const truncated = Boolean(command?.truncated || output.truncated)
    return {
      ...base,
      type: "shell",
      role: "tool",
      text: command?.text ?? "",
      ...(output.text === "" ? {} : { reasoning: undefined }),
      ...(output.text === "" ? {} : { status }),
      ...(output.text === "" ? {} : {}),
      tools: [
        {
          id: typeof raw.shellID === "string" ? raw.shellID : raw.id,
          name: "shell",
          status: status === "exited" ? "completed" : status === "running" ? "running" : "unknown",
          summary: summarizeTool("shell", command?.text ?? "", status),
          ...(command === undefined ? {} : { input: command.text }),
          ...(output.text === "" ? {} : { output: output.text }),
          truncated,
        },
      ],
      truncated,
    }
  }

  if (rawType === "compaction") {
    const status = typeof raw.status === "string" ? raw.status : undefined
    return {
      ...base,
      type: "compaction",
      role: "system",
      ...(status === undefined ? {} : { status }),
      ...(typeof raw.summary === "string" ? { text: clip(raw.summary, TIMELINE_LIMITS.text).text } : {}),
      truncated: false,
    }
  }

  if (rawType === "idle") {
    const error = raw.error === undefined ? undefined : clip(errorText(raw.error) ?? "error", TIMELINE_LIMITS.toolInput)
    return {
      ...base,
      type: "idle",
      role: "system",
      ...(error === undefined ? {} : { error: error.text }),
      truncated: Boolean(error?.truncated),
    }
  }

  const type =
    rawType === "system"
      ? "system"
      : rawType === "synthetic"
        ? "synthetic"
        : rawType === "skill"
          ? "skill"
          : "event"
  const textSource =
    typeof raw.text === "string"
      ? raw.text
      : typeof raw.title === "string"
        ? raw.title
        : rawType === "skill" && typeof raw.name === "string"
          ? `skill: ${raw.name}`
          : safeJson(raw)
  const text = clip(textSource, TIMELINE_LIMITS.text)
  return {
    ...base,
    type,
    role: "system",
    text: text.text,
    truncated: text.truncated,
  }
}

/** 把 `/api/session/:id/message` 的 data 数组转成脱敏时间线消息（保持输入顺序）。 */
export function normalizeTimelineMessages(rawMessages: ReadonlyArray<unknown>): TimelineMessage[] {
  return rawMessages
    .map((item) => normalizeTimelineMessage(item))
    .filter((item): item is TimelineMessage => item !== undefined)
}

function textField(value: unknown, max: number): { text?: string; truncated?: boolean } {
  if (typeof value !== "string") return {}
  const clipped = clip(value, max)
  return { text: clipped.text, ...(clipped.truncated ? { truncated: true } : {}) }
}

/**
 * 归一化主 server `/api/event` 的 session.* 事件用于 SSE 增量推送。
 * 只投影白名单字段；不转发 native/credential/provider 原始数据，delta 也先脱敏再截断。
 */
export function normalizeTimelineEvent(raw: unknown): TimelineLiveEvent | undefined {
  if (!isRecord(raw) || typeof raw.type !== "string" || !isRecord(raw.data)) return undefined
  if (!raw.type.startsWith("session.")) return undefined
  const data = raw.data
  const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
  if (sessionID === undefined) return undefined
  const optionalString = (key: string) => (typeof data[key] === "string" ? (data[key] as string) : undefined)
  const created = typeof raw.created === "number" ? raw.created : undefined
  const assistantMessageID = optionalString("assistantMessageID")
  const messageID = optionalString("messageID") ?? assistantMessageID
  const toolID = optionalString("id")
  const name = optionalString("name")
  const ordinal = typeof data.ordinal === "number" ? data.ordinal : undefined
  const base = {
    type: raw.type,
    sessionID,
    ...(created === undefined ? {} : { created }),
    ...(assistantMessageID === undefined ? {} : { assistantMessageID }),
    ...(messageID === undefined ? {} : { messageID }),
    ...(toolID === undefined ? {} : { toolID }),
    ...(name === undefined ? {} : { name }),
    ...(ordinal === undefined ? {} : { ordinal }),
  }

  if (
    raw.type === "session.text.delta" ||
    raw.type === "session.reasoning.delta" ||
    raw.type === "session.tool.input.delta"
  ) {
    const clipped = textField(data.delta, TIMELINE_LIMITS.delta)
    return {
      ...base,
      ...(clipped.text === undefined ? {} : { delta: clipped.text }),
      ...(clipped.truncated ? { truncated: true } : {}),
    }
  }
  if (
    raw.type === "session.text.ended" ||
    raw.type === "session.reasoning.ended" ||
    raw.type === "session.tool.input.ended"
  ) {
    return { ...base, ...textField(data.text, TIMELINE_LIMITS.eventText) }
  }
  if (raw.type === "session.tool.called") {
    return {
      ...base,
      summary: clip(typeof data.input === "undefined" ? "called" : stringifyInput(data.input), TIMELINE_LIMITS.eventText).text,
      ...(typeof data.executed === "boolean" ? { status: data.executed ? "executed" : "pending" } : {}),
    }
  }
  if (raw.type === "session.tool.progress") {
    return {
      ...base,
      summary: clip(isRecord(data.metadata) ? bestSummaryInput(data.metadata) : safeJson(data.metadata), TIMELINE_LIMITS.toolSummary).text,
    }
  }
  if (raw.type === "session.tool.success") {
    const content = toolContentLines(data.content)
    return {
      ...base,
      status: "completed",
      ...textField(content, TIMELINE_LIMITS.eventText),
      summary: summarizeTool(name ?? "tool", undefined, "completed"),
      ...(typeof data.executed === "boolean" ? { status: data.executed ? "completed" : "completed-not-executed" } : {}),
    }
  }
  if (raw.type === "session.tool.failed") {
    const error = errorText(data.error) ?? "failed"
    return {
      ...base,
      status: "error",
      ...textField(error, TIMELINE_LIMITS.eventText),
      summary: summarizeTool(name ?? "tool", undefined, "error"),
    }
  }
  if (raw.type === "session.execution.failed") {
    return {
      ...base,
      status: "failed",
      ...textField(errorText(data.error) ?? "execution failed", TIMELINE_LIMITS.eventText),
    }
  }
  if (raw.type === "session.retry.scheduled") {
    return {
      ...base,
      status: "retry",
      summary: clip(`retry #${typeof data.attempt === "number" ? data.attempt : "?"}: ${errorText(data.error) ?? ""}`, TIMELINE_LIMITS.toolSummary).text,
    }
  }
  if (raw.type === "session.shell.started" || raw.type === "session.shell.ended") {
    const command = typeof data.command === "string" ? data.command : ""
    const output = typeof data.output === "string" ? data.output : isRecord(data.output) && typeof data.output.text === "string" ? data.output.text : ""
    return {
      ...base,
      status: raw.type.endsWith("ended") ? "completed" : "running",
      ...textField(command === "" ? output : `${command}\n${output}`, TIMELINE_LIMITS.eventText),
      summary: summarizeTool("shell", command, raw.type.endsWith("ended") ? "completed" : "running"),
    }
  }
  if (raw.type === "session.compaction.delta") {
    return { ...base, ...textField(data.text, TIMELINE_LIMITS.delta) }
  }
  if (raw.type === "session.inbox.delivered") {
    return { ...base, summary: "inbox item delivered" }
  }
  if (raw.type === "session.created") {
    return { ...base, summary: clip(`session created: ${String(data.title ?? "")}`, TIMELINE_LIMITS.toolSummary).text }
  }
  if (raw.type === "session.renamed") {
    return { ...base, summary: clip(`renamed: ${String(data.title ?? "")}`, TIMELINE_LIMITS.toolSummary).text }
  }
  if (raw.type === "session.model.selected" || raw.type === "session.agent.selected") {
    return { ...base, summary: clip(safeJson(data.model ?? data.agent ?? ""), TIMELINE_LIMITS.toolSummary).text }
  }
  if (raw.type.startsWith("session.execution.")) {
    return { ...base, status: raw.type.slice("session.execution.".length) }
  }
  if (raw.type.startsWith("session.step.")) {
    return {
      ...base,
      status: raw.type.slice("session.step.".length),
      ...(typeof data.finish === "string" ? { summary: `finish ${data.finish}` } : {}),
    }
  }
  if (raw.type.startsWith("session.tool.input.")) {
    return { ...base, status: raw.type.slice("session.tool.input.".length) }
  }
  return { ...base, ...textField(typeof data.title === "string" ? data.title : raw.type, TIMELINE_LIMITS.toolSummary) }
}
