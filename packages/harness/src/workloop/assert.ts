import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { CodedError } from "./errors.js"

/** JSON 断言输入上限：避免超大文件/设备/符号链接把断言求值变成内存或阻塞型 DoS。 */
export const MAX_ASSERT_JSON_BYTES = 8 * 1024 * 1024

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

/**
 * 解析断言输入文件路径：拒绝 `..`/绝对路径逃逸出允许根目录，也拒绝路径中任一父目录是符号链接，
 * 避免通过中间目录符号链接读取项目外文件或把外部内容写进证据 detail。
 */
export function resolveContainedPath(root: string, rawPath: string, label: string): string {
  if (rawPath.includes("\0")) throw new CodedError("E_ASSERT_INPUT", `${label}路径非法: ${rawPath}`, 2)
  const resolvedRoot = resolve(root)
  const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(resolvedRoot, rawPath)
  if (target === resolvedRoot || !target.startsWith(resolvedRoot + sep)) {
    throw new CodedError("E_ASSERT_INPUT", `${label}路径超出允许目录: ${rawPath}`, 2)
  }
  const parts = relative(resolvedRoot, target).split(sep).filter(Boolean)
  let current = resolvedRoot
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = join(current, parts[index]!)
    const stat = (() => {
      try {
        return lstatSync(current)
      } catch {
        return undefined
      }
    })()
    if (stat === undefined) break
    if (stat.isSymbolicLink())
      throw new CodedError("E_ASSERT_INPUT", `${label}拒绝读取符号链接: ${rawPath}`, 2)
    if (!stat.isDirectory()) break
  }
  return target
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
  const stat = (() => {
    try {
      return lstatSync(path)
    } catch {
      return undefined
    }
  })()
  if (stat === undefined) throw new CodedError("E_ASSERT_INPUT", `文件不存在: ${path}`, 2)
  if (stat.isSymbolicLink()) throw new CodedError("E_ASSERT_INPUT", `拒绝读取符号链接: ${path}`, 2)
  if (!stat.isFile()) throw new CodedError("E_ASSERT_INPUT", `不是普通文件: ${path}`, 2)
  if (stat.size > MAX_ASSERT_JSON_BYTES)
    throw new CodedError(
      "E_ASSERT_INPUT",
      `文件超过断言输入上限 ${MAX_ASSERT_JSON_BYTES} 字节: ${path}`,
      2,
    )
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)
  let fd: number | undefined
  try {
    fd = openSync(path, flags)
    const opened = fstatSync(fd)
    if (!opened.isFile()) throw new CodedError("E_ASSERT_INPUT", `不是普通文件: ${path}`, 2)
    if (opened.size > MAX_ASSERT_JSON_BYTES)
      throw new CodedError(
        "E_ASSERT_INPUT",
        `文件超过断言输入上限 ${MAX_ASSERT_JSON_BYTES} 字节: ${path}`,
        2,
      )
    const buffer = Buffer.allocUnsafe(opened.size)
    let offset = 0
    while (offset < opened.size) {
      const bytesRead = readSync(fd, buffer, offset, opened.size - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return JSON.parse(buffer.subarray(0, offset).toString("utf8")) as unknown
  } catch (error) {
    if (error instanceof CodedError) throw error
    throw new CodedError(
      "E_ASSERT_INPUT",
      `无法读取断言输入：${path}（${error instanceof Error ? error.message : String(error)}）`,
      2,
    )
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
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
          const metrics = readJson(resolveContainedPath(ctx.runDir, "metrics.json", "断言输入")) as Record<string, unknown>
          const value = Number(metrics["value"])
          if (!Number.isFinite(value)) throw new CodedError("E_ASSERT_INPUT", "metrics.json 缺 value", 2)
          actual = value
        }
        const ok = compare(actual, op ?? "==", target)
        return { verb: text, ok, detail: `${name}=${actual} ${op} ${target}` }
      }

      if (text.startsWith("json(")) {
        const assertion = parseJsonAssertion(text)
        const p = resolveContainedPath(ctx.projectRoot, assertion.path, "断言输入")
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
        const p = resolveContainedPath(ctx.projectRoot, pathArg(args), "断言输入")
        const stat = (() => {
          try {
            return lstatSync(p)
          } catch {
            return undefined
          }
        })()
        if (stat === undefined) return { verb: text, ok: false, detail: `文件不存在: ${p}` }
        if (stat.isSymbolicLink()) return { verb: text, ok: false, detail: `拒绝符号链接: ${p}` }
        if (verb === "file_nonempty" && !stat.isFile()) {
          return { verb: text, ok: false, detail: `不是普通文件: ${p}` }
        }
        if (verb === "file_nonempty" && stat.size === 0) {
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
