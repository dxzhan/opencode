import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { memoryLayout } from "../src/memory.js"
import { claimProjectMemoryOwner, projectMemoryKey } from "../src/project-paths.js"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("project memory path collision isolation", () => {
  test("same-basename projects are isolated instead of sharing workloop config/lessons", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-project-paths-"))
    dirs.push(root)
    const data = join(root, "data")
    const first = join(root, "a", "opencode")
    const second = join(root, "b", "opencode")
    await mkdir(first, { recursive: true })
    await mkdir(second, { recursive: true })

    expect(claimProjectMemoryOwner(data, first)).toBe("opencode")
    const secondKey = claimProjectMemoryOwner(data, second)
    expect(secondKey).toMatch(/^opencode-[0-9a-f]{8}$/)
    expect(projectMemoryKey(data, first)).toBe("opencode")
    expect(projectMemoryKey(data, second)).toBe(secondKey)
    const firstLayout = memoryLayout(data, first)
    const secondLayout = memoryLayout(data, second)
    expect(firstLayout.projectHarness).not.toBe(secondLayout.projectHarness)
    expect(secondLayout.projectName).toBe(secondKey)

    // 再次解析幂等，不会把第二项目误归到第一项目的 basename 目录。
    expect(claimProjectMemoryOwner(data, second)).toBe(secondKey)
    expect(projectMemoryKey(data, second)).toBe(secondKey)
  })

  test("infers legacy owner from import manifest or lessons metadata and preserves existing path", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-project-paths-legacy-"))
    dirs.push(root)
    const data = join(root, "data")
    const legacy = join(root, "legacy", "same")
    const other = join(root, "other", "same")
    await mkdir(join(data, "files", "memory", "projects", "same", "harness"), { recursive: true })
    await writeFile(
      join(data, "files", "memory", "projects", "same", "harness", ".import.json"),
      JSON.stringify({ schemaVersion: 1, projectDirectory: legacy, target: "x" }),
      "utf8",
    )
    // 存量项目保持原目录名不迁移
    expect(projectMemoryKey(data, legacy)).toBe("same")
    expect(claimProjectMemoryOwner(data, legacy)).toBe("same")
    // 同名新项目必须隔离开，不能读到 legacy 的配置
    const otherKey = claimProjectMemoryOwner(data, other)
    expect(otherKey).toMatch(/^same-[0-9a-f]{8}$/)
    expect(projectMemoryKey(data, other)).toBe(otherKey)
  })

  test("unowned directory resolves basename before claim, claims deterministically, then isolates other same-basename project", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-project-paths-unowned-"))
    dirs.push(root)
    const data = join(root, "data")
    const first = join(root, "x", "foo")
    const second = join(root, "y", "foo")
    await mkdir(join(data, "files", "memory", "projects", "foo", "harness"), { recursive: true })
    await writeFile(join(data, "files", "memory", "projects", "foo", "harness", "loop-project.toml"), "x=1\n", "utf8")
    expect(projectMemoryKey(data, first)).toBe("foo")
    expect(claimProjectMemoryOwner(data, first)).toBe("foo")
    expect(claimProjectMemoryOwner(data, second)).toMatch(/^foo-[0-9a-f]{8}$/)
  })
})
