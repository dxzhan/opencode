import { defaultHarnessBundle } from "./default-bundle.js"

/**
 * Native harness roots. Global `~/.ai` is the shared baseline; a project's `<dir>/.ai`
 * overlays it with project-specific parameters, rules and knowledge. Both layers keep
 * their existing on-disk format so external tools can still inspect it.
 */
export interface HarnessRoots {
  readonly global: string
  readonly project: string
}

export interface HarnessFile {
  readonly path: string
  readonly scope: "global" | "project"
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

export function resolveHarnessRoots(projectDirectory: string, env: NodeJS.ProcessEnv = process.env): HarnessRoots {
  return {
    global: harnessHome(env),
    project: `${projectDirectory.replace(/\/+$/, "")}/.ai`,
  }
}

let cachedDefaults: Readonly<Record<string, string>> | undefined

export async function defaultHarnessFiles(): Promise<Readonly<Record<string, string>>> {
  if (cachedDefaults) return cachedDefaults
  const { gunzipSync } = await import("node:zlib")
  const text = gunzipSync(Buffer.from(defaultHarnessBundle, "base64")).toString("utf8")
  cachedDefaults = JSON.parse(text) as Readonly<Record<string, string>>
  return cachedDefaults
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
  const path = await import("node:path")
  const out: Array<{ path: string; absolute: string; content: string }> = []
  async function walk(dir: string, prefix = "") {
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => [] as Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>)
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, rel)
      else if (entry.isFile()) out.push({ path: rel, absolute: full, content: await fs.readFile(full, "utf8") })
    }
  }
  await walk(root)
  return out
}

/**
 * Two-level view: project `<dir>/.ai` wins on the same relative path, otherwise the global
 * `~/.ai` file is inherited. Runtime state (`state/`, `.git/`) is intentionally ignored.
 */
export async function listHarnessFiles(
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HarnessFile[]> {
  const roots = resolveHarnessRoots(projectDirectory, env)
  const merged = new Map<string, HarnessFile>()
  for (const file of await readTree(roots.global)) {
    if (file.path.startsWith("state/") || file.path.startsWith(".git/")) continue
    merged.set(file.path, { ...file, scope: "global" })
  }
  for (const file of await readTree(roots.project)) {
    if (file.path.startsWith("state/") || file.path.startsWith(".git/")) continue
    merged.set(file.path, { ...file, scope: "project" })
  }
  return [...merged.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export async function readHarnessDocument(
  relativePath: string,
  projectDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HarnessFile | undefined> {
  const roots = resolveHarnessRoots(projectDirectory, env)
  const fs = await import("node:fs/promises")
  const path = await import("node:path")
  for (const scope of ["project", "global"] as const) {
    const base = scope === "project" ? roots.project : roots.global
    const absolute = path.join(base, relativePath)
    const content = await fs.readFile(absolute, "utf8").catch(() => undefined)
    if (content !== undefined) return { path: relativePath, scope, absolute, content }
  }
  return undefined
}
