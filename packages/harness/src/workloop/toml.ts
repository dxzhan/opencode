import { CodedError } from "./errors.js"

export const PIPELINE_SCHEMA_VERSION = 1

const TOP_KEYS = new Set(["schema_version", "project_coupled_patterns", "stage"])
const STAGE_KEYS = new Set([
  "order_no", "timeout_ms", "silence_timeout_ms", "cmd", "assert",
  "n_min", "max_attempts", "backoff_s", "project_specific", "fallback_plan_json",
])

export interface StageConfig {
  code: string
  order_no: number
  timeout_ms: number
  silence_timeout_ms: number
  cmd: string[]
  assert: string[]
  n_min: number
  max_attempts: number
  backoff_s: number
  project_specific: boolean
  fallback_plan_json?: string
}

export interface PipelineConfig {
  schema_version: number
  project_coupled_patterns: string[]
  stages: StageConfig[]
}

function unquote(text: string, line: number): string {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) {
    throw new CodedError("E_CONFIG_TYPE", `L${line}: 字符串必须用双引号`, 2)
  }
  return text
    .slice(1, -1)
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
}

function parseArray(text: string, line: number): string[] {
  const t = text.trim()
  if (!t.startsWith("[") || !t.endsWith("]")) {
    throw new CodedError("E_CONFIG_TYPE", `L${line}: 需要字符串数组`, 2)
  }
  const body = t.slice(1, -1).trim()
  if (body === "") return []
  const out: string[] = []
  let cur = ""
  let quoted = false
  let escaped = false
  for (const ch of body) {
    if (escaped) {
      cur += ch
      escaped = false
      continue
    }
    if (ch === "\\" && quoted) {
      cur += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      cur += ch
      continue
    }
    if (ch === "," && !quoted) {
      out.push(unquote(cur.trim(), line))
      cur = ""
      continue
    }
    cur += ch
  }
  if (quoted) throw new CodedError("E_CONFIG_TYPE", `L${line}: 字符串未闭合`, 2)
  out.push(unquote(cur.trim(), line))
  return out
}

function splitTopLevel(body: string): string[] {
  const out: string[] = []
  let cur = ""
  let quoted = false
  let escaped = false
  let depth = 0
  for (const ch of body) {
    if (escaped) { cur += ch; escaped = false; continue }
    if (ch === "\\" && quoted) { cur += ch; escaped = true; continue }
    if (ch === '"') { quoted = !quoted; cur += ch; continue }
    if (!quoted && (ch === "{" || ch === "[")) depth++
    if (!quoted && (ch === "}" || ch === "]")) depth--
    if (ch === "," && !quoted && depth === 0) { out.push(cur.trim()); cur = ""; continue }
    cur += ch
  }
  if (cur.trim() !== "") out.push(cur.trim())
  return out
}

function parseScalar(text: string, line: number): number | string | string[] | boolean | Record<string, unknown> {
  const t = text.trim()
  if (t.startsWith("{") && t.endsWith("}")) {
    const obj: Record<string, unknown> = {}
    for (const part of splitTopLevel(t.slice(1, -1))) {
      const eq = part.search(/[:=]/)
      if (eq < 0) throw new CodedError("E_CONFIG_SYNTAX", `L${line}: 内联表缺 : 或 =`, 2)
      const rawKey = part.slice(0, eq).trim()
      const key = rawKey.startsWith('"') ? unquote(rawKey, line) : rawKey
      obj[key] = parseScalar(part.slice(eq + 1), line)
    }
    return obj
  }
  if (t.startsWith("[")) return parseArray(t, line)
  if (t === "true") return true
  if (t === "false") return false
  if (/^-?\d+$/.test(t)) return Number(t)
  return unquote(t, line)
}

const STAGE_INTEGER_RULES: ReadonlyArray<{
  key: "order_no" | "timeout_ms" | "silence_timeout_ms" | "n_min" | "max_attempts" | "backoff_s"
  min: number
}> = [
  { key: "order_no", min: 0 },
  { key: "timeout_ms", min: 1 },
  { key: "silence_timeout_ms", min: 0 },
  { key: "n_min", min: 0 },
  { key: "max_attempts", min: 1 },
  { key: "backoff_s", min: 0 },
]

