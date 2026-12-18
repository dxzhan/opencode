import { createHash } from "node:crypto"
import path from "node:path"
import {
  claimProjectMemoryOwner,
  projectHarnessRoot,
  projectMemoryKey,
  projectMemoryName,
  projectMemoryRoot,
} from "./project-paths.js"

export { claimProjectMemoryOwner, projectMemoryKey, projectMemoryName }

/**
 * Native memory layout is intentionally aligned with OpenCode's existing personal workspace
 * (HomeMemoryPlugin): `<global.data>/files/memory/projects/<project>/`.
 *
 * Project AI knowledge is imported (copied, never deleted) from `<project>/.ai/` into the
 * `<project>/harness/` subtree of that global store so the repository stays pure. The legacy
 * `.ai/` tree remains readable as an optional project overlay, but new memory writes go to the
 * global store.
 */
export interface MemoryLayout {
  readonly workspace: string
  readonly memory: string
  readonly projects: string
  readonly projectName: string
  readonly projectMemory: string
  readonly projectHarness: string
}

export function memoryLayout(dataDirectory: string, projectDirectory: string): MemoryLayout {
  const workspace = path.join(dataDirectory, "files")
  const memory = path.join(workspace, "memory")
  const projects = path.join(memory, "projects")
  const projectName = projectMemoryKey(dataDirectory, projectDirectory)
  const projectMemory = projectMemoryRoot(dataDirectory, projectDirectory)
  return {
    workspace,
    memory,
    projects,
    projectName,
    projectMemory,
    projectHarness: projectHarnessRoot(dataDirectory, projectDirectory),
  }
}

const SKIP_DIRS = new Set(["state", ".git", "node_modules"])
const IMPORT_MARKER = ".import.json"

export function memoryImportManifestPath(layout: MemoryLayout): string {
  return path.join(layout.projectHarness, IMPORT_MARKER)
}

export type MemoryImportStatus = "copied" | "unchanged" | "conflict"

export interface MemoryImportEntry {
  readonly path: string
  readonly source: string
  readonly target: string
  readonly sourceSha256: string
  readonly targetSha256: string
  /** Canonical hash of the global copy; equal to the source hash unless status is conflict. */
  readonly sha256: string
  readonly sourceSize: number
  readonly size: number
  readonly status: MemoryImportStatus
}

export interface MemoryImportManifest {
  readonly schemaVersion: 1
  readonly projectDirectory: string
  readonly source: string
  readonly target: string
  readonly updatedAt: string
  readonly copied: readonly string[]
  readonly skipped: readonly string[]
  readonly unchanged: readonly string[]
  readonly conflicts: readonly string[]
  readonly entries: readonly MemoryImportEntry[]
}

export interface ExtractedMemory {
  readonly layout: MemoryLayout
  readonly copied: readonly string[]
  readonly skipped: readonly string[]
  readonly unchanged: readonly string[]
  readonly conflicts: readonly string[]
  readonly source: string
  readonly marker: string
  readonly manifest: MemoryImportManifest
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex")

interface WalkedFile {
  readonly path: string
  readonly absolute: string
  readonly size: number
  readonly mtimeMs: number
}

async function walkFiles(input: {
  readonly root: string
  readonly skipDirs?: ReadonlySet<string>
  readonly skip?: (relativePath: string) => boolean
}): Promise<WalkedFile[]> {
  const fs = await import("node:fs/promises")
  const rootStat = await fs.lstat(input.root).catch(() => undefined)
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return []
  const out: WalkedFile[] = []
  const walk = async (dir: string, prefix = ""): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (input.skipDirs?.has(entry.name)) continue
        await walk(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      if (input.skip?.(rel)) continue
      const absolute = path.join(dir, entry.name)
      const stat = await fs.stat(absolute).catch(() => undefined)
      if (!stat?.isFile()) continue
      out.push({ path: rel, absolute, size: stat.size, mtimeMs: stat.mtimeMs })
    }
  }
  await walk(input.root)
  return out
}

function resolveInside(root: string, relativePath: string, label: string): string {
  if (relativePath.includes("\0")) throw new Error(`${label}: ${relativePath}`)
  if (path.isAbsolute(relativePath)) throw new Error(`${label}: ${relativePath}`)
  const resolvedRoot = path.resolve(root)
  const target = path.resolve(resolvedRoot, relativePath)
  if (target === resolvedRoot || !target.startsWith(resolvedRoot + path.sep))
    throw new Error(`${label}: ${relativePath}`)
  return target
}

/**
 * Reject a symlinked root or any existing symlink beneath root so global memory cannot read/write
 * outside its workspace. 检查根目录本身同样重要：若 `<projectMemory>`（或 legacy `.ai`）被替换成
 * 指向外部的符号链接，只检查子路径会顺着根符号链接逃逸。
 */
