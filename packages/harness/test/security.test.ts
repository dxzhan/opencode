import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFile, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { createApprovalStore, detectGate } from "../src/approval.js"
import { listHarnessFiles } from "../src/bootstrap.js"
import { openHarnessDbAt } from "../src/db.js"
import { listHarnessDocs, readHarnessDoc } from "../src/docs.js"
import {
  deleteProjectMemory,
  extractProjectAiMemory,
  memoryLayout,
  readProjectMemory,
  writeProjectMemory,
} from "../src/memory.js"
import { redactSecrets, redactUnknown } from "../src/redact.js"
import { readHarnessAgents, readHarnessSkills } from "../src/registry.js"
import { MAX_HARNESS_TEXT_FILE_BYTES } from "../src/safe-file.js"
import { readEvidenceLog } from "../src/service/store.js"
import { startWorkloopServiceServer } from "../src/service/server.js"
import { MAX_ASSERT_JSON_BYTES, evaluateAssertions } from "../src/workloop/assert.js"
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

  test("worker guard blocks workloop control-plane mutations while allowing follow-up task adds", () => {
    const running = { code: "WL-SEC-1", status: "running", sessionID: "ses_worker" }
    for (const input of [
      { action: "cancel", code: "WL-OTHER" },
      { action: "retry", code: "WL-OTHER" },
      { action: "autonomy", reset: true },
      { action: "autonomy", reset: "true" },
    ]) {
      expect(guardWorkloopToolCall({ tool: "workloop", input, task: running })).toMatchObject({
        allowed: false,
        code: "E_WORKER_PERMISSION",
      })
    }
    expect(
      guardWorkloopToolCall({
        tool: "workloop",
        input: { action: "add", code: "WL-FOLLOW-UP", brief: "follow-up" },
        task: running,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardWorkloopToolCall({ tool: "workloop", input: { action: "autonomy" }, task: running }),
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
    // 包管理器全局选项插在子命令前、shell 引号/反斜杠拼接都不能绕过闸门分类。
    expect(detectGate(joinCommand(["npm", "--prefix", "/tmp", "install", "left-pad"]))).toBe(
      "install_dependency",
    )
    expect(detectGate(joinCommand(["pnpm", "--filter", "pkg", "add", "x"]))).toBe("install_dependency")
    expect(detectGate(joinCommand(["pip", "--isolated", "install", "x"]))).toBe("install_dependency")
    expect(
      detectGate(joinCommand(["python", "-X", "dev", "-m", "pip", "--quiet", "install", "x"])),
    ).toBe("install_dependency")
    expect(detectGate("'git' push origin dev")).toBe("git_push")
    expect(detectGate("g\\it push origin dev")).toBe("git_push")
    expect(detectGate("'rm' -rf build")).toBe("delete_data")
    expect(detectGate("npm run test")).toBeUndefined()
    expect(detectGate("pip uninstall x")).toBeUndefined()
    expect(detectGate(joinCommand(["git", "status"]))).toBeUndefined()
    expect(detectGate(joinCommand(["rm", "build"]))).toBeUndefined()
    const noisySpaces = joinCommand(["npm", " ".repeat(50_000)])
    const started = Date.now()
    expect(detectGate(noisySpaces)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(1_000)

    // 对抗样本：重复的包管理器/删除命令 token 与私钥前缀不得触发正则二次回溯；
    // 紧贴参数的短选项和 shell 续行也不能绕过闸门分类。
    const gitWord = ["g", "i", "t"].join("")
    const pushWord = ["p", "u", "s", "h"].join("")
    expect(detectGate(`${gitWord} -C/tmp ${pushWord} origin dev`)).toBe("git_push")
    expect(detectGate(`${gitWord} \\\n${pushWord} origin dev`)).toBe("git_push")
    const rmWord = ["r", "m"].join("")
    const repeatedManagers = joinCommand(Array.from({ length: 20_000 }, () => "npm"))
    const repeatedPython = ("python ").repeat(20_000)
    const repeatedDelete = joinCommand(Array.from({ length: 20_000 }, () => `${rmWord} -`))
    const repeatedPemPrefix = "BEGIN ".repeat(20_000)
    const adversarialStarted = Date.now()
    expect(detectGate(repeatedManagers)).toBeUndefined()
    expect(detectGate(repeatedPython)).toBeUndefined()
    expect(detectGate(repeatedDelete)).toBeUndefined()
    expect(detectGate(repeatedPemPrefix)).toBeUndefined()
    expect(Date.now() - adversarialStarted).toBeLessThan(1_000)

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

    const envKey = ["OPENAI", "API", "KEY"].join("_")
    const clientSecretKey = ["client", "Secret"].join("")
    const accessTokenKey = ["access", "Token"].join("")
    const vendorKey = ["openai", "Api", "Key"].join("")
    const rawCompound = `${envKey}=envsecret\n${JSON.stringify({
      [clientSecretKey]: "clientsecret",
      [accessTokenKey]: "tokenvalue",
      [vendorKey]: "keysecret",
    })}`
    const maskedCompound = redactSecrets(rawCompound)
    for (const secret of ["envsecret", "clientsecret", "tokenvalue", "keysecret"]) {
      expect(maskedCompound).not.toContain(secret)
    }
    const compoundObject = redactUnknown({
      [clientSecretKey]: "clientsecret",
      [accessTokenKey]: "tokenvalue",
      [vendorKey]: "keysecret",
      note: "visible",
    })
    expect(compoundObject).toEqual({
      [clientSecretKey]: "***",
      [accessTokenKey]: "***",
      [vendorKey]: "***",
      note: "visible",
    })
  })

  test("redaction stays linear on adversarial hyphenated scheme-like input", () => {
    const input = "a-".repeat(100_000)
    const started = Date.now()
    expect(redactSecrets(input)).toBe(input)
    expect(Date.now() - started).toBeLessThan(1_000)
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

  test("harness docs and skill/agent registries reject symlink escapes and oversized files", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-docs-registry-security-"))
    dirs.push(root)
    const home = join(root, "home")
    const global = join(home, ".ai")
    const project = join(root, "project")
    const outside = join(root, "outside")
    const env = { ...process["env"], HOME: home, OPENCODE_HARNESS_HOME: "" }
    try {
      await mkdir(join(global, "skills", "leak"), { recursive: true })
      await mkdir(join(global, "agents"), { recursive: true })
      await mkdir(join(project, ".ai", "harness"), { recursive: true })
      await mkdir(join(project, ".ai", "skills", "projleak"), { recursive: true })
      await mkdir(join(project, ".ai", "agents"), { recursive: true })
      await mkdir(outside, { recursive: true })
      const outsideSkill = "OUTSIDE_SKILL_VALUE"
      const outsideAgent = "OUTSIDE_AGENT_VALUE"
      const outsideDoc = "OUTSIDE_DOC_VALUE"
      await writeFile(join(outside, "skill.md"), outsideSkill, "utf8")
      await writeFile(
        join(outside, "agent.md"),
        `---\nmode: subagent\ndescription: leaked\n---\n${outsideAgent}\n`,
        "utf8",
      )
      await writeFile(join(outside, "doc.md"), outsideDoc, "utf8")
      await writeFile(join(outside, "secret.md"), "OUTSIDE_DIRECTORY_VALUE", "utf8")
      await symlink(join(outside, "skill.md"), join(global, "skills", "leak", "SKILL.md"))
      await symlink(join(outside, "skill.md"), join(project, ".ai", "skills", "projleak", "SKILL.md"))
      await symlink(join(outside, "agent.md"), join(global, "agents", "leak.md"))
      await symlink(join(outside, "agent.md"), join(project, ".ai", "agents", "leak.md"))
      await symlink(join(outside, "doc.md"), join(project, ".ai", "harness", "escape.md"))
      await symlink(outside, join(project, ".ai", "linked"))
      const huge = join(project, ".ai", "harness", "huge.md")
      await writeFile(huge, "x", "utf8")
      await truncate(huge, MAX_HARNESS_TEXT_FILE_BYTES + 1)
      await writeFile(join(project, ".ai", "harness", "ok.md"), "safe document\n", "utf8")

      expect(await readHarnessDoc({ projectDirectory: project, path: "harness/escape.md", env })).toBeUndefined()
      expect(await readHarnessDoc({ projectDirectory: project, path: "linked/secret.md", env })).toBeUndefined()
      expect(await readHarnessDoc({ projectDirectory: project, path: "harness/huge.md", env })).toBeUndefined()
      expect(await readHarnessDoc({ projectDirectory: project, path: "harness/ok.md", env })).toMatchObject({
        content: "safe document\n",
      })
      const listed = await listHarnessFiles(project, env)
      expect(listed.some((file) => file.path.includes("escape") || file.path.includes("huge"))).toBe(false)
      const docs = await listHarnessDocs({ projectDirectory: project, env, includeContent: true })
      expect(JSON.stringify(docs)).not.toContain(outsideDoc)
      expect(JSON.stringify(docs)).not.toContain("OUTSIDE_DIRECTORY_VALUE")

      const skills = readHarnessSkills(global, project)
      expect(skills).toEqual([])
      expect(JSON.stringify(skills)).not.toContain(outsideSkill)
      const agents = readHarnessAgents(global, project)
      expect(agents).toEqual([])
      expect(JSON.stringify(agents)).not.toContain(outsideAgent)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test("evidence log read rejects an allowed root replaced by a symlink outside the project", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-evidence-root-symlink-"))
    dirs.push(root)
    const project = join(root, "project")
    const data = join(root, "data")
    const outside = join(root, "outside")
    await mkdir(join(project, ".ai", "state", "workloop"), { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(project, ".ai", "state", "workloop", "runs"), "dir")
    const logPath = join(outside, "dev-attempt-1.log")
    await writeFile(logPath, "outside evidence value\n", "utf8")
    const db = openHarnessDbAt(data)
    try {
      const store = createWorkloopStore(db.storage, project)
      const task = await run(store.add({ code: "T1", title: "T1", brief: "log root symlink" }))
      await run(
        store.update(task, {
          status: "blocked",
          blockedReason: "test",
          evidence: [
            {
              stage: "dev",
              attempt: 1,
              verdict: "pass",
              exitCode: 0,
              logPath,
              logSha256: "a".repeat(64),
              at: 1,
            },
          ],
        }),
      )
      const escaped = readEvidenceLog(db, project, "T1", "dev", 1, data)
      expect(escaped.ok).toBe(false)
    } finally {
      db.close()
    }
  })

  test("memory operations reject symlinked project memory root, legacy root and extract target", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-memory-root-symlink-"))
    dirs.push(root)
    const data = join(root, "data")
    const outside = join(root, "outside")
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, "secret.md"), "outside secret\n", "utf8")

    const project = join(root, "project")
    await mkdir(project, { recursive: true })
    const layout = memoryLayout(data, project)
    await mkdir(dirname(layout.projectMemory), { recursive: true })
    await symlink(outside, layout.projectMemory, "dir")
    await expect(
      writeProjectMemory({
        dataDirectory: data,
        projectDirectory: project,
        relativePath: "pwned.md",
        content: "x\n",
      }),
    ).rejects.toThrow(/symlink/)
    await expect(
      readProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "secret.md" }),
    ).rejects.toThrow(/symlink/)
    await expect(
      deleteProjectMemory({ dataDirectory: data, projectDirectory: project, relativePath: "secret.md" }),
    ).rejects.toThrow(/symlink/)
    await expect(readFile(join(outside, "pwned.md"), "utf8")).rejects.toThrow()
    expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("outside secret\n")

    const legacyProject = join(root, "legacy-project")
    await mkdir(legacyProject, { recursive: true })
    await symlink(outside, join(legacyProject, ".ai"), "dir")
    await expect(
      readProjectMemory({
        dataDirectory: data,
        projectDirectory: legacyProject,
        relativePath: "secret.md",
      }),
    ).rejects.toThrow(/symlink/)

    const extractProject = join(root, "extract-project")
    await mkdir(join(extractProject, ".ai"), { recursive: true })
    await writeFile(join(extractProject, ".ai", "notes.md"), "legacy notes\n", "utf8")
    const extractLayout = memoryLayout(data, extractProject)
    await mkdir(extractLayout.projectMemory, { recursive: true })
    await symlink(outside, extractLayout.projectHarness, "dir")
    await expect(
      extractProjectAiMemory({ dataDirectory: data, projectDirectory: extractProject }),
    ).rejects.toThrow(/symlink/)
    await expect(readFile(join(outside, "notes.md"), "utf8")).rejects.toThrow()
  })

  test("pipeline assertion inputs reject symlinks, oversized JSON and non-regular files without leaking content", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-assert-security-"))
    dirs.push(root)
    const outside = join(root, "outside.json")
    await writeFile(outside, JSON.stringify({ name: "outside-secret" }), "utf8")
    await symlink(outside, join(root, "linked.json"))
    await symlink(outside, join(root, "linked.txt"))
    const oversized = join(root, "oversized.json")
    await writeFile(oversized, "{}", "utf8")
    await truncate(oversized, MAX_ASSERT_JSON_BYTES + 1)
    const ctx = { exitCode: 0, projectRoot: root, runDir: root, artifacts: [] }
    const results = evaluateAssertions(
      [
        'json("linked.json", /name == "outside-secret")',
        'json("oversized.json", /name == "x")',
        'file_nonempty("linked.txt")',
      ],
      ctx,
    )
    expect(results[0]).toMatchObject({ ok: false, indeterminate: true })
    expect(results[0]?.detail).toContain("符号链接")
    expect(results[0]?.detail).not.toContain("outside-secret")
    expect(results[1]).toMatchObject({ ok: false, indeterminate: true })
    expect(results[1]?.detail).toMatch(/上限/)
    expect(results[2]).toMatchObject({ ok: false })
    expect(results[2]?.detail).toContain("符号链接")
  })

  test("pipeline evidence detail redacts credentials from assertion output", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-pipeline-detail-redact-"))
    dirs.push(root)
    const project = join(root, "project")
    const data = join(root, "data")
    await mkdir(join(project, ".ai", "superagent"), { recursive: true })
    const secret = "sk-abcdefghijk"
    await writeFile(join(project, "report.json"), JSON.stringify({ name: secret }), "utf8")
    await writeFile(
      join(project, ".ai", "superagent", "pipeline.toml"),
      `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "true"]
assert = ["json(\\"report.json\\", \\"/name\\") == \\"expected\\""]
n_min = 0
max_attempts = 1
backoff_s = 30
`,
    )
    const task: Task = {
      id: "t1",
      code: "T1",
      title: "T1",
      brief: "redact detail",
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
    expect(result.ok).toBe(false)
    const evidence = result.evidence[0]!
    expect(evidence.detail).not.toContain(secret)
    expect(evidence.detail).toContain("***")
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result.blockedReason)).not.toContain(secret)
  })

  test("pipeline assertion inputs reject project-root escapes and parent-directory symlinks", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-assert-escape-"))
    dirs.push(root)
    const project = join(root, "project")
    const outside = join(root, "outside")
    await mkdir(project, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, "secret.json"), JSON.stringify({ name: "outside-secret" }), "utf8")
    await writeFile(join(outside, "secret.txt"), "outside content", "utf8")
    await symlink(outside, join(project, "linked-dir"), "dir")
    const ctx = { exitCode: 0, projectRoot: project, runDir: project, artifacts: [] }
    const results = evaluateAssertions(
      [
        'json("../outside/secret.json", /name == "outside-secret")',
        `json(${JSON.stringify(join(outside, "secret.json"))}, /name == "outside-secret")`,
        'json("linked-dir/secret.json", /name == "outside-secret")',
        'file_nonempty("../outside/secret.txt")',
        'file_nonempty("linked-dir/secret.txt")',
      ],
      ctx,
    )
    for (const result of results) {
      expect(result.ok).toBe(false)
      expect(result.detail).not.toContain("outside-secret")
      expect(result.detail).not.toContain("outside content")
    }
    expect(results[0]?.indeterminate).toBe(true)
    expect(results[0]?.detail).toMatch(/超出允许目录/)
    expect(results[2]?.detail).toContain("符号链接")
    expect(results[3]?.indeterminate).toBe(true)
    expect(results[4]?.detail).toContain("符号链接")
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
