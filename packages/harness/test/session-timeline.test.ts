import { describe, expect, test } from "bun:test"
import {
  normalizeTimelineEvent,
  normalizeTimelineMessage,
  normalizeTimelineMessages,
  TIMELINE_LIMITS,
} from "../src/service/session-timeline.js"

/**
 * 会话时间线归一化测试（给审计者）：
 * - 反向/安全：消息文本、推理、工具 input/output/error 与实时 delta 都先脱敏；复合键名 api_key 也不能泄漏。
 * - 截断：超长文本/工具输出截断并标记 truncated，保留 originalLength 以便 UI 提示查看原文。
 * - 保真：未知消息类型不丢弃；工具调用摘要从 command/path 等字段生成，状态保留 streaming/running/completed/error。
 */
describe("workloop session timeline normalization", () => {
  test("redacts secrets and truncates user/assistant/tool content with explicit flags", () => {
    const user = normalizeTimelineMessage({
      id: "msg_u",
      type: "user",
      time: { created: 1 },
      text: "please use Bearer tok.abc123 and api_key=supersecret",
      files: [{ name: "a.png" }],
    })
    expect(user).toMatchObject({ id: "msg_u", type: "user", role: "user" })
    expect(user?.text).not.toContain("tok.abc123")
    expect(user?.text).not.toContain("supersecret")
    expect(user?.status).toBe("1 file(s)")

    const long = "x".repeat(TIMELINE_LIMITS.text + 10)
    const assistant = normalizeTimelineMessage({
      id: "msg_a",
      type: "assistant",
      agent: "build",
      model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "default" },
      time: { created: 2 },
      content: [
        { type: "reasoning", text: "thinking token=supersecret" },
        { type: "text", text: long },
        {
          type: "tool",
          id: "call_1",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo hi", api_key: "supersecret" },
            content: [{ type: "text", text: `output ${"y".repeat(TIMELINE_LIMITS.toolOutput + 5)}` }],
          },
        },
        {
          type: "tool",
          id: "call_2",
          name: "read",
          state: {
            status: "error",
            input: { path: "/tmp/a.txt" },
            error: { type: "not_found", message: "missing token=supersecret" },
          },
        },
      ],
    })
    expect(assistant).toMatchObject({
      type: "assistant",
      role: "assistant",
      agent: "build",
      model: "opencode-go/deepseek-v4.1-flash#default",
      truncated: true,
    })
    expect(assistant?.reasoning).not.toContain("supersecret")
    expect(assistant?.text).toContain("truncated")
    expect(assistant?.tools).toHaveLength(2)
    expect(assistant?.tools?.[0]).toMatchObject({ id: "call_1", name: "shell", status: "completed", truncated: true })
    expect(assistant?.tools?.[0]?.summary).toContain("echo hi")
    expect(assistant?.tools?.[0]?.input).not.toContain("supersecret")
    expect(assistant?.tools?.[0]?.output).not.toContain("supersecret")
    expect(assistant?.tools?.[1]).toMatchObject({ id: "call_2", status: "error" })
    expect(assistant?.tools?.[1]?.error).not.toContain("supersecret")

    const shell = normalizeTimelineMessage({
      id: "msg_s",
      type: "shell",
      shellID: "sh_1",
      command: "git status",
      status: "exited",
      output: { text: "clean" },
      time: { created: 3 },
    })
    expect(shell).toMatchObject({ type: "shell", role: "tool" })
    expect(shell?.tools?.[0]?.summary).toContain("git status")
    expect(shell?.tools?.[0]?.status).toBe("completed")
  })

  test("keeps unknown message types as compact summaries instead of dropping data", () => {
    const message = normalizeTimelineMessages([
      { id: "msg_x", type: "model-switched", time: { created: 1 }, model: { providerID: "p", id: "m" } },
      { id: "msg_bad" },
    ])
    expect(message).toHaveLength(1)
    expect(message[0]).toMatchObject({ id: "msg_x", type: "event", role: "system" })
    expect(message[0]?.text).toContain("model-switched")
  })

  test("normalizes live session events and redacts deltas, tool output and errors", () => {
    expect(normalizeTimelineEvent({ type: "shell.exited", data: { sessionID: "s" } })).toBeUndefined()
    expect(normalizeTimelineEvent({ type: "session.text.delta", data: { sessionID: "s" } })).toMatchObject({
      type: "session.text.delta",
      sessionID: "s",
    })
    const delta = normalizeTimelineEvent({
      id: "evt",
      created: 10,
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: "msg_1", ordinal: 2, delta: "hi token=supersecret" },
    })
    expect(delta).toMatchObject({
      type: "session.text.delta",
      sessionID: "ses_1",
      assistantMessageID: "msg_1",
      ordinal: 2,
    })
    expect(delta?.delta).not.toContain("supersecret")

    const tool = normalizeTimelineEvent({
      type: "session.tool.success",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_1",
        content: [{ type: "text", text: "result Bearer tok.abc" }],
        executed: true,
      },
    })
    expect(tool).toMatchObject({ type: "session.tool.success", status: "completed", toolID: "call_1" })
    expect(tool?.text).not.toContain("tok.abc")

    const failed = normalizeTimelineEvent({
      type: "session.tool.failed",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_2",
        error: { message: "boom api_key=supersecret" },
      },
    })
    expect(failed).toMatchObject({ status: "error" })
    expect(failed?.text).not.toContain("supersecret")
  })
})
