/**
 * harness 本地 feature flag 解析（不依赖 @opencode/core，避免与 core 的循环依赖）。
 *
 * 审计要点：
 * - 目的：新调度/同步能力按发布规则默认关闭（release），本地/dev/+local 构建默认开启，
 *   也可用环境变量 `OPENCODE_FLAGS` 或 `OPENCODE_HARNESS_FLAGS` 显式开启/关闭。
 * - 语义尽量对齐 core Flag：支持 `key`、`all`、`-key`、`all,-key`；显式 `-key` 优先；
 *   无 override 时仅 channel=local/dev 或版本号含 `+local`（沙箱自建包）默认开启。
 * - 坑点：这里只覆盖进程环境变量/版本判断，尚未读取 config.experimental；等 Plugin Context 扩展 Flag Service 后
 *   应改为统一 Flag.enabled（已登记为后续扩展点，不改当前调用面）。
 * - 边界：未知 key 不猜测，只有列在 HARNESS_FLAG_DEFAULTS 内的 key 才会被开启。
 */
export const HARNESS_FLAG_DEFAULTS = {
  harness_ai_sync: "开启 harness 工具与启动自动 ~/.ai 同步/doctor（默认 release 关闭，local/dev/+local 开启）",
  harness_scheduler_engine: "开启新 workloop 调度内核（后续阶段使用；默认 release 关闭）",
} as const

export type HarnessFlagKey = keyof typeof HARNESS_FLAG_DEFAULTS

function overridesFromEnvironment(environment: Readonly<Record<string, string | undefined>>, key: string): boolean | undefined {
  const tokens = [environment["OPENCODE_HARNESS_FLAGS"], environment["OPENCODE_FLAGS"]]
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .flatMap((value) => value.split(",").map((part) => part.trim()).filter(Boolean))
  let override: boolean | undefined
  for (const token of tokens) {
    if (token === "all") {
      override = override ?? true
      continue
    }
    if (token.startsWith("-")) {
      if (token.slice(1) === key) return false
      continue
    }
    if (token.startsWith("+")) {
      if (token.slice(1) === key) override = true
      continue
    }
    if (token === key) override = true
  }
  return override
}

/**
 * 判断某个 harness flag 是否启用。
 * @param key 仅接受 HARNESS_FLAG_DEFAULTS 声明的 key，防止拼写错误静默开启未知能力。
 */
export function harnessFlagEnabled(
  key: HarnessFlagKey,
  input: {
    readonly channel?: string
    readonly version?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
  } = {},
): boolean {
  if (!(key in HARNESS_FLAG_DEFAULTS)) return false
  const proc = (globalThis as unknown as { process?: { ["env"]?: Record<string, string | undefined> } }).process
  const environment = input.environment ?? proc?.["env"] ?? {}
  const override = overridesFromEnvironment(environment, key)
  if (override !== undefined) return override
  // 本地/开发通道与沙箱 +local 版本默认开启；release（latest/stable 等）默认关闭。
  if (input.channel === "local" || input.channel === "dev") return true
  if (typeof input.version === "string" && input.version.includes("+local")) return true
  return false
}
