const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***"],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, "***"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, "***"],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "***"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "***"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***"],
  [/\b(Basic\s+)[A-Za-z0-9+/]+=*/gi, "$1***"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1$2:***@"],
  [
    /\b(password|passwd|token|secret|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|auth[_-]?token)(["']?\s*[=:]\s*["']?)[^\s"'`,;]+/gi,
    "$1$2***",
  ],
]

const PEM_BEGIN = "-----BEGIN "
const PEM_END = "-----"

/** Linear scan for PEM private key blocks so repeated unmatched headers cannot trigger quadratic backtracking. */
function redactPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY")) return text
  const spans: Array<readonly [number, number]> = []
  let cursor = 0
  while (cursor < text.length) {
    const begin = text.indexOf(PEM_BEGIN, cursor)
    if (begin < 0) break
    const headerEnd = text.indexOf(PEM_END, begin + PEM_BEGIN.length)
    if (headerEnd < 0) break
    const label = text.slice(begin + PEM_BEGIN.length, headerEnd)
    if (!label.endsWith("PRIVATE KEY")) {
      cursor = begin + PEM_BEGIN.length
      continue
    }
    const endMarker = `${PEM_END}END ${label}${PEM_END}`
    const end = text.indexOf(endMarker, headerEnd + PEM_END.length)
    if (end < 0) {
      spans.push([begin, text.length])
      break
    }
    const after = end + endMarker.length
    spans.push([begin, after])
    cursor = after
  }
  if (spans.length === 0) return text
  let out = ""
  let last = 0
  for (const [start, end] of spans) {
    out += `${text.slice(last, start)}***`
    last = end
  }
  return out + text.slice(last)
}

/** Mask obvious credentials before persisting approval or notification text. */
export function redactSecrets(text: string): string {
  const withoutKeys = redactPrivateKeys(text)
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), withoutKeys)
}

const SENSITIVE_KEY =
  /^(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|auth[_-]?token)$/i

/** Recursively redact string values in JSON-like data before writing logs/audit/metrics. */
export function redactUnknown<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item)) as T
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] =
        SENSITIVE_KEY.test(key) && typeof item === "string" ? "***" : redactUnknown(item)
    }
    return out as T
  }
  return value
}
