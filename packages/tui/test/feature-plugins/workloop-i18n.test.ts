import { describe, expect, test } from "bun:test"
import { localeFromEnv, translate } from "@opencode/harness/i18n"
import {
  currentWorkloopLocale,
  WORKLOOP_TUI_MESSAGES,
  workloopTuiText,
} from "../../src/feature-plugins/system/workloop-i18n"

describe("workloop TUI i18n", () => {
  test("dictionary entries are non-empty and default copy is Chinese", () => {
    for (const [key, value] of Object.entries(WORKLOOP_TUI_MESSAGES)) {
      expect(value.zh.trim().length, `${key} zh`).toBeGreaterThan(0)
      expect(value.en.trim().length, `${key} en`).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fff]/.test(value.en), `${key} en`).toBe(false)
      const zhParams = [...value.zh.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",")
      const enParams = [...value.en.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",")
      expect(enParams, `${key} placeholders`).toBe(zhParams)
    }
    expect(localeFromEnv({})).toBe("zh-CN")
    expect(localeFromEnv({ OPENCODE_LOCALE: "en" })).toBe("en")
    expect(localeFromEnv({ OPENCODE_WORKLOOP_LOCALE: "en", OPENCODE_LOCALE: "zh-CN" })).toBe("en")
    expect(localeFromEnv({ OPENCODE_WORKLOOP_LOCALE: "fr" })).toBe("zh-CN")
    expect(currentWorkloopLocale("en")).toBe("en")
    expect(currentWorkloopLocale("fr" as never)).toBe("zh-CN")
    expect(workloopTuiText("zh-CN", "status.running")).toBe("执行中")
    expect(workloopTuiText("en", "status.running")).toBe("running")
    expect(workloopTuiText("zh-CN", "missing.key" as never)).toBe("missing.key")
    expect(translate(WORKLOOP_TUI_MESSAGES, "zh-CN", "header.keyHint")).toContain("? 使用说明")
  })
})
