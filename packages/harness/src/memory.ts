import path from "node:path"

/**
 * Native memory layout is intentionally aligned with OpenCode's existing personal workspace
 * (HomeMemoryPlugin): `<global.data>/files/memory/projects/<project>/`.
 *
 * Project AI knowledge is imported (copied, never deleted) from `<project>/.ai/` into that
 * global store so the repository stays pure. The legacy `.ai/` tree remains readable as an
 * optional project overlay, but new memory writes go to the global store.
 */
export interface MemoryLayout {
  readonly workspace: string
  readonly memory: string
  readonly projects: string
  readonly projectName: string
  readonly projectMemory: string
  readonly projectHarness: string
}

export function projectMemoryName(projectDirectory: string): string {
  const base = path.basename(path.resolve(projectDirectory)).replace(/[^A-Za-z0-9._-]+/g, "-")
  return base || "project"
}

export function memoryLayout(dataDirectory: string, projectDirectory: string): MemoryLayout {
  const workspace = path.join(dataDirectory, "files")
  const memory = path.join(workspace, "memory")
  const projects = path.join(memory, "projects")
  const projectName = projectMemoryName(projectDirectory)
  const projectMemory = path.join(projects, projectName)
  return {
    workspace,
    memory,
    projects,
    projectName,
    projectMemory,
    projectHarness: path.join(projectMemory, "harness"),
  }
}

const SKIP_DIRS = new Set(["state", ".git", "node_modules"])

export interface ExtractedMemory {
  readonly layout: MemoryLayout
  readonly copied: readonly string[]
  readonly skipped: readonly string[]
  readonly source: string
  readonly marker: string
}

/**
 * Copy a project's legacy `.ai/` documents into the global per-project memory folder.
 * Safe defaults: runtime state is skipped, existing global files are never overwritten,
 * and the project directory is read-only here.
 */
export async function extractProjectAiMemory(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
}): Promise<ExtractedMemory> {
  const fs = await import("node:fs/promises")
  const layout = memoryLayout(input.dataDirectory, input.projectDirectory)
  const source = path.join(input.projectDirectory, ".ai")
  const markerPath = path.join(layout.projectHarness, ".import.json")
  const copied: string[] = []
  const skipped: string[] = []

  const exists = await fs
    .stat(source)
    .then((stat) => stat.isDirectory())
    .catch(() => false)
  if (!exists) return { layout, copied, skipped, source, marker: markerPath }

  await fs.mkdir(layout.projectHarness, { recursive: true })
  const walk = async (dir: string, prefix = ""): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(path.join(dir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      const from = path.join(dir, entry.name)
      const to = path.join(layout.projectHarness, rel)
      const existing = await fs
        .stat(to)
        .then(() => true)
        .catch(() => false)
      if (existing) {
        skipped.push(rel)
        continue
      }
      await fs.mkdir(path.dirname(to), { recursive: true })
      await fs.copyFile(from, to)
      copied.push(rel)
    }
  }
  await walk(source)

  const marker = {
    projectDirectory: path.resolve(input.projectDirectory),
    source,
    updatedAt: new Date().toISOString(),
    copied,
    skipped,
  }
  await fs.writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, "utf8")
  return { layout, copied, skipped, source, marker: markerPath }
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
  const target = path.resolve(layout.projectMemory, input.relativePath)
  const root = path.resolve(layout.projectMemory) + path.sep
  if (!target.startsWith(root)) throw new Error(`memory path escapes project store: ${input.relativePath}`)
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
  const root = path.resolve(layout.projectMemory) + path.sep
  const target = path.resolve(layout.projectMemory, input.relativePath)
  if (!target.startsWith(root)) throw new Error(`memory path escapes project store: ${input.relativePath}`)
  const global = await fs.readFile(target, "utf8").catch(() => undefined)
  if (global !== undefined) return global
  // Legacy read-only fallback until the project .ai files are migrated.
  const legacy = path.resolve(input.projectDirectory, ".ai", input.relativePath)
  if (!path.resolve(legacy).startsWith(path.resolve(input.projectDirectory, ".ai") + path.sep)) return undefined
  return fs.readFile(legacy, "utf8").catch(() => undefined)
}
