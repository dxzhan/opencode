import { describe, expect, test } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import {
  DEFAULT_BACKUP_INTERVAL_MS,
  DEFAULT_STALE_TEMP_MAX_AGE_MS,
  HARNESS_DB_SCHEMA_VERSION,
  harnessBackupDirectory,
  harnessDbPath,
  maintainHarnessDb,
  openHarnessDbAt,
  pruneHarnessState,
} from "../src/db.js"

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "opencode-harness-db-"))
  try {
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe("native harness.db", () => {
  test("stores state in its own sqlite file, persists across reopen and paginates scans", async () => {
    await withRoot(async (root) => {
      const path = harnessDbPath(root)
      expect(path).toBe(join(root, "harness", "harness.db"))
      const first = openHarnessDbAt(root)
      try {
        expect(first.version).toBe(HARNESS_DB_SCHEMA_VERSION)
        await run(first.storage.set("harness/workloop/p/task/1", JSON.stringify({ n: 1 })))
        await run(first.storage.set("harness/workloop/p/task/2", "two"))
        await run(first.storage.set("harness/workloop/q/task/3", 3))
        await run(first.storage.set("harness/other", { ok: true }))
        expect(await run(first.storage.get("harness/workloop/p/task/1"))).toBe(JSON.stringify({ n: 1 }))
        expect(await run(first.storage.get("missing"))).toBeUndefined()
        await run(first.storage.remove("harness/workloop/q/task/3"))
        expect(await run(first.storage.get("harness/workloop/q/task/3"))).toBeUndefined()

        const page1 = await run(first.storage.scan({ prefix: "harness/workloop/p/", limit: 1 }))
        expect(page1.entries.map((entry) => entry.key)).toEqual(["harness/workloop/p/task/1"])
        expect(page1.next).toBe("harness/workloop/p/task/1")
        const page2 = await run(
          first.storage.scan({ prefix: "harness/workloop/p/", after: page1.next, limit: 1 }),
        )
        expect(page2.entries.map((entry) => entry.key)).toEqual(["harness/workloop/p/task/2"])
        expect(page2.next).toBeUndefined()
      } finally {
        first.close()
      }

      const reopened = openHarnessDbAt(root)
      try {
        expect(await run(reopened.storage.get("harness/workloop/p/task/2"))).toBe("two")
      } finally {
        reopened.close()
      }
    })
  })

  test("escapes LIKE wildcards in scan prefixes", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      try {
        await run(db.storage.set("harness/a_b/1", 1))
        await run(db.storage.set("harness/aXb/2", 2))
        const page = await run(db.storage.scan({ prefix: "harness/a_b/" }))
        expect(page.entries.map((entry) => entry.key)).toEqual(["harness/a_b/1"])
      } finally {
        db.close()
      }
    })
  })

  test("upgrades a v1 harness.db in place after premigrate backup and preserves state", async () => {
    await withRoot(async (root) => {
      const path = harnessDbPath(root)
      mkdirSync(join(root, "harness"), { recursive: true })
      // 手工构造旧版 v1：只有 harness_state，没有 harness_lease。
      const legacy = new DatabaseSync(path)
      legacy.exec(
        "CREATE TABLE harness_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
      )
      legacy.prepare("INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?)").run("legacy/key", "\"keep\"", 1)
      legacy.exec("PRAGMA user_version = 1")
      legacy.close()

      const db = openHarnessDbAt(root)
      try {
        expect(db.version).toBe(HARNESS_DB_SCHEMA_VERSION)
        expect(await run(db.storage.get("legacy/key"))).toBe("keep")
        // 迁移前按规则生成 v1 校验备份；v2 harness_lease 可正常原子获取。
        expect(existsSync(db.backupDirectory)).toBe(true)
        expect(readdirSync(db.backupDirectory).some((name) => name.startsWith("harness-premigrate-v1-"))).toBe(true)
        expect(db.leases.acquire("k", "owner", 1_000, 1_000)).toMatchObject({ acquired: true })
      } finally {
        db.close()
      }
    })
  })

  test("rejects opening a newer schema version instead of silently downgrading", async () => {
    await withRoot(async (root) => {
      const path = harnessDbPath(root)
      const db = openHarnessDbAt(root)
      db.close()
      const raw = new DatabaseSync(path)
      raw.exec("PRAGMA user_version = 999")
      raw.close()
      expect(() => openHarnessDbAt(root)).toThrow(/拒绝降级打开/)
    })
  })
})

