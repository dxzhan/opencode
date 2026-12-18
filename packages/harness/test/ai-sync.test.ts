import { describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  aiSyncLockPath,
  aiSyncManifestPath,
  aiSyncPendingDir,
  doctorHarnessHome,
  harnessAiSyncStatus,
  materializedDefaultFiles,
  resolveHarnessSyncConflict,
  restoreHarnessSyncedFile,
  syncHarnessHome,
} from "../src/ai-sync.js"
import { harnessFlagEnabled } from "../src/flags.js"
import { readHarnessAgents, readHarnessSkills } from "../src/registry.js"

/**
 * AI-SYNC 首切片测试（给审计者）：
 * - 正向：新部署无 ~/.ai 初始化覆盖层（排除旧可执行目录）；已有无 manifest 安全接管；
 *   缺失默认自动补、未改默认自动升级并备份。
 * - 反向/边界：用户改过+默认变化必须保留用户文件并生成 pending diff（不覆盖）；
 *   resolve accept-default/keep-user；tombstone 不自动复活、restore 可恢复；
 *   manifest 损坏备份重建、只读目录显式失败、活动锁超时、doctor 只读报告；
 *   内嵌默认只读注册回退（无 ~/.ai 也能读 skills/agents）；flag 默认/release/override 语义。
 */
