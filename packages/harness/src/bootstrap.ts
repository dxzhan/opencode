import path from "node:path"
import { gunzipSync } from "node:zlib"
import { defaultHarnessBundle } from "./default-bundle.js"
import { legacyProjectHarnessRoot, projectHarnessRoot } from "./project-paths.js"
import { isPlainDirectorySync, readTextFileWithin, readTextFileWithinResult } from "./safe-file.js"

/**
 * 旧默认可执行资产前缀：新部署只物化覆盖层，不默认下发旧脚本/门禁；老部署已有文件只读兼容。
 * 该列表是 sync/registry/docs 回退的统一来源，新增原生化能力后在此扩展并写测试。
 */
export const AI_LEGACY_DEFAULT_PREFIXES = ["scripts/", "engine/", "adapters/", "gates/", "tools/"] as const

export function isLegacyDefaultPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "")
  return AI_LEGACY_DEFAULT_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

/**
 * Native harness roots. Global `~/.ai` is the shared baseline; project-specific
 * parameters, rules, skills and knowledge live in the official OpenCode project
 * memory workspace `<global.data>/files/memory/projects/<project>/harness/`.
 *
 * `<project>/.ai` is kept only as a read-only legacy fallback for projects that
 * predate the project-memory migration. It is never written back to by harness.
 */
export interface HarnessRoots {
  readonly global: string
  /** 官方项目记忆 overlay 根（唯一真源，可写）。 */
  readonly project: string
  /** 旧 `<project>/.ai`：只读回退层。 */
  readonly legacy: string
  readonly dataDirectory: string
}

export interface HarnessFile {
  readonly path: string
  readonly scope: "global" | "project"
  /** 实际读取来源根目录：global ~/.ai、官方项目记忆 harness 或旧 legacy .ai。 */
  readonly root: string
  /** true 表示内容来自旧 `<project>/.ai` 只读回退层。 */
  readonly legacy: boolean
  readonly absolute: string
  readonly content: string
}

export interface BootstrapResult {
  readonly created: boolean
  readonly root: string
  readonly files: number
}

export function harnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.OPENCODE_HARNESS_HOME?.trim()
  if (explicit) return explicit
  const home = (env.HOME || env.USERPROFILE || "").trim().replace(/\/+$/, "")
  return home ? `${home}/.ai` : ".ai"
}

/**
 * 解析 OpenCode 全局数据目录，用于在调用方未显式传 `global.data` 时保持只读查询可用。
 * 约定与 packages/util `roots("opencode")` 一致：`XDG_DATA_HOME || HOME/.local/share` + `/opencode`。
 */
export function harnessDataDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_DATA_HOME?.trim()
  const home = (env.HOME || env.USERPROFILE || "").trim().replace(/\/+$/, "")
  if (xdg) return path.join(xdg, "opencode")
  if (home) return path.join(home, ".local", "share", "opencode")
  return path.resolve("opencode-data")
}

export function resolveHarnessRoots(
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  dataDirectory?: string,
): HarnessRoots {
  const resolvedData = path.resolve(dataDirectory ?? harnessDataDirectory(env))
  return {
    global: harnessHome(env),
    project: projectHarnessRoot(resolvedData, projectDirectory),
    legacy: legacyProjectHarnessRoot(projectDirectory),
    dataDirectory: resolvedData,
  }
}

let cachedDefaults: Readonly<Record<string, string>> | undefined

/** 同步读取内嵌默认 bundle（供只读回退/同步函数使用；只在首次解压并缓存）。 */
export function defaultHarnessFilesSync(): Readonly<Record<string, string>> {
  if (cachedDefaults) return cachedDefaults
  const text = gunzipSync(Buffer.from(defaultHarnessBundle, "base64")).toString("utf8")
  cachedDefaults = JSON.parse(text) as Readonly<Record<string, string>>
  return cachedDefaults
}

export async function defaultHarnessFiles(): Promise<Readonly<Record<string, string>>> {
  return defaultHarnessFilesSync()
}

/** 只返回仍需要物化到 ~/.ai 的覆盖层默认文件（排除旧脚本/门禁等可执行目录）。 */
export function materializedDefaultFilesSync(
  defaults: Readonly<Record<string, string>> = defaultHarnessFilesSync(),
): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(defaults).filter(([relative]) => !isLegacyDefaultPath(relative)))
}

