import { existsSync, readdirSync } from "node:fs"
import { basename, join } from "node:path"
import { materializedDefaultFilesSync } from "./bootstrap.js"
import { legacyProjectHarnessRoot, projectHarnessRoot } from "./project-paths.js"
import { isPlainDirectorySync, readTextFileWithinSync } from "./safe-file.js"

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

/**
 * 读取 skills 三层来源：global `~/.ai/skills` → 旧项目 `.ai/skills`（只读回退）→
 * 官方项目记忆 `<global.data>/files/memory/projects/<project>/harness/skills`（唯一真源，覆盖前者）。
 * `dataDirectory` 省略时保持旧行为（只读 global + legacy `.ai`），避免测试/外部调用误扫真实用户数据目录；
 * 生产插件始终传入 `global.data`。
 */
export function readHarnessSkills(
  globalHome: string,
  projectDirectory: string,
  dataDirectory?: string,
): HarnessSkill[] {
  const out = new Map<string, HarnessSkill>()
  const roots: Array<readonly [string, "global" | "project"]> = [
    [join(globalHome, "skills"), "global"],
    [join(legacyProjectHarnessRoot(projectDirectory), "skills"), "project"],
  ]
  if (dataDirectory !== undefined) {
    roots.push([join(projectHarnessRoot(dataDirectory, projectDirectory), "skills"), "project"])
  }
  for (const [root, scope] of roots) {
    if (!isPlainDirectorySync(root)) continue
    for (const entry of readdirSync(root).sort()) {
      const content = readTextFileWithinSync(root, `${entry}/SKILL.md`)
      if (content === undefined) continue
      const file = join(root, entry, "SKILL.md")
      const parsed = parseFrontmatter(content)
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
  // ~/.ai 缺失/只读时回退内嵌默认 skills；已存在的项目/用户同名 skill 优先（不覆盖 out 已有项）。
  if (!existsSync(join(globalHome, "skills"))) {
    for (const [relativePath, content] of Object.entries(materializedDefaultFilesSync())) {
      const match = /^skills\/([^/]+)\/SKILL\.md$/.exec(relativePath)
      if (!match) continue
      const id = match[1]!
      if (out.has(id)) continue
      const parsed = parseFrontmatter(content)
      const description = parsed.meta.description?.trim()
      out.set(id, {
        id,
        name: parsed.meta.name?.trim() || id,
        ...(description ? { description } : {}),
        path: join(globalHome, "skills", id, "SKILL.md"),
        content: parsed.body,
        scope: "global",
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

/**
 * 读取评审/项目 agents：与 skills 相同的三层优先级（官方项目记忆 harness 最高，旧 `.ai` 只读回退）。
 * 旧 `.ai/agents` 里混有纯记忆笔记，只接受带合法 `mode` frontmatter 且正文非空的真实 agent 文件。
 */
export function readHarnessAgents(
  globalHome: string,
  projectDirectory: string,
  dataDirectory?: string,
): HarnessAgent[] {
  const out = new Map<string, HarnessAgent>()
  const roots: Array<readonly [string, "global" | "project"]> = [
    [join(globalHome, "agents"), "global"],
    [join(legacyProjectHarnessRoot(projectDirectory), "agents"), "project"],
  ]
  if (dataDirectory !== undefined) {
    roots.push([join(projectHarnessRoot(dataDirectory, projectDirectory), "agents"), "project"])
  }
  for (const [root, scope] of roots) {
    if (!isPlainDirectorySync(root)) continue
    for (const entry of readdirSync(root).sort()) {
      if (!entry.endsWith(".md")) continue
      const content = readTextFileWithinSync(root, entry)
      if (content === undefined) continue
      const file = join(root, entry)
      const parsed = parseFrontmatter(content)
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
  // ~/.ai 缺失/只读时回退内嵌默认评审 agent；用户/项目已有同 id 覆盖优先。
  if (!existsSync(join(globalHome, "agents"))) {
    for (const [relativePath, content] of Object.entries(materializedDefaultFilesSync())) {
      const match = /^agents\/([^/]+)\.md$/.exec(relativePath)
      if (!match) continue
      const id = match[1]!
      if (out.has(id)) continue
      const parsed = parseFrontmatter(content)
      const mode = parsed.meta.mode
      if (mode !== "subagent" && mode !== "primary" && mode !== "all") continue
      if (!parsed.body.trim()) continue
      out.set(id, {
        id,
        name: parsed.meta.name?.trim() || id,
        ...(parsed.meta.description?.trim() ? { description: parsed.meta.description.trim() } : {}),
        mode,
        system: parsed.body,
        path: join(globalHome, "agents", `${id}.md`),
        scope: "global",
      })
    }
  }
  return [...out.values()]
}
