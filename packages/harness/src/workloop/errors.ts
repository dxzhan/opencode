export class CodedError extends Error {
  readonly code: string
  readonly exitCode: 0 | 1 | 2

  constructor(code: string, message: string, exitCode: 0 | 1 | 2 = 1) {
    super(`${code}: ${message}`)
    this.code = code
    this.exitCode = exitCode
  }
}
