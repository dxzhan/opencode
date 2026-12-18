import { CodedError } from "./errors.js"

export type TomlScalarPrimitive = number | string | string[] | boolean

export interface TomlScalarObject {
  [key: string]: TomlScalarValue
}

export type TomlScalarValue = TomlScalarPrimitive | TomlScalarObject

export interface TomlScalarOptions {
  /** Error code raised for type errors (bad string, bad array, unclosed string). */
  readonly errorCode: string
  /** Error code raised for inline-table separator syntax errors; defaults to errorCode. */
  readonly syntaxErrorCode?: string
  /** When true, `{ key = value }` inline tables are parsed as records instead of rejected. */
  readonly inlineTables?: boolean
  /** When true, empty comma-separated array entries (including trailing commas) are skipped. */
  readonly skipEmptyArrayItems?: boolean
}

export function parseTomlScalar(
  text: string,
  line: number,
  options: TomlScalarOptions & { readonly inlineTables: true },
): TomlScalarValue
export function parseTomlScalar(
  text: string,
  line: number,
  options: TomlScalarOptions & { readonly inlineTables?: false },
): TomlScalarPrimitive
export function parseTomlScalar(
  text: string,
  line: number,
  options: TomlScalarOptions,
): TomlScalarValue {
  const trimmed = text.trim()
  if (options.inlineTables === true && trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return parseInlineTable(trimmed.slice(1, -1), line, options)
  }
  if (trimmed.startsWith("[")) return parseStringArray(trimmed, line, options)
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
  return unquote(trimmed, line, options)
}

function unquote(text: string, line: number, options: TomlScalarOptions): string {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) {
    throw new CodedError(options.errorCode, `L${line}: 字符串必须用双引号`, 2)
  }
  return text
    .slice(1, -1)
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
}

function parseStringArray(text: string, line: number, options: TomlScalarOptions): string[] {
  const trimmed = text.trim()
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new CodedError(options.errorCode, `L${line}: 需要字符串数组`, 2)
  }
  const body = trimmed.slice(1, -1).trim()
  if (body === "") return []
  const out: string[] = []
  let current = ""
  let quoted = false
  let escaped = false
  for (const ch of body) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === "\\" && quoted) {
      current += ch
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      current += ch
      continue
    }
    if (ch === "," && !quoted) {
      const item = current.trim()
      if (options.skipEmptyArrayItems !== true || item !== "") out.push(unquote(item, line, options))
      current = ""
      continue
    }
    current += ch
  }
  if (quoted) throw new CodedError(options.errorCode, `L${line}: 字符串未闭合`, 2)
  const tail = current.trim()
  if (options.skipEmptyArrayItems === true) {
    if (tail !== "") out.push(unquote(tail, line, options))
    return out
  }
  out.push(unquote(tail, line, options))
  return out
}

function parseInlineTable(body: string, line: number, options: TomlScalarOptions): TomlScalarObject {
  const obj: TomlScalarObject = {}
  for (const part of splitTopLevel(body)) {
    const eq = part.search(/[:=]/)
    if (eq < 0) {
      throw new CodedError(options.syntaxErrorCode ?? options.errorCode, `L${line}: 内联表缺 : 或 =`, 2)
    }
    const rawKey = part.slice(0, eq).trim()
    const key = rawKey.startsWith('"') ? unquote(rawKey, line, options) : rawKey
    obj[key] = parseTomlScalar(part.slice(eq + 1), line, { ...options, inlineTables: true })
  }
  return obj
}

function splitTopLevel(body: string): string[] {
  const out: string[] = []
  let cur = ""
  let quoted = false
  let escaped = false
  let depth = 0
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
    if (!quoted && (ch === "{" || ch === "[")) depth++
    if (!quoted && (ch === "}" || ch === "]")) depth--
    if (ch === "," && !quoted && depth === 0) {
      out.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim() !== "") out.push(cur.trim())
  return out
}
