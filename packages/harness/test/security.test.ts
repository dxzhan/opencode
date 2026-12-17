import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { createApprovalStore, detectGate } from "../src/approval.js"
import { openHarnessDbAt } from "../src/db.js"
import { memoryLayout, readProjectMemory, writeProjectMemory, deleteProjectMemory } from "../src/memory.js"
import { redactSecrets, redactUnknown } from "../src/redact.js"
import { readEvidenceLog } from "../src/service/store.js"
import { startWorkloopServiceServer } from "../src/service/server.js"
import { guardWorkloopToolCall, workerTaskForSession } from "../src/workloop/guard.js"
import { runDirectory, runTaskStages } from "../src/workloop/pipeline.js"
import { createWorkloopStore } from "../src/workloop/store.js"
import type { StageEvidence, Task } from "../src/workloop/model.js"

function memoryStorage() {
  const map = new Map<string, Schema.Json>()
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        const entries = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, options.limit ?? 100)
          .map(([key, value]) => ({ key, value }))
        return { entries }
      }),
  }
  return { map, storage }
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const sha256 = (data: string) => createHash("sha256").update(data).digest("hex")
const joinCommand = (parts: readonly string[]) => parts.join(" ")

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("workloop security boundaries", () => {
  test("worker guard rejects protected config tamper variants through files, patches, memory and shell", () => {
    const running = { code: "WL-SEC-1", status: "running", sessionID: "ses_worker" }
    const attempts = [
      { tool: "write", input: { path: "/tmp/project/PIPELINE.TOML", content: "x" } },
      { tool: "edit", input: { path: ".ai\\superagent\\pipeline.toml", oldString: "a", newString: "b" } },
      { tool: "memory", input: { action: "write", path: "harness/LOOP-PROJECT.TOML/", content: "x" } },
      {
        tool: "apply_patch",
        input: { patchText: "*** Begin Patch\n*** Update File: .ai/superagent/pipeline.toml\n@@\n-a\n+b\n*** End Patch" },
      },
      { tool: "apply_patch", input: "--- a/.ai/loop-project.toml\n+++ b/.ai/loop-project.toml\n@@\n-a\n+b" },
      { tool: "move_file", input: { source: "notes/pipeline.toml", destination: "notes/renamed.txt" } },
      { tool: "bash", input: { command: "printf x > .ai/superagent/pipeline.toml" } },
      { tool: "bash", input: { command: ["sh", "-c", "sed -i s/a/b/ harness/loop-project.toml"] } },
      { tool: "shell", input: { cmd: "python -c \"open('pipeline.toml','w').write('x')\"" } },
    ]
    for (const attempt of attempts) {
      expect(guardWorkloopToolCall({ ...attempt, task: running })).toMatchObject({
        allowed: false,
        code: "E_WORKER_CONFIG_TAMPER",
      })
    }
    expect(guardWorkloopToolCall({ tool: "bash", input: { command: "git status --short" }, task: running })).toEqual({
      allowed: true,
    })
    expect(
      guardWorkloopToolCall({ tool: "write", input: { path: "/tmp/project/notes.md", content: "ok" }, task: running }),
    ).toEqual({ allowed: true })
  })

  test("worker ancestry mapping blocks worker-spawned child sessions from self-approval", () => {
    const tasks = [{ code: "WL-SEC-1", status: "running", sessionID: "ses_worker" }]
    expect(workerTaskForSession(tasks, "ses_worker")).toMatchObject({ code: "WL-SEC-1" })
    expect(workerTaskForSession(tasks, "ses_child", ["ses_mid", "ses_worker"])).toMatchObject({ code: "WL-SEC-1" })
    expect(workerTaskForSession(tasks, "ses_child", ["ses_root"])).toBeUndefined()
    expect(workerTaskForSession([{ ...tasks[0]!, status: "done" }], "ses_worker")).toBeUndefined()
  })

  test("approval gate detects command variants and rejects unscoped approval reuse", async () => {
    expect(detectGate(joinCommand(["git", "-C", "repo", "push", "origin", "dev"]))).toBe("git_push")
    expect(detectGate(["git", "--no-pager", "push", "origin", "dev"])).toBe("git_push")
    expect(detectGate(joinCommand(["git", "-c", "user.name=x", "push"]))).toBe("git_push")
    expect(detectGate(["rm", "-fr", "build"])).toBe("delete_data")
    expect(detectGate(joinCommand(["rm", "-r", "-f", "build"]))).toBe("delete_data")
    expect(detectGate(joinCommand(["rm", "--recursive", "--force", "build"]))).toBe("delete_data")
    expect(detectGate(joinCommand(["pnpm", "add", "left-pad"]))).toBe("install_dependency")
    expect(detectGate(joinCommand(["python", "-m", "pip", "install", "x"]))).toBe("install_dependency")
    expect(detectGate(joinCommand(["git", "status"]))).toBeUndefined()
    expect(detectGate(joinCommand(["rm", "build"]))).toBeUndefined()

    const { storage } = memoryStorage()
    const store = createApprovalStore(storage, "/project")
    const requested = await run(
      store.request({ kind: "git_push", action: joinCommand(["git", "push"]), now: 1_000 }),
    )
    expect(requested.approval.sessionID).toBeUndefined()
    await run(store.decide(requested.approval.id, "approve", undefined, 1_100))
    expect(await run(store.findApproved("git_push", { sessionID: "ses_attacker" }))).toBeUndefined()
    const checked = await run(store.check({ kind: "git_push", sessionID: "ses_attacker", now: 1_200 }))
    expect(checked.allowed).toBe(false)
  })

  test("redaction hides JSON credentials, provider tokens, URL credentials and private keys", () => {
    const keyName = ["api", "key"].join("_")
    const pem = [
      ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join(""),
      "QUJDREVGRw==",
      ["-----END ", "RSA ", "PRIVATE KEY-----"].join(""),
    ].join("\n")
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signature123"].join(".")
    const raw = [
      `{"${keyName}":"supersecret","note":"Bearer tok.abc"}`,
      "ghp_abcdefghijk12345",
      "github_pat_abcdefghijk_123456",
      "AKIAABCDEFGHIJKLMNOP",
      "https://user:topsecret@example.com/path",
      `${keyName}=plainsecret`,
      jwt,
      pem,
    ].join("\n")
    const masked = redactSecrets(raw)
    for (const secret of [
      "supersecret",
      "tok.abc",
      "ghp_abcdefghijk12345",
      "github_pat_abcdefghijk_123456",
      "AKIAABCDEFGHIJKLMNOP",
      "topsecret",
      "plainsecret",
      "QUJDREVGRw==",
      "signature123",
    ]) {
      expect(masked).not.toContain(secret)
    }
    expect(masked).toContain("***")
    const nested = redactUnknown({ header: `Bearer tok.abc`, nested: { [keyName]: "plainsecret" } })
    expect(JSON.stringify(nested)).not.toContain("tok.abc")
    expect(JSON.stringify(nested)).not.toContain("plainsecret")
  })

  test("memory read/write/delete reject symlink escapes outside the global project store", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-memory-symlink-"))
    dirs.push(root)
    const data = join(root, "data")
    const project = join(root, "project")
    const outside = join(root, "outside")
    await mkdir(project, { recursive: true })
    await mkdir(outside, { recursive: true })
    const layout = memoryLayout(data, project)
    await mkdir(layout.projectMemory, { recursive: true })
    await writeFile(join(outside, "secret.md"), "outside secret\n", "utf8")
    await symlink(outside, join(layout.projectMemory, "link"), "dir")
    await symlink(join(outside, "secret.md"), join(layout.projectMemory, "linked.md"))

    await expect(
      writeProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "link/pwned.md",
        content: "x\n",
      }),
    ).rejects.toThrow(/symlink/)
    await expect(
      readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "link/secret.md" }),
    ).rejects.toThrow(/symlink/)
    await expect(
      readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "linked.md" }),
    ).rejects.toThrow(/symlink/)
    await expect(
      deleteProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "link/secret.md" }),
    ).rejects.toThrow(/symlink/)
    await expect(readFile(join(outside, "pwned.md"), "utf8")).rejects.toThrow()
    expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("outside secret\n")
  })

  test("service event/audit/metric storage redacts credentials before persisting", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-db-redact-"))
    dirs.push(root)
    const db = openHarnessDbAt(root)
    try {
      const keyName = ["api", "key"].join("_")
      const secret = "sk-abcdefghijk"
      const message = `failed ${keyName}=${secret}`
      const event = db.service.appendEvent({
        projectDirectory: "/project",
        kind: "security.test",
        message,
        data: { header: `Bearer ${secret}`, nested: { [keyName]: secret } },
      })
      expect(JSON.stringify(event)).not.toContain(secret)
      expect(JSON.stringify(db.service.listEvents({ projectDirectory: "/project" })[0])).not.toContain(secret)

      const audit = db.service.appendAudit({
        projectDirectory: "/project",
        actor: "web",
        action: "security.test",
        target: message,
        result: "ok",
        detail: { [keyName]: secret },
      })
      expect(JSON.stringify(audit)).not.toContain(secret)
      expect(JSON.stringify(db.service.listAudit({ projectDirectory: "/project" })[0])).not.toContain(secret)

      const metric = db.service.appendMetric({
        projectDirectory: "/project",
        name: "security_test",
        value: 1,
        detail: { [keyName]: secret },
      })
      expect(JSON.stringify(metric)).not.toContain(secret)
      expect(
        JSON.stringify(db.service.listMetrics({ projectDirectory: "/project", name: "security_test" })[0]),
      ).not.toContain(secret)
    } finally {
      db.close()
    }
  })

  test("evidence log read rejects arbitrary paths and symlinks while bounding large files", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-evidence-log-"))
    dirs.push(root)
    const data = join(root, "data")
    const project = join(root, "project")
    await mkdir(project, { recursive: true })
    const outside = join(root, "outside.log")
    await writeFile(outside, "outside secret\n", "utf8")
    const db = openHarnessDbAt(data)
    try {
      const store = createWorkloopStore(db.storage, project)
      const task = await run(store.add({ code: "T1", title: "T1", brief: "log test" }))
      const evidence = (logPath: string): StageEvidence => ({
        stage: "dev",
        attempt: 1,
        verdict: "pass",
        exitCode: 0,
        logPath,
        logSha256: "a".repeat(64),
        at: 1,
      })
      await run(
        store.update(task, { status: "blocked", blockedReason: "test", evidence: [evidence(outside)] }),
      )
      const escaped = readEvidenceLog(db, project, "T1", "dev", 1, data)
      expect(escaped.ok).toBe(false)

      const runDir = join(runDirectory(project, data), "T1")
      await mkdir(runDir, { recursive: true })
      const validLog = join(runDir, "dev-attempt-1.log")
      await writeFile(validLog, "0123456789", "utf8")
      await run(store.update(task, { status: "blocked", blockedReason: "test", evidence: [evidence(validLog)] }))
      const bounded = readEvidenceLog(db, project, "T1", "dev", 1, data, 4)
      expect(bounded).toMatchObject({ ok: true, truncated: true, content: "6789" })

      const linkedLog = join(runDir, "linked.log")
      await symlink(outside, linkedLog)
      await run(store.update(task, { status: "blocked", blockedReason: "test", evidence: [evidence(linkedLog)] }))
      const linked = readEvidenceLog(db, project, "T1", "dev", 1, data)
      expect(linked.ok).toBe(false)
    } finally {
      db.close()
    }
  })

  test("pipeline stage logs redact credentials before writing evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-pipeline-redact-"))
    dirs.push(root)
    const project = join(root, "project")
    const data = join(root, "data")
    await mkdir(join(project, ".ai", "superagent"), { recursive: true })
    await writeFile(
      join(project, ".ai", "superagent", "pipeline.toml"),
      `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo token sk-abcdefghijk; echo ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 1
backoff_s = 30
`,
    )
    const task: Task = {
      id: "t1",
      code: "T1",
      title: "T1",
      brief: "redact log",
      directory: project,
      status: "running",
      priority: 50,
      dependsOn: [],
      attempts: 1,
      maxAttempts: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    const result = runTaskStages(task, { projectRoot: project, dataDirectory: data })
    expect(result.ok).toBe(true)
    const log = await readFile(result.evidence[0]!.logPath, "utf8")
    expect(log).not.toContain("sk-abcdefghijk")
    expect(log).toContain("***")
    expect(result.evidence[0]!.logSha256).toBe(sha256(log))
  })

  test("service GET APIs require discovered projects and reject spoofed Host headers", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-service-security-"))
    dirs.push(root)
    const data = join(root, "data")
    const state = join(root, "state")
    const project = join(root, "project")
    await mkdir(state, { recursive: true })
    await mkdir(project, { recursive: true })
    const db = openHarnessDbAt(data)
    const store = createWorkloopStore(db.storage, project)
    await run(store.add({ code: "T1", title: "T1", brief: "test" }))
    db.close()
    const server = await startWorkloopServiceServer({
      dataDirectory: data,
      stateDirectory: state,
      version: "test",
      hostname: "127.0.0.1",
      port: 0,
      pollMs: 200,
      mainServerProbeMs: 50,
    })
    try {
      const unknown = encodeURIComponent(join(root, "unknown"))
      for (const path of [
        `/api/task?directory=${unknown}&code=T1`,
        `/api/log?directory=${unknown}&code=T1&stage=dev`,
        `/api/config?directory=${unknown}`,
        `/api/observability?directory=${unknown}`,
      ]) {
        const response = await fetch(server.url + path)
        expect(response.status).toBe(404)
      }
      const spoofedStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          server.url + "/api/health",
          { headers: { host: "[::1].evil.example" } },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on("error", reject)
        req.end()
      })
      expect(spoofedStatus).toBe(403)
    } finally {
      await server.close()
    }
  })
})