async function assertNoSymlinkInPath(root: string, target: string): Promise<void> {
  const fs = await import("node:fs/promises")
  const resolvedRoot = path.resolve(root)
  const resolvedTarget = path.resolve(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`memory path escapes project store: ${target}`)
  const rootStat = await fs.lstat(resolvedRoot).catch(() => undefined)
  if (rootStat?.isSymbolicLink()) throw new Error(`memory path cannot traverse symlink: ${relative}`)
  if (rootStat !== undefined && !rootStat.isDirectory())
    throw new Error(`memory root is not a directory: ${resolvedRoot}`)
  let current = resolvedRoot
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part)
    const stat = await fs.lstat(current).catch(() => undefined)
    if (stat === undefined) return
    if (stat.isSymbolicLink()) throw new Error(`memory path cannot traverse symlink: ${relative}`)
    if (!stat.isDirectory() && current !== resolvedTarget)
      throw new Error(`memory path parent is not a directory: ${relative}`)
  }
}

function isImportMarkerRelative(layout: MemoryLayout, relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/")
  const markerRelative = path.relative(layout.projectMemory, memoryImportManifestPath(layout)).split(path.sep).join("/")
  return normalized === markerRelative || path.posix.basename(normalized) === IMPORT_MARKER
}

/**
 * Copy a project's legacy `.ai/` documents into the global per-project memory folder.
 * Safe defaults: runtime state is skipped, existing global files are never overwritten,
 * identical duplicates are left untouched, content conflicts are recorded in the manifest,
 * and the project directory is read-only here.
 */
export async function extractProjectAiMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
}): Promise<ExtractedMemory> {
  const fs = await import("node:fs/promises")
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const source = path.join(input.projectDirectory, ".ai")
  const markerPath = memoryImportManifestPath(layout)
  const copied: string[] = []
  const skipped: string[] = []
  const unchanged: string[] = []
  const conflicts: string[] = []
  const entries: MemoryImportEntry[] = []

  const sourceStat = await fs.lstat(source).catch(() => undefined)
  const exists = sourceStat !== undefined && sourceStat.isDirectory() && !sourceStat.isSymbolicLink()
  if (!exists) {
    const manifest: MemoryImportManifest = {
      schemaVersion: 1,
      projectDirectory: path.resolve(input.projectDirectory),
      source,
      target: layout.projectHarness,
      updatedAt: new Date().toISOString(),
      copied,
      skipped,
      unchanged,
      conflicts,
      entries,
    }
    return { layout, copied, skipped, unchanged, conflicts, source, marker: markerPath, manifest }
  }

  await assertNoSymlinkInPath(layout.projectMemory, layout.projectHarness)
  await fs.mkdir(layout.projectHarness, { recursive: true })
  const walk = async (dir: string, prefix = ""): Promise<void> => {
    const dirEntries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      const from = path.join(dir, entry.name)
      const to = path.join(layout.projectHarness, rel)
      await assertNoSymlinkInPath(layout.projectMemory, to)
      const sourceBytes = await fs.readFile(from)
      const sourceSha256 = sha256(sourceBytes)
      const existing = await fs
        .readFile(to)
        .then((bytes) => bytes)
        .catch(() => undefined)
      if (existing !== undefined) {
        const targetSha256 = sha256(existing)
        const status: MemoryImportStatus = targetSha256 === sourceSha256 ? "unchanged" : "conflict"
        skipped.push(rel)
        if (status === "unchanged") unchanged.push(rel)
        else conflicts.push(rel)
        entries.push({
          path: rel,
          source: from,
          target: to,
          sourceSha256,
          targetSha256,
          sha256: targetSha256,
          sourceSize: sourceBytes.length,
          size: existing.length,
          status,
        })
        continue
      }
      await fs.mkdir(path.dirname(to), { recursive: true })
      await fs.copyFile(from, to)
      copied.push(rel)
      entries.push({
        path: rel,
        source: from,
        target: to,
        sourceSha256,
        targetSha256: sourceSha256,
        sha256: sourceSha256,
        sourceSize: sourceBytes.length,
        size: sourceBytes.length,
        status: "copied",
      })
    }
  }
  await walk(source)

  const manifest: MemoryImportManifest = {
    schemaVersion: 1,
    projectDirectory: path.resolve(input.projectDirectory),
    source,
    target: layout.projectHarness,
    updatedAt: new Date().toISOString(),
    copied,
    skipped,
    unchanged,
    conflicts,
    entries,
  }
  await assertNoSymlinkInPath(layout.projectMemory, markerPath)
  await fs.writeFile(markerPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
  return { layout, copied, skipped, unchanged, conflicts, source, marker: markerPath, manifest }
}

/** Write/read helpers for native tools: all new writes stay outside the project tree. */
export async function writeProjectMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly relativePath: string
  readonly content: string
}): Promise<string> {
  const fs = await import("node:fs/promises")
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const target = resolveInside(layout.projectMemory, input.relativePath, "memory path escapes project store")
  if (path.resolve(target) === path.resolve(memoryImportManifestPath(layout)))
    throw new Error(`cannot overwrite extracted memory manifest: ${input.relativePath}`)
  await assertNoSymlinkInPath(layout.projectMemory, target)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, input.content, "utf8")
  return target
}