describe("harness.db recovery and backups", () => {
  test("recovers a corrupt database from the newest verified backup and quarantines the corrupt file", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      await run(db.storage.set("harness/workloop/p/task/keep", "saved"))
      const older = db.backup(1_000)
      await run(db.storage.set("harness/workloop/p/task/newer", "latest"))
      const newer = db.backup(2_000)
      db.close()

      // Corrupt the newest backup so recovery must skip it and use the older valid one.
      writeFileSync(newer.path, "not a sqlite database")
      // Corrupt the live database too.
      rmSync(`${harnessDbPath(root)}-wal`, { force: true })
      rmSync(`${harnessDbPath(root)}-shm`, { force: true })
      writeFileSync(harnessDbPath(root), "corrupt bytes")

      const reopened = openHarnessDbAt(root)
      try {
        expect(await run(reopened.storage.get("harness/workloop/p/task/keep"))).toBe("saved")
        expect(await run(reopened.storage.get("harness/workloop/p/task/newer"))).toBeUndefined()
        const events = reopened.drainEvents()
        expect(events.some((event) => event.kind === "harness.db.recovered" && event.path === older.path)).toBe(true)
        const files = readdirSync(join(root, "harness"))
        expect(files.some((name) => name.startsWith("harness.db.corrupt-"))).toBe(true)
      } finally {
        reopened.close()
      }
    })
  })

  test("removes expired quarantine files even when they are the newest one", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      const now = Date.now()
      try {
        const quarantined = join(root, "harness", "harness.db.corrupt-0001")
        writeFileSync(quarantined, "bad")
        const old = new Date(now - 31 * DAY)
        utimesSync(quarantined, old, old)
        const result = db.cleanup(now)
        expect(result.corruptFiles).toBe(1)
        expect(existsSync(quarantined)).toBe(false)
      } finally {
        db.close()
      }
    })
  })

  test("falls back to a fresh database with an error event when no valid backup exists", async () => {
    await withRoot(async (root) => {
      mkdirSync(join(root, "harness"), { recursive: true })
      writeFileSync(harnessDbPath(root), "garbage")
      const db = openHarnessDbAt(root)
      try {
        expect(await run(db.storage.get("anything"))).toBeUndefined()
        const events = db.drainEvents()
        expect(events.some((event) => event.kind === "harness.db.recovered_fresh" && event.level === "error")).toBe(true)
      } finally {
        db.close()
      }
    })
  })

  test("backup, retention pruning, stale temp cleanup and quarantine cleanup are idempotent across restart", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root, { backupKeepCount: 2, backupMaxAgeMs: 10 * DAY })
      const base = Date.now()
      const backups = harnessBackupDirectory(root)
      const freshTemp = join(backups, "harness-20200101-000000-001.db.tmp-active")
      try {
        await run(db.storage.set("harness/k", "v"))
        const first = db.backup(base)
        expect(existsSync(first.path)).toBe(true)
        expect(db.maybeBackup(base + 1_000)).toBeUndefined()
        const second = db.maybeBackup(base + DEFAULT_BACKUP_INTERVAL_MS + 1_000)
        expect(second).toBeDefined()
        expect(existsSync(second!.path)).toBe(true)
        expect(existsSync(first.path)).toBe(true)

        // Simulate interrupted work from an earlier run/process.
        const staleTemp = join(backups, "harness-20200101-000000-000.db.tmp-dead")
        writeFileSync(staleTemp, "partial")
        const old = new Date(base - DEFAULT_STALE_TEMP_MAX_AGE_MS - 1_000)
        utimesSync(staleTemp, old, old)
        writeFileSync(freshTemp, "in-flight")
        utimesSync(freshTemp, new Date(base), new Date(base))
        const staleRestore = join(root, "harness", "harness.db.restore-dead")
        writeFileSync(staleRestore, "partial")
        utimesSync(staleRestore, old, old)

        for (let index = 0; index < 7; index += 1) {
          const quarantined = join(root, "harness", `harness.db.corrupt-0${index}`)
          writeFileSync(quarantined, "bad")
          utimesSync(quarantined, new Date(base - index * 1_000), new Date(base - index * 1_000))
        }

        const cleanup = db.cleanup(base + 5 * 60 * 1000)
        expect(cleanup.tempFiles).toBe(2)
        expect(cleanup.corruptFiles).toBe(2)
        expect(existsSync(staleTemp)).toBe(false)
        expect(existsSync(staleRestore)).toBe(false)
        expect(existsSync(freshTemp)).toBe(true)
        const harnessFiles = readdirSync(join(root, "harness"))
        expect(harnessFiles.filter((name) => /^harness\.db\.(?:corrupt|restore-failed)-[^/]+$/.test(name)).length).toBeLessThanOrEqual(5)

        const third = db.backup(base + 2 * DEFAULT_BACKUP_INTERVAL_MS)
        const files = readdirSync(backups)
        expect(files.filter((name) => /^harness-.*\.db$/.test(name)).length).toBe(2)
        expect(files.some((name) => name.endsWith(".tmp-dead"))).toBe(false)
        expect(files.some((name) => name.endsWith(".tmp-active"))).toBe(true)
        expect(existsSync(third.path)).toBe(true)
        expect(db.pendingEvents().some((event) => event.kind === "harness.db.cleanup")).toBe(false)

        // Simulate a crash leaving the fresh temp behind; reopening must sweep it.
        utimesSync(freshTemp, old, old)
      } finally {
        db.close()
      }

      // Reopening sweeps leftovers again and keeps the newest usable backup.
      const reopened = openHarnessDbAt(root, { backupKeepCount: 2, backupMaxAgeMs: 10 * DAY })
      try {
        expect(await run(reopened.storage.get("harness/k"))).toBe("v")
        expect(existsSync(freshTemp)).toBe(false)
        expect(reopened.drainEvents().some((event) => event.kind === "harness.db.cleanup")).toBe(true)
        const checks = readdirSync(join(root, "harness"))
          .filter((name) => /^harness-\d{8}-\d{6}.*\.db$/.test(name))
          .map((name) => statSync(join(backups, name)).size)
        expect(checks.every((size) => size > 0)).toBe(true)
      } finally {
        reopened.close()
      }
    })
  })
})

