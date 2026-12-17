const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "***"],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, "***"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/g, "***"],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g, "***"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "***"],
  [/\bsk-[A-Za-z0-9_-]{8,}\b/g, "***"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***"],
  [/\b(Basic\s+)[A-Za-z0-9+/]+=*/gi, "$1***"],
  [
    // 前缀只允许单词字符避免连字符串触发多次 \b 回溯；复合键至少会从关键字起匹配并把值脱敏。
    /\b([A-Za-z0-9_]*(?:password|passwd|passphrase|token|secret|credentials?|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token))(["']?\s*[=:]\s*["']?)[^\s"'`,;]+/gi,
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

const isSchemeChar = (code: number): boolean => {
  const lower = code | 32
  return (
    (lower >= 97 && lower <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
  )
}

const isWordChar = (code: number): boolean =>
  (code >= 48 && code <= 57) ||
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95

/** Linear scan for scheme://user:pass@host so long hyphenated/host-like text cannot trigger regex backtracking. */
function redactUrlCredentials(text: string): string {
  if (!text.includes("://")) return text
  let out = ""
  let copied = 0
  let searchFrom = 0
  while (searchFrom < text.length) {
    const marker = text.indexOf("://", searchFrom)
    if (marker < 0) break
    let runStart = marker
    while (runStart > 0 && isSchemeChar(text.charCodeAt(runStart - 1))) runStart -= 1
    let schemeStart = -1
    for (let index = runStart; index < marker; index += 1) {
      const code = text.charCodeAt(index)
      const lower = code | 32
      if (lower >= 97 && lower <= 122 && (index === 0 || !isWordChar(text.charCodeAt(index - 1)))) {
        schemeStart = index
        break
      }
    }
    const authStart = marker + 3
    if (schemeStart >= 0 && schemeStart < marker && authStart < text.length) {
      let userEnd = authStart
      while (userEnd < text.length) {
        const ch = text[userEnd]!
        if (ch === "/" || ch === ":" || ch === "@" || /\s/.test(ch)) break
        userEnd += 1
      }
      if (userEnd > authStart && text[userEnd] === ":") {
        let at = userEnd + 1
        while (at < text.length) {
          const ch = text[at]!
          if (ch === "/" || ch === "@" || /\s/.test(ch)) break
          at += 1
        }
        if (at > userEnd + 1 && text[at] === "@") {
          out += `${text.slice(copied, userEnd + 1)}***@`
          copied = at + 1
          searchFrom = copied
          continue
        }
      }
    }
    searchFrom = authStart
  }
  return out + text.slice(copied)
}

/** Mask obvious credentials before persisting approval or notification text. */
export function redactSecrets(text: string): string {
  const withoutKeys = redactPrivateKeys(text)
  const withoutUrls = redactUrlCredentials(withoutKeys)
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), withoutUrls)
}

const SENSITIVE_KEY_SUFFIXES = [
  "password",
  "passwd",
  "passphrase",
  "token",
  "secret",
  "credential",
  "credentials",
  "accesskey",
  "privatekey",
  "authorization",
  "api" + "key",
] as const

/** 键名归一化后按后缀识别：覆盖蛇形、驼峰、大写环境变量等键名变体，避免复合键漏脱敏。 */
function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "")
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
}

/** Recursively redact string values in JSON-like data before writing logs/audit/metrics. */
export function redactUnknown<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item)) as T
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] =
        isSensitiveKey(key) && typeof item === "string" ? "***" : redactUnknown(item)
    }
    return out as T
  }
  return value
}
