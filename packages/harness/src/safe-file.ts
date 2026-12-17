import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs"
import { lstat, open } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"

/**
 * 受控文本文件读取（给 harness 文档、skills/agents 注册、管理台日志等不可信目录使用）。
 *
 * 审计要点：
 * - 目录本身或路径中任一组件是符号链接都拒绝，避免项目仓库里的 `.ai/foo -> /etc/passwd`
 *   或全局记忆目录被替换成符号链接后把根目录外文件读进工具输出/agent system prompt。
 * - 读取前按文件大小上限拒绝超大普通文件，避免单个巨型文档/日志在 `harness_docs list`、
 *   `memory search` 或服务端读取时造成内存放大 DoS；最后以 O_NOFOLLOW 打开并二次 fstat，
 *   降低 lstat 与 open 之间的替换竞态（父目录竞态仍由上层不信任目录边界约束）。
 * - 缺失、路径逃逸、符号链接、非普通文件、超限统一返回 rejected/missing，不把被拒输入当成功；
 *   调用方据此决定跳过或显式报错，不复制/回显文件内容。
 */
export const MAX_HARNESS_TEXT_FILE_BYTES = 4 * 1024 * 1024

export type SafeTextReadResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: "missing" | "unsafe" }

const MISSING: SafeTextReadResult = { ok: false, reason: "missing" }
const UNSAFE: SafeTextReadResult = { ok: false, reason: "unsafe" }

function splitRelativePath(relativePath: string): string[] | undefined {
  if (relativePath.includes("\0")) return undefined
  let normalized = relativePath.replace(/\\/g, "/")
  while (normalized.startsWith("./")) normalized = normalized.slice(2)
  if (normalized === "" || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return undefined
  const parts = normalized.split("/")
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined
  return parts
}

function resolveTarget(root: string, parts: readonly string[]): { rootPath: string; target: string } | undefined {
  const rootPath = resolve(root)
  const target = resolve(rootPath, ...parts)
  const rel = relative(rootPath, target)
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined
  return { rootPath, target }
}

function isContainmentError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false
  const code = (error as { code?: unknown }).code
  return code === "ELOOP"
}

/** 异步读取 root 内的普通文本文件；缺失返回 missing，任何越界/符号链接/超限/非普通文件返回 unsafe。 */
export async function readTextFileWithinResult(
  root: string,
  relativePath: string,
  maxBytes = MAX_HARNESS_TEXT_FILE_BYTES,
): Promise<SafeTextReadResult> {
  const parts = splitRelativePath(relativePath)
  if (parts === undefined) return UNSAFE
  const resolved = resolveTarget(root, parts)
  if (resolved === undefined) return UNSAFE
  const rootStat = await lstat(resolved.rootPath).catch(() => undefined)
  if (rootStat === undefined) return MISSING
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return UNSAFE
  let current = resolved.rootPath
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!)
    const stat = await lstat(current).catch(() => undefined)
    if (stat === undefined) return MISSING
    if (stat.isSymbolicLink()) return UNSAFE
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return MISSING
      continue
    }
    if (!stat.isFile()) return UNSAFE
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(resolved.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = await handle.stat()
    if (!opened.isFile() || opened.size > maxBytes) return UNSAFE
    const buffer = Buffer.allocUnsafe(opened.size)
    let offset = 0
    while (offset < opened.size) {
      const { bytesRead } = await handle.read(buffer, offset, opened.size - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return { ok: true, content: buffer.subarray(0, offset).toString("utf8") }
  } catch (error) {
    if (isContainmentError(error)) return UNSAFE
    const code = error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined
    if (code === "ENOENT" || code === "ENOTDIR") return MISSING
    return UNSAFE
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

export async function readTextFileWithin(
  root: string,
  relativePath: string,
  maxBytes = MAX_HARNESS_TEXT_FILE_BYTES,
): Promise<string | undefined> {
  const result = await readTextFileWithinResult(root, relativePath, maxBytes)
  return result.ok ? result.content : undefined
}

/** 同步版本供 registry 等同步 API 使用；语义与异步版一致（拒绝符号链接/越界/超限/非普通文件）。 */
export function readTextFileWithinSync(
  root: string,
  relativePath: string,
  maxBytes = MAX_HARNESS_TEXT_FILE_BYTES,
): string | undefined {
  const parts = splitRelativePath(relativePath)
  if (parts === undefined) return undefined
  const resolved = resolveTarget(root, parts)
  if (resolved === undefined) return undefined
  let rootStat
  try {
    rootStat = lstatSync(resolved.rootPath)
  } catch {
    return undefined
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined
  let current = resolved.rootPath
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      return undefined
    }
    if (stat.isSymbolicLink()) return undefined
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return undefined
      continue
    }
    if (!stat.isFile()) return undefined
  }
  let fd: number | undefined
  try {
    fd = openSync(resolved.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.size > maxBytes) return undefined
    const buffer = Buffer.allocUnsafe(opened.size)
    let offset = 0
    while (offset < opened.size) {
      const bytesRead = readSync(fd, buffer, offset, opened.size - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return buffer.subarray(0, offset).toString("utf8")
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** 同步判断 root 是否存在且本身不是符号链接的普通目录（用于避免 readdir 跟随被替换的根）。 */
export function isPlainDirectorySync(root: string): boolean {
  try {
    const stat = lstatSync(root)
    return !stat.isSymbolicLink() && stat.isDirectory()
  } catch {
    return false
  }
}
