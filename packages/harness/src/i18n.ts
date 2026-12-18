/**
 * 轻量 i18n 基础机制（TUI workloop 面板与 Web 管理台共用，无第三方依赖）。
 *
 * 约定：
 * - 默认 locale 恒为 zh-CN；无配置或显式非法值（如 "fr"）一律回退 zh-CN，不抛异常。
 * - 环境变量优先级：OPENCODE_WORKLOOP_LOCALE > OPENCODE_LOCALE。
 * - 字典键值化：每个 key 对应 { zh, en }，占位符写作 `{name}`，缺失参数保留原占位符。
 * - 纯函数、无全局可变状态，不引入后台开销。
 */
export type Locale = "zh-CN" | "en"

export const DEFAULT_LOCALE: Locale = "zh-CN"

export interface LocalizedText {
  readonly zh: string
  readonly en: string
}

export type Dictionary<K extends string = string> = Readonly<Record<K, LocalizedText>>

export function normalizeLocale(value: string | null | undefined): Locale | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase().replace(/_/g, "-")
  if (normalized === "") return undefined
  if (normalized === "zh" || normalized.startsWith("zh-")) return "zh-CN"
  if (normalized === "en" || normalized.startsWith("en-")) return "en"
  return undefined
}

export function resolveLocale(value: string | null | undefined): Locale {
  return normalizeLocale(value) ?? DEFAULT_LOCALE
}

export function localeFromEnv(
  environment: Readonly<Record<string, string | undefined>> =
    (globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }).process?.["env"] ?? {},
): Locale {
  const configured = environment.OPENCODE_WORKLOOP_LOCALE ?? environment.OPENCODE_LOCALE
  return configured === undefined ? DEFAULT_LOCALE : resolveLocale(configured)
}

export type TranslationParams = Readonly<Record<string, string | number | undefined>>

export function interpolate(template: string, params?: TranslationParams): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name]
    return value === undefined ? match : String(value)
  })
}

export function translate<K extends string>(
  dictionary: Dictionary<K>,
  locale: Locale,
  key: K,
  params?: TranslationParams,
): string {
  const entry = dictionary[key]
  if (entry === undefined) return String(key)
  const template = locale === "en" ? entry.en : entry.zh
  return interpolate(template, params)
}

export function createTranslator<K extends string>(dictionary: Dictionary<K>, locale: Locale) {
  return (key: K, params?: TranslationParams) => translate(dictionary, locale, key, params)
}
