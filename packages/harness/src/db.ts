import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"

/**
 * The harness owns `harness.db`, a SQLite database completely separate from
 * OpenCode's official database (no shared tables, no shared migrations).
 * It lives under the global data directory so project trees stay clean.
 *
 * Robustness choices:
 * - node:sqlite with WAL, busy timeout, FULL synchronous writes and integrity checks.
 * - Corrupt files are moved aside and restored from the newest verified backup,
 *   falling back to a fresh database when no usable backup exists.
 * - Runtime SQLITE_CORRUPT/SQLITE_NOTADB errors trigger one recovery retry.
 * - Periodic VACUUM INTO backups plus retention pruning and WAL truncation keep
 *   file growth bounded without relying on the official runtime.
 */
export const HARNESS_DB_SCHEMA_VERSION = 1
export const DEFAULT_BACKUP_INTERVAL_MS = 6 * 60 * 60 * 1000
export const DEFAULT_BACKUP_KEEP_COUNT = 14
export const DEFAULT_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_STALE_TEMP_MAX_AGE_MS = 10 * 60 * 1000
export const DEFAULT_CORRUPT_FILE_KEEP_COUNT = 5
export const DEFAULT_CORRUPT_FILE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_COMPLETED_TASK_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_READ_NOTIFICATION_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
export const DEFAULT_NOTIFICATION_RETENTION_MS = 90 * 24 * 60 * 60 * 1000
export const DEFAULT_APPROVAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export function harnessDbPath(dataDirectory: string): string {
  return join(resolve(dataDirectory), "harness", "harness.db")
}

export function harnessBackupDirectory(dataDirectory: string): string {
  return join(resolve(dataDirectory), "harness", "backups")
}

export type HarnessDbEventLevel = "info" | "warning" | "error"

export interface HarnessDbEvent {
  readonly at: number
  readonly level: HarnessDbEventLevel
  readonly kind: string
  readonly message: string
  readonly path?: string
}

export interface HarnessDbOptions {
  readonly backupDirectory?: string
  readonly backupIntervalMs?: number
  readonly backupKeepCount?: number
  readonly backupMaxAgeMs?: number
  readonly onEvent?: (event: HarnessDbEvent) => void
}

interface StateRow {
  readonly value: string
}

interface ScanRow {
  readonly key: string
  readonly value: string
}

type Statement = ReturnType<DatabaseSync["prepare"]>

interface Connection {
  readonly db: DatabaseSync
  readonly getStatement: Statement
  readonly setStatement: Statement
  readonly removeStatement: Statement
  readonly scanStatement: Statement
}

export interface BackupFile {
  readonly path: string
  readonly size: number
  readonly mtimeMs: number
}

export interface HarnessBackupResult extends BackupFile {
  readonly createdAt: number
}

export interface PruneOptions {
  readonly now?: number
  readonly completedTaskRetentionMs?: number
  readonly readNotificationRetentionMs?: number
  readonly notificationRetentionMs?: number
  readonly approvalRetentionMs?: number
}

export interface PruneResult {
  readonly tasks: number
  readonly notifications: number
  readonly approvals: number
  readonly total: number
}

export interface CleanupResult {
  readonly tempFiles: number
  readonly corruptFiles: number
  readonly expiredBackups: number
  readonly total: number
}

export interface MaintenanceReport {
  readonly at: number
  readonly backupPath?: string
  readonly pruned: PruneResult
  readonly cleanup: CleanupResult
  readonly vacuumed: boolean
  readonly errors: readonly string[]
}

export interface HarnessDb {
  readonly path: string
  readonly backupDirectory: string
  readonly storage: StorageDomain
  readonly version: number
  readonly close: () => void
  readonly backup: (now?: number) => HarnessBackupResult
  readonly maybeBackup: (now?: number, options?: MaintainBackupOptions) => HarnessBackupResult | undefined
  readonly cleanup: (now?: number, options?: CleanupOptions) => CleanupResult
  readonly checkIntegrity: () => void
  readonly compact: (vacuum: boolean) => void
  readonly drainEvents: () => HarnessDbEvent[]
  readonly pendingEvents: () => readonly HarnessDbEvent[]
}

