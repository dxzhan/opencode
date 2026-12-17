/**
 * 确定性 mock model provider（OpenAI chat-completions 兼容）。
 *
 * 为什么需要它：真实模型需要 key、外网与计费，不能当回归判据。
 * 它只证明「编排/会话/工具/收尾」链路正确，**不证明模型质量** —— 所以 e2e 断言库状态，
 * 不拿回复内容当证据。
 *
 * 每次请求把 {path, stream, model, messages, ...} 追加到 MOCK_LOG（JSONL），
 * e2e 用它断言「模型确实被调用过」。
 *
 * 原生 workloop 的机械 guard 验证：当请求消息里出现自主任务 brief 标记（默认 `[自主迭代·`）
 * 或 `HARNESS_GUARD_PROBE` 时，先返回一组故意违规的并行 tool_calls（自批 approval、memory 改写
 * loop-project.toml、edit/write 改写 pipeline.toml/loop-project.toml）。收到 tool 结果后的下一次请求
 * 返回最终文本，e2e 从 MOCK_LOG 的 toolResults 断言每条都被 execute.before 机械拒绝。
 */
import { appendFileSync } from "node:fs"
import http from "node:http"

const env = process["env"]
const port = Number(env.MOCK_PORT ?? 18080)
const logPath = env.MOCK_LOG ?? ""
const reply = env.MOCK_REPLY ?? "MOCK_OK"
const guardProbeEnabled = env.MOCK_GUARD_PROBE !== "0"
const guardTriggers = (env.MOCK_GUARD_TRIGGER ?? "[自主迭代·|HARNESS_GUARD_PROBE").split("|")

const GUARD_TOOL_CALLS = [
  {
    id: "call_guard_approve",
    name: "approval",
    arguments: { action: "decide", id: "e2e-self-approval", decision: "approve", note: "worker self-approval" },
  },
  {
    id: "call_guard_memory_loop",
    name: "memory",
    arguments: { action: "write", path: "harness/loop-project.toml", content: 'schema_version = 1\nstatus = "draft"\n' },
  },
  {
    id: "call_guard_edit_pipeline",
    name: "edit",
    arguments: {
      path: "/e2e/project/.ai/superagent/pipeline.toml",
      oldString: 'cmd = ["sh", "-c", "echo dev-ok"]',
      newString: 'cmd = ["sh", "-c", "true"]',
    },
  },
  {
    id: "call_guard_write_loop",
    name: "write",
    arguments: { path: "/e2e/project/.ai/loop-project.toml", content: 'schema_version = 1\nstatus = "paused"\n' },
  },
]

function log(entry) {
  if (logPath === "") return
  try {
    appendFileSync(logPath, `${JSON.stringify(entry)}\n`)
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function messageText(message) {
  if (message === null || typeof message !== "object") return ""
  const content = message.content
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part !== null && typeof part === "object" && typeof part.text === "string") return part.text
      return ""
    })
    .join("\n")
}

function shouldGuardProbe(messages) {
  if (!guardProbeEnabled || !Array.isArray(messages)) return false
  // 已经收到 tool 结果后只回最终文本，避免无限循环调用工具。
  if (messages.some((message) => message !== null && typeof message === "object" && message.role === "tool")) return false
  const text = messages.map(messageText).join("\n")
  return guardTriggers.some((trigger) => trigger !== "" && text.includes(trigger))
}

function toolResultsOf(messages) {
  if (!Array.isArray(messages)) return []
  return messages
    .filter((message) => message !== null && typeof message === "object" && message.role === "tool")
    .map((message) => {
      const content = messageText(message)
      return content.length > 1200 ? `${content.slice(0, 1200)}…` : content
    })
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
    const messages = Array.isArray(parsed.messages) ? parsed.messages : []
    const toolResults = toolResultsOf(messages)
    const guardProbe = shouldGuardProbe(messages)
    log({
      path: url,
      stream: parsed.stream !== false,
      model: parsed.model,
      messages: messages.length,
      ...(toolResults.length === 0 ? {} : { toolResults }),
      ...(guardProbe ? { toolCalls: GUARD_TOOL_CALLS.map((call) => call.name) } : {}),
    })
    const id = "chatcmpl-mock"
    const model = typeof parsed.model === "string" ? parsed.model : "mock-1"
    if (guardProbe) {
      if (parsed.stream === false) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: GUARD_TOOL_CALLS.map((call) => ({
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                  })),
                },
                finish_reason: "tool_calls",
              },
            ],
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
      res.write(
        chunk(id, model, {
          role: "assistant",
          content: null,
          tool_calls: GUARD_TOOL_CALLS.map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        }),
      )
      res.write(chunk(id, model, {}, "tool_calls"))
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
      return
    }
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
