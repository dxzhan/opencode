import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"
import { harnessDbPath, openHarnessDbAt } from "../src/db.js"
import { defaultHarnessFilesSync } from "../src/bootstrap.js"
import { projectHarnessRoot } from "../src/project-paths.js"
import { guardConcurrentWorktreeWrite, guardWorkloopToolCall } from "../src/workloop/guard.js"
import { runTaskStages } from "../src/workloop/pipeline.js"
import {
  cleanupTaskWorktree,
  createGitWorktree,
  detectGitRepo,
  isRegisteredWorktree,
  mainTreeDirtyPaths,
  mergeTaskWorktree,
  normalizeOwnership,
  ownershipMatches,
  ownershipsOverlap,
  preserveWorktreeChanges,
  reconcileWorktreeRecords,
  relativeInsideRoot,
  registeredWorktrees,
  renderWorktreeProjection,
  resourceNamespaceFor,
  resourceTmpRootFor,
  taskBranchName,
  taskWorktreePath,
  worktreeRootFor,
  writeWorktreeProjection,
  type WorktreeRecord,
} from "../src/workloop/worktree.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

function git(args: ReadonlyArray<string>, cwd: string) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process["env"], GIT_TERMINAL_PROMPT: "0" },
  })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`)
  }
  return result.stdout.trim()
}

async function makeRepo(root: string, files: Record<string, string> = { "README.md": "base\n" }) {
  const repo = join(root, "repo")
  await mkdir(repo, { recursive: true })
  git(["init"], repo)
  git(["symbolic-ref", "HEAD", "refs/heads/main"], repo)
  git(["config", "user.name", "test"], repo)
  git(["config", "user.email", "test@example.com"], repo)
  for (const [rel, content] of Object.entries(files)) {
    const target = join(repo, rel)
    await mkdir(join(target, ".."), { recursive: true })
    await writeFile(target, content, "utf8")
  }
  git(["add", "-A"], repo)
  git(["commit", "-m", "base"], repo)
  return repo
}

async function withTemp(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "opencode-worktree-"))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const recordFor = (overrides: Partial<WorktreeRecord> = {}): WorktreeRecord => ({
  id: "wt-1",
  projectDirectory: "/project",
  taskId: "task-1",
  taskCode: "T1",
  role: "worker",
  mode: "branch-write",
  path: "/managed/T1/worktree",
  branch: "workloop/T1-1",
  baseCommit: "a".repeat(40),
  ownership: ["src/**"],
  status: "active",
  resourceNamespace: "project/T1",
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe("worktree ownership and guard rules", () => {
  test("ownership matching and overlap detect conflicts while rejecting escapes", () => {
    expect(ownershipMatches(["src/**"], "src/a/b.ts")).toBe(true)
    expect(ownershipMatches(["src/**"], "docs/a.md")).toBe(false)
    expect(ownershipMatches(["src/*.ts"], "src/a.ts")).toBe(true)
    expect(ownershipMatches(["README.md"], "README.md")).toBe(true)
    expect(ownershipsOverlap(["src/**"], ["src/plugin.ts"])).toBe(true)
    expect(ownershipsOverlap(["src/**"], ["docs/**"])).toBe(false)
    expect(ownershipsOverlap(["**"], ["docs/**"])).toBe(true)
    expect(normalizeOwnership(undefined)).toEqual(["**"])
    expect(() => normalizeOwnership(["../outside"])).toThrow(/E_WORKTREE_INPUT/)
    expect(() => normalizeOwnership(["/abs/path"])).toThrow(/E_WORKTREE_INPUT/)
  })

  test("guard path containment and ownership matching share normalized worktree rules", () => {
    expect(relativeInsideRoot("/global/worktrees/T1", "src/../src/a.ts")).toBe("src/a.ts")
    expect(relativeInsideRoot("/global/worktrees/T1", "/global/worktrees/T1")).toBe("")
    expect(relativeInsideRoot("/global/worktrees/T1", "../T2/a.ts")).toBeUndefined()
    expect(relativeInsideRoot("/global/worktrees/T1", "/global/worktrees/T10/a.ts")).toBeUndefined()

    const scope = {
      path: "/global/worktrees/T1",
      mode: "branch-write" as const,
      ownership: ["src/**", "docs/*.md", "README.md"],
      projectDirectory: "/main/project",
    }
    const task = { code: "T1", status: "running", sessionID: "ses_worker", worktree: scope }
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ["src/a.ts", true],
      ["./src/nested/b.ts", true],
      ["src/../docs/a.md", true],
      ["docs/../README.md", true],
      ["docs/sub/a.md", false],
      ["docs/a.txt", false],
      ["src/../other/a.ts", false],
      // 反斜杠在 POSIX 是合法文件名字符、在 Windows 是分隔符：guard 必须与共享 ownership 规则一致。
      ["src\\nested\\b.ts", process.platform === "win32"],
    ]
    for (const [relPath, allowed] of cases) {
      expect(ownershipMatches(scope.ownership, relPath)).toBe(allowed)
      const decision = guardWorkloopToolCall({
        tool: "write",
        input: { path: `${scope.path}/${relPath}`, content: "x" },
        task,
      })
      expect(decision.allowed).toBe(allowed)
    }
    for (const path of [
      "/global/worktrees/T1/../T2/src/a.ts",
      "../T2/src/a.ts",
      "/global/worktrees/T10/src/a.ts",
    ]) {
      expect(
        guardWorkloopToolCall({ tool: "write", input: { path, content: "x" }, task }),
      ).toMatchObject({ allowed: false, code: "E_WORKTREE_PATH_ESCAPE" })
    }
  })

  test("worker guard rejects readonly writes, ownership overreach and main-tree escapes", () => {
    const scope = {
      path: "/global/worktrees/T1",
      mode: "branch-write" as const,
      ownership: ["src/**"],
      projectDirectory: "/main/project",
    }
    const task = { code: "T1", status: "running", sessionID: "ses_worker", worktree: scope }
    expect(
      guardWorkloopToolCall({
        tool: "edit",
        input: { path: "/global/worktrees/T1/src/a.ts", oldString: "a", newString: "b" },
        task,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardWorkloopToolCall({
        tool: "write",
        input: { path: "/global/worktrees/T1/docs/a.md", content: "x" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_OWNERSHIP" })
    expect(
      guardWorkloopToolCall({
        tool: "write",
        input: { path: "/main/project/src/a.ts", content: "x" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_PATH_ESCAPE" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "git merge main" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_PERMISSION" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "echo x > /main/project/src/a.ts" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_PATH_ESCAPE" })
    // 反向样本：无斜杠的裸文件名写入/重定向也必须被 ownership 拦截，不能绕过 shell 路径检查。
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "touch README.md" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_OWNERSHIP" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "echo leak > README.md" },
        task,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_OWNERSHIP" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "touch src/new-file.ts" },
        task,
      }),
    ).toEqual({ allowed: true })

    const readonlyTask = {
      code: "R1",
      status: "running",
      sessionID: "ses_reviewer",
      worktree: { ...scope, path: "/global/worktrees/R1", mode: "readonly-detached" as const },
    }
    expect(
      guardWorkloopToolCall({
        tool: "write",
        input: { path: "/global/worktrees/R1/src/a.ts", content: "tamper" },
        task: readonlyTask,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "touch src/a.ts" },
        task: readonlyTask,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "bun test packages/harness" },
        task: readonlyTask,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    expect(
      guardWorkloopToolCall({
        tool: "bash",
        input: { command: "node -e console.log(1)" },
        task: readonlyTask,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    for (const command of [
      "/bin/touch src/a.ts",
      "command cp a src/b.ts",
      "bash -c 'touch src/a.ts'",
      ["git", "res" + "tore", "src/a.ts"].join(" "),
      "git apply /tmp/x.patch",
      "git stash",
      "git branch -D x",
      "git -C . merge main",
      ["bun", "in" + "stall"].join(" "),
    ]) {
      expect(
        guardWorkloopToolCall({ tool: "bash", input: { command }, task: readonlyTask }),
      ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    }
    expect(
      guardWorkloopToolCall({
        tool: "memory",
        input: { action: "write", path: "mem.md" },
        task: readonlyTask,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_READONLY" })
    for (const command of [
      "/bin/touch README.md",
      "command cp a README.md",
      "bash -c 'touch README.md'",
      ["git", "res" + "tore", "src/a.ts"].join(" "),
      "git apply p.patch",
      "git -C . merge main",
      "git -C . show HEAD",
      "cd .. && touch README.md",
      "echo $(touch README.md)",
      ["bun", "in" + "stall"].join(" "),
    ]) {
      expect(
        guardWorkloopToolCall({ tool: "bash", input: { command }, task }).allowed,
      ).toBe(false)
    }
    expect(
      guardWorkloopToolCall({ tool: "cd", input: { path: "/tmp" }, task }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_PATH_ESCAPE" })
  })

  test("main session concurrent writes to active worker ownership are mechanically rejected", () => {
    const active = [{ taskCode: "T1", path: "/worktrees/T1", mode: "branch-write" as const, ownership: ["src/**"] }]
    expect(
      guardConcurrentWorktreeWrite({
        tool: "write",
        input: { path: "README.md", content: "unrelated" },
        projectDirectory: "/project",
        active,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "bash",
        input: { command: "touch README.md" },
        projectDirectory: "/project",
        active: [{ ...active[0]!, ownership: ["README.md"] }],
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_CONFLICT" })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "write",
        input: { path: "src/a.ts", content: "main edit" },
        projectDirectory: "/project",
        active,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_CONFLICT" })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "write",
        input: { path: "docs/a.md", content: "unrelated" },
        projectDirectory: "/project",
        active,
      }),
    ).toEqual({ allowed: true })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "bash",
        input: { command: "echo x > src/a.ts" },
        projectDirectory: "/project",
        active,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_CONFLICT" })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "write",
        input: { path: "src/a.ts", content: "x" },
        projectDirectory: "/project",
        active: [{ ...active[0]!, mode: "readonly-detached" }],
      }),
    ).toEqual({ allowed: true })
    expect(
      guardConcurrentWorktreeWrite({
        tool: "write",
        input: { path: "./src/../src/a.ts", content: "x" },
        projectDirectory: "/project",
        active,
      }),
    ).toMatchObject({ allowed: false, code: "E_WORKTREE_CONFLICT" })
  })
})

describe("harness.db worktree registry", () => {
  test("migrates v4 to v5 with premigrate backup and persists structured claims", async () => {
    await withTemp(async (root) => {
      const path = harnessDbPath(root)
      mkdirSync(join(root, "harness"), { recursive: true })
      const legacy = new DatabaseSync(path)
      legacy.exec(
        "CREATE TABLE harness_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      )
      legacy.prepare("INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?)").run("k", "\"v\"", 1)
      legacy.exec("PRAGMA user_version = 4")
      legacy.close()

      const db = openHarnessDbAt(root)
      try {
        expect(db.version).toBe(5)
        expect(await run(db.storage.get("k"))).toBe("v")
        expect(existsSync(db.backupDirectory)).toBe(true)
        const claimed = db.worktrees.claim({
          id: "wt-a",
          projectDirectory: "/project",
          taskId: "task-a",
          taskCode: "A",
          role: "worker",
          mode: "branch-write",
          path: "/managed/a",
          branch: "workloop/A",
          baseCommit: "a".repeat(40),
          ownership: ["src/**"],
          status: "active",
          resourceNamespace: "p/A",
          at: 1_000,
        })
        expect(claimed.ok).toBe(true)
        const conflict = db.worktrees.claim({
          id: "wt-b",
          projectDirectory: "/project",
          taskId: "task-b",
          taskCode: "B",
          role: "worker",
          mode: "branch-write",
          path: "/managed/b",
          branch: "workloop/B",
          baseCommit: "a".repeat(40),
          ownership: ["src/plugin.ts"],
          status: "active",
          resourceNamespace: "p/B",
          at: 1_001,
        })
        expect(conflict).toMatchObject({
          ok: false,
          conflict: { taskCode: "A", overlapping: ["src/**"] },
        })
        const disjoint = db.worktrees.claim({
          id: "wt-c",
          projectDirectory: "/project",
          taskId: "task-c",
          taskCode: "C",
          role: "worker",
          mode: "branch-write",
          path: "/managed/c",
          branch: "workloop/C",
          baseCommit: "a".repeat(40),
          ownership: ["docs/**"],
          status: "active",
          resourceNamespace: "p/C",
          at: 1_002,
        })
        expect(disjoint.ok).toBe(true)
        const readonly = db.worktrees.claim({
          id: "wt-r",
          projectDirectory: "/project",
          taskId: "review-r",
          taskCode: "R1",
          role: "reviewer",
          mode: "readonly-detached",
          path: "/managed/r",
          baseCommit: "a".repeat(40),
          ownership: ["src/**"],
          status: "active",
          resourceNamespace: "p/R",
          at: 1_003,
        })
        expect(readonly.ok).toBe(true)
        expect(db.worktrees.list({ projectDirectory: "/project", activeOnly: true })).toHaveLength(3)
        expect(db.worktrees.list({ projectDirectory: "/other" })).toEqual([])
        const updated = db.worktrees.update("wt-a", { status: "cleaned", cleanedAt: 2_000, error: "old", at: 2_000 })
        expect(updated).toMatchObject({ status: "cleaned", cleanedAt: 2_000, error: "old" })
        const cleared = db.worktrees.update("wt-a", { error: "", at: 2_001 })
        expect(cleared?.error).toBeUndefined()
      } finally {
        db.close()
      }
    })
  })

  test("corrupt worktree rows fail closed instead of escalating to all-path ownership", async () => {
    await withTemp(async (root) => {
      const path = harnessDbPath(root)
      const db = openHarnessDbAt(root)
      try {
        const claimed = db.worktrees.claim({
          id: "wt-corrupt",
          projectDirectory: "/project",
          taskId: "task-x",
          taskCode: "X",
          role: "worker",
          mode: "branch-write",
          path: "/managed/x",
          branch: "workloop/X",
          baseCommit: "a".repeat(40),
          ownership: ["src/**"],
          status: "active",
          resourceNamespace: "p/X",
          at: 1_000,
        })
        expect(claimed.ok).toBe(true)
      } finally {
        db.close()
      }
      const raw = new DatabaseSync(path)
      raw.prepare("UPDATE harness_worktree SET ownership_json = ?, mode = ? WHERE id = ?").run(
        "not-json",
        "write-anything",
        "wt-corrupt",
      )
      raw.close()
      const reopened = openHarnessDbAt(root)
      try {
        const record = reopened.worktrees.get("wt-corrupt")
        expect(record).toMatchObject({ status: "failed", ownership: [], mode: "readonly-detached" })
        expect(record?.error).toContain("corrupt harness_worktree")
        expect(reopened.worktrees.list({ projectDirectory: "/project", activeOnly: true })).toEqual([])
      } finally {
        reopened.close()
      }
    })
  })
})

describe("git worktree lifecycle", () => {
  test("script accepts nested round-dir and rejects traversal or outside paths", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const script = join(import.meta.dir, "..", "assets", "default", "team", "scripts", "review-worktree.sh")
      const create = spawnSync(
        "bash",
        [script, "create", "docs/reviews/evidence/round-1", "reviewer-critic", "HEAD"],
        { cwd: repo, encoding: "utf8" },
      )
      expect(create.status).toBe(0)
      const target = join(repo, "docs", "reviews", "evidence", "round-1", "worktrees", "reviewer-critic")
      expect(create.stdout).toContain(`worktree=${target}`)
      expect(existsSync(target)).toBe(true)
      expect(git(["-C", target, "rev-parse", "--abbrev-ref", "HEAD"], repo)).toBe("HEAD")
      const bad = spawnSync("bash", [script, "create", "../escape", "reviewer-x"], {
        cwd: repo,
        encoding: "utf8",
      })
      expect(bad.status).not.toBe(0)
      const outside = spawnSync("bash", [script, "create", "/tmp/outside-round", "reviewer-x"], {
        cwd: repo,
        encoding: "utf8",
      })
      expect(outside.status).not.toBe(0)
      const remove = spawnSync("bash", [script, "remove", "docs/reviews/evidence/round-1", "reviewer-critic"], {
        cwd: repo,
        encoding: "utf8",
      })
      expect(remove.status).toBe(0)
      expect(existsSync(target)).toBe(false)
      expect(isRegisteredWorktree(repo, target)).toBe(false)

      const globAttempt = spawnSync("bash", [script, "create", "*", "reviewer-glob"], {
        cwd: repo,
        encoding: "utf8",
      })
      expect(globAttempt.status).not.toBe(0)
      const outsideDir = join(root, "outside-worktrees")
      await mkdir(outsideDir, { recursive: true })
      const roundDir = join(repo, "docs", "reviews", "evidence", "round-2")
      await mkdir(roundDir, { recursive: true })
      await symlink(outsideDir, join(roundDir, "worktrees"))
      const symlinked = spawnSync(
        "bash",
        [script, "create", "docs/reviews/evidence/round-2", "reviewer-sym"],
        { cwd: repo, encoding: "utf8" },
      )
      expect(symlinked.status).not.toBe(0)
      expect(existsSync(join(outsideDir, "reviewer-sym"))).toBe(false)
    })
  })

  test("branch worktree stays isolated from main tree and merge is the only integration point", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T1",
        taskId: "12345678-uuid",
      })
      const branch = taskBranchName("T1", "12345678-uuid")
      expect(worktreePath.startsWith(worktreeRootFor(data, repo))).toBe(true)
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      expect(isRegisteredWorktree(repo, worktreePath)).toBe(true)
      await writeFile(join(worktreePath, "src", "feature.ts"), "export const feature = 1\n", "utf8").catch(async () => {
        await mkdir(join(worktreePath, "src"), { recursive: true })
        await writeFile(join(worktreePath, "src", "feature.ts"), "export const feature = 1\n", "utf8")
      })
      expect(existsSync(join(worktreePath, "src", "feature.ts"))).toBe(true)
      // 未合并前主树绝对不出现 worker 改动。
      expect(existsSync(join(repo, "src", "feature.ts"))).toBe(false)

      const record = recordFor({
        id: "wt-merge",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/**"],
      })
      const merged = mergeTaskWorktree({ repoRoot: repo, record })
      expect(merged.ok).toBe(true)
      expect(merged.merged).toBe(true)
      expect(merged.mergeCommit).toBeDefined()
      expect(await readFile(join(repo, "src", "feature.ts"), "utf8")).toContain("feature = 1")

      // 合并成功落主树后才崩溃（DB 仍为 merging）：清理应识别已合并，不重复生成 preservedRef。
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record: { ...record, status: "merging" },
        preserve: true,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.mergedAlready).toBe(true)
      expect(cleaned.preservedRef).toBeUndefined()
      expect(existsSync(worktreePath)).toBe(false)
      expect(isRegisteredWorktree(repo, worktreePath)).toBe(false)
      expect(registeredWorktrees(repo).some((item) => item.branch === branch)).toBe(false)
    })
  })

  test("cleanup converges when managed worktree path/branch already absent", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const record = recordFor({
        id: "wt-missing",
        projectDirectory: repo,
        path: taskWorktreePath({
          dataDirectory: data,
          projectDirectory: repo,
          taskCode: "GONE",
          taskId: "dddddddd-uuid",
        }),
        branch: taskBranchName("GONE", "dddddddd-uuid"),
        baseCommit: "a".repeat(40),
        ownership: ["src/**"],
      })
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.error).toBeUndefined()
    })
  })

  test("preserve retry reuses existing preserved ref/patch for the same head", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "RETRY",
        taskId: "eeeeeeee-uuid",
      })
      const branch = taskBranchName("RETRY", "eeeeeeee-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await mkdir(join(worktreePath, "src"), { recursive: true })
      await writeFile(join(worktreePath, "src", "retry.ts"), "export const retry = 1\n", "utf8")
      const record = recordFor({
        id: "wt-retry",
        taskCode: "RETRY",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/**"],
      })
      const first = preserveWorktreeChanges({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        now: 1_700_000_000_010,
      })
      expect(first.preservedRef).toBeString()
      expect(first.preservedPatch).toBeString()
      expect(existsSync(first.preservedPatch!)).toBe(true)
      const recordWithPreserved: WorktreeRecord = {
        ...record,
        preservedRef: first.preservedRef!,
        preservedPatch: first.preservedPatch!,
      }
      const second = preserveWorktreeChanges({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record: recordWithPreserved,
        now: 1_700_000_000_020,
      })
      expect(second.preservedRef).toBe(first.preservedRef)
      expect(second.preservedPatch).toBe(first.preservedPatch)
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record: recordWithPreserved,
        preserve: true,
        now: 1_700_000_000_030,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBe(first.preservedRef)
      expect(cleaned.preservedPatch).toBe(first.preservedPatch)
      expect(existsSync(worktreePath)).toBe(false)
    })
  })

  test("script worktree inside repo does not pollute main dirty ownership check", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const script = join(import.meta.dir, "..", "assets", "default", "team", "scripts", "review-worktree.sh")
      const create = spawnSync(
        "bash",
        [script, "create", "docs/reviews/evidence/round-1", "reviewer-critic", "HEAD"],
        { cwd: repo, encoding: "utf8" },
      )
      expect(create.status).toBe(0)
      const dirty = mainTreeDirtyPaths(repo)
      expect(dirty.ok).toBe(true)
      expect(dirty.paths.some((item) => item.startsWith("docs/reviews/evidence/round-1/worktrees"))).toBe(false)
      const remove = spawnSync(
        "bash",
        [script, "remove", "docs/reviews/evidence/round-1", "reviewer-critic"],
        { cwd: repo, encoding: "utf8" },
      )
      expect(remove.status).toBe(0)
    })
  })

  test("merge conflict aborts cleanly and leaves main tree unchanged", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root, { "src/conflict.ts": "base\n" })
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T5",
        taskId: "ffffffff-uuid",
      })
      const branch = taskBranchName("T5", "ffffffff-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await writeFile(join(worktreePath, "src", "conflict.ts"), "branch\n", "utf8")
      git(["add", "-A"], worktreePath)
      git(["commit", "-m", "branch change"], worktreePath)
      await writeFile(join(repo, "src", "conflict.ts"), "main\n", "utf8")
      git(["add", "-A"], repo)
      git(["commit", "-m", "main change"], repo)
      const record = recordFor({
        id: "wt-conflict",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/conflict.ts"],
      })
      const merged = mergeTaskWorktree({ repoRoot: repo, record })
      expect(merged.ok).toBe(false)
      expect(merged.merged).toBe(false)
      const mergeHead = spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], {
        cwd: repo,
        encoding: "utf8",
      })
      expect(mergeHead.status).not.toBe(0)
      expect(git(["status", "--porcelain"], repo)).toBe("")
      expect(await readFile(join(repo, "src", "conflict.ts"), "utf8")).toBe("main\n")
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
        now: 1_700_000_000_100,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBeString()
      expect(existsSync(worktreePath)).toBe(false)
      expect(await readFile(join(repo, "src", "conflict.ts"), "utf8")).toBe("main\n")
    })
  })

  test("cleanup aborts matching in-progress main merge and preserves conflicted branch", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root, { "src/conflict.ts": "base\n" })
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T6",
        taskId: "11111111-uuid",
      })
      const branch = taskBranchName("T6", "11111111-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await writeFile(join(worktreePath, "src", "conflict.ts"), "branch\n", "utf8")
      git(["add", "-A"], worktreePath)
      git(["commit", "-m", "branch change"], worktreePath)
      await writeFile(join(repo, "src", "conflict.ts"), "main\n", "utf8")
      git(["add", "-A"], repo)
      git(["commit", "-m", "main change"], repo)
      const started = spawnSync("git", ["merge", "--no-commit", branch], { cwd: repo, encoding: "utf8" })
      expect(started.status).not.toBe(0)
      expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: repo }).status).toBe(0)
      const record = recordFor({
        id: "wt-merge-abort",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/conflict.ts"],
        status: "merging",
      })
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
        now: 1_700_000_000_101,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBeString()
      expect(spawnSync("git", ["rev-parse", "-q", "--verify", "MERGE_HEAD"], { cwd: repo }).status).not.toBe(0)
      expect(git(["status", "--porcelain"], repo)).toBe("")
      expect(await readFile(join(repo, "src", "conflict.ts"), "utf8")).toBe("main\n")
      expect(existsSync(worktreePath)).toBe(false)
    })
  })

  test("merge rejects changes outside ownership and never pollutes main tree", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T3",
        taskId: "bbbbbbbb-uuid",
      })
      const branch = taskBranchName("T3", "bbbbbbbb-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await mkdir(join(worktreePath, "src"), { recursive: true })
      await mkdir(join(worktreePath, "docs"), { recursive: true })
      await writeFile(join(worktreePath, "src", "allowed.ts"), "export const allowed = 1\n", "utf8")
      await writeFile(join(worktreePath, "docs", "leak.md"), "not owned\n", "utf8")
      const record = recordFor({
        id: "wt-escape",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/**"],
      })
      const merged = mergeTaskWorktree({ repoRoot: repo, record })
      expect(merged.ok).toBe(false)
      expect(merged.error).toContain("ownership violation")
      expect(existsSync(join(repo, "src", "allowed.ts"))).toBe(false)
      expect(existsSync(join(repo, "docs", "leak.md"))).toBe(false)
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
        now: 1_700_000_000_001,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBeString()
      expect(cleaned.preservedPatch).toBeString()
      expect(readFileSync(cleaned.preservedPatch!, "utf8")).toContain("docs/leak.md")
      expect(git(["show", `${cleaned.preservedRef!}:docs/leak.md`], repo)).toContain("not owned")
      expect(existsSync(worktreePath)).toBe(false)
    })
  })

  test("failed cleanup preserves uncommitted changes as ref+patch and removes worktree without touching main", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T2",
        taskId: "aaaaaaaa-uuid",
      })
      const branch = taskBranchName("T2", "aaaaaaaa-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await mkdir(join(worktreePath, "src"), { recursive: true })
      await writeFile(join(worktreePath, "src", "wip.ts"), "export const wip = true\n", "utf8")
      const record = recordFor({
        id: "wt-fail",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/**"],
      })
      const tmpRoot = resourceTmpRootFor(data, record.resourceNamespace)
      await mkdir(tmpRoot, { recursive: true })
      await writeFile(join(tmpRoot, "scratch.txt"), "temporary\n", "utf8")
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
        now: 1_700_000_000_000,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBeString()
      expect(cleaned.preservedPatch).toBeString()
      expect(existsSync(cleaned.preservedPatch!)).toBe(true)
      expect(readFileSync(cleaned.preservedPatch!, "utf8")).toContain("wip.ts")
      expect(git(["show", `${cleaned.preservedRef!}:src/wip.ts`], repo)).toContain("wip = true")
      expect(existsSync(worktreePath)).toBe(false)
      expect(existsSync(tmpRoot)).toBe(false)
      expect(isRegisteredWorktree(repo, worktreePath)).toBe(false)
      expect(existsSync(join(repo, "src", "wip.ts"))).toBe(false)
    })
  })

  test("orphan branch with commits is preserved before deletion even when worktree directory is gone", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const worktreePath = taskWorktreePath({
        dataDirectory: data,
        projectDirectory: repo,
        taskCode: "T4",
        taskId: "cccccccc-uuid",
      })
      const branch = taskBranchName("T4", "cccccccc-uuid")
      expect(
        createGitWorktree({ repoRoot: repo, path: worktreePath, baseCommit: info.head, mode: "branch-write", branch }),
      ).toEqual({ ok: true })
      await mkdir(join(worktreePath, "src"), { recursive: true })
      await writeFile(join(worktreePath, "src", "orphan.ts"), "export const orphan = 1\n", "utf8")
      git(["add", "-A"], worktreePath)
      git(["commit", "-m", "orphan commit"], worktreePath)
      git(["worktree", "remove", "--force", worktreePath], repo)
      expect(existsSync(worktreePath)).toBe(false)
      const record = recordFor({
        id: "wt-orphan",
        projectDirectory: repo,
        path: worktreePath,
        branch,
        baseCommit: info.head,
        ownership: ["src/**"],
      })
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
        now: 1_700_000_000_002,
      })
      expect(cleaned.removed).toBe(true)
      expect(cleaned.preservedRef).toBeString()
      expect(cleaned.preservedPatch).toBeString()
      expect(git(["show", `${cleaned.preservedRef!}:src/orphan.ts`], repo)).toContain("orphan = 1")
      expect(readFileSync(cleaned.preservedPatch!, "utf8")).toContain("orphan.ts")
      expect(() => git(["rev-parse", "--verify", `refs/heads/${branch}`], repo)).toThrow()
    })
  })

  test("readonly detached worktree is created without branch and cleaned", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const path = join(worktreeRootFor(data, repo), "reviewer-critic")
      expect(
        createGitWorktree({ repoRoot: repo, path, baseCommit: info.head, mode: "readonly-detached" }),
      ).toEqual({ ok: true })
      expect(isRegisteredWorktree(repo, path)).toBe(true)
      expect(git(["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], repo)).toBe("HEAD")
      const record = recordFor({
        id: "wt-readonly",
        mode: "readonly-detached",
        path,
        branch: undefined,
        baseCommit: info.head,
      })
      const cleaned = cleanupTaskWorktree({
        dataDirectory: data,
        repoRoot: repo,
        projectDirectory: repo,
        record,
        preserve: true,
      })
      expect(cleaned.removed).toBe(true)
      expect(existsSync(path)).toBe(false)
    })
  })

  test("crash recovery keeps running-session worktree and cleans orphan/terminal worktrees with preservation", async () => {
    await withTemp(async (root) => {
      const repo = await makeRepo(root)
      const data = join(root, "data")
      const info = detectGitRepo(repo)!
      const db = openHarnessDbAt(join(root, "db"))
      try {
        const makeWorktree = async (
          taskId: string,
          taskCode: string,
          ownership: string[],
          write?: string,
        ) => {
          const path = taskWorktreePath({ dataDirectory: data, projectDirectory: repo, taskCode, taskId })
          const branch = taskBranchName(taskCode, taskId)
          expect(
            createGitWorktree({ repoRoot: repo, path, baseCommit: info.head, mode: "branch-write", branch }),
          ).toEqual({ ok: true })
          if (write !== undefined) {
            await mkdir(join(path, "src"), { recursive: true })
            await writeFile(join(path, "src", write), "orphan change\n", "utf8")
          }
          const claimed = db.worktrees.claim({
            id: `wt-${taskId}`,
            projectDirectory: repo,
            taskId,
            taskCode,
            role: "worker",
            mode: "branch-write",
            path,
            branch,
            baseCommit: info.head,
            ownership,
            status: "active",
            resourceNamespace: resourceNamespaceFor(repo, taskCode, taskId),
            at: 1_000,
          })
          if (!claimed.ok) throw new Error("claim failed")
          return { path, branch, record: claimed.record }
        }
        const kept = await makeWorktree("running-1", "RUN1", ["docs/kept/**"])
        const orphan = await makeWorktree("cancel-1", "CAN1", ["src/**"], "orphan.ts")
        const merging = await makeWorktree("running-2", "RUN2", ["tests/**"])
        await mkdir(join(merging.path, "tests"), { recursive: true })
        await writeFile(join(merging.path, "tests", "merge.ts"), "interrupted merge\n", "utf8")
        db.worktrees.update("wt-running-2", { status: "merging", at: 1_100 })
        const failed = await makeWorktree("running-3", "RUN3", ["ops/**"])
        await mkdir(join(failed.path, "ops"), { recursive: true })
        await writeFile(join(failed.path, "ops", "fail.ts"), "failed before retry\n", "utf8")
        db.worktrees.update("wt-running-3", { status: "failed", error: "simulated failure", at: 1_100 })
        const report = reconcileWorktreeRecords({
          registry: db.worktrees,
          projectDirectory: repo,
          dataDirectory: data,
          repoRoot: repo,
          tasks: [
            { id: "running-1", code: "RUN1", status: "running", sessionID: "ses_live" },
            { id: "cancel-1", code: "CAN1", status: "cancelled" },
            { id: "running-2", code: "RUN2", status: "running", sessionID: "ses_live_2" },
            { id: "running-3", code: "RUN3", status: "running", sessionID: "ses_live_3" },
          ],
          now: 2_000,
        })
        expect(report.retained.map((item) => item.taskCode)).toEqual(["RUN1"])
        expect(report.cleaned.map((item) => item.taskCode).sort()).toEqual(["CAN1", "RUN2", "RUN3"])
        expect(report.cleaned.every((item) => item.updated?.status === "cleaned")).toBe(true)
        expect(report.cleaned.every((item) => item.result.preservedRef !== undefined)).toBe(true)
        expect(existsSync(kept.path)).toBe(true)
        expect(existsSync(orphan.path)).toBe(false)
        expect(existsSync(merging.path)).toBe(false)
        expect(existsSync(failed.path)).toBe(false)
        expect(db.worktrees.get("wt-running-1")).toMatchObject({ status: "active" })
        expect(db.worktrees.get("wt-cancel-1")).toMatchObject({ status: "cleaned" })
        expect(db.worktrees.get("wt-running-2")).toMatchObject({ status: "cleaned" })
        expect(db.worktrees.get("wt-running-3")).toMatchObject({ status: "cleaned" })
      } finally {
        db.close()
      }
    })
  })

  test("pass evidence is bound to worktreeID so a fresh worktree reruns earlier stages", async () => {
    await withTemp(async (root) => {
      const project = join(root, "project")
      const data = join(root, "data")
      const firstTree = join(root, "wt-a")
      const secondTree = join(root, "wt-b")
      await mkdir(project, { recursive: true })
      await mkdir(firstTree, { recursive: true })
      await mkdir(secondTree, { recursive: true })
      const configDir = join(projectHarnessRoot(data, project), "superagent")
      await mkdir(configDir, { recursive: true })
      await writeFile(
        join(configDir, "pipeline.toml"),
        `schema_version = 1
