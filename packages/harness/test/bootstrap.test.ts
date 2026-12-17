import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  defaultHarnessFiles,
  ensureHarnessHome,
  listHarnessFiles,
  readHarnessDocument,
  resolveHarnessRoots,
} from "../src/bootstrap.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

describe("native harness bootstrap", () => {
  test("default bundle carries rules, review agents, skills and feedback memory", async () => {
    const files = await defaultHarnessFiles()
    expect(files["harness/AGENTS.md"]).toContain("AGENTS.md")
    expect(files["harness/core-rules.md"]).toBeDefined()
    expect(files["agents/critic.md"]).toBeDefined()
    expect(files["agents/architect-reviewer.md"]).toBeDefined()
    expect(files["skills/review-panel/SKILL.md"]).toBeDefined()
    expect(files["skills/dev-loop/SKILL.md"]).toBeDefined()
    expect(files["memory/feedback/root-cause-only.md"]).toBeDefined()
    expect(files["memory/feedback/_TEMPLATE.md"]).toBeDefined()
    expect(files["gates/check-native-workloop-heartbeat.sh"]).toContain("check-native-workloop-heartbeat: OK")
  })

  test("creates ~/.ai from built-in defaults when absent and never overwrites an existing one", async () => {
    const root = await tempDir("opencode-harness-")
    try {
      const home = join(root, "home", ".ai")
      const first = await ensureHarnessHome(home)
      expect(first.created).toBe(true)
      expect(first.files).toBeGreaterThan(100)
      expect(await readFile(join(home, "harness", "AGENTS.md"), "utf8")).toContain("启动协议")
      expect(await readFile(join(home, "agents", "critic.md"), "utf8")).toContain("反对者")

      await writeFile(join(home, "MEMORY.md"), "user-customized\n", "utf8")
      const second = await ensureHarnessHome(home)
      expect(second.created).toBe(false)
      expect(await readFile(join(home, "MEMORY.md"), "utf8")).toBe("user-customized\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("resolves global ~/.ai and project .ai as two layers with project override", async () => {
    const root = await tempDir("opencode-harness-layers-")
    const global = join(root, "home", ".ai")
    const project = join(root, "project")
    try {
      await mkdir(join(global, "agents"), { recursive: true })
      await mkdir(join(global, "skills", "dev-loop"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await writeFile(join(global, "agents", "critic.md"), "global critic\n", "utf8")
      await writeFile(join(global, "skills", "dev-loop", "SKILL.md"), "global skill\n", "utf8")
      await writeFile(join(global, "MEMORY.md"), "global memory\n", "utf8")
      await writeFile(join(project, ".ai", "MEMORY.md"), "project memory\n", "utf8")
      await writeFile(join(project, ".ai", "agents", "project.md"), "project notes\n", "utf8")

      const env = { ...process.env, HOME: join(root, "home"), OPENCODE_HARNESS_HOME: "" }
      expect(resolveHarnessRoots(project, env)).toEqual({ global, project: join(project, ".ai") })

      const files = await listHarnessFiles(project, env)
      expect(files.find((f) => f.path === "MEMORY.md")).toMatchObject({ scope: "project", content: "project memory\n" })
      expect(files.find((f) => f.path === "agents/critic.md")).toMatchObject({ scope: "global" })
      expect(files.find((f) => f.path === "agents/project.md")).toMatchObject({ scope: "project" })
      expect(files.find((f) => f.path === "skills/dev-loop/SKILL.md")).toMatchObject({ scope: "global" })

      expect((await readHarnessDocument("MEMORY.md", project, env))?.content).toBe("project memory\n")
      expect((await readHarnessDocument("skills/dev-loop/SKILL.md", project, env))?.content).toBe("global skill\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
