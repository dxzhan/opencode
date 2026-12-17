import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  deleteProjectMemory,
  extractProjectAiMemory,
  listProjectMemory,
  memoryLayout,
  readProjectMemory,
  searchProjectMemory,
  writeProjectMemory,
} from "../src/memory.js"

async function tempDir(prefix: string) {
  return mkdtemp(join(tmpdir(), prefix))
}

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex")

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

  test("records a verifiable import manifest and reports unchanged duplicates vs content conflicts", async () => {
    const root = await tempDir("opencode-memory-manifest-")
    const data = join(root, "data")
    const project = join(root, "mylove-avatar")
    try {
      await mkdir(join(project, ".ai", "memory"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await writeFile(join(project, ".ai", "memory", "MEMORY.md"), "project fact\n", "utf8")
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "decision\n", "utf8")
      const layout = memoryLayout(data, project)

      const first = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })
      const parsed = JSON.parse(await readFile(first.marker, "utf8"))
      expect(first.marker).toBe(join(layout.projectHarness, ".import.json"))
      expect(parsed.schemaVersion).toBe(1)
      expect(parsed.projectDirectory).toBe(project)
      expect(parsed.copied.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(parsed.skipped).toEqual([])
      expect(parsed.conflicts).toEqual([])
      expect(parsed.entries).toHaveLength(2)
      const memoryEntry = parsed.entries.find((entry: { path: string }) => entry.path === "memory/MEMORY.md")
      expect(memoryEntry).toMatchObject({
        status: "copied",
        sourceSha256: sha256("project fact\n"),
        targetSha256: sha256("project fact\n"),
        sha256: sha256("project fact\n"),
        size: "project fact\n".length,
      })
      expect(sha256(await readFile(memoryEntry.target, "utf8"))).toBe(memoryEntry.sha256)

      const second = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })
      const secondManifest = JSON.parse(await readFile(second.marker, "utf8"))
      expect(second.copied).toEqual([])
      expect(second.unchanged.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(second.conflicts).toEqual([])
      expect(second.skipped.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(secondManifest.entries).toHaveLength(2)
      expect(secondManifest.entries.every((entry: { status: string }) => entry.status === "unchanged")).toBe(true)

      await writeFile(join(layout.projectHarness, "memory", "MEMORY.md"), "global edit\n", "utf8")
      const third = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })
      const thirdManifest = JSON.parse(await readFile(third.marker, "utf8"))
      expect(third.copied).toEqual([])
      expect(third.conflicts).toEqual(["memory/MEMORY.md"])
      expect(third.skipped.toSorted()).toEqual(["agents/decisions.md", "memory/MEMORY.md"])
      expect(await readFile(join(layout.projectHarness, "memory", "MEMORY.md"), "utf8")).toBe("global edit\n")
      const conflict = thirdManifest.entries.find((entry: { path: string }) => entry.path === "memory/MEMORY.md")
      expect(conflict).toMatchObject({
        status: "conflict",
        sourceSha256: sha256("project fact\n"),
        targetSha256: sha256("global edit\n"),
        sha256: sha256("global edit\n"),
      })
      expect(thirdManifest.entries).toHaveLength(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("lists, searches and deletes global memory with legacy fallback, manifest and path guards", async () => {
    const root = await tempDir("opencode-memory-tool-")
    const data = join(root, "data")
    const project = join(root, "proj")
    try {
      await mkdir(join(project, ".ai", "state"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await writeFile(join(project, ".ai", "legacy.md"), "legacy needle\n", "utf8")
      await writeFile(join(project, ".ai", "shared.md"), "legacy shared\n", "utf8")
      await writeFile(join(project, ".ai", "state", "harness.db"), "needle state\n", "utf8")
      await writeFile(join(project, ".ai", "agents", "decisions.md"), "decision\n", "utf8")
      const layout = memoryLayout(data, project)
      const first = await extractProjectAiMemory({ dataDirectory: data, projectDirectory: project })

      await writeProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "notes/today.md",
        content: "new needle\n",
      })
      await writeProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "shared.md",
        content: "global shared\n",
      })
      expect(await readFile(join(project, ".ai", "notes", "today.md"), "utf8").catch(() => undefined)).toBeUndefined()
      expect(await readFile(join(layout.projectMemory, "notes", "today.md"), "utf8")).toBe("new needle\n")
      expect(await readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "shared.md" })).toBe(
        "global shared\n",
      )

      const entries = await listProjectMemory({ dataDirectory: data, projectDirectory: project })
      expect(entries.map((entry) => `${entry.source}:${entry.path}`).toSorted()).toEqual([
        "global:harness/agents/decisions.md",
        "global:harness/legacy.md",
        "global:harness/shared.md",
        "global:notes/today.md",
        "global:shared.md",
        "legacy:agents/decisions.md",
        "legacy:legacy.md",
      ])
      expect(entries.some((entry) => entry.path.endsWith(".import.json"))).toBe(false)
      expect(entries.some((entry) => entry.path.includes("state/"))).toBe(false)

      const needle = await searchProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        query: "needle",
      })
      expect(needle.map((match) => `${match.source}:${match.path}`).toSorted()).toEqual([
        "global:harness/legacy.md",
        "global:notes/today.md",
        "legacy:legacy.md",
      ])
      const shared = await searchProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        query: "shared",
      })
      expect(shared.map((match) => `${match.source}:${match.path}`).toSorted()).toEqual([
        "global:harness/shared.md",
        "global:shared.md",
      ])

      await deleteProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "notes/today.md",
      })
      expect(
        await readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "notes/today.md" }),
      ).toBeUndefined()
      await expect(
        deleteProjectMemory({
          dataDirectory: data,
          projectDirectory: project,
          relativePath: "harness/.import.json",
        }),
      ).rejects.toThrow(/manifest/)
      expect(await readFile(first.marker, "utf8")).toContain('"schemaVersion": 1')

      await expect(
        writeProjectMemory({
          dataDirectory: data,
          projectDirectory: project,
          relativePath: "harness/.import.json",
          content: "overwrite\n",
        }),
      ).rejects.toThrow(/manifest/)
      expect(await readFile(first.marker, "utf8")).toContain('"schemaVersion": 1')

      await expect(
        deleteProjectMemory({
          dataDirectory: data,
          projectDirectory: project,
          relativePath: "../../escape.md",
        }),
      ).rejects.toThrow(/escapes/)
      await expect(
        writeProjectMemory({
          dataDirectory: data,
          projectDirectory: project,
          relativePath: "../escape.md",
          content: "nope\n",
        }),
      ).rejects.toThrow(/escapes/)
      await expect(
        deleteProjectMemory({
          dataDirectory: data,
          projectDirectory: project,
          relativePath: "legacy.md",
        }),
      ).rejects.toThrow(/global store/)
      expect(await readFile(join(project, ".ai", "legacy.md"), "utf8")).toBe("legacy needle\n")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
