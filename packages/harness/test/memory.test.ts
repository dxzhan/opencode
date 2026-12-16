import { describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractProjectAiMemory, memoryLayout, readProjectMemory, writeProjectMemory } from "../src/memory.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

describe("native memory store", () => {
  test("extracts project .ai memory into global storage without touching project files or runtime state", async () => {
    const root = await tempDir("opencode-memory-")
    const data = join(root, "data")
    const project = join(root, "mylove-avatar")
    try {
      await mkdir(join(project, ".ai", "memory"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "state"), { recursive: true })
      await writeFile(join(project, ".ai", "memory", "MEMORY.md"), "project fact\n", "utf8")
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "decision\n", "utf8")
      await writeFile(join(project, ".ai", "state", "harness.db"), "runtime", "utf8")

      const layout = memoryLayout(data, project)
      expect(layout.projectMemory.endsWith(join("files", "memory", "projects", "mylove-avatar"))).toBe(true)

      const first = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })
      expect(first.copied.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(first.skipped).toEqual([])
      expect(await readFile(join(layout.projectHarness, "memory", "MEMORY.md"), "utf8")).toBe("project fact\n")
      expect(await readFile(join(project, ".ai", "memory", "MEMORY.md"), "utf8")).toBe("project fact\n")
      await expect(readFile(join(layout.projectHarness, "state", "harness.db"), "utf8")).rejects.toThrow()

      // New global edits win and a re-run never overwrites them.
      await writeFile(join(layout.projectHarness, "memory", "MEMORY.md"), "global edited\n", "utf8")
      const second = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })
      expect(second.copied).toEqual([])
      expect(second.skipped.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(await readFile(join(layout.projectHarness, "memory", "MEMORY.md"), "utf8")).toBe("global edited\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("reads global first with legacy project fallback and rejects path escapes", async () => {
    const root = await tempDir("opencode-memory-rw-")
    const data = join(root, "data")
    const project = join(root, "proj")
    try {
      await mkdir(join(project, ".ai"), { recursive: true })
      await writeFile(join(project, ".ai", "legacy.md"), "old\n", "utf8")
      expect(await readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "legacy.md" })).toBe(
        "old\n",
      )
      const written = await writeProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "notes/today.md",
        content: "new\n",
      })
      expect(written.startsWith(join(data, "files", "memory", "projects", "proj"))).toBe(true)
      expect(await readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "notes/today.md" })).toBe(
        "new\n",
      )
      await expect(
        readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "../../escape.md" }),
      ).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
