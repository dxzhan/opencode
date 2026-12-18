import { describe, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"

describe("shared workloop TOML scalar parser", () => {
  test("autonomy and pipeline parsers delegate to one shared implementation", async () => {
    for (const file of ["autonomy.ts", "toml.ts"]) {
      const source = await readFile(new URL(`../src/workloop/${file}`, import.meta.url), "utf8")
      expect(source).toContain('from "./toml-subset.js"')
      expect(source).not.toMatch(/function\s+(unquote|parseScalar|parseStringArray|parseArray|splitTopLevel)\b/)
      expect(source).not.toMatch(/const\s+(unquote|parseScalar|parseStringArray|parseArray|splitTopLevel)\b/)
    }
    const shared = await readFile(new URL("../src/workloop/toml-subset.ts", import.meta.url), "utf8")
    expect(shared).toContain("export function parseTomlScalar(")
    expect(shared.match(/function\s+unquote\b/g)).toHaveLength(1)
    expect(shared.match(/function\s+parseStringArray\b/g)).toHaveLength(1)
    expect(shared.match(/function\s+parseInlineTable\b/g)).toHaveLength(1)
    expect(shared.match(/function\s+splitTopLevel\b/g)).toHaveLength(1)
  })
})
