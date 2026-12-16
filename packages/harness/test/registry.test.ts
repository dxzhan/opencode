import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFrontmatter, readHarnessAgents, readHarnessSkills } from "../src/registry.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

describe("native harness registry", () => {
  test("parses frontmatter and loads global/project skills with project override", async () => {
    const root = await tempDir("opencode-registry-")
    try {
      const globalHome = join(root, "home", ".ai")
      const project = join(root, "project")
      await mkdir(join(globalHome, "skills", "dev-loop"), { recursive: true })
      await mkdir(join(project, ".ai", "skills", "dev-loop"), { recursive: true })
      await mkdir(join(project, ".ai", "skills", "project-only"), { recursive: true })
      await writeFile(
        join(globalHome, "skills", "dev-loop", "SKILL.md"),
        "---\nname: Dev Loop\ndescription: global flow\n---\n\nglobal body\n",
        "utf8",
      )
      await writeFile(
        join(project, ".ai", "skills", "dev-loop", "SKILL.md"),
        "---\nname: Dev Loop\ndescription: project flow\n---\n\nproject body\n",
        "utf8",
      )
      await writeFile(
        join(project, ".ai", "skills", "project-only", "SKILL.md"),
        "---\nname: Only Here\ndescription: local\n---\n\nonly body\n",
        "utf8",
      )
      expect(parseFrontmatter("---\na: 1\n---\nbody")).toEqual({ meta: { a: "1" }, body: "body" })
      const skills = readHarnessSkills(globalHome, project)
      expect(skills.map((skill) => `${skill.id}:${skill.scope}:${skill.description}`)).toEqual([
        "dev-loop:project:project flow",
        "project-only:project:local",
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("loads reviewer agents from .ai agents and ignores plain memory notes", async () => {
    const root = await tempDir("opencode-registry-agents-")
    try {
      const globalHome = join(root, "home", ".ai")
      const project = join(root, "project")
      await mkdir(join(globalHome, "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await writeFile(
        join(globalHome, "agents", "critic.md"),
        "---\ndescription: critic\nmode: subagent\n---\n\nreview strictly\n",
        "utf8",
      )
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "# decisions\n\nno frontmatter\n", "utf8")
      await writeFile(
        join(project, ".ai", "agents", "qa-reviewer.md"),
        "---\ndescription: qa\nmode: subagent\n---\n\ncheck tests\n",
        "utf8",
      )
      const agents = readHarnessAgents(globalHome, project)
      expect(agents.map((agent) => `${agent.id}:${agent.mode}:${agent.scope}`)).toEqual([
        "critic:subagent:global",
        "qa-reviewer:subagent:project",
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
