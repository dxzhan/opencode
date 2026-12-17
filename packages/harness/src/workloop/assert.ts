import { existsSync, readFileSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { CodedError } from "./errors.js"

export interface Artifact {
  path: string
  sha256: string
  size: number
}

export interface AssertContext {
  exitCode: number
  projectRoot: string
  runDir: string
  artifacts: Artifact[]
  samples?: number
}

export interface AssertResult {
  verb: string
  ok: boolean
  detail: string
  /** true = 输入拿不到，判据无法求值 ⇒ verdict=unknown，不是 fail */
  indeterminate?: boolean
}

const CALL = /^([a-z_]+)\((.*)\)$/
const CMP = /^(exit|metric|samples)\s*(==|!=|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)$/

function pathArg(arg: string): string {
  return arg.trim().replace(/^["']|["']$/g, "")
}

function resolvePath(projectRoot: string, p: string): string {
  return isAbsolute(p) ? p : resolve(projectRoot, p)
}

function compare(a: number, op: string, b: number): boolean {
  switch (op) {
    case "==": return a === b
    case "!=": return a !== b
    case ">=": return a >= b
    case ">": return a > b
    case "<=": return a <= b
    case "<": return a < b
    default: throw new CodedError("E_ASSERT_UNKNOWN_VERB", `未知比较符 ${op}`, 2)
  }
}

function readJson(path: string): unknown {
  if (!existsSync(path)) throw new CodedError("E_ASSERT_INPUT", `文件不存在: ${path}`, 2)
  return JSON.parse(readFileSync(path, "utf8")) as unknown
}

function atPointer(obj: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return obj
  let cur = obj
  for (const part of pointer.replace(/^\//, "").split("/")) {
    if (cur === null || typeof cur !== "object") throw new CodedError("E_ASSERT_INPUT", `指针不可达: ${pointer}`, 2)
    cur = (cur as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")]
    if (cur === undefined) throw new CodedError("E_ASSERT_INPUT", `指针不可达: ${pointer}`, 2)
  }
  return cur
}

function callArguments(text: string): { body: string; end: number } | undefined {
  const open = text.indexOf("(")
  if (open < 0) return undefined
  let quoted = false
  let escaped = false
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const ch = text[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === "\\" && quoted) {
      escaped = true
      continue
    }
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (quoted) continue
    if (ch === "(") depth += 1
    if (ch === ")") {
      depth -= 1
      if (depth === 0) return { body: text.slice(open + 1, index), end: index + 1 }
    }
  }
  return undefined
}

function splitArgs(body: string): string[] {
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
      out.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  out.push(current.trim())
  return out
}

function parseJsonAssertion(text: string): { path: string; pointer: string; expected: unknown } {
  const call = callArguments(text)
  if (!call) throw new CodedError("E_ASSERT_INPUT", `json 断言未闭合: ${text}`, 2)
  const args = splitArgs(call.body)
  if (args.length < 2) throw new CodedError("E_ASSERT_INPUT", `json 需要路径与指针: ${text}`, 2)
  const suffix = text.slice(call.end).trim()
  const rest = args.slice(1).join(",").trim()
  if (suffix.startsWith("==")) {
    return {
      path: pathArg(args[0] ?? ""),
      pointer: pathArg(rest),
      expected: parseExpected(suffix.slice(2).trim()),
    }
  }
  const eq = rest.indexOf("==")
  if (eq < 0) throw new CodedError("E_ASSERT_INPUT", `json 需要指针 == 期望值: ${text}`, 2)
  return {
    path: pathArg(args[0] ?? ""),
    pointer: pathArg(rest.slice(0, eq)),
    expected: parseExpected(rest.slice(eq + 2)),
  }
}

/** 从断言里提取需要采集 sha256 的文件路径（产物清单的唯一来源）。 */
export function collectArtifactPaths(assertions: string[]): string[] {
  const out: string[] = []
  for (const raw of assertions) {
    const text = raw.trim()
    if (text.startsWith("json(")) {
      const call = callArguments(text)
      if (!call) continue
      const first = splitArgs(call.body)[0]
      if (first !== undefined && first !== "") out.push(pathArg(first))
      continue
    }
    const m = CALL.exec(text)
    if (!m) continue
    const verb = m[1]
    if (verb === "file_exists" || verb === "file_nonempty") out.push(pathArg(m[2] ?? ""))
  }
  return [...new Set(out)]
}

export function evaluateAssertions(assertions: string[], ctx: AssertContext): AssertResult[] {
  return assertions.map((raw) => {
    const text = raw.trim()
    try {
      const cmp = CMP.exec(text)
      if (cmp) {
        const [, name, op, numText] = cmp
        const target = Number(numText)
        let actual: number
        if (name === "exit") actual = ctx.exitCode
        else if (name === "samples") actual = ctx.samples ?? ctx.artifacts.length
        else {
          const metrics = readJson(join(ctx.runDir, "metrics.json")) as Record<string, unknown>
          const value = Number(metrics["value"])
          if (!Number.isFinite(value)) throw new CodedError("E_ASSERT_INPUT", "metrics.json 缺 value", 2)
          actual = value
        }
        const ok = compare(actual, op ?? "==", target)
        return { verb: text, ok, detail: `${name}=${actual} ${op} ${target}` }
      }

      if (text.startsWith("json(")) {
        const assertion = parseJsonAssertion(text)
        const p = resolvePath(ctx.projectRoot, assertion.path)
        const value = atPointer(readJson(p), assertion.pointer)
        return {
          verb: text,
          ok: JSON.stringify(value) === JSON.stringify(assertion.expected),
          detail: `${assertion.pointer}=${JSON.stringify(value)}`,
        }
      }

      const call = CALL.exec(text)
      if (!call) throw new CodedError("E_ASSERT_UNKNOWN_VERB", `无法解析断言: ${text}`, 2)
      const verb = call[1] ?? ""
      const args = call[2] ?? ""

      if (verb === "file_exists" || verb === "file_nonempty") {
        const p = resolvePath(ctx.projectRoot, pathArg(args))
        if (!existsSync(p)) return { verb: text, ok: false, detail: `文件不存在: ${p}` }
        if (verb === "file_nonempty" && statSync(p).size === 0) {
          return { verb: text, ok: false, detail: `文件为空: ${p}` }
        }
        return { verb: text, ok: true, detail: p }
      }

      if (verb === "cmd") {
        const policy = pathArg(args)
        if (policy !== "exit0" && policy !== "nonzero") {
          throw new CodedError("E_ASSERT_UNKNOWN_VERB", `cmd 策略只能是 exit0|nonzero: ${policy}`, 2)
        }
        const ok = policy === "exit0" ? ctx.exitCode === 0 : ctx.exitCode !== 0
        return { verb: text, ok, detail: `exit=${ctx.exitCode}, policy=${policy}` }
      }

      throw new CodedError("E_ASSERT_UNKNOWN_VERB", `未知断言动词: ${verb}`, 2)
    } catch (err) {
      if (err instanceof CodedError && err.code === "E_ASSERT_UNKNOWN_VERB") throw err
      return {
        verb: text,
        ok: false,
        indeterminate: true,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  })
}

function parseExpected(raw: string): unknown {
  const text = raw.trim()
  if (text === "true") return true
  if (text === "false") return false
  if (text === "null") return null
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text)
  return pathArg(text)
}
