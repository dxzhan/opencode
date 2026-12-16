import { expect, test } from "bun:test"
import path from "node:path"
import { databasePath } from "../src/database-path"

test("local builds share the official database", () => {
  const previous = process.env.OPENCODE_DB
  delete process.env.OPENCODE_DB
  try {
    expect(databasePath("/data", "local")).toBe(path.resolve("/data", "opencode.db"))
    expect(databasePath("/data", "dev")).toBe(path.resolve("/data", "opencode.db"))
    expect(databasePath("/data", "preview-a")).toBe(path.resolve("/data", "opencode-preview-a.db"))
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_DB
    else process.env.OPENCODE_DB = previous
  }
})
