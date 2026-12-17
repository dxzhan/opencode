import { NodeFileSystem, NodeHttpServer } from "@effect/platform-node"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpServer, HttpServerResponse } from "effect/http"
import { createServer, type Server } from "node:http"
import { WebUi } from "../src/services/web-ui"

/**
 * `/workloop` 同源反代测试（审计要点）：
 * - HTML 重写 `/api/` → `/workloop/api/`，页面 fetch/EventSource 保持同源前缀；
 * - 转发重写 Host/Origin 到 workloop 服务自身（CSRF 同源校验通过）并移除 main server Authorization；
 * - POST JSON 与 x-wl-csrf 透传；SSE 内容类型/流式响应原样透传；
 * - 非 loopback Origin 403；目标不可达显式 503 且 JSON API 不伪装成功。
 */
async function startMockWorkloop() {
  const seen: Array<{
    method?: string
    url?: string
    host?: string
    origin?: string
    authorization?: string
    csrf?: string
    body: string
  }> = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      seen.push({
        ...(request.method === undefined ? {} : { method: request.method }),
        ...(request.url === undefined ? {} : { url: request.url }),
        ...(typeof request.headers.host === "string" ? { host: request.headers.host } : {}),
        ...(typeof request.headers.origin === "string" ? { origin: request.headers.origin } : {}),
        ...(typeof request.headers.authorization === "string"
          ? { authorization: request.headers.authorization }
          : {}),
        ...(typeof request.headers["x-wl-csrf"] === "string"
          ? { csrf: request.headers["x-wl-csrf"] }
          : {}),
        body,
      })
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(
          '<!doctype html><html><head><meta name="wl-csrf" content="csrf-token"></head><body><script>fetch("/api/health"); new EventSource("/api/stream");</script></body></html>',
        )
        return
      }
      if (url.pathname === "/api/health") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
        response.end(
          JSON.stringify({
            ok: true,
            host: request.headers.host,
            origin: request.headers.origin ?? null,
            authorization: request.headers.authorization ?? null,
          }),
        )
        return
      }
      if (url.pathname === "/api/control") {
        response.writeHead(200, { "content-type": "application/json; charset=utf-8" })
        response.end(JSON.stringify({ ok: true, received: body, csrf: request.headers["x-wl-csrf"] ?? null }))
        return
      }
      if (url.pathname === "/api/stream") {
        response.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache, no-transform",
        })
        response.write("event: hello\ndata: {\"ok\":true}\n\n")
        response.write("event: refresh\ndata: {\"directory\":\"/project\"}\n\n")
        response.end()
        return
      }
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ ok: false, message: "not found" }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as { port: number }
  return { server, url: `http://127.0.0.1:${address.port}`, port: address.port, seen }
}

describe("web UI /workloop reverse proxy", () => {
  test("proxies HTML rewrite, JSON writes, SSE and rejects non-loopback origins", async () => {
    const mock = await startMockWorkloop()
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const transform = yield* WebUi.handler({
              assets: { "index.html": "<html>shell</html>" },
              workloop: { url: mock.url },
            })
            const http = yield* NodeHttpServer.make(createServer, { host: "127.0.0.1", port: 0 })
            yield* http.serve(transform(Effect.succeed(HttpServerResponse.empty({ status: 404 }))))
            const origin = HttpServer.formatAddress(http.address)
            const mainPort = new URL(origin).port

            const page = yield* Effect.promise(() => fetch(`${origin}/workloop`))
            const html = yield* Effect.promise(() => page.text())
            expect(page.status).toBe(200)
            expect(html).toContain("csrf-token")
            expect(html).toContain("/workloop/api/health")
            expect(html).toContain("/workloop/api/stream")

            const health = yield* Effect.promise(() =>
              fetch(`${origin}/workloop/api/health`, {
                headers: {
                  origin: origin,
                  authorization: `Basic ${btoa("opencode:main-secret")}`,
                },
              }),
            )
            const healthBody = (yield* Effect.promise(() => health.json())) as {
              ok: boolean
              host: string
              origin: string | null
              authorization: string | null
            }
            expect(health.status).toBe(200)
            expect(healthBody.ok).toBe(true)
            expect(healthBody.host).toBe(`127.0.0.1:${mock.port}`)
            expect(healthBody.origin).toBe(mock.url)
            expect(healthBody.authorization).toBeNull()

            const control = yield* Effect.promise(() =>
              fetch(`${origin}/workloop/api/control`, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-wl-csrf": "csrf-token",
                  origin: `http://127.0.0.1:${mainPort}`,
                },
                body: JSON.stringify({ directory: "/project", action: "retry", code: "T1" }),
              }),
            )
            const controlBody = (yield* Effect.promise(() => control.json())) as {
              ok: boolean
              received: string
              csrf: string | null
            }
            expect(control.status).toBe(200)
            expect(controlBody).toMatchObject({
              ok: true,
              received: JSON.stringify({ directory: "/project", action: "retry", code: "T1" }),
              csrf: "csrf-token",
            })

            const stream = yield* Effect.promise(() => fetch(`${origin}/workloop/api/stream`))
            expect(stream.status).toBe(200)
            expect(stream.headers.get("content-type")).toContain("text/event-stream")
            const text = yield* Effect.promise(() => stream.text())
            expect(text).toContain("event: hello")
            expect(text).toContain("event: refresh")

            const forbidden = yield* Effect.promise(() =>
              fetch(`${origin}/workloop/api/health`, { headers: { origin: "http://evil.example" } }),
            )
            expect(forbidden.status).toBe(403)

            // 目标 workloop 不可达时显式 503，不伪装 JSON 成功。
            const unavailableTransform = yield* WebUi.handler({
              assets: { "index.html": "<html>shell</html>" },
              workloop: { url: "http://127.0.0.1:1" },
            })
            const http2 = yield* NodeHttpServer.make(createServer, { host: "127.0.0.1", port: 0 })
            yield* http2.serve(unavailableTransform(Effect.succeed(HttpServerResponse.empty({ status: 404 }))))
            const origin2 = HttpServer.formatAddress(http2.address)
            const unavailable = yield* Effect.promise(() => fetch(`${origin2}/workloop/api/health`))
            const unavailableBody = (yield* Effect.promise(() => unavailable.json())) as {
              ok: boolean
              message: string
            }
            expect(unavailable.status).toBe(503)
            expect(unavailableBody.ok).toBe(false)
            expect(unavailableBody.message).toContain("workloop 管理台不可用")
          }),
        ).pipe(Effect.provide(NodeFileSystem.layer)),
      )
    } finally {
      await new Promise<void>((resolve) => mock.server.close(() => resolve()))
    }
  })
})
