import { afterEach, describe, expect, test } from "bun:test"
import { localeFromEnv, resolveLocale, translate } from "../src/i18n.js"
import { WORKLOOP_GUIDE_MESSAGES, workloopGuide, workloopGuideText } from "../src/workloop/guide.js"
import { renderWorkloopHtml } from "../src/service/html.js"

const previousLocale = process.env.OPENCODE_WORKLOOP_LOCALE
const previousGlobal = process.env.OPENCODE_LOCALE
const restore = () => {
  if (previousLocale === undefined) delete process.env.OPENCODE_WORKLOOP_LOCALE
  else process.env.OPENCODE_WORKLOOP_LOCALE = previousLocale
  if (previousGlobal === undefined) delete process.env.OPENCODE_LOCALE
  else process.env.OPENCODE_LOCALE = previousGlobal
}
afterEach(restore)

describe("workloop i18n and built-in guide", () => {
  test("locale defaults to zh-CN, switches to en, and invalid values fall back to zh-CN", () => {
    expect(localeFromEnv({})).toBe("zh-CN")
    expect(localeFromEnv({ OPENCODE_LOCALE: "en-US" })).toBe("en")
    expect(localeFromEnv({ OPENCODE_WORKLOOP_LOCALE: "zh" })).toBe("zh-CN")
    expect(localeFromEnv({ OPENCODE_WORKLOOP_LOCALE: "fr" })).toBe("zh-CN")
    expect(resolveLocale("EN")).toBe("en")
  })

  test("guide dictionary has non-empty zh/en for every key and covers principles/shortcuts/web", () => {
    for (const [key, value] of Object.entries(WORKLOOP_GUIDE_MESSAGES)) {
      expect(value.zh.trim().length, `${key} zh`).toBeGreaterThan(0)
      expect(value.en.trim().length, `${key} en`).toBeGreaterThan(0)
    }
    expect(translate(WORKLOOP_GUIDE_MESSAGES, "zh-CN", "guide.title")).toBe("Workloop 使用说明")
    const zh = workloopGuideText("zh-CN")
    expect(zh).toContain("运行原理")
    expect(zh).toContain("TUI 快捷键")
    expect(zh).toContain("Web 管理台")
    expect(zh).toContain("shift+y")
    const en = workloopGuideText("en")
    expect(en).toContain("How Workloop Works")
    expect(en).toContain("TUI Shortcuts")
    expect(workloopGuide("zh-CN").length).toBe(workloopGuide("en").length)
  })

  test("web console embeds localized guide and help entry, defaulting to Chinese", () => {
    delete process.env.OPENCODE_WORKLOOP_LOCALE
    delete process.env.OPENCODE_LOCALE
    const zhHtml = renderWorkloopHtml({ csrfToken: "tok", version: "1" })
    expect(zhHtml).toContain("使用说明")
    expect(zhHtml).toContain("Workloop 使用说明")
    expect(zhHtml).toContain("btn-help")

    process.env.OPENCODE_WORKLOOP_LOCALE = "en"
    const enHtml = renderWorkloopHtml({ csrfToken: "tok", version: "1" })
    expect(enHtml).toContain("Workloop Guide")
    expect(enHtml).toContain("How Workloop Works")
    expect(enHtml).toContain(">Help<")
  })
})
