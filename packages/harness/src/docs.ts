import { listHarnessFiles, readHarnessDocument, resolveHarnessRoots } from "./bootstrap.js"

export type HarnessDocCategory = "rules" | "best-practices" | "feedback"
export type HarnessDocKind = HarnessDocCategory | "all"

export interface HarnessDocEntry {
  readonly kind: HarnessDocCategory | "other"
  readonly path: string
  readonly scope: "global" | "project"
  readonly source: "global" | "project"
  readonly root: string
  readonly absolutePath: string
  readonly content?: string
  readonly snippet?: string
}

export interface ListHarnessDocsInput {
  readonly projectDirectory: string
  readonly kind?: HarnessDocKind
  readonly query?: string
  readonly includeContent?: boolean
  readonly env?: NodeJS.ProcessEnv
}

export interface ReadHarnessDocInput {
  readonly projectDirectory: string
  readonly path: string
  readonly env?: NodeJS.ProcessEnv
}

const RULE_AGENT_FILES = new Set(["decisions.md", "failure-modes.md", "unknowns.md", "project.md"])

/** Map a harness-relative path to the three queryable knowledge categories. */
export function classifyHarnessPath(relativePath: string): HarnessDocCategory | undefined {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "")
  if (normalized.startsWith("memory/feedback/") || normalized.startsWith("feedback/")) return "feedback"
  if (
    normalized.startsWith("playbooks/") ||
    normalized.startsWith("memory/reference/") ||
    normalized.startsWith("harness/topics/") ||
    normalized.startsWith("harness/candidates/") ||
    normalized.startsWith("best-practices/") ||
    normalized.startsWith("best_practices/")
  )
    return "best-practices"
  if (
    normalized === "rule.md" ||
    normalized === "STACKS.md" ||
    normalized.startsWith("harness/") ||
    normalized.startsWith("stacks/") ||
    normalized.startsWith("rules/")
  )
    return "rules"
  if (normalized.startsWith("agents/")) {
    const name = normalized.slice("agents/".length)
    if (!name.includes("/") && RULE_AGENT_FILES.has(name)) return "rules"
  }
  return undefined
}

function safeRelativePath(input: string): string | undefined {
  const normalized = input.replace(/\\/g, "/").replace(/^\.\//, "")
  if (!normalized || normalized.startsWith("/")) return undefined
  const segments = normalized.split("/")
  if (segments.some((segment) => segment === ".." || segment === "")) return undefined
  return normalized
}

function matchesQuery(entry: { path: string; content: string }, query: string): boolean {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  if (terms.length === 0) return true
  const haystack = `${entry.path}\n${entry.content}`.toLowerCase()
  return terms.every((term) => haystack.includes(term))
}

export function excerpt(content: string, query: string, radius = 240): string {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
  const lower = content.toLowerCase()
  const hit = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0)
  if (hit.length === 0) return content.slice(0, radius).trim()
  const start = Math.max(0, Math.min(...hit) - radius)
  const end = Math.min(content.length, Math.min(...hit) + radius)
  return `${start > 0 ? "…" : ""}${content.slice(start, end).trim()}${end < content.length ? "…" : ""}`
}

/**
 * List queryable harness documents from global `~/.ai` and project `<dir>/.ai`.
 * `listHarnessFiles` already resolves project overrides for identical relative paths.
 */
export async function listHarnessDocs(input: ListHarnessDocsInput): Promise<HarnessDocEntry[]> {
  const env = input.env ?? process.env
  const roots = resolveHarnessRoots(input.projectDirectory, env)
  const kind = input.kind ?? "all"
  const query = input.query?.trim()
  const files = await listHarnessFiles(input.projectDirectory, env)
  const out: HarnessDocEntry[] = []
  for (const file of files) {
    const category = classifyHarnessPath(file.path)
    if (category === undefined) continue
    if (kind !== "all" && category !== kind) continue
    if (query && !matchesQuery({ path: file.path, content: file.content }, query)) continue
    const root = file.scope === "project" ? roots.project : roots.global
    out.push({
      kind: category,
      path: file.path,
      scope: file.scope,
      source: file.scope,
      root,
      absolutePath: file.absolute,
      ...(input.includeContent ? { content: file.content } : {}),
      ...(query && !input.includeContent ? { snippet: excerpt(file.content, query) } : {}),
    })
  }
  return out
}

/** Read one harness document with project-over-global precedence. */
export async function readHarnessDoc(input: ReadHarnessDocInput): Promise<HarnessDocEntry | undefined> {
  const env = input.env ?? process.env
  const relativePath = safeRelativePath(input.path)
  if (!relativePath) return undefined
  const roots = resolveHarnessRoots(input.projectDirectory, env)
  const document = await readHarnessDocument(relativePath, input.projectDirectory, env)
  if (!document) return undefined
  const root = document.scope === "project" ? roots.project : roots.global
  return {
    kind: classifyHarnessPath(document.path) ?? "other",
    path: document.path,
    scope: document.scope,
    source: document.scope,
    root,
    absolutePath: document.absolute,
    content: document.content,
  }
}
