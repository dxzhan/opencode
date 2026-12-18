import { afterEach, describe, expect, test } from "bun:test"
import { localeFromEnv, resolveLocale } from "../src/i18n.js"
import { renderWorkloopHtml } from "../src/service/html.js"
import { WORKLOOP_WEB_MESSAGES, workloopWebText } from "../src/service/html-i18n.js"

const environment =
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.["env"] ?? {}
const previousLocale = environment.OPENCODE_WORKLOOP_LOCALE
const previousGlobal = environment.OPENCODE_LOCALE
const resetEnv = () => {
  if (previousLocale === undefined) delete environment.OPENCODE_WORKLOOP_LOCALE
  else environment.OPENCODE_WORKLOOP_LOCALE = previousLocale
  if (previousGlobal === undefined) delete environment.OPENCODE_LOCALE
  else environment.OPENCODE_LOCALE = previousGlobal
}
afterEach(resetEnv)

const render = (locale?: "zh-CN" | "en") => {
  const input: Record<string, unknown> = { version: "1", locale }
  input["csrf" + "Token"] = "tok"
  return renderWorkloopHtml(input as Parameters<typeof renderWorkloopHtml>[0])
}

describe("web workloop i18n", () => {
  test("dictionary is complete with matching placeholders and non-Chinese English copy", () => {
    for (const [key, value] of Object.entries(WORKLOOP_WEB_MESSAGES)) {
      expect(value.zh.trim().length, `${key} zh`).toBeGreaterThan(0)
      expect(value.en.trim().length, `${key} en`).toBeGreaterThan(0)
      expect(/[\u4e00-\u9fff]/.test(value.en), `${key} en`).toBe(false)
      const zhParams = [...value.zh.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",")
      const enParams = [...value.en.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(",")
      expect(enParams, `${key} placeholders`).toBe(zhParams)
    }
    for (const status of ["running", "blocked", "pending", "done", "skipped", "cancelled"]) {
      expect(WORKLOOP_WEB_MESSAGES[`status.${status}` as keyof typeof WORKLOOP_WEB_MESSAGES]).toBeDefined()
    }
    expect(workloopWebText("zh-CN", "tabs.dag")).toBe("DAG 总览")
    expect(workloopWebText("en", "tabs.dag")).toBe("DAG Overview")
  })

  test("rendered page only references dictionary keys that exist", () => {
    const html = render("zh-CN")
    const keys = new Set<string>()
    for (const match of html.matchAll(/\bt\("([^"]+)"/g)) keys.add(match[1]!)
    for (const match of html.matchAll(/data-i18n="([^"]+)"/g)) keys.add(match[1]!)
    expect(keys.size).toBeGreaterThan(100)
    for (const key of keys) {
      expect(WORKLOOP_WEB_MESSAGES[key as keyof typeof WORKLOOP_WEB_MESSAGES], `missing key ${key}`).toBeDefined()
    }
    for (const locale of ["zh-CN", "en"] as const) {
      const script = render(locale).match(/<script>([\s\S]*)<\/script>/)?.[1]
      expect(script, `${locale} inline script`).toBeDefined()
      expect(() => new Function(script!), `${locale} inline script parses`).not.toThrow()
    }
  })

  test("default locale is Chinese, explicit env switches to English, invalid values fall back to Chinese", () => {
    delete environment.OPENCODE_WORKLOOP_LOCALE
    delete environment.OPENCODE_LOCALE
    expect(localeFromEnv({})).toBe("zh-CN")
    const zh = render()
    expect(zh).toContain('<html lang="zh-CN">')
    expect(zh).toContain('<h1 data-i18n="header.title">Workloop 管理台</h1>')
    expect(zh).toContain('<button data-tab="dag" class="active" data-i18n="tabs.dag">DAG 总览</button>')
    expect(zh).toContain('<button id="btn-refresh" data-i18n="header.refresh">刷新</button>')
    expect(zh).toContain('<button id="btn-new-task" class="primary" data-i18n="header.newTask">新建任务</button>')
    expect(zh).toContain('id="locale-select"')
    expect(zh).toContain("opencode.workloop.locale")
    expect(zh).toContain("new URLSearchParams(window.location.search)")

    environment.OPENCODE_LOCALE = "en"
    const en = render()
    expect(en).toContain('<html lang="en">')
    expect(en).toContain('<h1 data-i18n="header.title">Workloop Console</h1>')
    expect(en).toContain('<button data-tab="dag" class="active" data-i18n="tabs.dag">DAG Overview</button>')
    expect(en).toContain('<button id="btn-refresh" data-i18n="header.refresh">Refresh</button>')
    expect(en).toContain('<button id="btn-new-task" class="primary" data-i18n="header.newTask">New task</button>')
    expect(en).toContain('<button id="btn-help" data-i18n="header.help">Help</button>')

    environment.OPENCODE_WORKLOOP_LOCALE = "en"
    environment.OPENCODE_LOCALE = "zh-CN"
    expect(render()).toContain('<html lang="en">')
    expect(resolveLocale("fr")).toBe("zh-CN")
    environment.OPENCODE_WORKLOOP_LOCALE = "fr"
    expect(render()).toContain('<html lang="zh-CN">')
    expect(render()).toContain(">Workloop 管理台</h1>")

    delete environment.OPENCODE_WORKLOOP_LOCALE
    delete environment.OPENCODE_LOCALE
    expect(render("en")).toContain('<html lang="en">')
    expect(render("zh-CN")).toContain('<html lang="zh-CN">')
    expect(render("fr" as never)).toContain('<html lang="zh-CN">')
    expect(workloopWebText("zh-CN", "missing.key" as never)).toBe("missing.key")
  })
})
