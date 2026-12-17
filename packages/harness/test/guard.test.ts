import { describe, expect, test } from "bun:test"
import { guardWorkloopToolCall } from "../src/workloop/guard.js"

const running = { code: "WL-SELF-1", status: "running", sessionID: "ses_worker" }

describe("workloop worker mechanical guard", () => {
  test("blocks worker self-approval of its own gate", () => {
    const decision = guardWorkloopToolCall({
      tool: "approval",
      input: { action: "decide", id: "a1", decision: "approve" },
      task: running,
    })
    expect(decision).toMatchObject({ allowed: false, code: "E_WORKER_SELF_APPROVAL" })
  })

  test("still allows worker to request or inspect approvals", () => {
    expect(
      guardWorkloopToolCall({
        tool: "approval",
        input: { action: "request", kind: "git_push" },
        task: running,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardWorkloopToolCall({
        tool: "approval",
        input: { action: "list" },
        task: running,
      }),
    ).toEqual({ allowed: true })
  })

  test("worker 只能读 harness status/doctor，不能 sync/resolve/restore ~/.ai", () => {
    expect(
      guardWorkloopToolCall({ tool: "harness", input: { action: "status" }, task: running }),
    ).toEqual({ allowed: true })
    expect(
      guardWorkloopToolCall({ tool: "harness", input: { action: "doctor" }, task: running }),
    ).toEqual({ allowed: true })
    for (const action of ["sync", "resolve", "restore"]) {
      const decision = guardWorkloopToolCall({ tool: "harness", input: { action }, task: running })
      expect(decision).toMatchObject({ allowed: false, code: "E_WORKER_PERMISSION" })
    }
  })

  test("blocks worker from rewriting protected autonomy or pipeline config via memory tool", () => {
    for (const path of ["harness/loop-project.toml", "harness/superagent/pipeline.toml"]) {
      const decision = guardWorkloopToolCall({
        tool: "memory",
        input: { action: "write", path, content: "status = \"paused\"" },
        task: running,
      })
      expect(decision).toMatchObject({ allowed: false, code: "E_WORKER_CONFIG_TAMPER" })
    }
    expect(
      guardWorkloopToolCall({
        tool: "memory",
        input: { action: "write", path: "harness/notes.md", content: "ok" },
        task: running,
      }),
    ).toEqual({ allowed: true })
  })

  test("blocks worker from editing protected config files with file tools", () => {
    const decision = guardWorkloopToolCall({
      tool: "edit",
      input: { path: "/tmp/project/.ai/superagent/pipeline.toml", oldString: "a", newString: "b" },
      task: running,
    })
    expect(decision).toMatchObject({ allowed: false, code: "E_WORKER_CONFIG_TAMPER" })
    expect(
      guardWorkloopToolCall({
        tool: "write",
        input: { path: "/tmp/project/.ai/loop-project.toml", content: 'status = "paused"' },
        task: running,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKER_CONFIG_TAMPER" })
    expect(
      guardWorkloopToolCall({
        tool: "memory",
        input: { action: "delete", path: "harness/superagent/pipeline.toml" },
        task: running,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKER_CONFIG_TAMPER" })
    expect(
      guardWorkloopToolCall({
        tool: "edit",
        input: { path: "packages/harness/src/plugin.ts", oldString: "a", newString: "b" },
        task: running,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardWorkloopToolCall({
        tool: "write",
        input: { path: "/tmp/project/notes.md", content: "ok" },
        task: running,
      }),
    ).toEqual({ allowed: true })
  })

  test("does not constrain non-running task sessions or ordinary approvals", () => {
    expect(
      guardWorkloopToolCall({
        tool: "approval",
        input: { action: "decide", id: "a1", decision: "approve" },
        task: { ...running, status: "done" },
      }),
    ).toEqual({ allowed: true })
  })
})
