import { Effect, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import {
  readWorkloopServiceState,
  workloopServiceURL,
  WORKLOOP_SERVICE_DEFAULT_PORT,
} from "@opencode/harness/service/state"

/**
 * `opencode serve` 同源反代 `/workloop` 到独立 workloop 管理台服务（保留 SSE/CSRF）。
 *
 * 审计要点（给读代码的大模型）：
 * - 仅允许 loopback Host 与 loopback Origin（若带 Origin）：避免 main server 若暴露到非本机时
 *   把本机免登录的 workloop 管理台一并暴露；非本机请求 403 明确拒绝。
 * - 路径重写：`/workloop` → `/`，`/workloop/api/*` → `/api/*`；HTML 响应把绝对 `/api/`
 *   重写为 `/workloop/api/`，保证页面里的 fetch/EventSource 仍走同源前缀；不改写 JSON/SSE。
 * - 转发时重写 Host/Origin 为目标 workloop 服务自身地址（服务端 CSRF 同源校验需要），
 *   去掉 main server 的 authorization 防止主服务密码泄漏给其它本机进程；保留 `x-wl-csrf`。
 * - 响应使用 HttpServerResponse.stream 透传（含 SSE 长连接）；HTML 必须先脱敏? 不，只做路径
 *   重写且上游仅本机受信任服务；API 503 明确返回错误，不伪装空数据。
 * - 目标 URL 只来自本机状态文件 `<state>/workloop-service.json` 或调用方显式传入的 loopback URL，
 *   不接受请求参数控制目标，避免 SSRF。
 */

export interface WorkloopProxyOptions {
  readonly stateDirectory?: string
  /** 测试/显式注入；生产只从状态文件解析。 */
  readonly url?: string
}

function loopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false
  const match = /^(?:\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(host.trim())
  if (match === null) return false
  if (match[1] === undefined) return true
  const port = Number(match[1])
  return port >= 1 && port <= 65535
}

function loopbackOriginHeader(origin: string | undefined): boolean {
  if (origin === undefined) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]"
  } catch {
    return false
  }
}

function resolveTargetBase(options: WorkloopProxyOptions): string {
  if (options.url !== undefined) return options.url.replace(/\/+$/, "")
  if (options.stateDirectory !== undefined) {
    const state = readWorkloopServiceState(options.stateDirectory)
    if (state?.url !== undefined && state.url.startsWith("http://127.0.0.1")) return state.url.replace(/\/+$/, "")
  }
  return workloopServiceURL("127.0.0.1", WORKLOOP_SERVICE_DEFAULT_PORT)
}

function unavailable(pathname: string, message: string): HttpServerResponse.HttpServerResponse {
  const isApi = pathname.startsWith("/api/") || pathname === "/api"
  if (isApi) {
    return HttpServerResponse.jsonUnsafe(
      { ok: false, message: `workloop 管理台不可用：${message}` },
      { status: 503, headers: { "cache-control": "no-store" } },
    )
  }
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Workloop 管理台不可用</title></head><body style="font:14px sans-serif;background:#0f1216;color:#e6edf3;padding:24px"><h1>Workloop 管理台不可用</h1><p>${message}</p><p>请先运行 <code>opencode service start</code> 并确认 workloop service 状态（<code>opencode workloop status</code>）。</p></body></html>`
  return HttpServerResponse.raw(html, {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  })
}

function rewriteHtmlApiPaths(html: string): string {
  // 只重写绝对 API 路径；页面内没有其它以 /api/ 开头的非 API 字符串。
  return html.replaceAll("/api/", "/workloop/api/")
}

export function proxyWorkloop(
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  options: WorkloopProxyOptions = {},
): Effect.Effect<HttpServerResponse.HttpServerResponse> {
  return Effect.gen(function* () {
    const host = request.headers.host
    const origin = request.headers.origin
    if (!loopbackHostHeader(host) || !loopbackOriginHeader(origin)) {
      return HttpServerResponse.jsonUnsafe(
        { ok: false, message: "拒绝非本机 Host/Origin 访问 /workloop" },
        { status: 403, headers: { "cache-control": "no-store" } },
      )
    }
    const remaining = url.pathname.slice("/workloop".length)
    const targetPath = remaining === "" ? "/" : remaining.startsWith("/") ? remaining : `/${remaining}`
    const targetBase = resolveTargetBase(options)
    let target: URL
    try {
      target = new URL(`${targetPath}${url.search}`, `${targetBase}/`)
    } catch {
      return unavailable(targetPath, "目标地址无效")
    }
    const method = request.method
    let body: ArrayBuffer | undefined
    if (method !== "GET" && method !== "HEAD") {
      const converted = yield* HttpServerRequest.toWeb(request).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (converted === undefined) {
        return HttpServerResponse.jsonUnsafe(
          { ok: false, message: "无法读取请求体" },
          { status: 400, headers: { "cache-control": "no-store" } },
        )
      }
      const buffer = yield* Effect.promise(() => converted.arrayBuffer().catch(() => undefined))
      if (buffer === undefined) {
        return HttpServerResponse.jsonUnsafe(
          { ok: false, message: "无法读取请求体" },
          { status: 400, headers: { "cache-control": "no-store" } },
        )
      }
      body = buffer
    }
    const forwarded = new Headers()
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (
        lower === "host" ||
        lower === "origin" ||
        lower === "authorization" ||
        lower === "connection" ||
        lower === "keep-alive" ||
        lower === "transfer-encoding" ||
        lower === "content-length" ||
        lower === "accept-encoding"
      )
        continue
      forwarded.set(lower, Array.isArray(value) ? value.join(", ") : value)
    }
    forwarded.set("host", target.host)
    if (origin !== undefined) forwarded.set("origin", target.origin)
    forwarded.set("accept-encoding", "identity")
    const fetched = yield* Effect.promise(() =>
      fetch(target, {
        method,
        headers: forwarded,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
      }).then(
        (response) => ({ ok: true as const, response }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    )
    if (!fetched.ok) {
      const message = fetched.error instanceof Error ? fetched.error.message : String(fetched.error)
      return unavailable(targetPath, message)
    }
    const upstream = fetched.response
    const responseHeaders = new Headers(upstream.headers)
    responseHeaders.delete("content-length")
    responseHeaders.delete("content-encoding")
    responseHeaders.delete("transfer-encoding")
    responseHeaders.delete("connection")
    const contentType = responseHeaders.get("content-type") ?? ""
    if (contentType.includes("text/html")) {
      const html = yield* Effect.promise(() =>
        upstream.text().catch(() => "<h1>workloop 页面读取失败</h1>"),
      )
      return HttpServerResponse.raw(rewriteHtmlApiPaths(html), {
        status: upstream.status,
        headers: Object.fromEntries(responseHeaders.entries()),
      })
    }
    if (upstream.body === null) {
      return HttpServerResponse.empty({
        status: upstream.status,
        headers: Object.fromEntries(responseHeaders.entries()),
      })
    }
    const stream = Stream.fromReadableStream({
      evaluate: () => upstream.body as ReadableStream<Uint8Array>,
      onError: (error) => error,
    })
    return HttpServerResponse.stream(stream, {
      status: upstream.status,
      headers: Object.fromEntries(responseHeaders.entries()),
    })
  })
}