/** 严格 TOML 子集：顶层键 + `[stage.<code>]` 段 + 标量/字符串数组。未知、重复或类型错误即报错。 */
export function parsePipeline(src: string): PipelineConfig {
  let schemaVersion: number | undefined
  let coupled: string[] = []
  const stages: StageConfig[] = []
  const codes = new Set<string>()
  const orders = new Set<number>()
  const topKeys = new Set<string>()
  let current: Partial<StageConfig> | null = null
  let currentCode = ""
  let currentKeys = new Set<string>()

  const closeStage = (): void => {
    if (!current) return
    for (const key of STAGE_KEYS) {
      if (key === "project_specific" || key === "fallback_plan_json") continue // 可选
      if (current[key as keyof StageConfig] === undefined) {
        throw new CodedError("E_CONFIG_MISSING_KEY", `stage.${currentCode} 缺键 ${key}`, 2)
      }
    }
    if (current.project_specific === undefined) current.project_specific = false
    if (typeof current.project_specific !== "boolean") {
      throw new CodedError("E_CONFIG_TYPE", `stage.${currentCode}.project_specific 必须是 true/false`, 2)
    }
    for (const rule of STAGE_INTEGER_RULES) {
      const value = current[rule.key]
      if (typeof value !== "number" || !Number.isInteger(value) || value < rule.min) {
        throw new CodedError(
          "E_CONFIG_TYPE",
          `stage.${currentCode}.${rule.key} 必须是 >= ${rule.min} 的整数`,
          2,
        )
      }
    }
    if (current.fallback_plan_json !== undefined && typeof current.fallback_plan_json !== "string") {
      throw new CodedError("E_CONFIG_TYPE", `stage.${currentCode}.fallback_plan_json 必须是字符串或内联表`, 2)
    }
    if (!Array.isArray(current.cmd) || current.cmd.length === 0 || current.cmd.some((item) => item.trim() === "")) {
      throw new CodedError("E_CONFIG_TYPE", `stage.${currentCode}.cmd 必须是非空字符串数组`, 2)
    }
    if (!Array.isArray(current.assert) || current.assert.some((item) => item.trim() === "")) {
      throw new CodedError("E_CONFIG_TYPE", `stage.${currentCode}.assert 必须是非空字符串数组`, 2)
    }
    stages.push(current as StageConfig)
    current = null
    currentKeys = new Set()
  }

  src.split(/\r?\n/).forEach((raw, idx) => {
    const lineNo = idx + 1
    const line = raw.replace(/\r$/, "").trim()
    if (line === "" || line.startsWith("#")) return
    if (line.startsWith("[")) {
      if (!line.endsWith("]")) throw new CodedError("E_CONFIG_SYNTAX", `L${lineNo}: 段未闭合`, 2)
      const name = line.slice(1, -1).trim()
      if (!name.startsWith("stage.")) {
        throw new CodedError("E_CONFIG_UNKNOWN_KEY", `L${lineNo}: 未知段 ${name}`, 2)
      }
      closeStage()
      currentCode = name.slice("stage.".length)
      if (!/^[A-Za-z0-9_-]+$/.test(currentCode) || codes.has(currentCode)) {
        throw new CodedError("E_CONFIG_UNKNOWN_KEY", `L${lineNo}: 阶段 code 非法或重复: ${currentCode}`, 2)
      }
      codes.add(currentCode)
      current = { code: currentCode }
      currentKeys = new Set()
      return
    }
    const eq = line.indexOf("=")
    if (eq < 0) throw new CodedError("E_CONFIG_SYNTAX", `L${lineNo}: 缺 =`, 2)
    const key = line.slice(0, eq).trim()
    const value = parseScalar(line.slice(eq + 1), lineNo)

    if (current) {
      if (!STAGE_KEYS.has(key)) {
        throw new CodedError("E_CONFIG_UNKNOWN_KEY", `L${lineNo}: stage.${currentCode} 未知键 ${key}`, 2)
      }
      if (currentKeys.has(key)) {
        throw new CodedError("E_CONFIG_DUPLICATE_KEY", `L${lineNo}: stage.${currentCode} 重复键 ${key}`, 2)
      }
      currentKeys.add(key)
      const valueForStage = key === "fallback_plan_json" && typeof value === "object" && !Array.isArray(value)
        ? JSON.stringify(value)
        : value
      ;(current as unknown as Record<string, unknown>)[key] = valueForStage
      return
    }

    if (!TOP_KEYS.has(key)) {
      throw new CodedError("E_CONFIG_UNKNOWN_KEY", `L${lineNo}: 未知键 ${key}`, 2)
    }
    if (topKeys.has(key)) {
      throw new CodedError("E_CONFIG_DUPLICATE_KEY", `L${lineNo}: 重复键 ${key}`, 2)
    }
    topKeys.add(key)
    if (key === "schema_version") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new CodedError("E_CONFIG_TYPE", `L${lineNo}: schema_version 必须是整数`, 2)
      }
      schemaVersion = value
    } else if (key === "project_coupled_patterns") {
      if (!Array.isArray(value)) throw new CodedError("E_CONFIG_TYPE", `L${lineNo}: 需要字符串数组`, 2)
      coupled = value
    } else {
      throw new CodedError("E_CONFIG_SYNTAX", `L${lineNo}: stage 段与顶层键交错`, 2)
    }
  })
  closeStage()

  if (schemaVersion === undefined) throw new CodedError("E_CONFIG_MISSING_KEY", "缺 schema_version", 2)
  if (stages.length === 0) {
    throw new CodedError("E_CONFIG_MISSING_KEY", "至少需要一个 [stage.<code>] 阶段，禁止空流水线无条件完成", 2)
  }
  if (schemaVersion !== PIPELINE_SCHEMA_VERSION) {
    throw new CodedError("E_CONFIG_VERSION", `schema_version=${schemaVersion} 代码支持 ${PIPELINE_SCHEMA_VERSION}`, 2)
  }
  for (const s of stages) {
    if (orders.has(s.order_no)) {
      throw new CodedError("E_CONFIG_UNKNOWN_KEY", `order_no 重复: ${s.order_no}`, 2)
    }
    orders.add(s.order_no)
  }
  stages.sort((a, b) => a.order_no - b.order_no)
  return { schema_version: schemaVersion, project_coupled_patterns: coupled, stages }
}