describe("harness.db growth control", () => {
  test("prunes only aged terminal records and leaves active state untouched", async () => {
    await withRoot(async (root) => {
      const db = openHarnessDbAt(root)
      try {
        const now = 100 * DAY
        const put = (key: string, value: Record<string, unknown>) => run(db.storage.set(key, JSON.stringify(value)))
        await put("harness/workloop/p/task/old-done", { status: "done", finishedAt: now - 31 * DAY })
        await put("harness/workloop/p/task/old-cancelled", { status: "cancelled", updatedAt: now - 31 * DAY })
        await put("harness/workloop/p/task/old-skipped", {
          status: "skipped",
          code: "skipped-old",
          finishedAt: now - 31 * DAY,
        })
        await put("harness/workloop/p/task/old-done-dep", {
          status: "done",
          code: "dep",
          finishedAt: now - 31 * DAY,
        })
        await put("harness/workloop/p/task/recent-done", { status: "done", finishedAt: now - DAY })
        await put("harness/workloop/p/task/old-pending", {
          status: "pending",
          dependsOn: ["dep"],
          updatedAt: now - 90 * DAY,
        })
        await put("harness/workloop/p/task/old-running", { status: "running", createdAt: now - 90 * DAY })
        await put("harness/workloop/p/task/old-blocked", { status: "blocked", finishedAt: now - 90 * DAY })
        await put("harness/workloop/p/autonomy/state", { suspendedAt: now - 90 * DAY })
        await put("harness/notify/p/entry/read-old", { readAt: now - 15 * DAY, createdAt: now - 20 * DAY })
        await put("harness/notify/p/entry/unread-old", { createdAt: now - 91 * DAY })
        await put("harness/notify/p/entry/unread-recent", { createdAt: now - DAY })
        await put("harness/approval/p/request/decided-old", { status: "denied", decidedAt: now - 31 * DAY, expiresAt: now })
        await put("harness/approval/p/request/pending-old", { status: "pending", expiresAt: now - 90 * DAY })

        const pruned = await run(pruneHarnessState(db.storage, { now }))
        expect(pruned).toEqual({ tasks: 3, notifications: 2, approvals: 1, total: 6 })
        expect(await run(db.storage.get("harness/workloop/p/task/recent-done"))).toBeDefined()
        expect(await run(db.storage.get("harness/workloop/p/task/old-pending"))).toBeDefined()
        expect(await run(db.storage.get("harness/workloop/p/task/old-done-dep"))).toBeDefined()
        expect(await run(db.storage.get("harness/workloop/p/task/old-running"))).toBeDefined()
        expect(await run(db.storage.get("harness/workloop/p/task/old-blocked"))).toBeDefined()
        expect(await run(db.storage.get("harness/workloop/p/autonomy/state"))).toBeDefined()
        expect(await run(db.storage.get("harness/notify/p/entry/unread-recent"))).toBeDefined()
        expect(await run(db.storage.get("harness/approval/p/request/pending-old"))).toBeDefined()

        const again = await run(pruneHarnessState(db.storage, { now }))
        expect(again.total).toBe(0)
      } finally {
        db.close()
      }
    })
  })

  test("maintenance backs up, prunes, verifies integrity and truncates WAL", async () => {
    await withRoot(async (root) => {
      const now = 100 * DAY
      const db = openHarnessDbAt(root)
      try {
        await run(db.storage.set("harness/workloop/p/task/old", JSON.stringify({ status: "done", finishedAt: now - 31 * DAY })))
        const report = await run(maintainHarnessDb({ db, storage: db.storage, now }))
        expect(report.backupPath).toBeDefined()
        expect(existsSync(report.backupPath!)).toBe(true)
        expect(report.pruned.total).toBe(1)
        expect(report.vacuumed).toBe(true)
        expect(report.cleanup.total).toBe(0)
        expect(report.errors).toEqual([])
        expect(await run(db.storage.get("harness/workloop/p/task/old"))).toBeUndefined()
      } finally {
        db.close()
      }
    })
  })
})
