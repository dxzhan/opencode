import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectArtifactPaths, evaluateAssertions } from "../src/workloop/assert.js"

describe("native workloop assertion evaluation", () => {
  test("evaluates json assertions in call and suffix forms and rejects mismatches", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-workloop-assert-"))
    try {
      await writeFile(join(root, "data.json"), JSON.stringify({ value: 42, name: "ok", nested: { flag: true } }), "utf8")
      const ctx = { exitCode: 0, projectRoot: root, runDir: root, artifacts: [] }
      const results = evaluateAssertions(
        [
          'json("data.json", /value == 42)',
          'json("data.json", "/name") == "ok"',
          'json("data.json", /nested/flag == true)',
          'json("data.json", /value == 41)',
          'json("missing.json", /value == 1)',
        ],
        ctx,
      )
      expect(results.map((item) => item.ok)).toEqual([true, true, true, false, false])
      expect(results[3]?.indeterminate).toBeUndefined()
      expect(results[4]?.indeterminate).toBe(true)
      expect(results[0]?.detail).toBe("/value=42")
      expect(collectArtifactPaths([
        'json("data.json", /value == 42)',
        'json("data.json", "/name") == "ok"',
        'file_nonempty("data.json")',
      ])).toEqual(["data.json"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("rejects unknown assertion verbs instead of treating them as indeterminate", () => {
    const ctx = { exitCode: 0, projectRoot: process.cwd(), runDir: process.cwd(), artifacts: [] }
    expect(() => evaluateAssertions(["bogus(value)"], ctx)).toThrow(/E_ASSERT_UNKNOWN_VERB/)
    expect(evaluateAssertions(["exit == 1"], ctx)[0]).toMatchObject({ ok: false, detail: "exit=0 == 1" })
  })
})