async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "opencode-ai-sync-"))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe("~/.ai sync / doctor / internalized default fallback", () => {
  test("新部署无 ~/.ai：只物化覆盖层默认资产，排除旧脚本/门禁，并返回可读静态 fallback", async () => {
    await withRoot(async (base) => {
      const root = join(base, "missing-ai")
      const result = await syncHarnessHome({ root, now: 1_000, bundleVersion: "test-1" })
      expect(result.createdRoot).toBe(true)
      expect(result.added.length).toBeGreaterThan(100)
      expect(result.manifest.bundleVersion).toBe("test-1")
      expect(existsSync(join(root, "harness", "AGENTS.md"))).toBe(true)
      expect(existsSync(join(root, "agents", "critic.md"))).toBe(true)
      expect(existsSync(join(root, "agents", "security-reviewer.md"))).toBe(true)
      expect(existsSync(join(root, "shared", "contract.md"))).toBe(true)
      expect(existsSync(join(root, "shared", "reviewer-duty.md"))).toBe(true)
      expect(existsSync(join(root, "shared", "reviewer-brief.md"))).toBe(true)
      expect(existsSync(join(root, "team", "roles", "worker.md"))).toBe(true)
      expect(existsSync(join(root, "team", "scripts", "review-worktree.sh"))).toBe(true)
      expect(existsSync(join(root, "specialties", "languages", "typescript.md"))).toBe(true)
      expect(existsSync(join(root, "skills", "review-panel", "SKILL.md"))).toBe(true)
      expect(existsSync(join(root, "skills", "evaluation", "SKILL.md"))).toBe(true)
      expect(existsSync(join(root, "skills", "team", "SKILL.md"))).toBe(true)
      // 旧可执行目录不再默认下沉，避免与新原生实现双真源。
      expect(existsSync(join(root, "scripts", "loop-tick.py"))).toBe(false)
      expect(existsSync(join(root, "gates", "check-loop-heartbeat.sh"))).toBe(false)
      expect(existsSync(aiSyncManifestPath(root))).toBe(true)

      // 无 ~/.ai 时 registry 只读回退内嵌默认（项目目录为空）；不写任何文件。
      const project = join(base, "project")
      await mkdir(project, { recursive: true })
      const skills = readHarnessSkills(join(base, "still-missing"), project)
      const agents = readHarnessAgents(join(base, "still-missing"), project)
      expect(skills.some((skill) => skill.id === "review-panel")).toBe(true)
      expect(agents.some((agent) => agent.id === "critic")).toBe(true)
      expect(agents.some((agent) => agent.id === "security-reviewer")).toBe(true)
      expect(existsSync(join(base, "still-missing"))).toBe(false)
    })
  })

  test("已有 ~/.ai 升级：自动补齐安全专家/shared/team/specialties 与评估技能，保留用户改动为 pending", async () => {
    await withRoot(async (base) => {
      const root = join(base, "ai")
      const v1 = {
        "agents/critic.md": "old critic default\n",
        "agents/qa-reviewer.md": "old qa default\n",
        "skills/review-panel/SKILL.md": "old panel\n",
      }
      await syncHarnessHome({ root, defaults: v1, now: 1_000, bundleVersion: "old" })
      await writeFile(join(root, "agents", "qa-reviewer.md"), "user qa custom\n", "utf8")
      const current = await materializedDefaultFiles()
      const upgraded = await syncHarnessHome({ root, defaults: current, now: 2_000, bundleVersion: "new" })
      expect(upgraded.updated).toContain("agents/critic.md")
      expect(upgraded.updated).toContain("skills/review-panel/SKILL.md")
      expect(upgraded.added).toContain("agents/security-reviewer.md")
      expect(upgraded.added).toContain("shared/contract.md")
      expect(upgraded.added).toContain("team/roles/worker.md")
      expect(upgraded.added).toContain("specialties/languages/typescript.md")
      expect(upgraded.added).toContain("skills/evaluation/SKILL.md")
      expect(upgraded.added).toContain("skills/team/SKILL.md")
      expect(upgraded.conflicts).toContain("agents/qa-reviewer.md")
      expect(await readFile(join(root, "agents", "qa-reviewer.md"), "utf8")).toBe("user qa custom\n")
      expect(await readFile(join(root, "agents", "security-reviewer.md"), "utf8")).toContain("你的唯一职责")
      expect(await readFile(join(root, "shared", "contract.md"), "utf8")).toContain("PASS | FAIL | SKIP | UNKNOWN")
    })
  })

  test("老部署无 manifest 安全接管：已有自定义保留为本地基线，只补缺失默认", async () => {
    await withRoot(async (base) => {
      const root = join(base, "old-ai")
      await mkdir(join(root, "docs"), { recursive: true })
      await writeFile(join(root, "a.md"), "用户自定义 A\n", "utf8")
      const defaults = { "a.md": "默认 A\n", "b.md": "默认 B\n", "scripts/old.sh": "legacy\n" }
      const result = await syncHarnessHome({ root, defaults, now: 2_000, bundleVersion: "old" })
      expect(await readFile(join(root, "a.md"), "utf8")).toBe("用户自定义 A\n")
      expect(await readFile(join(root, "b.md"), "utf8")).toBe("默认 B\n")
      expect(result.added).toEqual(["b.md"])
      expect(result.conflicts).toEqual([])
      expect(result.manifest.entries["a.md"]).toMatchObject({ state: "user_modified" })
      expect(result.manifest.entries["b.md"]).toMatchObject({ state: "synced" })
      expect(existsSync(join(root, "scripts", "old.sh"))).toBe(false)

      // 二次同步幂等：无写入、无新增。
      const again = await syncHarnessHome({ root, defaults, now: 2_100, bundleVersion: "old" })
      expect(again.added).toEqual([])
      expect(again.updated).toEqual([])
      expect(again.conflicts).toEqual([])
    })
  })

  test("未改默认自动升级备份；用户改过冲突保留用户版生成 pending，resolve 两种决策正确", async () => {
    await withRoot(async (base) => {
      const root = join(base, "ai")
      const v1 = { "doc.md": "v1 default\n", "keep.md": "keep\n" }
      await syncHarnessHome({ root, defaults: v1, now: 1_000, bundleVersion: "1" })
      await writeFile(join(root, "doc.md"), "user edit\n", "utf8")

      // 默认未变：仅标记 user_modified，不覆盖不冲突。
      const same = await syncHarnessHome({ root, defaults: v1, now: 1_100, bundleVersion: "1" })
      expect(same.conflicts).toEqual([])
      expect(await readFile(join(root, "doc.md"), "utf8")).toBe("user edit\n")

      // 默认变化：keep.md 自动升级（备份旧版），doc.md 用户改过 -> pending 冲突不覆盖。
      const v2 = { "doc.md": "v2 default\n", "keep.md": "keep v2\n", "new.md": "new\n" }
      const upgraded = await syncHarnessHome({ root, defaults: v2, now: 2_000, bundleVersion: "2" })
      expect(upgraded.updated).toEqual(["keep.md"])
      expect(upgraded.added).toEqual(["new.md"])
      expect(upgraded.conflicts).toEqual(["doc.md"])
      expect(upgraded.backups.length).toBe(1)
      expect(await readFile(join(root, "keep.md"), "utf8")).toBe("keep v2\n")
      expect(await readFile(join(root, "doc.md"), "utf8")).toBe("user edit\n")
      expect(upgraded.manifest.entries["doc.md"]).toMatchObject({ state: "pending_conflict" })
      const pendingDir = aiSyncPendingDir(root)
      const pendingFiles = await Array.fromAsync(new Bun.Glob("*.json").scan(pendingDir))
      expect(pendingFiles.length).toBe(1)

      const doctor = await doctorHarnessHome({ root, defaults: v2 })
      expect(doctor.pendingConflicts).toEqual(["doc.md"])
      expect(doctor.issues.some((issue) => issue.code === "E_AI_CONFLICT" && issue.path === "doc.md")).toBe(true)

      const kept = await resolveHarnessSyncConflict({ root, path: "doc.md", decision: "keep-user", now: 2_100 })
      expect(kept.state).toBe("user_modified")
      expect(await readFile(join(root, "doc.md"), "utf8")).toBe("user edit\n")
      expect((await Array.fromAsync(new Bun.Glob("*.json").scan(pendingDir))).length).toBe(0)

      // 下一次默认再变化 -> 再次冲突；accept-default 才写默认。
      const v3 = { "doc.md": "v3 default\n", "keep.md": "keep v2\n", "new.md": "new\n" }
      const conflict2 = await syncHarnessHome({ root, defaults: v3, now: 3_000, bundleVersion: "3" })
      expect(conflict2.conflicts).toEqual(["doc.md"])
      const accepted = await resolveHarnessSyncConflict({ root, path: "doc.md", decision: "accept-default", now: 3_100 })
      expect(accepted.state).toBe("synced")
      expect(await readFile(join(root, "doc.md"), "utf8")).toBe("v3 default\n")
      expect(accepted.backup).toBeDefined()
    })
  })

  test("tombstone：用户删除默认不自动复活，doctor 可见，restore 显式恢复", async () => {
    await withRoot(async (base) => {
      const root = join(base, "ai")
      const defaults = { "a.md": "A\n", "b.md": "B\n" }
      await syncHarnessHome({ root, defaults, now: 1_000, bundleVersion: "1" })
      await rm(join(root, "a.md"))
      const tomb = await syncHarnessHome({ root, defaults, now: 2_000, bundleVersion: "1" })
      expect(tomb.tombstones).toEqual(["a.md"])
      expect(tomb.manifest.entries["a.md"]).toMatchObject({ state: "tombstone" })
      const again = await syncHarnessHome({ root, defaults, now: 2_100, bundleVersion: "1" })
      expect(again.added).toEqual([])
      expect(existsSync(join(root, "a.md"))).toBe(false)
      const doctor = await doctorHarnessHome({ root, defaults })
      expect(doctor.tombstones).toEqual(["a.md"])
      const restored = await restoreHarnessSyncedFile({ root, path: "a.md", defaults, now: 2_200 })
      expect(restored.restored).toBe(true)
      expect(await readFile(join(root, "a.md"), "utf8")).toBe("A\n")
      const status = await harnessAiSyncStatus(root)
      expect(status.tombstones).toEqual([])
    })
  })

  test("manifest 损坏备份重建；活动锁超时报错；只读目录返回明确错误/doctor 标记", async () => {
    await withRoot(async (base) => {
      const root = join(base, "ai")
      const defaults = { "a.md": "A\n" }
      await syncHarnessHome({ root, defaults, now: 1_000, bundleVersion: "1" })
      await writeFile(aiSyncManifestPath(root), "{bad json", "utf8")
      const corruptDoctor = await doctorHarnessHome({ root, defaults })
      expect(corruptDoctor.manifestState).toBe("corrupt")
      expect(corruptDoctor.issues.some((issue) => issue.code === "E_AI_MANIFEST_CORRUPT")).toBe(true)
      const recovered = await syncHarnessHome({ root, defaults, now: 2_000, bundleVersion: "1" })
      expect(recovered.warnings.some((warning) => warning.code === "E_AI_MANIFEST_CORRUPT")).toBe(true)
      // 备份隔离了坏 manifest。
      const backups = await Array.fromAsync(new Bun.Glob("corrupt-manifest-*.json").scan(join(root, ".harness", "backups")))
      expect(backups.length).toBe(1)

      // 活动锁 -> 短等待后明确超时。
      await writeFile(
        aiSyncLockPath(root),
        JSON.stringify({ owner: "held", pid: 1, createdAt: Date.now(), expiresAt: Date.now() + 60_000 }),
        "utf8",
      )
      await expect(syncHarnessHome({ root, defaults, now: Date.now(), bundleVersion: "1", lockWaitMs: 60 })).rejects.toThrow(
        /E_AI_LOCK_TIMEOUT/,
      )
      await rm(aiSyncLockPath(root), { force: true })

      if ((globalThis as unknown as { process: { getuid?: () => number } }).process.getuid?.() !== 0) {
        const readonlyRoot = join(base, "readonly-ai")
        await syncHarnessHome({ root: readonlyRoot, defaults, now: 3_000, bundleVersion: "1" })
        await chmod(readonlyRoot, 0o555)
        try {
          const report = await doctorHarnessHome({ root: readonlyRoot, defaults })
          expect(report.readonly).toBe(true)
          expect(report.issues.some((issue) => issue.code === "E_AI_INIT_READONLY")).toBe(true)
          await expect(
            syncHarnessHome({ root: readonlyRoot, defaults: { "a.md": "A v2\n" }, now: 4_000, bundleVersion: "2", lockWaitMs: 60 }),
          ).rejects.toThrow(/E_AI_INIT_FAILED/)
        } finally {
          await chmod(readonlyRoot, 0o755)
          await stat(readonlyRoot)
        }
      }
    })
  })

  test("harness feature flag：local/dev/+local 默认开，release 默认关，env override 显式控制", () => {
    expect(harnessFlagEnabled("harness_ai_sync", { channel: "local", environment: {} })).toBe(true)
    expect(harnessFlagEnabled("harness_ai_sync", { channel: "dev", environment: {} })).toBe(true)
    expect(harnessFlagEnabled("harness_ai_sync", { channel: "latest", version: "1.0.0+local.1", environment: {} })).toBe(true)
    expect(harnessFlagEnabled("harness_ai_sync", { channel: "latest", version: "1.0.0", environment: {} })).toBe(false)
    expect(
      harnessFlagEnabled("harness_ai_sync", { channel: "latest", version: "1.0.0", environment: { OPENCODE_FLAGS: "harness_ai_sync" } }),
    ).toBe(true)
    expect(
      harnessFlagEnabled("harness_ai_sync", { channel: "local", environment: { OPENCODE_FLAGS: "all,-harness_ai_sync" } }),
    ).toBe(false)
  })
})
