import { describe, expect, test } from "bun:test"
import { localeFromEnv, translate } from "@opencode/harness/i18n"
import { WORKLOOP_TUI_MESSAGES, workloopTuiText } from "../../src/feature-plugins/system/workloop-i18n"

describe("workloop TUI i18n", () => {
  test("dictionary entries are non-empty and default copy is Chinese", () => {
    for (const [key, value] of Object.entries(WORKLOOP_TUI_MESSAGES)) {
      expect(value.zh.trim().length, `${key} zh`).toBeGreaterThan(0)
      expect(value.en.trim().length, `${key} en`).toBeGreaterThan(0)
    }
    expect(localeFromEnv({})).toBe("zh-CN")
    expect(workloopTuiText("zh-CN", "status.running")).toBe("执行中")
    expect(workloopTuiText("en", "status.running")).toBe("running")
    expect(translate(WORKLOOP_TUI_MESSAGES, "zh-CN", "header.keyHint")).toContain("? 使用说明")
  })
})
