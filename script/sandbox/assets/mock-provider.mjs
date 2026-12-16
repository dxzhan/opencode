/**
 * 确定性 mock model provider（OpenAI chat-completions 兼容）。
 *
 * 为什么需要它：真实模型需要 key、外网与计费，不能当回归判据。
 * 它只证明「编排/会话/工具/收尾」链路正确，**不证明模型质量** —— 所以 e2e 断言库状态，
 * 不拿回复内容当证据。
 *
 * 每次请求把 {path, stream, model, messages} 追加到 MOCK_LOG（JSONL），
 * e2e 用它断言「模型确实被调用过」。
 */
import { appendFileSync } from "node:fs"
import http from "node:http"

const port = Number(process.env.MOCK_PORT ?? 18080)
const logPath = process.env.MOCK_LOG ?? ""
const reply = process.env.MOCK_REPLY ?? "MOCK_OK"

function log(entry) {
  if (logPath === "") return
  try {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function chunk(id, model, delta, finish = null) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`
}

const server = http.createServer((req, res) => {
  let body = ""
  req.on("data", (c) => (body += c))
  req.on("end", () => {
    const url = req.url ?? "/"
    if (url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (!url.endsWith("/chat/completions")) {
      log({ path: url, unsupported: true })
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: `mock: unsupported ${url}` } }))
      return
    }
    let parsed = {}
    try {
      parsed = JSON.parse(body === "" ? "{}" : body)
    } catch {
      log({ path: url, parseError: true })
      parsed = {}
    }
    log({
      path: url,
      stream: parsed.stream !== false,
      model: parsed.model,
      messages: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
    })
    const id = "chatcmpl-mock"
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1"
    if (parsed.stream === false) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          id,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      )
      return
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    })
    res.write(chunk(id, model, { role: "assistant", content: reply }))
    res.write(chunk(id, model, {}, "stop"))
    res.write(
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\n`,
    )
    res.write("data: [DONE]\n\n")
    res.end()
  })
})

server.listen(port, "127.0.0.1", () => console.log(`mock provider listening on 127.0.0.1:${port}`))