export interface MaintainBackupOptions {
  readonly backupIntervalMs?: number
  readonly backupKeepCount?: number
  readonly backupMaxAgeMs?: number
}

export interface CleanupOptions {
  readonly staleTempMaxAgeMs?: number
  readonly corruptFileKeepCount?: number
  readonly corruptFileMaxAgeMs?: number
  readonly backupKeepCount?: number
  readonly backupMaxAgeMs?: number
}

export interface MaintainOptions extends MaintainBackupOptions, PruneOptions, CleanupOptions {
  readonly db: HarnessDb
  readonly storage: StorageDomain
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function sqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined
  return typeof row?.user_version === "number" ? row.user_version : 0
}

function quickCheck(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA quick_check").all() as ReadonlyArray<Record<string, unknown>>
  if (rows.length !== 1) return false
  return Object.values(rows[0] ?? {})[0] === "ok"
}

function isCorruptionError(error: unknown): boolean {
  if (!isRecord(error) && !(error instanceof Error)) return false
  const record = error as unknown as Record<string, unknown>
  const code = record.errcode ?? record.errCode
  if (code === 11 || code === 26) return true
  const message = typeof record.message === "string" ? record.message : String(error)
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|malformed/i.test(
    message,
  )
}

function corruptionError(reason: unknown): Error {
  const message = reason instanceof Error ? reason.message : String(reason)
  const error = new Error(`database disk image is malformed: ${message}`) as Error & { errcode?: number }
  error.errcode = 11
  return error
}

function configureConnection(db: DatabaseSync): void {
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA synchronous = FULL")
  db.exec("PRAGMA foreign_keys = ON")
  db.exec("PRAGMA temp_store = MEMORY")
}

