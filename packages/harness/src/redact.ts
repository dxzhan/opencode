const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,})\b/g, "***"],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1***"],
  [/\b(password|passwd|token|secret|api[_-]?key)(\s*[=:]\s*)[^\s"'`,;]+/gi, "$1$2***"],
]

/** Mask obvious credentials before persisting approval or notification text. */
export function redactSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text)
}
