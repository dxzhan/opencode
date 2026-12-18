import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Locale } from "@opencode/harness/i18n"
import {
  readWorkloopServiceState,
  WORKLOOP_SERVICE_DEFAULT_PORT,
  workloopServiceStatePath,
  workloopServiceURL,
} from "@opencode/harness/service/state"
import { currentWorkloopLocale, workloopTuiText } from "./workloop-i18n"

/**
 * TUI 打开 Web 管理台的唯一入口（与 `opencode workloop open` 共享状态文件契约）。
 *
 * 坑点/边界：
 * - TUI 只读取 `<state>/workloop-service.json`（随时随 opencode service 托管启动的 workloop 子进程写入），
 *   不自己拉起服务；服务未启动/不健康时返回明确消息并由调用方 toast，不静默失败。
 * - 测试可注入 stateDirectory/probe/opener，避免真正启动浏览器或访问端口。
 * - 状态文件可能不存在（旧版本/服务停止），此时尝试探测默认端口 49375，仅健康才打开。
 */
export interface OpenWorkloopWebResult {
  readonly ok: boolean
  readonly url?: string
  readonly message: string
}

export interface OpenWorkloopWebOptions {
  readonly stateDirectory?: string
  readonly probe?: (url: string, timeoutMs?: number) => Promise<{ readonly ok: boolean; readonly error?: string; readonly status?: number }>
  readonly opener?: (url: string) => void
  readonly timeoutMs?: number
  readonly locale?: Locale
}

export function defaultWorkloopStateDirectory(): string {
  const environment = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.["env"] ?? {}
  if (environment.OPENCODE_WORKLOOP_STATE_DIR) return environment.OPENCODE_WORKLOOP_STATE_DIR
  const stateHome = environment.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateHome, "opencode")
}

async function defaultProbe(url: string, timeoutMs = 1_200) {
  try {
    const response = await fetch(new URL("/api/health", url), { signal: AbortSignal.timeout(timeoutMs) })
    return { ok: response.ok, status: response.status }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function defaultOpener(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]]
  const child = spawn(command, args, { detached: true, stdio: "ignore" })
  child.once("error", () => {
    // 无桌面环境时 URL 已在 toast 提示中告知用户手动打开。
  })
  child.unref()
}

/**
 * 状态文件读取复用 @opencode/harness 的同一契约解析器（schemaVersion/必填字段校验），
 * 不在 TUI 内另写一套宽松 JSON 解析；文件存在但内容无效时显式报错，不退回默认端口猜测。
 */
function readState(stateDirectory: string):
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "invalid"; readonly path: string }
  | { readonly kind: "ready"; readonly path: string; readonly url: string } {
  const path = workloopServiceStatePath(stateDirectory)
  if (!existsSync(path)) return { kind: "missing", path }
  const state = readWorkloopServiceState(stateDirectory)
  if (state === undefined) return { kind: "invalid", path }
  return { kind: "ready", path, url: state.url }
}

export async function openWorkloopWeb(options: OpenWorkloopWebOptions = {}): Promise<OpenWorkloopWebResult> {
  const locale = currentWorkloopLocale(options.locale)
  const probe = options.probe ?? defaultProbe
  const stateDirectory = options.stateDirectory ?? defaultWorkloopStateDirectory()
  const stateFile = readState(stateDirectory)
  if (stateFile.kind === "invalid") {
    return {
      ok: false,
      message: workloopTuiText(locale, "open.invalid", { path: stateFile.path }),
    }
  }
  const stateUrl = stateFile.kind === "ready" ? stateFile.url : undefined
  const candidates = stateUrl === undefined ? [workloopServiceURL("127.0.0.1", WORKLOOP_SERVICE_DEFAULT_PORT)] : [stateUrl]
  let lastError: string | undefined
  for (const url of candidates) {
    const result = await probe(url, options.timeoutMs)
    if (!result.ok) {
      lastError = result.error ?? `HTTP ${result.status ?? "?"}`
      continue
    }
    try {
      ;(options.opener ?? defaultOpener)(url)
    } catch (error) {
      return {
        ok: true,
        url,
        message: workloopTuiText(locale, "open.openerFailed", {
          url,
          error: error instanceof Error ? error.message : String(error),
        }),
      }
    }
    return { ok: true, url, message: workloopTuiText(locale, "open.opened", { url }) }
  }
  return {
    ok: false,
    message:
      stateUrl === undefined
        ? workloopTuiText(locale, "open.notRunning", { path: stateFile.path })
        : workloopTuiText(locale, "open.unavailable", {
            url: stateUrl,
            error: lastError ?? workloopTuiText(locale, "open.unknown"),
          }),
  }
}