function prepareConnection(db: DatabaseSync): Connection {
  return {
    db,
    getStatement: db.prepare("SELECT value FROM harness_state WHERE key = ?"),
    setStatement: db.prepare(
      "INSERT INTO harness_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ),
    removeStatement: db.prepare("DELETE FROM harness_state WHERE key = ?"),
    scanStatement: db.prepare(
      "SELECT key, value FROM harness_state WHERE key LIKE ? ESCAPE '\\' AND key > ? ORDER BY key ASC LIMIT ?",
    ),
  }
}

function migrate(db: DatabaseSync): void {
  const current = readUserVersion(db)
  if (current === HARNESS_DB_SCHEMA_VERSION) return
  if (current < 1) {
    db.exec("BEGIN IMMEDIATE")
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_state (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
      db.exec("PRAGMA user_version = 1")
      db.exec("COMMIT")
    } catch (error) {
      try {
        db.exec("ROLLBACK")
      } catch {
        // Ignore rollback failures; the original migration error is more useful.
      }
      throw error
    }
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&")
}

function fileStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").replace("Z", "")
}

function uniquePath(base: string): string {
  if (!existsSync(base)) return base
  let index = 1
  while (existsSync(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

function safeReaddir(backupDirectory: string): BackupFile[] {
  if (!existsSync(backupDirectory)) return []
  let names: string[] = []
  try {
    names = readdirSync(backupDirectory)
  } catch {
    return []
  }
  const out: BackupFile[] = []
  for (const name of names) {
    if (!/^harness-.*\.db$/.test(name)) continue
    const path = join(backupDirectory, name)
    try {
      const stat = statSync(path)
      if (stat.isFile()) out.push({ path, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // A backup that vanished between readdir and stat is simply ignored.
    }
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path))
}

function verifyBackupFile(path: string): boolean {
  if (!existsSync(path)) return false
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return quickCheck(db)
  } catch {
    return false
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close errors on an invalid backup handle.
    }
  }
}

function pruneBackupFiles(
  backupDirectory: string,
  now: number,
  keepCount: number,
  maxAgeMs: number,
): number {
  const backups = safeReaddir(backupDirectory)
  let removed = 0
  backups.forEach((backup, index) => {
    if (index === 0) return
    if (index >= keepCount || now - backup.mtimeMs > maxAgeMs) {
      try {
        rmSync(backup.path, { force: true })
        removed += 1
      } catch {
        // Retention pruning is best effort; a later maintenance pass retries.
      }
    }
  })
  return removed
}

function removeStaleTempFiles(
  directory: string,
  patterns: readonly RegExp[],
  now: number,
  maxAgeMs: number,
): number {
  if (!existsSync(directory)) return 0
  let names: string[] = []
  try {
    names = readdirSync(directory)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    if (!patterns.some((pattern) => pattern.test(name))) continue
    const path = join(directory, name)
    try {
      const stat = statSync(path)
      if (!stat.isFile()) continue
      if (now - stat.mtimeMs < maxAgeMs) continue
      rmSync(path, { force: true })
      removed += 1
    } catch {
      // Best effort; another maintenance pass will retry.
    }
  }
  return removed
}

function pruneQuarantinedFiles(
  dbPath: string,
  now: number,
  keepCount: number,
  maxAgeMs: number,
): number {
  const dir = dirname(dbPath)
  if (!existsSync(dir)) return 0
  const base = dbPath.slice(dir.length + 1)
  const mainPattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(?:corrupt|restore-failed)-`)
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  const mains: Array<{ name: string; path: string; mtimeMs: number }> = []
  for (const name of names) {
    if (!mainPattern.test(name)) continue
    if (name.endsWith("-wal") || name.endsWith("-shm")) continue
    const path = join(dir, name)
    try {
      const stat = statSync(path)
      if (stat.isFile()) mains.push({ name, path, mtimeMs: stat.mtimeMs })
    } catch {
      // Ignore files that vanished.
    }
  }
  mains.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
  let removed = 0
  mains.forEach((main, index) => {
    const stale = now - main.mtimeMs > maxAgeMs
    if (index < keepCount && !stale) return
    try {
      rmSync(main.path, { force: true })
      for (const suffix of ["-wal", "-shm"]) rmSync(`${main.path}${suffix}`, { force: true })
      removed += 1
    } catch {
      // Best effort; a later maintenance pass retries.
    }
  })
  // Sidecars whose main file already disappeared are garbage too.
  for (const name of names) {
    if (!mainPattern.test(name)) continue
    if (!name.endsWith("-wal") && !name.endsWith("-shm")) continue
    const path = join(dir, name)
    try {
      if (!existsSync(path)) continue
      const stat = statSync(path)
      if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) {
        rmSync(path, { force: true })
        removed += 1
      }
    } catch {
      // Best effort.
    }
  }
  return removed
}

function vacuumInto(db: DatabaseSync, target: string): void {
  rmSync(target, { force: true })
  db.exec(`VACUUM INTO ${sqlString(target)}`)
}

export function openHarnessDb(path: string, options: HarnessDbOptions = {}): HarnessDb {
  const dbPath = resolve(path)
  const dir = dirname(dbPath)
  const backupDirectory = options.backupDirectory ?? join(dir, "backups")
  const backupIntervalMs =
    options.backupIntervalMs ?? DEFAULT_BACKUP_INTERVAL_MS
  const backupKeepCount = options.backupKeepCount ?? DEFAULT_BACKUP_KEEP_COUNT
  const backupMaxAgeMs = options.backupMaxAgeMs ?? DEFAULT_BACKUP_MAX_AGE_MS
  mkdirSync(dir, { recursive: true })

  const events: HarnessDbEvent[] = []
  let connection: Connection | undefined
  let closed = false

  const record = (event: HarnessDbEvent) => {
    events.push(event)
    options.onEvent?.(event)
  }

  const closeConnection = () => {
    const current = connection
    connection = undefined
    try {
      current?.db.close()
    } catch {
      // Ignore close errors while recovering or shutting down.
    }
  }

  const moveAside = (reason: string, now: number): string | undefined => {
    const stamp = `${fileStamp(now)}-${randomUUID().slice(0, 8)}`
    const target = uniquePath(`${dbPath}.${reason}-${stamp}`)
    let movedMain: string | undefined
    try {
      if (existsSync(dbPath)) {
        renameSync(dbPath, target)
        movedMain = target
      }
    } catch {
      try {
        copyFileSync(dbPath, target)
        rmSync(dbPath, { force: true })
        movedMain = target
      } catch {
        movedMain = undefined
      }
    }
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${dbPath}${suffix}`
      if (!existsSync(side)) continue
      try {
        if (movedMain !== undefined) renameSync(side, `${movedMain}${suffix}`)
        else rmSync(side, { force: true })
      } catch {
        try {
          rmSync(side, { force: true })
        } catch {
          // Best effort cleanup of sidecar files.
        }
      }
    }
    return movedMain
  }

  const restoreLatestBackup = (): string | undefined => {
    for (const backup of safeReaddir(backupDirectory)) {
      if (!verifyBackupFile(backup.path)) continue
      const temp = uniquePath(`${dbPath}.restore-${randomUUID().slice(0, 8)}`)
      try {
        copyFileSync(backup.path, temp)
        if (!verifyBackupFile(temp)) {
          rmSync(temp, { force: true })
          continue
        }
        rmSync(dbPath, { force: true })
        rmSync(`${dbPath}-wal`, { force: true })
        rmSync(`${dbPath}-shm`, { force: true })
        renameSync(temp, dbPath)
        return backup.path
      } catch {
        try {
          rmSync(temp, { force: true })
        } catch {
          // Continue to the next candidate backup.
        }
      }
    }
    return undefined
  }

  const connectAndMigrate = (): Connection => {
    const raw = new DatabaseSync(dbPath)
    try {
      configureConnection(raw)
      const current = readUserVersion(raw)
      if (current > HARNESS_DB_SCHEMA_VERSION) {
        throw new Error(
          `harness.db schema_version=${current} 高于代码支持的 ${HARNESS_DB_SCHEMA_VERSION}，拒绝降级打开`,
        )
      }
      if (current > 0 && current < HARNESS_DB_SCHEMA_VERSION) {
        mkdirSync(backupDirectory, { recursive: true })
        const premigrate = uniquePath(
          join(backupDirectory, `harness-premigrate-v${current}-${fileStamp(Date.now())}.db`),
        )
        vacuumInto(raw, premigrate)
        if (!verifyBackupFile(premigrate)) {
          rmSync(premigrate, { force: true })
          throw new Error(`harness.db 迁移前备份校验失败：${premigrate}`)
        }
        record({
          at: Date.now(),
          level: "info",
          kind: "harness.db.premigrate_backup",
          message: `迁移前已备份 harness.db 到 ${premigrate}`,
          path: premigrate,
        })
      }
      migrate(raw)
      if (!quickCheck(raw)) throw corruptionError("quick_check 失败")
      return prepareConnection(raw)
    } catch (error) {
      try {
        raw.close()
      } catch {
        // Ignore close errors on a failed connection attempt.
      }
      throw error
    }
  }

  const recover = (reason: unknown): void => {
    const now = Date.now()
    const message = reason instanceof Error ? reason.message : String(reason)
    closeConnection()
    const moved = moveAside("corrupt", now)
    const restored = restoreLatestBackup()
    if (restored !== undefined) {
      try {
        connection = connectAndMigrate()
        record({
          at: now,
          level: "warning",
          kind: "harness.db.recovered",
          message: `harness.db 损坏（${message}），已从已验证备份恢复：${restored}；损坏文件：${moved ?? "(none)"}`,
          path: restored,
        })
        return
      } catch (restoreError) {
        const failed = moveAside("restore-failed", Date.now())
        record({
          at: Date.now(),
          level: "error",
          kind: "harness.db.restore_failed",
          message: `harness.db 备份恢复失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}；隔离文件：${failed ?? "(none)"}`,
          ...(failed === undefined ? {} : { path: failed }),
        })
      }
    }
    connection = connectAndMigrate()
    record({
      at: now,
      level: "error",
      kind: "harness.db.recovered_fresh",
      message:
        restored === undefined
          ? `harness.db 损坏（${message}）且无可用备份，已创建新的空库；损坏文件：${moved ?? "(none)"}`
          : `harness.db 损坏（${message}），所有备份均不可用，已创建新的空库；损坏文件：${moved ?? "(none)"}`,
      ...(moved === undefined ? {} : { path: moved }),
    })
  }

  const initialize = () => {
    try {
      if (existsSync(dbPath) && statSync(dbPath).size > 0) {
        connection = connectAndMigrate()
        return
      }
      connection = connectAndMigrate()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/拒绝降级打开/.test(message)) throw error
      if (!isCorruptionError(error)) throw error
      recover(error)
    }
  }
  initialize()

  const withRecovery = <A>(operation: (current: Connection) => A): A => {
    if (closed) throw new Error("harness.db 已关闭")
    const current = connection
    if (current === undefined) throw new Error("harness.db 未连接")
    try {
      return operation(current)
    } catch (error) {
      if (!isCorruptionError(error)) throw error
      recover(error)
      const recovered = connection
      if (recovered === undefined) throw new Error("harness.db 恢复后未连接")
      return operation(recovered)
    }
  }

  const storage: StorageDomain = {
    get: (key) =>
      Effect.sync(() =>
        withRecovery((current) => {
          const row = current.getStatement.get(key) as StateRow | undefined
          if (row === undefined) return undefined
          try {
            return JSON.parse(row.value) as Schema.Json
          } catch {
            return undefined
          }
        }),
      ),
    set: (key, value) =>
      Effect.sync(() =>
        withRecovery((current) => {
          current.setStatement.run(key, JSON.stringify(value), Date.now())
        }),
      ),
    remove: (key) =>
      Effect.sync(() =>
        withRecovery((current) => {
          current.removeStatement.run(key)
        }),
      ),
    scan: (options) =>
      Effect.sync(() =>
        withRecovery((current) => {
          const limit = Math.max(1, options.limit ?? 500)
          const after = options.after ?? ""
          const rows = current.scanStatement.all(
            `${escapeLike(options.prefix)}%`,
            after,
            limit + 1,
          ) as unknown as ScanRow[]
          const page = rows.slice(0, limit)
          const entries = page.flatMap((row) => {
            try {
              return [{ key: row.key, value: JSON.parse(row.value) as Schema.Json }]
            } catch {
              return []
            }
          })
          const next = rows.length > limit ? page.at(-1)?.key : undefined
          return { entries, ...(next === undefined ? {} : { next }) }
        }),
      ),
  }

  const backup = (now = Date.now()): HarnessBackupResult =>
    withRecovery((current) => {
      mkdirSync(backupDirectory, { recursive: true })
      const finalPath = uniquePath(join(backupDirectory, `harness-${fileStamp(now)}.db`))
      const temp = `${finalPath}.tmp-${randomUUID().slice(0, 8)}`
      try {
        vacuumInto(current.db, temp)
        if (!verifyBackupFile(temp)) throw new Error(`harness.db 备份校验失败：${temp}`)
        renameSync(temp, finalPath)
        pruneBackupFiles(backupDirectory, now, backupKeepCount, backupMaxAgeMs)
        const stat = statSync(finalPath)
        return { path: finalPath, size: stat.size, mtimeMs: stat.mtimeMs, createdAt: now }
      } catch (error) {
        try {
          rmSync(temp, { force: true })
          rmSync(finalPath, { force: true })
        } catch {
          // Best effort temp cleanup.
        }
        throw error
      }
    })

  const maybeBackup = (now = Date.now(), maintainOptions: MaintainBackupOptions = {}) => {
    const interval = maintainOptions.backupIntervalMs ?? backupIntervalMs
    const latest = safeReaddir(backupDirectory)[0]
    if (latest !== undefined && now - latest.mtimeMs < interval) return undefined
    const result = backup(now)
    pruneBackupFiles(
      backupDirectory,
      now,
      maintainOptions.backupKeepCount ?? backupKeepCount,
      maintainOptions.backupMaxAgeMs ?? backupMaxAgeMs,
    )
    return result
  }

  const cleanup = (now = Date.now(), cleanupOptions: CleanupOptions = {}): CleanupResult => {
    const staleTempMaxAgeMs = cleanupOptions.staleTempMaxAgeMs ?? DEFAULT_STALE_TEMP_MAX_AGE_MS
    const base = dbPath.slice(dir.length + 1)
    const restorePattern = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.restore-`)
    const tempFiles =
      removeStaleTempFiles(backupDirectory, [/^harness-.*\.db\.tmp-.*$/], now, staleTempMaxAgeMs) +
      removeStaleTempFiles(dir, [restorePattern], now, staleTempMaxAgeMs)
    const corruptFiles = pruneQuarantinedFiles(
      dbPath,
      now,
      Math.max(1, cleanupOptions.corruptFileKeepCount ?? DEFAULT_CORRUPT_FILE_KEEP_COUNT),
      cleanupOptions.corruptFileMaxAgeMs ?? DEFAULT_CORRUPT_FILE_MAX_AGE_MS,
    )
    const expiredBackups = pruneBackupFiles(
      backupDirectory,
      now,
      cleanupOptions.backupKeepCount ?? backupKeepCount,
      cleanupOptions.backupMaxAgeMs ?? backupMaxAgeMs,
    )
    return {
      tempFiles,
      corruptFiles,
      expiredBackups,
      total: tempFiles + corruptFiles + expiredBackups,
    }
  }

  const checkIntegrity = () =>
    withRecovery((current) => {
      if (!quickCheck(current.db)) throw corruptionError("quick_check 失败")
    })

  const compact = (vacuum: boolean) =>
    withRecovery((current) => {
      if (vacuum) current.db.exec("VACUUM")
      current.db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    })

  const initialCleanup = cleanup()
  if (initialCleanup.total > 0) {
    record({
      at: Date.now(),
      level: "info",
      kind: "harness.db.cleanup",
      message: `harness.db 启动清理：临时文件 ${initialCleanup.tempFiles}，隔离文件 ${initialCleanup.corruptFiles}，过期备份 ${initialCleanup.expiredBackups}`,
    })
  }

  return {
    path: dbPath,
    backupDirectory,
    storage,
    version: HARNESS_DB_SCHEMA_VERSION,
    close: () => {
      if (closed) return
      closed = true
      closeConnection()
    },
    backup,
    maybeBackup,
    cleanup,
    checkIntegrity,
    compact,
    drainEvents: () => events.splice(0, events.length),
    pendingEvents: () => [...events],
  }
}

export function openHarnessDbAt(dataDirectory: string, options: HarnessDbOptions = {}): HarnessDb {
  return openHarnessDb(harnessDbPath(dataDirectory), {
    backupDirectory: options.backupDirectory ?? harnessBackupDirectory(dataDirectory),
    ...options,
  })
}

function scanAll(storage: StorageDomain, prefix: string): Effect.Effect<ReadonlyArray<{ key: string; value: Schema.Json }>> {
  return Effect.gen(function* () {
    const out: Array<{ key: string; value: Schema.Json }> = []
    let after: string | undefined
    while (true) {
      const page = yield* storage.scan({
        prefix,
        limit: 500,
        ...(after === undefined ? {} : { after }),
      })
      out.push(...page.entries)
      if (page.next === undefined) break
      after = page.next
    }
    return out
  })
}

/**
 * Bound harness.db growth by removing only terminal, aged metadata:
 * - done/cancelled workloop tasks past completedTaskRetentionMs
 * - read notifications past readNotificationRetentionMs and any notification past notificationRetentionMs
 * - decided/expired approvals past approvalRetentionMs
 * Active tasks, pending/running/blocked tasks, unread recent notifications and pending
 * approvals are never pruned.
 */
export function pruneHarnessState(
  storage: StorageDomain,
  options: PruneOptions = {},
): Effect.Effect<PruneResult> {
  const now = options.now ?? Date.now()
  const completedTaskCutoff = now - (options.completedTaskRetentionMs ?? DEFAULT_COMPLETED_TASK_RETENTION_MS)
  const readNotificationCutoff =
    now - (options.readNotificationRetentionMs ?? DEFAULT_READ_NOTIFICATION_RETENTION_MS)
  const notificationCutoff = now - (options.notificationRetentionMs ?? DEFAULT_NOTIFICATION_RETENTION_MS)
  const approvalCutoff = now - (options.approvalRetentionMs ?? DEFAULT_APPROVAL_RETENTION_MS)

  return Effect.gen(function* () {
    let tasks = 0
    let notifications = 0
    let approvals = 0

    const taskEntries = yield* scanAll(storage, "harness/workloop/")
    const parsedTasks = taskEntries
      .filter((entry) => entry.key.includes("/task/"))
      .map((entry) => ({ key: entry.key, task: parseJsonObject(entry.value) }))
    const isExpiredTerminal = (task: Record<string, unknown> | undefined): boolean => {
      if (task === undefined) return false
      if (task.status !== "done" && task.status !== "cancelled") return false
      const finishedAt = typeof task.finishedAt === "number" ? task.finishedAt : undefined
      const updatedAt = typeof task.updatedAt === "number" ? task.updatedAt : undefined
      const when = finishedAt ?? updatedAt
      return when === undefined || when < completedTaskCutoff
    }
    // Never prune a completed task that a surviving task still depends on, or
    // DAG readiness would treat the missing dependency as never satisfied.
    const protectedCodes = new Set<string>()
    for (const entry of parsedTasks) {
      if (isExpiredTerminal(entry.task)) continue
      const dependsOn = entry.task?.dependsOn
      if (!Array.isArray(dependsOn)) continue
      for (const dep of dependsOn) if (typeof dep === "string") protectedCodes.add(dep)
    }
    for (const entry of parsedTasks) {
      if (!isExpiredTerminal(entry.task)) continue
      const code = entry.task?.code
      if (typeof code === "string" && protectedCodes.has(code)) continue
      yield* storage.remove(entry.key)
      tasks += 1
    }

    const notificationEntries = yield* scanAll(storage, "harness/notify/")
    for (const entry of notificationEntries) {
      if (!entry.key.includes("/entry/")) continue
      const notification = parseJsonObject(entry.value)
      if (notification === undefined) continue
      const readAt = typeof notification.readAt === "number" ? notification.readAt : undefined
      const createdAt = typeof notification.createdAt === "number" ? notification.createdAt : undefined
      const readExpired = readAt !== undefined && readAt < readNotificationCutoff
      const ageExpired = createdAt !== undefined && createdAt < notificationCutoff
      if (!readExpired && !ageExpired) continue
      yield* storage.remove(entry.key)
      notifications += 1
    }

    const approvalEntries = yield* scanAll(storage, "harness/approval/")
    for (const entry of approvalEntries) {
      if (!entry.key.includes("/request/")) continue
      const approval = parseJsonObject(entry.value)
      if (approval === undefined) continue
      if (approval.status === "pending") continue
      const decidedAt = typeof approval.decidedAt === "number" ? approval.decidedAt : undefined
      const expiresAt = typeof approval.expiresAt === "number" ? approval.expiresAt : undefined
      const when = decidedAt ?? expiresAt
      if (when === undefined || when < approvalCutoff) {
        yield* storage.remove(entry.key)
        approvals += 1
      }
    }

    return { tasks, notifications, approvals, total: tasks + notifications + approvals }
  })
}

const EMPTY_PRUNE: PruneResult = { tasks: 0, notifications: 0, approvals: 0, total: 0 }
const EMPTY_CLEANUP: CleanupResult = { tempFiles: 0, corruptFiles: 0, expiredBackups: 0, total: 0 }

export function maintainHarnessDb(options: MaintainOptions): Effect.Effect<MaintenanceReport> {
  return Effect.gen(function* () {
    const now = options.now ?? Date.now()
    const errors: string[] = []
    const runStage = <A>(label: string, effect: Effect.Effect<A, unknown>) =>
      effect.pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            const detail = String(cause)
            errors.push(`${label}: ${detail}`)
            return { ok: false as const }
          }),
        ),
      )

    // Every stage is independent: a backup failure must not skip pruning and
    // cleanup, and a prune failure must not prevent the next backup attempt.
    const cleanupResult = yield* runStage(
      "cleanup",
      Effect.sync(() =>
        options.db.cleanup(now, {
          ...(options.staleTempMaxAgeMs === undefined ? {} : { staleTempMaxAgeMs: options.staleTempMaxAgeMs }),
          ...(options.corruptFileKeepCount === undefined
            ? {}
            : { corruptFileKeepCount: options.corruptFileKeepCount }),
          ...(options.corruptFileMaxAgeMs === undefined ? {} : { corruptFileMaxAgeMs: options.corruptFileMaxAgeMs }),
          ...(options.backupKeepCount === undefined ? {} : { backupKeepCount: options.backupKeepCount }),
          ...(options.backupMaxAgeMs === undefined ? {} : { backupMaxAgeMs: options.backupMaxAgeMs }),
        }),
      ),
    )
    const backupResult = yield* runStage(
      "backup",
      Effect.sync(() =>
        options.db.maybeBackup(now, {
          ...(options.backupIntervalMs === undefined ? {} : { backupIntervalMs: options.backupIntervalMs }),
          ...(options.backupKeepCount === undefined ? {} : { backupKeepCount: options.backupKeepCount }),
          ...(options.backupMaxAgeMs === undefined ? {} : { backupMaxAgeMs: options.backupMaxAgeMs }),
        }),
      ),
    )
    const pruneResult = yield* runStage(
      "prune",
      pruneHarnessState(options.storage, {
        now,
        ...(options.completedTaskRetentionMs === undefined
          ? {}
          : { completedTaskRetentionMs: options.completedTaskRetentionMs }),
        ...(options.readNotificationRetentionMs === undefined
          ? {}
          : { readNotificationRetentionMs: options.readNotificationRetentionMs }),
        ...(options.notificationRetentionMs === undefined
          ? {}
          : { notificationRetentionMs: options.notificationRetentionMs }),
        ...(options.approvalRetentionMs === undefined ? {} : { approvalRetentionMs: options.approvalRetentionMs }),
      }),
    )
    const pruned = pruneResult.ok ? pruneResult.value : EMPTY_PRUNE
    const vacuumed = pruned.total > 0
    const integrity = yield* runStage(
      "integrity",
      Effect.sync(() => {
        options.db.checkIntegrity()
      }),
    )
    if (integrity.ok) {
      yield* runStage(
        "compact",
        Effect.sync(() => {
          options.db.compact(vacuumed)
        }),
      )
    }
    const backup = backupResult.ok ? backupResult.value : undefined
    return {
      at: now,
      ...(backup === undefined ? {} : { backupPath: backup.path }),
      pruned,
      cleanup: cleanupResult.ok ? cleanupResult.value : EMPTY_CLEANUP,
      vacuumed: integrity.ok && vacuumed,
      errors,
    }
  })
}
