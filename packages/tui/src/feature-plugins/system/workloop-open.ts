import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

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
}

export function defaultWorkloopStateDirectory(): string {
  if (process.env.OPENCODE_WORKLOOP_STATE_DIR) return process.env.OPENCODE_WORKLOOP_STATE_DIR
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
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

function readStateUrl(stateDirectory: string): string | undefined {
  const path = join(stateDirectory, "workloop-service.json")
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { url?: unknown; status?: unknown }
    if (typeof parsed.url !== "string" || parsed.url.trim() === "") return undefined
    return parsed.url
  } catch {
    return undefined
  }
}

export async function openWorkloopWeb(options: OpenWorkloopWebOptions = {}): Promise<OpenWorkloopWebResult> {
  const probe = options.probe ?? defaultProbe
  const stateDirectory = options.stateDirectory ?? defaultWorkloopStateDirectory()
  const stateUrl = readStateUrl(stateDirectory)
  const candidates = stateUrl === undefined ? ["http://127.0.0.1:49375"] : [stateUrl]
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
      return { ok: true, url, message: `workloop 管理台地址：${url}（打开浏览器失败：${error instanceof Error ? error.message : String(error)}）` }
    }
    return { ok: true, url, message: `已打开 workloop 管理台：${url}` }
  }
  return {
    ok: false,
    message: stateUrl === undefined
      ? `workloop 管理台未运行（状态文件 ${join(stateDirectory, "workloop-service.json")} 不存在；先启动 opencode service）`
      : `workloop 管理台不可用（${stateUrl}：${lastError ?? "unknown"}）`,
  }
}