project_coupled_patterns = []
[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo dev-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
`,
        "utf8",
      )
      const task = {
        id: "t1",
        code: "T1",
        title: "T1",
        brief: "do T1",
        directory: project,
        status: "running" as const,
        priority: 50,
        dependsOn: [],
        attempts: 1,
        maxAttempts: 2,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      const first = runTaskStages(task, {
        projectRoot: project,
        dataDirectory: data,
        workdir: firstTree,
        worktreeID: "wt-a",
      })
      expect(first.ok).toBe(true)
      expect(first.evidence[0]).toMatchObject({ stage: "dev", verdict: "pass", worktreeID: "wt-a" })
      const second = runTaskStages(
        { ...task, evidence: [...first.evidence] },
        { projectRoot: project, dataDirectory: data, workdir: secondTree, worktreeID: "wt-b" },
      )
      expect(second.ok).toBe(true)
      expect(second.evidence.map((item) => `${item.stage}:${item.worktreeID}`)).toEqual(["dev:wt-b"])
    })
  })

  test("worktree status markdown is projected from template + DB records", async () => {
    await withTemp(async (root) => {
      const template = defaultHarnessFilesSync()["team/templates/worktree-state.md"]
      expect(template).toBeDefined()
      const records = [
        recordFor({ taskCode: "T-PROJ", status: "active", preservedRef: "refs/harness-workloop/preserved/x" }),
      ]
      const rendered = renderWorktreeProjection({
        template: template!,
        projectDirectory: "/project",
        generatedAt: 1_700_000_000_000,
        records,
      })
      expect(rendered).toContain("T-PROJ")
      expect(rendered).toContain("branch-write")
      expect(rendered).toContain("refs/harness-workloop/preserved/x")
      expect(rendered).toContain("harness_worktree")
      expect(rendered).not.toContain("{{rows}}")
      const target = writeWorktreeProjection({
        dataDirectory: join(root, "data"),
        projectDirectory: join(root, "project"),
        template: template!,
        records,
        now: 1_700_000_000_000,
      })
      expect(existsSync(target)).toBe(true)
      expect(readFileSync(target, "utf8")).toContain("T-PROJ")
      expect(readFileSync(target, "utf8")).toContain("harness_worktree")
      const tricky = renderWorktreeProjection({
        template: template!,
        projectDirectory: "/project",
        generatedAt: 1_700_000_000_000,
        records: [recordFor({ taskCode: "A|B\n| FAKE | x", ownership: ["src/**"], path: "/p" })],
      })
      expect(tricky).toContain("A\\|B")
      expect(tricky).not.toMatch(/^\| FAKE \|/m)
      const singlePass = renderWorktreeProjection({
        template: "P={{project}}\n{{rows}}",
        projectDirectory: "{{rows}}",
        generatedAt: 1_700_000_000_000,
        records: [],
      })
      expect(singlePass.startsWith("P={{rows}}\n")).toBe(true)
    })
  })
})