export async function readProjectMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly relativePath: string
}): Promise<string | undefined> {
  const fs = await import("node:fs/promises")
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const target = resolveInside(layout.projectMemory, input.relativePath, "memory path escapes project store")
  await assertNoSymlinkInPath(layout.projectMemory, target)
  const global = await fs.readFile(target, "utf8").catch(() => undefined)
  if (global !== undefined) return global
  // Legacy read-only fallback until the project .ai files are migrated.
  const legacyRoot = path.resolve(input.projectDirectory, ".ai")
  const legacy = path.resolve(legacyRoot, input.relativePath)
  if (legacy === legacyRoot || !legacy.startsWith(legacyRoot + path.sep)) return undefined
  await assertNoSymlinkInPath(legacyRoot, legacy)
  return fs.readFile(legacy, "utf8").catch(() => undefined)
}

export interface ProjectMemoryEntry {
  readonly path: string
  readonly source: "global" | "legacy"
  readonly absolutePath: string
  readonly size: number
  readonly updatedAt: string
}

export async function listProjectMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly path?: string
}): Promise<ProjectMemoryEntry[]> {
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const filter = input.path === undefined ? undefined : normalizeFilter(layout, input.path)
  const globalFiles = await walkFiles({
    root: layout.projectMemory,
    skip: (relativePath) => isImportMarkerRelative(layout, relativePath),
  })
  const legacyRoot = path.join(input.projectDirectory, ".ai")
  const legacyFiles = await walkFiles({
    root: legacyRoot,
    skipDirs: SKIP_DIRS,
    skip: (relativePath) => isImportMarkerRelative(layout, relativePath),
  })
  const merged = new Map<string, ProjectMemoryEntry>()
  for (const file of globalFiles) {
    merged.set(file.path, {
      path: file.path,
      source: "global",
      absolutePath: file.absolute,
      size: file.size,
      updatedAt: new Date(file.mtimeMs).toISOString(),
    })
  }
  for (const file of legacyFiles) {
    if (merged.has(file.path)) continue
    merged.set(file.path, {
      path: file.path,
      source: "legacy",
      absolutePath: file.absolute,
      size: file.size,
      updatedAt: new Date(file.mtimeMs).toISOString(),
    })
  }
  return [...merged.values()]
    .filter((entry) => filter === undefined || matchesPathFilter(entry.path, filter))
    .sort((a, b) => a.path.localeCompare(b.path))
}

export interface ProjectMemoryMatch {
  readonly path: string
  readonly source: "global" | "legacy"
  readonly absolutePath: string
  readonly line: number
  readonly snippet: string
}

function normalizeFilter(layout: MemoryLayout, relativePath: string): string {
  resolveInside(layout.projectMemory, relativePath, "memory path escapes project store")
  return relativePath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
}

function matchesPathFilter(relativePath: string, filter: string): boolean {
  return relativePath === filter || relativePath.startsWith(`${filter}/`)
}

function snippetAround(content: string, query: string, radius = 200): { line: number; snippet: string } {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const lower = content.toLowerCase()
  const indexes = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0)
  if (indexes.length === 0) return { line: 1, snippet: content.slice(0, radius).trim() }
  const index = Math.min(...indexes)
  const start = Math.max(0, index - radius)
  const end = Math.min(content.length, index + radius)
  const line = content.slice(0, index).split("\n").length
  const snippet = `${start > 0 ? "…" : ""}${content.slice(start, end).trim()}${end < content.length ? "…" : ""}`
  return { line, snippet }
}

export async function searchProjectMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly query: string
  readonly path?: string
}): Promise<ProjectMemoryMatch[]> {
  const fs = await import("node:fs/promises")
  const terms = input.query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (terms.length === 0) return []
  const entries = await listProjectMemory({
    dataDirectory: input.dataDirectory,
    projectDirectory: input.projectDirectory,
    ...(input.path === undefined ? {} : { path: input.path }),
  })
  const matches: ProjectMemoryMatch[] = []
  for (const entry of entries) {
    const content = await fs.readFile(entry.absolutePath, "utf8").catch(() => undefined)
    if (content === undefined) continue
    const haystack = `${entry.path}\n${content}`.toLowerCase()
    if (!terms.every((term) => haystack.includes(term))) continue
    const located = snippetAround(content, input.query)
    matches.push({
      path: entry.path,
      source: entry.source,
      absolutePath: entry.absolutePath,
      line: located.line,
      snippet: located.snippet,
    })
  }
  return matches
}

export async function deleteProjectMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly relativePath: string
}): Promise<string> {
  const fs = await import("node:fs/promises")
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const target = resolveInside(layout.projectMemory, input.relativePath, "memory path escapes project store")
  if (path.resolve(target) === path.resolve(memoryImportManifestPath(layout)))
    throw new Error(`cannot delete extracted memory manifest: ${input.relativePath}`)
  await assertNoSymlinkInPath(layout.projectMemory, target)
  const stat = await fs.lstat(target).catch(() => undefined)
  if (!stat) throw new Error(`memory not found in global store: ${input.relativePath}`)
  if (!stat.isFile()) throw new Error(`memory delete expects a file: ${input.relativePath}`)
  await fs.unlink(target)
  return target
}
