import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { basename, join } from "node:path"

export interface MarkdownDocument {
  readonly meta: Readonly<Record<string, string>>
  readonly body: string
}

/** Minimal frontmatter parser for harness markdown files (key: value lines). */
export function parseFrontmatter(text: string): MarkdownDocument {
  const normalized = text.replace(/\r\n/g, "\n")
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) return { meta: {}, body: normalized }
  const meta: Record<string, string> = {}
  for (const line of (match[1] ?? "").split("\n")) {
    const eq = line.indexOf(":")
    if (eq < 0) continue
    const key = line.slice(0, eq).trim()
    const raw = line.slice(eq + 1).trim()
    const value = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw
    if (key) meta[key] = value
  }
  return { meta, body: (match[2] ?? "").trimStart() }
}

export interface HarnessSkill {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly path: string
  readonly content: string
  readonly scope: "global" | "project"
}

export function readHarnessSkills(globalHome: string, projectDirectory: string): HarnessSkill[] {
  const out = new Map<string, HarnessSkill>()
  for (const [root, scope] of [
    [join(globalHome, "skills"), "global"],
    [join(projectDirectory, ".ai", "skills"), "project"],
  ] as const) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort()) {
      const file = join(root, entry, "SKILL.md")
      if (!existsSync(file) || !statSync(file).isFile()) continue
      const parsed = parseFrontmatter(readFileSync(file, "utf8"))
      const name = parsed.meta.name?.trim() || entry
      const description = parsed.meta.description?.trim()
      out.set(entry, {
        id: entry,
        name,
        ...(description ? { description } : {}),
        path: file,
        content: parsed.body,
        scope,
      })
    }
  }
  return [...out.values()]
}

export interface HarnessAgent {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly mode: "subagent" | "primary" | "all"
  readonly system: string
  readonly path: string
  readonly scope: "global" | "project"
}

export function readHarnessAgents(globalHome: string, projectDirectory: string): HarnessAgent[] {
  const out = new Map<string, HarnessAgent>()
  for (const [root, scope] of [
    [join(globalHome, "agents"), "global"],
    [join(projectDirectory, ".ai", "agents"), "project"],
  ] as const) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root).sort()) {
      if (!entry.endsWith(".md")) continue
      const file = join(root, entry)
      if (!statSync(file).isFile()) continue
      const parsed = parseFrontmatter(readFileSync(file, "utf8"))
      const mode = parsed.meta.mode
      // Project .ai/agents also stores memory notes; only real agent files carry agent frontmatter.
      if (mode !== "subagent" && mode !== "primary" && mode !== "all") continue
      if (!parsed.body.trim()) continue
      const id = basename(entry, ".md")
      out.set(id, {
        id,
        name: parsed.meta.name?.trim() || id,
        ...(parsed.meta.description?.trim() ? { description: parsed.meta.description.trim() } : {}),
        mode,
        system: parsed.body,
        path: file,
        scope,
      })
    }
  }
  return [...out.values()]
}
