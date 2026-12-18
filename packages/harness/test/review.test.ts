import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectRoleConclusion, readReviewRoles, splitReviewTask } from "../src/review.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

describe("native review roles and task split", () => {
  test("reads roles from global ~/.ai/agents and project .ai/agents with project override", async () => {
    const root = await tempDir("opencode-review-roles-")
    try {
      const globalHome = join(root, "home", ".ai")
      const project = join(root, "project")
      await mkdir(join(globalHome, "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await writeFile(
        join(globalHome, "agents", "critic.md"),
        "---\nname: Critic\ndescription: global critic\nmode: subagent\n---\n\nglobal critic body\n",
        "utf8",
      )
      await writeFile(
        join(globalHome, "agents", "qa-reviewer.md"),
        "---\ndescription: qa\nmode: subagent\n---\n\nqa body\n",
        "utf8",
      )
      await writeFile(
        join(project, ".ai", "agents", "critic.md"),
        "---\nname: Project Critic\ndescription: project critic\nmode: subagent\n---\n\nproject critic body\n",
        "utf8",
      )
      await writeFile(
        join(project, ".ai", "agents", "senior-dev.md"),
        "---\ndescription: senior dev\nmode: subagent\n---\n\nsenior body\n",
        "utf8",
      )
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "plain note without frontmatter\n", "utf8")

      const roles = readReviewRoles(globalHome, project)
      expect(roles.map((role) => `${role.id}:${role.scope}`)).toEqual([
        "critic:project",
        "qa-reviewer:global",
        "senior-dev:project",
      ])
      expect(roles.find((role) => role.id === "critic")).toMatchObject({
        name: "Project Critic",
        description: "project critic",
        system: "project critic body\n",
        path: join(project, ".ai", "agents", "critic.md"),
      })
      expect(roles.find((role) => role.id === "qa-reviewer")).toMatchObject({
        path: join(globalHome, "agents", "qa-reviewer.md"),
        system: "qa body\n",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("official project memory harness agent overrides legacy .ai and global roles", async () => {
    const root = await tempDir("opencode-review-overlay-")
    try {
      const globalHome = join(root, "home", ".ai")
      const project = join(root, "project")
      const dataDirectory = join(root, "data")
      const official = join(dataDirectory, "files", "memory", "projects", "project", "harness")
      await mkdir(join(globalHome, "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await mkdir(join(official, "agents"), { recursive: true })
      await writeFile(
        join(globalHome, "agents", "critic.md"),
        "---\nname: Critic\ndescription: global\nmode: subagent\n---\n\nglobal body\n",
        "utf8",
      )
      await writeFile(
        join(project, ".ai", "agents", "critic.md"),
        "---\nname: Critic\ndescription: legacy\nmode: subagent\n---\n\nlegacy body\n",
        "utf8",
      )
      await writeFile(
        join(official, "agents", "critic.md"),
        "---\nname: Critic\ndescription: official\nmode: subagent\n---\n\nofficial body\n",
        "utf8",
      )
      const roles = readReviewRoles(globalHome, project, dataDirectory)
      expect(roles).toEqual([
        expect.objectContaining({
          id: "critic",
          description: "official",
          path: join(official, "agents", "critic.md"),
          scope: "project",
          system: "official body\n",
        }),
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("splits a review task into role-specific prompts and honors role selection", async () => {
    const root = await tempDir("opencode-review-split-")
    try {
      const globalHome = join(root, "home", ".ai")
      const project = join(root, "project")
      await mkdir(join(globalHome, "agents"), { recursive: true })
      await writeFile(
        join(globalHome, "agents", "critic.md"),
        "---\nname: Critic\ndescription: critic\nmode: subagent\n---\n\ncritic body\n",
        "utf8",
      )
      await writeFile(
        join(globalHome, "agents", "qa-reviewer.md"),
        "---\nname: QA\ndescription: qa\nmode: subagent\n---\n\nqa body\n",
        "utf8",
      )
      const roles = readReviewRoles(globalHome, project)

      const all = splitReviewTask({
        roles,
        task: "Review the new sync pipeline",
        focus: "error handling",
        context: "Only the diff in packages/sync is in scope.",
      })
      expect(all.map((item) => item.role)).toEqual(["critic", "qa-reviewer"])
      expect(all[0]).toMatchObject({
        role: "critic",
        name: "Critic",
        description: "critic",
        scope: "global",
        path: join(globalHome, "agents", "critic.md"),
        system: "critic body\n",
      })
      expect(all[0]!.prompt).toContain("Review the new sync pipeline")
      expect(all[0]!.prompt).toContain("error handling")
      expect(all[0]!.prompt).toContain("Only the diff in packages/sync is in scope.")
      expect(all[0]!.prompt).toContain(join(globalHome, "agents", "critic.md"))
      expect(all.every((item) => item.prompt.includes("无发现"))).toBe(true)
      expect(all.every((item) => item.prompt.includes("review-json"))).toBe(true)
      expect(all.every((item) => item.prompt.includes("evidence_status"))).toBe(true)

      const selected = splitReviewTask({ roles, task: "Review", selected: ["qa-reviewer", "critic", "qa-reviewer"] })
      expect(selected.map((item) => item.role)).toEqual(["qa-reviewer", "critic"])
      expect(() => splitReviewTask({ roles, task: "Review", selected: ["ghost"] })).toThrow("unknown review role: ghost")
      expect(() => splitReviewTask({ roles, task: "   " })).toThrow("review task must not be empty")
      expect(() => splitReviewTask({ roles: [], task: "Review" })).toThrow("no review roles found")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("collects the last assistant text conclusion", () => {
    expect(
      collectRoleConclusion([
        { type: "user", content: [{ type: "text", text: "review" }] },
        { type: "assistant", content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "finding 1" }] },
        { type: "assistant", content: [{ type: "tool" }] },
        { type: "assistant", content: [{ type: "text", text: "final conclusion" }, { type: "text", text: "second line" }] },
      ]),
    ).toBe("final conclusion\nsecond line")
    expect(
      collectRoleConclusion([
        { type: "assistant", content: [{ type: "text", text: "earlier" }] },
        { type: "assistant", content: [{ type: "reasoning", text: "only thinking" }] },
      ]),
    ).toBe("earlier")
    expect(collectRoleConclusion([{ type: "assistant", content: [{ type: "text", text: "   " }] }])).toBeUndefined()
    expect(collectRoleConclusion([])).toBeUndefined()
  })
})