export async function materializedDefaultFiles(
  defaults?: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>>> {
  return materializedDefaultFilesSync(defaults ?? defaultHarnessFilesSync())
}

/** Create the global `~/.ai` tree from built-in defaults only when the directory is absent. */
export async function ensureHarnessHome(root: string): Promise<BootstrapResult> {
  const fs = await import("node:fs/promises")
  const path = await import("node:path")
  const existing = await fs
    .stat(root)
    .then((stat) => stat.isDirectory())
    .catch(() => false)
  if (existing) return { created: false, root, files: 0 }

  const files = await defaultHarnessFiles()
  const parent = path.dirname(root)
  const temp = `${root}.bootstrap-${crypto.randomUUID()}`
  await fs.mkdir(parent, { recursive: true })
  await fs.mkdir(temp, { recursive: true })
  try {
    for (const [rel, content] of Object.entries(files)) {
      const target = path.join(temp, rel)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, content, { encoding: "utf8", mode: 0o755 })
    }
    try {
      await fs.rename(temp, root)
      return { created: true, root, files: Object.keys(files).length }
    } catch (error) {
      // Another process may have bootstrapped concurrently; keep theirs.
      const raced = await fs
        .stat(root)
        .then((stat) => stat.isDirectory())
        .catch(() => false)
      if (raced) return { created: false, root, files: 0 }
      throw error
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true }).catch(() => {})
  }
}

async function readTree(root: string): Promise<Array<{ path: string; absolute: string; content: string }>> {
  const fs = await import("node:fs/promises")
  if (!isPlainDirectorySync(root)) return []
  const out: Array<{ path: string; absolute: string; content: string }> = []
  async function walk(dir: string, prefix = "") {
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => [] as Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>)
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, rel)
      else if (entry.isFile()) {
        // 逐文件重新校验符号链接与大小上限，避免读取巨型文档/竞态替换成符号链接时放大或越界。
        const content = await readTextFileWithin(root, rel)
        if (content !== undefined) out.push({ path: rel, absolute: full, content })
      }
    }
  }
  await walk(root)
  return out
}

/**
 * Three-layer precedence (lowest → highest):
 * 1. global `~/.ai` (or embedded default fallback when `~/.ai` is absent)
 * 2. legacy project `<project>/.ai` (read-only fallback for un-migrated projects)
 * 3. official project memory overlay `<global.data>/files/memory/projects/<project>/harness/`
 *
 * Runtime state (`state/`, `.git/`) is intentionally ignored. Legacy `.ai` still overrides
 * global so existing un-migrated projects retain their project layer, but once the same
 * relative path exists in the official project overlay the official file always wins.
 */
export async function listHarnessFiles(
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  dataDirectory?: string,
): Promise<HarnessFile[]> {
  const roots = resolveHarnessRoots(projectDirectory, env, dataDirectory)
  const merged = new Map<string, HarnessFile>()
  const globalFiles = await readTree(roots.global)
  if (globalFiles.length === 0) {
    // ~/.ai 尚未初始化或只读不可读：使用内嵌覆盖层默认文件做只读回退，仍允许项目层覆盖。
    for (const [relativePath, content] of Object.entries(materializedDefaultFilesSync())) {
      if (relativePath.startsWith("state/") || relativePath.startsWith(".git/")) continue
      merged.set(relativePath, {
        path: relativePath,
        scope: "global",
        root: roots.global,
        legacy: false,
        absolute: `${roots.global}/${relativePath}`,
        content,
      })
    }
  } else {
    for (const file of globalFiles) {
      if (file.path.startsWith("state/") || file.path.startsWith(".git/")) continue
      merged.set(file.path, { ...file, scope: "global", root: roots.global, legacy: false })
    }
  }
  for (const file of await readTree(roots.legacy)) {
    if (file.path.startsWith("state/") || file.path.startsWith(".git/")) continue
    merged.set(file.path, { ...file, scope: "project", root: roots.legacy, legacy: true })
  }
  for (const file of await readTree(roots.project)) {
    if (file.path.startsWith("state/") || file.path.startsWith(".git/")) continue
    merged.set(file.path, { ...file, scope: "project", root: roots.project, legacy: false })
  }
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export async function readHarnessDocument(
  relativePath: string,
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  dataDirectory?: string,
): Promise<HarnessFile | undefined> {
  const roots = resolveHarnessRoots(projectDirectory, env, dataDirectory)
  const candidates = [
    { scope: "project" as const, base: roots.project, legacy: false },
    { scope: "project" as const, base: roots.legacy, legacy: true },
    { scope: "global" as const, base: roots.global, legacy: false },
  ]
  for (const candidate of candidates) {
    const absolute = path.join(candidate.base, relativePath)
    const result = await readTextFileWithinResult(candidate.base, relativePath)
    if (result.ok)
      return {
        path: relativePath,
        scope: candidate.scope,
        root: candidate.base,
        legacy: candidate.legacy,
        absolute,
        content: result.content,
      }
    // 高优先级层若命中符号链接/越界/超限等不安全路径，直接 fail-closed，不静默回退到下层掩盖篡改。
    if (result.reason === "unsafe") return undefined
  }
  // 磁盘缺失/只读时回退内嵌默认覆盖层，避免无 ~/.ai 部署能力空缺；不写回磁盘。
  const embedded = materializedDefaultFilesSync()[relativePath]
  if (embedded !== undefined) {
    return {
      path: relativePath,
      scope: "global",
      root: roots.global,
      legacy: false,
      absolute: path.join(roots.global, relativePath),
      content: embedded,
    }
  }
  return undefined
}
