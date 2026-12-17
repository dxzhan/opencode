import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyHarnessPath, excerpt, listHarnessDocs, readHarnessDoc } from "../src/docs.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

describe("native harness document query", () => {
  test("classifies rules, best-practices and feedback paths", () => {
    expect(classifyHarnessPath("harness/core-rules.md")).toBe("rules")
    expect(classifyHarnessPath("harness/topics/config-as-code.md")).toBe("best-practices")
    expect(classifyHarnessPath("stacks/python/STACK.md")).toBe("rules")
    expect(classifyHarnessPath("memory/feedback/root-cause-only.md")).toBe("feedback")
    expect(classifyHarnessPath("memory/reference/shared/env.md")).toBe("best-practices")
    expect(classifyHarnessPath("playbooks/webui.md")).toBe("best-practices")
    expect(classifyHarnessPath("agents/decisions.md")).toBe("rules")
    expect(classifyHarnessPath("agents/critic.md")).toBeUndefined()
    expect(classifyHarnessPath("skills/review-panel/SKILL.md")).toBeUndefined()
  })

  test("lists two-layer documents with project overrides and reports source and paths", async () => {
    const root = await tempDir("opencode-docs-")
    const home = join(root, "home")
    const global = join(home, ".ai")
    const project = join(root, "project")
    const env = { ...process.env, HOME: home, OPENCODE_HARNESS_HOME: "" }
    try {
      await mkdir(join(global, "harness", "topics"), { recursive: true })
      await mkdir(join(global, "memory", "feedback"), { recursive: true })
      await mkdir(join(global, "playbooks"), { recursive: true })
      await mkdir(join(project, ".ai", "harness"), { recursive: true })
      await mkdir(join(project, ".ai", "memory", "feedback"), { recursive: true })
      await mkdir(join(project, ".ai", "best-practices"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "skills", "local"), { recursive: true })
      await writeFile(join(global, "harness", "core-rules.md"), "global rules\n", "utf8")
      await writeFile(join(global, "harness", "topics", "config.md"), "global topic best practice\n", "utf8")
      await writeFile(join(global, "memory", "feedback", "root-cause-only.md"), "global feedback\n", "utf8")
      await writeFile(join(global, "memory", "feedback", "global-only.md"), "global only feedback\n", "utf8")
      await writeFile(join(global, "playbooks", "web.md"), "global playbook\n", "utf8")
      await writeFile(join(project, ".ai", "harness", "core-rules.md"), "project rules override\n", "utf8")
      await writeFile(join(project, ".ai", "memory", "feedback", "root-cause-only.md"), "project feedback override\n", "utf8")
      await writeFile(join(project, ".ai", "memory", "feedback", "local.md"), "project feedback\n", "utf8")
      await writeFile(join(project, ".ai", "rule.md"), "project rule\n", "utf8")
      await writeFile(join(project, ".ai", "best-practices", "local.md"), "project best practice\n", "utf8")
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "project decision\n", "utf8")
      await writeFile(join(project, ".ai", "skills", "local", "SKILL.md"), "not a rule doc\n", "utf8")

      const rules = await listHarnessDocs({ projectDirectory: project, env, kind: "rules", includeContent: true })
      const core = rules.find((entry) => entry.path === "harness/core-rules.md")
      expect(core).toMatchObject({
        kind: "rules",
        scope: "project",
        source: "project",
        root: join(project, ".ai"),
        absolutePath: join(project, ".ai", "harness", "core-rules.md"),
        content: "project rules override\n",
      })
      expect(rules.some((entry) => entry.path === "rule.md")).toBe(true)
      expect(rules.some((entry) => entry.path === "agents/decisions.md")).toBe(true)
      expect(rules.some((entry) => entry.path.startsWith("skills/"))).toBe(false)
      expect(rules.some((entry) => entry.path.startsWith("memory/feedback/"))).toBe(false)

      const feedback = await listHarnessDocs({ projectDirectory: project, env, kind: "feedback", includeContent: true })
      expect(feedback.find((entry) => entry.path === "memory/feedback/root-cause-only.md")).toMatchObject({
        scope: "project",
        content: "project feedback override\n",
      })
      expect(feedback.find((entry) => entry.path === "memory/feedback/global-only.md")).toMatchObject({
        kind: "feedback",
        scope: "global",
        source: "global",
        root: global,
        absolutePath: join(global, "memory", "feedback", "global-only.md"),
        content: "global only feedback\n",
      })
      expect(feedback.find((entry) => entry.path === "memory/feedback/local.md")).toMatchObject({ scope: "project" })

      const practices = await listHarnessDocs({ projectDirectory: project, env, kind: "best-practices" })
      expect(practices.map((entry) => entry.path).sort()).toEqual([
        "best-practices/local.md",
        "harness/topics/config.md",
        "playbooks/web.md",
      ])

      const found = await listHarnessDocs({ projectDirectory: project, env, query: "best practice" })
      expect(found.map((entry) => entry.path).sort()).toEqual(["best-practices/local.md", "harness/topics/config.md"])
      expect(found.every((entry) => entry.content === undefined && typeof entry.snippet === "string")).toBe(true)

      const override = await readHarnessDoc({ projectDirectory: project, path: "harness/core-rules.md", env })
      expect(override).toMatchObject({
        kind: "rules",
        path: "harness/core-rules.md",
        scope: "project",
        source: "project",
        root: join(project, ".ai"),
        absolutePath: join(project, ".ai", "harness", "core-rules.md"),
        content: "project rules override\n",
      })
      const inherited = await readHarnessDoc({ projectDirectory: project, path: "harness/topics/config.md", env })
      expect(inherited).toMatchObject({
        scope: "global",
        source: "global",
        absolutePath: join(global, "harness", "topics", "config.md"),
      })
      expect(await readHarnessDoc({ projectDirectory: project, path: "../outside.md", env })).toBeUndefined()
      expect(await readHarnessDoc({ projectDirectory: project, path: "harness/missing.md", env })).toBeUndefined()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("official project memory harness overrides legacy .ai and reports the official root", async () => {
    const root = await tempDir("opencode-docs-overlay-")
    const home = join(root, "home")
    const global = join(home, ".ai")
    const project = join(root, "project")
    const dataDirectory = join(home, ".local", "share", "opencode")
    const official = join(dataDirectory, "files", "memory", "projects", "project", "harness")
    const env = { ...process.env, HOME: home, OPENCODE_HARNESS_HOME: "" }
    try {
      await mkdir(join(global, "harness"), { recursive: true })
      await mkdir(join(project, ".ai", "harness"), { recursive: true })
      await mkdir(join(official, "harness"), { recursive: true })
      await writeFile(join(global, "harness", "core-rules.md"), "global rules\n", "utf8")
      await writeFile(join(project, ".ai", "harness", "core-rules.md"), "legacy project rules\n", "utf8")
      await writeFile(join(project, ".ai", "harness", "legacy-only.md"), "legacy docs\n", "utf8")
      await writeFile(join(official, "harness", "core-rules.md"), "official project rules\n", "utf8")

      const rules = await listHarnessDocs({
        projectDirectory: project,
        env,
        dataDirectory,
        kind: "rules",
        includeContent: true,
      })
      expect(rules.find((entry) => entry.path === "harness/core-rules.md")).toMatchObject({
        scope: "project",
        source: "project",
        root: official,
        absolutePath: join(official, "harness", "core-rules.md"),
        content: "official project rules\n",
      })
      expect(rules.find((entry) => entry.path === "harness/legacy-only.md")).toMatchObject({
        scope: "project",
        root: join(project, ".ai"),
        absolutePath: join(project, ".ai", "harness", "legacy-only.md"),
      })
      expect((await readHarnessDoc({ projectDirectory: project, path: "harness/core-rules.md", env, dataDirectory }))).toMatchObject({
        scope: "project",
        root: official,
        content: "official project rules\n",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("excerpt centers around the matched query", () => {
    const text = `${"a".repeat(500)} needle ${"b".repeat(500)}`
    const snippet = excerpt(text, "needle", 20)
    expect(snippet).toContain("needle")
    expect(snippet.startsWith("…")).toBe(true)
    expect(snippet.endsWith("…")).toBe(true)
  })
})
