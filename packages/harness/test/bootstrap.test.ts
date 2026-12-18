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
    expect(files["agents/security-reviewer.md"]).toContain("你的唯一职责")
    expect(files["agents/security-reviewer.md"]).toContain("shared/contract.md")
    expect(files["shared/contract.md"]).toContain("confirmed")
    expect(files["shared/contract.md"]).toContain("PASS | FAIL | SKIP | UNKNOWN")
    expect(files["shared/reviewer-duty.md"]).toContain("共享动作 13")
    expect(files["shared/reviewer-brief.md"]).toContain("不是副本")
    expect(files["skills/review-panel/SKILL.md"]).toContain("security-reviewer")
    expect(files["skills/evaluation/SKILL.md"]).toContain("文档产出")
    expect(files["skills/team/SKILL.md"]).toContain("独立")
    expect(files["team/README.md"]).toBeDefined()
    expect(files["team/roles/worker.md"]).toContain("ownership")
    expect(files["team/scripts/review-worktree.sh"]).toContain("worktree add --detach")
    expect(files["specialties/README.md"]).toBeDefined()
    expect(files["specialties/languages/typescript.md"]).toBeDefined()
    expect(files["specialties/frameworks/effect.md"]).toBeDefined()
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
      const dataDirectory = join(root, "home", ".local", "share", "opencode")
      const officialProject = join(
        dataDirectory,
        "files",
        "memory",
        "projects",
        "project",
        "harness",
      )
      expect(resolveHarnessRoots(project, env)).toEqual({
        global,
        project: officialProject,
        legacy: join(project, ".ai"),
        dataDirectory,
      })

      const files = await listHarnessFiles(project, env)
      expect(files.find((f) => f.path === "MEMORY.md")).toMatchObject({
        scope: "project",
        root: join(project, ".ai"),
        legacy: true,
        content: "project memory\n",
      })
      expect(files.find((f) => f.path === "agents/critic.md")).toMatchObject({ scope: "global" })
      expect(files.find((f) => f.path === "agents/project.md")).toMatchObject({ scope: "project", legacy: true })
      expect(files.find((f) => f.path === "skills/dev-loop/SKILL.md")).toMatchObject({ scope: "global" })

      expect(await readHarnessDocument("MEMORY.md", project, env)).toMatchObject({
        scope: "project",
        root: join(project, ".ai"),
        legacy: true,
        content: "project memory\n",
      })
      expect((await readHarnessDocument("skills/dev-loop/SKILL.md", project, env))?.content).toBe("global skill\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("official project memory harness overrides legacy .ai and global; legacy remains read-only fallback", async () => {
    const root = await tempDir("opencode-harness-overlay-")
    const global = join(root, "home", ".ai")
    const project = join(root, "project")
    const data = join(root, "data")
    const official = join(data, "files", "memory", "projects", "project", "harness")
    try {
      await mkdir(join(global, "harness"), { recursive: true })
      await mkdir(join(project, ".ai", "harness"), { recursive: true })
      await mkdir(join(official, "harness"), { recursive: true })
      await writeFile(join(global, "harness", "core-rules.md"), "global rules\n", "utf8")
      await writeFile(join(global, "harness", "global-only.md"), "global only\n", "utf8")
      await writeFile(join(project, ".ai", "harness", "core-rules.md"), "legacy project rules\n", "utf8")
      await writeFile(join(project, ".ai", "harness", "legacy-only.md"), "legacy only\n", "utf8")
      await writeFile(join(official, "harness", "core-rules.md"), "official project rules\n", "utf8")

      const env = { ...process.env, HOME: join(root, "home"), OPENCODE_HARNESS_HOME: "" }
      const files = await listHarnessFiles(project, env, data)
      expect(files.find((f) => f.path === "harness/core-rules.md")).toMatchObject({
        scope: "project",
        root: official,
        legacy: false,
        absolute: join(official, "harness", "core-rules.md"),
        content: "official project rules\n",
      })
      expect(files.find((f) => f.path === "harness/legacy-only.md")).toMatchObject({
        scope: "project",
        root: join(project, ".ai"),
        legacy: true,
        content: "legacy only\n",
      })
      expect(files.find((f) => f.path === "harness/global-only.md")).toMatchObject({ scope: "global" })

      expect(await readHarnessDocument("harness/core-rules.md", project, env, data)).toMatchObject({
        scope: "project",
        root: official,
        legacy: false,
        content: "official project rules\n",
      })
      expect(await readHarnessDocument("harness/legacy-only.md", project, env, data)).toMatchObject({
        scope: "project",
        root: join(project, ".ai"),
        legacy: true,
      })
      // 读取不得把旧 .ai 写回或迁移到官方目录。
      expect(await readFile(join(project, ".ai", "harness", "legacy-only.md"), "utf8")).toBe("legacy only\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
