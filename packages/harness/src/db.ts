import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { redactSecrets, redactUnknown } from "./redact.js"
import { ACTIVE_WORKTREE_STATUSES, activeConflictFor, type WorktreeClaimInput, type WorktreeClaimResult, type WorktreeListOptions, type WorktreeMode, type WorktreePatch, type WorktreeRecord, type WorktreeRegistry, type WorktreeStatus } from "./workloop/worktree.js"

/**
 * 原生 harness 独立 SQLite 存储（harness.db），与 OpenCode 官方数据库完全解耦。
 *
 * 审计导览（给读代码的大模型）：
 * - 位置：`<global.data>/harness/harness.db`，备份 `<global.data>/harness/backups/`，不写项目目录。
 * - 表：`harness_state(key,value,updated_at)` 存任务/DAG/证据/审批/通知/自主状态/心跳；
 *   `harness_lease(name,owner,epoch,acquired_at,expires_at)` 提供跨进程原子租约与 fencing。
 * - 健壮性：
 *   * node:sqlite + WAL + busy_timeout(5s) + synchronous=FULL + quick_check；
 *   * 启动/运行期检测到 SQLITE_CORRUPT/NOTADB：关闭连接 → 隔离坏库文件（含 -wal/-shm）→
 *     从最新通过 quick_check 的备份恢复 → 无可用备份才新建空库并上报 error 事件；
 *   * 迁移：旧版本先 VACUUM INTO 做校验备份再事务迁移；遇到比代码更高的 user_version 拒绝降级打开。
 * - 数据增长控制/自清理：
 *   * 定期 VACUUM INTO 备份（默认 6h 间隔、保留 14 份/30 天）并校验后可原子 rename；
 *   * 清理中断残留临时文件（>10m）、过期隔离坏库（保留最近 5 份/30 天）与过期备份；
 *   * pruneHarnessState 只裁剪过期终态任务/通知/已决审批，并保护仍被存活 DAG 依赖的 done 任务；
 *   * 维护阶段互相独立：备份失败不会跳过清理/裁剪/完整性检查，结果 errors 返回给 plugin 上报。
 * - 坑点/待完善：
 *   * 备份与恢复是单机文件语义，不是跨主机复制；多进程同时维护靠 SQLite 事务/校验容错，非分布式锁；
 *   * 运行日志 `<data>/harness/workloop/runs/` 暂未纳入自动 retention 清理（见 pipeline.ts 文件头）；
 *   * reconcile/scan 使用 JSON 解析，坏 JSON 值会被跳过（不猜测修复），audit 时需关注解码统计。
 */
// harness.db 自有 schema 版本：每次结构性变更必须递增，并在 migrate() 中提供从旧版本迁移的前置备份与校验。
export const HARNESS_DB_SCHEMA_VERSION = 5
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
// workloop service 自有观测表保留策略（不触碰官方数据库；独立 harness.db 内的表与迁移）。
export const DEFAULT_SERVICE_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_SERVICE_AUDIT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000
export const DEFAULT_SERVICE_METRIC_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
export const DEFAULT_SERVICE_EVENT_KEEP_COUNT = 50_000
export const DEFAULT_SERVICE_AUDIT_KEEP_COUNT = 10_000
export const DEFAULT_SERVICE_METRIC_KEEP_COUNT = 200_000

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

/**
 * 持久化实例租约（用于 workloop tick 跨进程互斥与旧实例 fencing）。
 * 设计要点：
 * - 租约存放在 harness.db 的 harness_lease 表，利用 SQLite `BEGIN IMMEDIATE` 做原子比较与接管，
 *   不依赖单进程 Semaphore 或易竞态的文件锁。
 * - owner 是单个插件实例的随机 UUID；epoch 每次接管递增，旧实例即使从假死中醒来也无法通过
 *   renew（fence）覆盖新实例的租约。
 * - expiresAt 到期后新实例可接管；同一 owner 在到期前重复 acquire 只续期不换 epoch。
 */
export interface HarnessLeaseRecord {
  readonly owner: string
  readonly epoch: number
  readonly acquiredAt: number
  readonly expiresAt: number
}

export type HarnessLeaseAcquireResult =
  | { readonly acquired: true; readonly lease: HarnessLeaseRecord }
  | { readonly acquired: false; readonly holder: HarnessLeaseRecord }

export interface HarnessLeases {
  readonly acquire: (name: string, owner: string, now: number, ttlMs: number) => HarnessLeaseAcquireResult
  readonly renew: (
    name: string,
    owner: string,
    epoch: number,
    now: number,
    ttlMs: number,
  ) => HarnessLeaseRecord | undefined
  readonly release: (name: string, owner: string, epoch: number) => boolean
  readonly inspect: (name: string) => HarnessLeaseRecord | undefined
}

export type ServiceEventLevel = "info" | "warning" | "error"

export interface ServiceEventInput {
  readonly projectDirectory: string
  readonly kind: string
  readonly message: string
  readonly level?: ServiceEventLevel
  readonly taskCode?: string
  readonly data?: unknown
  readonly at?: number
}

export interface ServiceEvent {
  readonly id: number
  readonly projectDirectory: string
  readonly at: number
  readonly kind: string
  readonly level: ServiceEventLevel
  readonly taskCode?: string
  readonly message: string
  readonly data?: unknown
}

export interface ServiceAuditInput {
  readonly actor: string
  readonly action: string
  readonly result: string
  readonly projectDirectory?: string
  readonly target?: string
  readonly detail?: unknown
  readonly at?: number
}

export interface ServiceAudit {
  readonly id: number
  readonly projectDirectory?: string
  readonly at: number
  readonly actor: string
  readonly action: string
  readonly target?: string
  readonly result: string
  readonly detail?: unknown
}

export interface ServiceMetricInput {
  readonly projectDirectory: string
  readonly name: string
  readonly value: number
  readonly detail?: unknown
  readonly at?: number
}

export interface ServiceMetric {
  readonly id: number
  readonly projectDirectory: string
  readonly at: number
  readonly name: string
  readonly value: number
  readonly detail?: unknown
}

export interface ServicePruneOptions {
  readonly now?: number
  readonly eventRetentionMs?: number
  readonly auditRetentionMs?: number
  readonly metricRetentionMs?: number
  readonly eventKeepCount?: number
  readonly auditKeepCount?: number
  readonly metricKeepCount?: number
}

export interface ServicePruneResult {
  readonly events: number
  readonly audits: number
  readonly metrics: number
  readonly total: number
}

/** 经验教训结构化记录（harness.db 为唯一真源，Markdown 只是可重建投影）。 */
export type LessonStatus = "skipped" | "candidate" | "active" | "promoted" | "rejected"
export type LessonModelStatus = "skipped" | "pending" | "running" | "done" | "failed"
export interface LessonSummary {
  readonly title: string
  readonly summary: string
  readonly guidance: string
  readonly tags: ReadonlyArray<string>
}
export interface LessonRecord {
  readonly id: number
  readonly projectDirectory: string
  readonly source: "task" | "global"
  readonly taskCode?: string
  readonly taskId?: string
  readonly fingerprint: string
  readonly status: LessonStatus
  readonly modelStatus: LessonModelStatus
  readonly signals: ReadonlyArray<string>
  readonly mechanical: Record<string, unknown>
  readonly structured?: LessonSummary
  readonly title: string
  readonly summary: string
  readonly guidance?: string
  readonly tags: ReadonlyArray<string>
  readonly evidenceRefs: ReadonlyArray<string>
  readonly projectionHash?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly promotedAt?: number
  readonly injectedCount: number
  readonly lastInjectedAt?: number
}
export interface LessonInsertInput {
  readonly projectDirectory: string
  readonly source: "task" | "global"
  readonly taskCode?: string
  readonly taskId?: string
  readonly fingerprint: string
  readonly status: LessonStatus
  readonly modelStatus: LessonModelStatus
  readonly signals: ReadonlyArray<string>
  readonly mechanical: Record<string, unknown>
  readonly structured?: LessonSummary
  readonly title: string
  readonly summaryText: string
  readonly guidance?: string
  readonly tags: ReadonlyArray<string>
  readonly evidenceRefs: ReadonlyArray<string>
  readonly at?: number
}
export interface LessonPatch {
  readonly status?: LessonStatus
  readonly modelStatus?: LessonModelStatus
  readonly structured?: LessonSummary
  readonly title?: string
  readonly summaryText?: string
  readonly guidance?: string
  readonly tags?: ReadonlyArray<string>
  readonly projectionHash?: string
  readonly promotedAt?: number
  readonly injectedCount?: number
  readonly lastInjectedAt?: number
  readonly at?: number
}
export interface HarnessLessonStore {
  readonly insert: (input: LessonInsertInput) => LessonRecord
  readonly update: (id: number, patch: LessonPatch) => LessonRecord | undefined
  readonly get: (id: number) => LessonRecord | undefined
  readonly list: (options?: {
    readonly projectDirectory?: string
    readonly source?: "task" | "global"
    readonly status?: LessonStatus
    readonly fingerprint?: string
    readonly taskCode?: string
    readonly limit?: number
  }) => LessonRecord[]
  /** 已提升全局教训的指纹集合：一次查询替代按组逐条 list 查询，避免 N+1。 */
  readonly sourceFingerprints: (source: "task" | "global") => ReadonlySet<string>
  readonly markInjected: (ids: ReadonlyArray<number>, at?: number) => number
  readonly prune: (options?: { readonly now?: number; readonly terminalRetentionMs?: number; readonly keepCount?: number }) => number
}

/**
 * workloop service 观测/审计/采样存储接口（独立 harness.db 自有表，不改官方数据库）。
 * 供独立 workloop-service 子进程通过同一 harness.db 连接读写；所有 JSON 列解码失败视为缺失，不猜测修复。
 */
export interface HarnessServiceStore {
  readonly appendEvent: (input: ServiceEventInput) => ServiceEvent
  readonly listEvents: (options?: {
    readonly projectDirectory?: string
    readonly since?: number
    readonly limit?: number
    readonly kind?: string
  }) => ServiceEvent[]
  readonly appendAudit: (input: ServiceAuditInput) => ServiceAudit
  readonly listAudit: (options?: {
    readonly projectDirectory?: string
    readonly since?: number
    readonly limit?: number
    readonly action?: string
  }) => ServiceAudit[]
  readonly appendMetric: (input: ServiceMetricInput) => ServiceMetric
  readonly listMetrics: (options: {
    readonly projectDirectory: string
    readonly name?: string
    readonly since?: number
    readonly limit?: number
  }) => ServiceMetric[]
  readonly pruneServiceData: (options?: ServicePruneOptions) => ServicePruneResult
}

export interface HarnessDb {
  readonly path: string
  readonly backupDirectory: string
  readonly storage: StorageDomain
  readonly leases: HarnessLeases
  readonly service: HarnessServiceStore
  readonly lessons: HarnessLessonStore
  /** 结构化任务/工作树状态（唯一真源：harness_worktree 表；Markdown 仅由 DB 投影）。 */
  readonly worktrees: WorktreeRegistry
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
  if (current > HARNESS_DB_SCHEMA_VERSION) {
    throw new Error(
      `harness.db schema_version=${current} 高于代码支持的 ${HARNESS_DB_SCHEMA_VERSION}，拒绝降级打开`,
    )
  }
  // 所有迁移步骤放在同一个 IMMEDIATE 事务中，失败整体回滚；调用方已在迁移前做过校验备份。
  db.exec("BEGIN IMMEDIATE")
  try {
    if (current < 1) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_state (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `)
    }
    if (current < 2) {
      // v2 新增跨进程租约表；旧库升级时保留 harness_state 全部数据。
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_lease (
          name TEXT PRIMARY KEY NOT NULL,
          owner TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          acquired_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `)
    }
    if (current < 3) {
      // v3 新增 workloop service 自有观测/审计/采样表（事件流、写操作审计、心跳与状态趋势）。
      // 只操作独立 harness.db，绝不新增/修改官方 opencode.db 表。
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_service_event (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_directory TEXT NOT NULL,
          at INTEGER NOT NULL,
          kind TEXT NOT NULL,
          level TEXT NOT NULL,
          task_code TEXT,
          message TEXT NOT NULL,
          data_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_harness_service_event_project_at
          ON harness_service_event (project_directory, at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_harness_service_event_at
          ON harness_service_event (at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS harness_service_audit (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_directory TEXT,
          at INTEGER NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          target TEXT,
          result TEXT NOT NULL,
          detail_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_harness_service_audit_at
          ON harness_service_audit (at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_harness_service_audit_project_at
          ON harness_service_audit (project_directory, at DESC, id DESC);
        CREATE TABLE IF NOT EXISTS harness_service_metric (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_directory TEXT NOT NULL,
          at INTEGER NOT NULL,
          name TEXT NOT NULL,
          value REAL NOT NULL,
          detail_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_harness_service_metric_project_name_at
          ON harness_service_metric (project_directory, name, at DESC, id DESC);
      `)
    }
    if (current < 4) {
      // v4 新增任务终态经验教训表：harness.db 为唯一真源；Markdown/全局候选只是可重建投影。
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_lesson (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_directory TEXT NOT NULL,
          source TEXT NOT NULL,
          task_code TEXT NOT NULL DEFAULT '',
          task_id TEXT,
          fingerprint TEXT NOT NULL,
          status TEXT NOT NULL,
          model_status TEXT NOT NULL,
          signals_json TEXT NOT NULL,
          mechanical_json TEXT NOT NULL,
          summary_json TEXT,
          title TEXT NOT NULL,
          summary TEXT NOT NULL,
          guidance TEXT,
          tags_json TEXT NOT NULL,
          evidence_refs_json TEXT NOT NULL,
          projection_hash TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          promoted_at INTEGER,
          injected_count INTEGER NOT NULL DEFAULT 0,
          last_injected_at INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_harness_lesson_task_fingerprint
          ON harness_lesson (project_directory, source, task_code, fingerprint);
        CREATE INDEX IF NOT EXISTS idx_harness_lesson_project_updated
          ON harness_lesson (project_directory, updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_harness_lesson_fingerprint
          ON harness_lesson (source, fingerprint);
      `)
    }
    if (current < 5) {
      // v5 新增 workloop 任务级隔离 worktree/branch 结构化状态表：harness.db 唯一真源。
      // 迁移在单事务中执行；插入/冲突认领使用 BEGIN IMMEDIATE 原子比较与写入，旧库数据保留。
      db.exec(`
        CREATE TABLE IF NOT EXISTS harness_worktree (
          id TEXT PRIMARY KEY NOT NULL,
          project_directory TEXT NOT NULL,
          task_id TEXT NOT NULL,
          task_code TEXT NOT NULL,
          role TEXT NOT NULL,
          mode TEXT NOT NULL,
          path TEXT NOT NULL,
          branch TEXT,
          base_commit TEXT NOT NULL,
          ownership_json TEXT NOT NULL,
          status TEXT NOT NULL,
          session_id TEXT,
          resource_namespace TEXT NOT NULL,
          merge_commit TEXT,
          preserved_ref TEXT,
          preserved_patch TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          cleaned_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_harness_worktree_path
          ON harness_worktree (path);
        CREATE INDEX IF NOT EXISTS idx_harness_worktree_project_status
          ON harness_worktree (project_directory, status, updated_at DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_harness_worktree_project_task
          ON harness_worktree (project_directory, task_id);
      `)
    }
    db.exec(`PRAGMA user_version = ${HARNESS_DB_SCHEMA_VERSION}`)
    db.exec("COMMIT")
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // 回滚失败时保留原始迁移错误，避免掩盖真正原因。
    }
    throw error
  }
}

interface LeaseRow {
  readonly owner: string
  readonly epoch: number
  readonly acquired_at: number
  readonly expires_at: number
}

const toLeaseRecord = (row: LeaseRow | undefined): HarnessLeaseRecord | undefined =>
  row === undefined
    ? undefined
    : {
        owner: row.owner,
        epoch: row.epoch,
        acquiredAt: row.acquired_at,
        expiresAt: row.expires_at,
      }

/** 在单个 SQLite 连接上执行短事务；BEGIN IMMEDIATE 负责跨进程写互斥。 */
function runImmediateTransaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE")
  try {
    const value = operation()
    db.exec("COMMIT")
    return value
  } catch (error) {
    try {
      db.exec("ROLLBACK")
    } catch {
      // 回滚失败不覆盖原始异常。
    }
    throw error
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
      // readdir 与 stat 之间消失的备份直接忽略（并发清理属正常竞争）。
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
      // 关闭损坏备份句柄失败时忽略，避免掩盖备份校验失败本身。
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
        // 保留期修剪是尽力而为；失败由下一次维护重试。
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
      // 尽力而为的临时文件清理；下次维护会再试。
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
      // 已消失的文件直接忽略（并发清理竞争）。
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
      // 尽力而为的隔离文件清理；失败不阻断维护。
    }
  })
  // 主文件已消失的 -wal/-shm sidecar 也属于垃圾文件，按年龄清理。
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
      // 尽力而为：清理失败不抛错，等待下轮维护。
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
      // 恢复或关闭阶段忽略 close 错误，避免覆盖主错误。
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
          // 尽力清理损坏库 sidecar 文件；失败不阻断隔离主流程。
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
          // 当前候选备份不可用，继续验证下一份更旧备份。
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
        // 打开/迁移失败后关闭连接时忽略 close 错误，保留原始异常。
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
          const entries = page.map((row) => {
            try {
              return { key: row.key, value: JSON.parse(row.value) as Schema.Json }
            } catch {
              // 底层行本身不是合法 JSON（损坏/外部写入）：保留 key 与原始文本而不是静默丢弃，
              // 让调用方（如 workloop.reconcile）能显式暴露 invalidKeys 并告警，而不是变成不存在的键。
              return { key: row.key, value: row.value }
            }
          })
          const next = rows.length > limit ? page.at(-1)?.key : undefined
          return { entries, ...(next === undefined ? {} : { next }) }
        }),
      ),
  }

  /**
   * 立即创建一份一致性备份：先 VACUUM INTO 临时文件 → quick_check 校验 → rename 原子落地，
   * 最后按 keepCount/maxAge 修剪旧备份。失败会清理临时/半成品，不留下假成功文件。
   * 坑点：备份期间会短暂持有连接；uniquePath 处理同秒重名，不会覆盖已有备份。
   */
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
          // 失败路径尽力清理临时与半成品备份文件，避免留下假成功文件。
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

  /**
   * 可重入自清理（启动时 + 维护时 + 测试可显式调用）：
   * - 清理中断遗留的备份临时文件与 restore 临时文件（仅超过 maxAge，避免误删其他实例正在写的文件）；
   * - 按数量+年龄修剪隔离坏库（含孤儿 sidecar）；过期备份按保留策略修剪。
   * 幂等：重复调用不会产生新垃圾，也不会删除最新可用备份。
   */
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

  // 租约 API 全部走 withRecovery：若运行期遇到 SQLITE_CORRUPT，会先隔离/恢复数据库再重试一次。
  const leases: HarnessLeases = {
    acquire: (name, owner, now, ttlMs) =>
      withRecovery((current) =>
        runImmediateTransaction(current.db, (): HarnessLeaseAcquireResult => {
          const existing = toLeaseRecord(
            current.db
              .prepare("SELECT owner, epoch, acquired_at, expires_at FROM harness_lease WHERE name = ?")
              .get(name) as LeaseRow | undefined,
          )
          if (existing !== undefined && existing.expiresAt > now && existing.owner !== owner) {
            return { acquired: false, holder: existing }
          }
          if (existing !== undefined && existing.owner === owner) {
            const renewed: HarnessLeaseRecord = { ...existing, expiresAt: now + ttlMs }
            current.db
              .prepare("UPDATE harness_lease SET expires_at = ? WHERE name = ? AND owner = ? AND epoch = ?")
              .run(renewed.expiresAt, name, owner, existing.epoch)
            return { acquired: true, lease: renewed }
          }
          // 首次获取或接管已过期租约：epoch 必须递增，旧实例再用旧 epoch 续期/写入将被 fence 拒绝。
          const lease: HarnessLeaseRecord = {
            owner,
            epoch: (existing?.epoch ?? 0) + 1,
            acquiredAt: now,
            expiresAt: now + ttlMs,
          }
          current.db
            .prepare(
              "INSERT INTO harness_lease (name, owner, epoch, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, epoch = excluded.epoch, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at",
            )
            .run(name, lease.owner, lease.epoch, lease.acquiredAt, lease.expiresAt)
          return { acquired: true, lease }
        }),
      ),
    renew: (name, owner, epoch, now, ttlMs) =>
      withRecovery((current) =>
        runImmediateTransaction(current.db, () => {
          const expiresAt = now + ttlMs
          const result = current.db
            .prepare("UPDATE harness_lease SET expires_at = ? WHERE name = ? AND owner = ? AND epoch = ?")
            .run(expiresAt, name, owner, epoch)
          if (Number(result.changes) === 0) return undefined
          const row = toLeaseRecord(
            current.db
              .prepare("SELECT owner, epoch, acquired_at, expires_at FROM harness_lease WHERE name = ?")
              .get(name) as LeaseRow | undefined,
          )
          return row
        }),
      ),
    release: (name, owner, epoch) =>
      withRecovery((current) =>
        runImmediateTransaction(current.db, () => {
          // 用 expires_at=0 软释放而不是 DELETE：保留下一个 epoch 继续递增的审计轨迹，
          // 同时新实例 acquire 时仍按 owner 不匹配/已过期正常接管。
          const result = current.db
            .prepare(
              "UPDATE harness_lease SET expires_at = 0 WHERE name = ? AND owner = ? AND epoch = ?",
            )
            .run(name, owner, epoch)
          return Number(result.changes) > 0
        }),
      ),
    inspect: (name) =>
      withRecovery((current) =>
        toLeaseRecord(
          current.db
            .prepare("SELECT owner, epoch, acquired_at, expires_at FROM harness_lease WHERE name = ?")
            .get(name) as LeaseRow | undefined,
        ),
      ),
  }

  const parseStoredJson = (value: unknown): unknown => {
    if (typeof value !== "string" || value === "") return undefined
    try {
      return JSON.parse(value) as unknown
    } catch {
      return undefined
    }
  }

  const changesOf = (result: unknown): number => {
    if (typeof result !== "object" || result === null || !("changes" in result)) return 0
    const changes = (result as { changes?: unknown }).changes
    return typeof changes === "number" ? changes : Number(changes ?? 0)
  }

  const service: HarnessServiceStore = {
    appendEvent: (input) =>
      withRecovery((current) => {
        const at = input.at ?? Date.now()
        const level = input.level ?? "info"
        const message = redactSecrets(input.message)
        const data = input.data === undefined ? undefined : redactUnknown(input.data)
        const dataJson = data === undefined ? null : JSON.stringify(data)
        const result = current.db
          .prepare(
            "INSERT INTO harness_service_event (project_directory, at, kind, level, task_code, message, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(input.projectDirectory, at, input.kind, level, input.taskCode ?? null, message, dataJson)
        return {
          id: Number(result.lastInsertRowid),
          projectDirectory: input.projectDirectory,
          at,
          kind: input.kind,
          level,
          ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
          message,
          ...(data === undefined ? {} : { data }),
        }
      }),
    listEvents: (options = {}) =>
      withRecovery((current) => {
        const clauses: string[] = []
        const params: Array<string | number> = []
        if (options.projectDirectory !== undefined) {
          clauses.push("project_directory = ?")
          params.push(options.projectDirectory)
        }
        if (options.since !== undefined) {
          clauses.push("at >= ?")
          params.push(options.since)
        }
        if (options.kind !== undefined) {
          clauses.push("kind = ?")
          params.push(options.kind)
        }
        const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 200)))
        const sql = `SELECT id, project_directory, at, kind, level, task_code, message, data_json FROM harness_service_event${
          clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""
        } ORDER BY at DESC, id DESC LIMIT ?`
        const rows = current.db.prepare(sql).all(...params, limit) as ReadonlyArray<Record<string, unknown>>
        return rows.map((row) => ({
          id: Number(row.id),
          projectDirectory: String(row.project_directory),
          at: Number(row.at),
          kind: String(row.kind),
          level: (row.level === "warning" || row.level === "error" ? row.level : "info") as ServiceEventLevel,
          ...(row.task_code === null || row.task_code === undefined ? {} : { taskCode: String(row.task_code) }),
          message: String(row.message),
          ...(row.data_json === null || row.data_json === undefined
            ? {}
            : { data: parseStoredJson(row.data_json) }),
        }))
      }),
    appendAudit: (input) =>
      withRecovery((current) => {
        const at = input.at ?? Date.now()
        const target = input.target === undefined ? undefined : redactSecrets(input.target)
        const detail = input.detail === undefined ? undefined : redactUnknown(input.detail)
        const detailJson = detail === undefined ? null : JSON.stringify(detail)
        const result = current.db
          .prepare(
            "INSERT INTO harness_service_audit (project_directory, at, actor, action, target, result, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            input.projectDirectory ?? null,
            at,
            input.actor,
            input.action,
            target ?? null,
            input.result,
            detailJson,
          )
        return {
          id: Number(result.lastInsertRowid),
          ...(input.projectDirectory === undefined ? {} : { projectDirectory: input.projectDirectory }),
          at,
          actor: input.actor,
          action: input.action,
          ...(target === undefined ? {} : { target }),
          result: input.result,
          ...(detail === undefined ? {} : { detail }),
        }
      }),
    listAudit: (options = {}) =>
      withRecovery((current) => {
        const clauses: string[] = []
        const params: Array<string | number> = []
        if (options.projectDirectory !== undefined) {
          clauses.push("(project_directory = ? OR project_directory IS NULL)")
          params.push(options.projectDirectory)
        }
        if (options.since !== undefined) {
          clauses.push("at >= ?")
          params.push(options.since)
        }
        if (options.action !== undefined) {
          clauses.push("action = ?")
          params.push(options.action)
        }
        const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 200)))
        const sql = `SELECT id, project_directory, at, actor, action, target, result, detail_json FROM harness_service_audit${
          clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""
        } ORDER BY at DESC, id DESC LIMIT ?`
        const rows = current.db.prepare(sql).all(...params, limit) as ReadonlyArray<Record<string, unknown>>
        return rows.map((row) => ({
          id: Number(row.id),
          ...(row.project_directory === null || row.project_directory === undefined
            ? {}
            : { projectDirectory: String(row.project_directory) }),
          at: Number(row.at),
          actor: String(row.actor),
          action: String(row.action),
          ...(row.target === null || row.target === undefined ? {} : { target: String(row.target) }),
          result: String(row.result),
          ...(row.detail_json === null || row.detail_json === undefined
            ? {}
            : { detail: parseStoredJson(row.detail_json) }),
        }))
      }),
    appendMetric: (input) =>
      withRecovery((current) => {
        const at = input.at ?? Date.now()
        const detail = input.detail === undefined ? undefined : redactUnknown(input.detail)
        const detailJson = detail === undefined ? null : JSON.stringify(detail)
        const result = current.db
          .prepare(
            "INSERT INTO harness_service_metric (project_directory, at, name, value, detail_json) VALUES (?, ?, ?, ?, ?)",
          )
          .run(input.projectDirectory, at, input.name, input.value, detailJson)
        return {
          id: Number(result.lastInsertRowid),
          projectDirectory: input.projectDirectory,
          at,
          name: input.name,
          value: input.value,
          ...(detail === undefined ? {} : { detail }),
        }
      }),
    listMetrics: (options) =>
      withRecovery((current) => {
        const clauses = ["project_directory = ?"]
        const params: Array<string | number> = [options.projectDirectory]
        if (options.name !== undefined) {
          clauses.push("name = ?")
          params.push(options.name)
        }
        if (options.since !== undefined) {
          clauses.push("at >= ?")
          params.push(options.since)
        }
        const limit = Math.max(1, Math.min(5_000, Math.floor(options.limit ?? 1_000)))
        const rows = current.db
          .prepare(
            `SELECT id, project_directory, at, name, value, detail_json FROM harness_service_metric WHERE ${clauses.join(
              " AND ",
            )} ORDER BY at DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit) as ReadonlyArray<Record<string, unknown>>
        return rows
          .map((row) => ({
            id: Number(row.id),
            projectDirectory: String(row.project_directory),
            at: Number(row.at),
            name: String(row.name),
            value: Number(row.value),
            ...(row.detail_json === null || row.detail_json === undefined
              ? {}
              : { detail: parseStoredJson(row.detail_json) }),
          }))
          .reverse()
      }),
    pruneServiceData: (options = {}) =>
      withRecovery((current) => {
        const now = options.now ?? Date.now()
        const eventCutoff = now - (options.eventRetentionMs ?? DEFAULT_SERVICE_EVENT_RETENTION_MS)
        const auditCutoff = now - (options.auditRetentionMs ?? DEFAULT_SERVICE_AUDIT_RETENTION_MS)
        const metricCutoff = now - (options.metricRetentionMs ?? DEFAULT_SERVICE_METRIC_RETENTION_MS)
        const eventKeep = Math.max(1, Math.floor(options.eventKeepCount ?? DEFAULT_SERVICE_EVENT_KEEP_COUNT))
        const auditKeep = Math.max(1, Math.floor(options.auditKeepCount ?? DEFAULT_SERVICE_AUDIT_KEEP_COUNT))
        const metricKeep = Math.max(1, Math.floor(options.metricKeepCount ?? DEFAULT_SERVICE_METRIC_KEEP_COUNT))
        const pruneTable = (table: string, cutoff: number, keep: number): number => {
          let removed = changesOf(
            current.db.prepare(`DELETE FROM ${table} WHERE at < ?`).run(cutoff),
          )
          removed += changesOf(
            current.db
              .prepare(
                `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} ORDER BY id DESC LIMIT -1 OFFSET ?)`,
              )
              .run(keep),
          )
          return removed
        }
        const events = pruneTable("harness_service_event", eventCutoff, eventKeep)
        const audits = pruneTable("harness_service_audit", auditCutoff, auditKeep)
        const metrics = pruneTable("harness_service_metric", metricCutoff, metricKeep)
        return { events, audits, metrics, total: events + audits + metrics }
      }),
  }

  const lessonFromRow = (row: Record<string, unknown>): LessonRecord => {
    const parseStringArray = (value: unknown): string[] => {
      if (typeof value !== "string") return []
      try {
        const parsed = JSON.parse(value)
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
      } catch {
        return []
      }
    }
    const parseObject = (value: unknown): Record<string, unknown> => {
      if (typeof value !== "string") return {}
      try {
        const parsed = JSON.parse(value)
        return isRecord(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }
    const parseSummary = (value: unknown): LessonSummary | undefined => {
      if (typeof value !== "string") return undefined
      try {
        const parsed = JSON.parse(value)
        if (!isRecord(parsed)) return undefined
        if (
          typeof parsed.title !== "string" ||
          typeof parsed.summary !== "string" ||
          typeof parsed.guidance !== "string" ||
          !Array.isArray(parsed.tags)
        )
          return undefined
        return {
          title: parsed.title,
          summary: parsed.summary,
          guidance: parsed.guidance,
          tags: parsed.tags.filter((item): item is string => typeof item === "string"),
        }
      } catch {
        return undefined
      }
    }
    return {
      id: Number(row.id),
      projectDirectory: String(row.project_directory),
      source: row.source === "global" ? "global" : "task",
      ...(typeof row.task_code === "string" && row.task_code !== "" ? { taskCode: row.task_code } : {}),
      ...(typeof row.task_id === "string" && row.task_id !== "" ? { taskId: row.task_id } : {}),
      fingerprint: String(row.fingerprint),
      status: String(row.status) as LessonStatus,
      modelStatus: String(row.model_status) as LessonModelStatus,
      signals: parseStringArray(row.signals_json),
      mechanical: parseObject(row.mechanical_json),
      ...(parseSummary(row.summary_json) === undefined ? {} : { structured: parseSummary(row.summary_json)! }),
      title: String(row.title),
      summary: String(row.summary),
      ...(typeof row.guidance === "string" ? { guidance: row.guidance } : {}),
      tags: parseStringArray(row.tags_json),
      evidenceRefs: parseStringArray(row.evidence_refs_json),
      ...(typeof row.projection_hash === "string" ? { projectionHash: row.projection_hash } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(typeof row.promoted_at === "number" ? { promotedAt: row.promoted_at } : {}),
      injectedCount: Number(row.injected_count ?? 0),
      ...(typeof row.last_injected_at === "number" ? { lastInjectedAt: row.last_injected_at } : {}),
    }
  }

  const lessons: HarnessLessonStore = {
    insert: (input) =>
      withRecovery((current) => {
        const at = input.at ?? Date.now()
        const title = redactSecrets(input.title)
        const summaryText = redactSecrets(input.summaryText)
        const guidance = input.guidance === undefined ? null : redactSecrets(input.guidance)
        const signals = input.signals.map((item) => redactSecrets(item))
        const tags = [...new Set(input.tags.map((item) => redactSecrets(item).trim()).filter(Boolean))]
        const evidenceRefs = input.evidenceRefs.map((item) => redactSecrets(item))
        const mechanical = redactUnknown(input.mechanical)
        const summary = input.structured === undefined ? null : redactUnknown(input.structured)
        const result = current.db
          .prepare(
            `INSERT INTO harness_lesson (
              project_directory, source, task_code, task_id, fingerprint, status, model_status,
              signals_json, mechanical_json, summary_json, title, summary, guidance, tags_json,
              evidence_refs_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(project_directory, source, task_code, fingerprint) DO NOTHING`,
          )
          .run(
            input.projectDirectory,
            input.source,
            input.taskCode ?? "",
            input.taskId ?? null,
            input.fingerprint,
            input.status,
            input.modelStatus,
            JSON.stringify(signals),
            JSON.stringify(mechanical),
            summary === null ? null : JSON.stringify(summary),
            title,
            summaryText,
            guidance,
            JSON.stringify(tags),
            JSON.stringify(evidenceRefs),
            at,
            at,
          )
        const existing = current.db
          .prepare(
            `SELECT * FROM harness_lesson
             WHERE project_directory = ? AND source = ? AND task_code = ? AND fingerprint = ?`,
          )
          .get(input.projectDirectory, input.source, input.taskCode ?? "", input.fingerprint) as
          | Record<string, unknown>
          | undefined
        if (existing !== undefined) return lessonFromRow(existing)
        const created = current.db
          .prepare("SELECT * FROM harness_lesson WHERE id = ?")
          .get(Number(result.lastInsertRowid)) as Record<string, unknown>
        return lessonFromRow(created)
      }),
    update: (id, patch) =>
      withRecovery((current) => {
        const existing = current.db.prepare("SELECT * FROM harness_lesson WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined
        if (existing === undefined) return undefined
        const at = patch.at ?? Date.now()
        const existingSummaryJson =
          typeof existing.summary_json === "string" ? existing.summary_json : null
        const existingGuidance = typeof existing.guidance === "string" ? existing.guidance : null
        const existingProjectionHash =
          typeof existing.projection_hash === "string" ? existing.projection_hash : null
        const existingPromotedAt = typeof existing.promoted_at === "number" ? existing.promoted_at : null
        const existingLastInjectedAt =
          typeof existing.last_injected_at === "number" ? existing.last_injected_at : null
        const next = {
          status: String(patch.status ?? existing.status),
          modelStatus: String(patch.modelStatus ?? existing.model_status),
          summaryJson:
            patch.structured === undefined
              ? existingSummaryJson
              : JSON.stringify(redactUnknown(patch.structured)),
          title: patch.title === undefined ? String(existing.title) : redactSecrets(patch.title),
          summary: patch.summaryText === undefined ? String(existing.summary) : redactSecrets(patch.summaryText),
          guidance: patch.guidance === undefined ? existingGuidance : redactSecrets(patch.guidance),
          tagsJson:
            patch.tags === undefined
              ? String(existing.tags_json)
              : JSON.stringify([
                  ...new Set(patch.tags.map((item) => redactSecrets(item).trim()).filter(Boolean)),
                ]),
          projectionHash: patch.projectionHash ?? existingProjectionHash,
          promotedAt: patch.promotedAt ?? existingPromotedAt,
          injectedCount: patch.injectedCount ?? Number(existing.injected_count ?? 0),
          lastInjectedAt: patch.lastInjectedAt ?? existingLastInjectedAt,
          updatedAt: at,
        }
        current.db
          .prepare(
            `UPDATE harness_lesson SET
              status = ?, model_status = ?, summary_json = ?, title = ?, summary = ?, guidance = ?,
              tags_json = ?, projection_hash = ?, promoted_at = ?, injected_count = ?, last_injected_at = ?,
              updated_at = ?
             WHERE id = ?`,
          )
          .run(
            next.status,
            next.modelStatus,
            next.summaryJson,
            next.title,
            next.summary,
            next.guidance,
            next.tagsJson,
            next.projectionHash,
            next.promotedAt,
            next.injectedCount,
            next.lastInjectedAt,
            next.updatedAt,
            id,
          )
        const updated = current.db.prepare("SELECT * FROM harness_lesson WHERE id = ?").get(id) as Record<
          string,
          unknown
        >
        return lessonFromRow(updated)
      }),
    get: (id) =>
      withRecovery((current) => {
        const row = current.db.prepare("SELECT * FROM harness_lesson WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined
        return row === undefined ? undefined : lessonFromRow(row)
      }),
    list: (options = {}) =>
      withRecovery((current) => {
        const clauses: string[] = []
        const params: Array<string | number> = []
        if (options.projectDirectory !== undefined) {
          clauses.push("project_directory = ?")
          params.push(options.projectDirectory)
        }
        if (options.source !== undefined) {
          clauses.push("source = ?")
          params.push(options.source)
        }
        if (options.status !== undefined) {
          clauses.push("status = ?")
          params.push(options.status)
        }
        if (options.fingerprint !== undefined) {
          clauses.push("fingerprint = ?")
          params.push(options.fingerprint)
        }
        if (options.taskCode !== undefined) {
          clauses.push("task_code = ?")
          params.push(options.taskCode)
        }
        const limit = Math.max(1, Math.min(1_000, Math.floor(options.limit ?? 200)))
        const rows = current.db
          .prepare(
            `SELECT * FROM harness_lesson${clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""}
             ORDER BY updated_at DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit) as ReadonlyArray<Record<string, unknown>>
        return rows.map((row) => lessonFromRow(row))
      }),
    sourceFingerprints: (source) =>
      withRecovery((current) => {
        const rows = current.db
          .prepare("SELECT DISTINCT fingerprint FROM harness_lesson WHERE source = ?")
          .all(source) as ReadonlyArray<Record<string, unknown>>
        return new Set(rows.map((row) => String(row.fingerprint)))
      }),
    markInjected: (ids, at = Date.now()) =>
      withRecovery((current) => {
        let changed = 0
        const statement = current.db.prepare(
          "UPDATE harness_lesson SET injected_count = injected_count + 1, last_injected_at = ?, updated_at = ? WHERE id = ?",
        )
        for (const id of ids) changed += Number(statement.run(at, at, id).changes)
        return changed
      }),
    prune: (options = {}) =>
      withRecovery((current) => {
        const now = options.now ?? Date.now()
        const retention = options.terminalRetentionMs ?? 180 * 24 * 60 * 60 * 1000
        const cutoff = now - retention
        const keep = Math.max(0, Math.floor(options.keepCount ?? 5_000))
        const result = current.db
          .prepare("DELETE FROM harness_lesson WHERE status IN ('skipped','rejected') AND updated_at < ?")
          .run(cutoff)
        let removed = Number(result.changes)
        if (keep > 0) {
          const extra = current.db
            .prepare(
              "DELETE FROM harness_lesson WHERE id IN (SELECT id FROM harness_lesson ORDER BY updated_at DESC, id DESC LIMIT -1 OFFSET ?)",
            )
            .run(keep)
          removed += Number(extra.changes)
        }
        return removed
      }),
  }

  const worktreeFromRow = (row: Record<string, unknown>): WorktreeRecord => {
    const parseOwnership = (value: unknown): string[] | undefined => {
      if (typeof value !== "string") return undefined
      try {
        const parsed = JSON.parse(value)
        if (!Array.isArray(parsed) || parsed.length === 0) return undefined
        if (!parsed.every((item) => typeof item === "string" && item.trim() !== "")) return undefined
        return parsed as string[]
      } catch {
        // 损坏记录不 fail-open 到 ["**"]；返回 undefined 让整行降级 failed 且 ownership 为空（拒绝任何写入）。
        return undefined
      }
    }
    const ownership = parseOwnership(row.ownership_json)
    const rawMode = row.mode
    const modeValid = rawMode === "readonly-detached" || rawMode === "branch-write"
    const mode: WorktreeMode = rawMode === "branch-write" ? "branch-write" : "readonly-detached"
    const rawStatus = String(row.status)
    const statusValid =
      rawStatus === "creating" ||
      rawStatus === "active" ||
      rawStatus === "merging" ||
      rawStatus === "merged" ||
      rawStatus === "cleaned" ||
      rawStatus === "failed"
    const pathValid = typeof row.path === "string" && row.path.trim() !== ""
    const baseValid = typeof row.base_commit === "string" && row.base_commit.trim() !== ""
    const invalid = ownership === undefined || !modeValid || !statusValid || !pathValid || !baseValid
    const status: WorktreeStatus = invalid ? "failed" : (rawStatus as WorktreeStatus)
    const storedError = typeof row.error === "string" && row.error !== "" ? row.error : undefined
    return {
      id: String(row.id),
      projectDirectory: String(row.project_directory),
      taskId: String(row.task_id),
      taskCode: String(row.task_code),
      role: String(row.role),
      mode,
      path: typeof row.path === "string" ? row.path : "",
      ...(typeof row.branch === "string" && row.branch !== "" ? { branch: row.branch } : {}),
      baseCommit: typeof row.base_commit === "string" ? row.base_commit : "",
      ownership: ownership ?? [],
      status,
      ...(typeof row.session_id === "string" && row.session_id !== "" ? { sessionId: row.session_id } : {}),
      resourceNamespace: String(row.resource_namespace),
      ...(typeof row.merge_commit === "string" && row.merge_commit !== "" ? { mergeCommit: row.merge_commit } : {}),
      ...(typeof row.preserved_ref === "string" && row.preserved_ref !== "" ? { preservedRef: row.preserved_ref } : {}),
      ...(typeof row.preserved_patch === "string" && row.preserved_patch !== "" ? { preservedPatch: row.preserved_patch } : {}),
      ...(invalid
        ? { error: storedError ?? "corrupt harness_worktree row: invalid ownership/mode/status/path/base" }
        : storedError === undefined
          ? {}
          : { error: storedError }),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      ...(typeof row.cleaned_at === "number" ? { cleanedAt: row.cleaned_at } : {}),
    }
  }

  const worktrees: WorktreeRegistry = {
    claim: (input: WorktreeClaimInput): WorktreeClaimResult =>
      withRecovery((current) =>
        runImmediateTransaction(current.db, (): WorktreeClaimResult => {
          const conflictStatuses = [...ACTIVE_WORKTREE_STATUSES, "merged"]
          const existingRows = current.db
            .prepare(
              `SELECT * FROM harness_worktree WHERE project_directory = ? AND status IN (${conflictStatuses.map(() => "?").join(",")}) ORDER BY updated_at DESC, id DESC`,
            )
            .all(input.projectDirectory, ...conflictStatuses) as ReadonlyArray<Record<string, unknown>>
          const conflict = activeConflictFor({
            active: existingRows.map(worktreeFromRow),
            mode: input.mode,
            path: input.path,
            ...(input.branch === undefined ? {} : { branch: input.branch }),
            ownership: input.ownership,
          })
          if (conflict !== undefined) return { ok: false, conflict }
          current.db
            .prepare(
              `INSERT INTO harness_worktree (
                id, project_directory, task_id, task_code, role, mode, path, branch, base_commit,
                ownership_json, status, session_id, resource_namespace, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.id,
              input.projectDirectory,
              input.taskId,
              input.taskCode,
              input.role,
              input.mode,
              input.path,
              input.branch ?? null,
              input.baseCommit,
              JSON.stringify(input.ownership),
              input.status,
              input.sessionId ?? null,
              input.resourceNamespace,
              input.at,
              input.at,
            )
          const row = current.db.prepare("SELECT * FROM harness_worktree WHERE id = ?").get(input.id) as Record<
            string,
            unknown
          >
          return { ok: true, record: worktreeFromRow(row) }
        }),
      ),
    update: (id: string, patch: WorktreePatch) =>
      withRecovery((current) => {
        if (
          patch.status !== undefined &&
          !["creating", "active", "merging", "merged", "cleaned", "failed"].includes(patch.status)
        ) {
          throw new Error(`invalid harness_worktree status: ${String(patch.status)}`)
        }
        const row = current.db.prepare("SELECT * FROM harness_worktree WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined
        if (row === undefined) return undefined
        const existing = worktreeFromRow(row)
        const at = patch.at ?? Date.now()
        const next = {
          status: patch.status ?? existing.status,
          sessionId: patch.sessionId ?? existing.sessionId ?? null,
          path: patch.path ?? existing.path,
          branch: patch.branch ?? existing.branch ?? null,
          baseCommit: patch.baseCommit ?? existing.baseCommit,
          ownership: patch.ownership === undefined ? existing.ownership : patch.ownership,
          mergeCommit: patch.mergeCommit ?? existing.mergeCommit ?? null,
          preservedRef: patch.preservedRef ?? existing.preservedRef ?? null,
          preservedPatch: patch.preservedPatch ?? existing.preservedPatch ?? null,
          error: patch.error ?? existing.error ?? null,
          cleanedAt: patch.cleanedAt ?? existing.cleanedAt ?? null,
        }
        current.db
          .prepare(
            `UPDATE harness_worktree SET
              status = ?, session_id = ?, path = ?, branch = ?, base_commit = ?, ownership_json = ?,
              merge_commit = ?, preserved_ref = ?, preserved_patch = ?, error = ?, updated_at = ?, cleaned_at = ?
             WHERE id = ?`,
          )
          .run(
            next.status,
            next.sessionId,
            next.path,
            next.branch,
            next.baseCommit,
            JSON.stringify(next.ownership),
            next.mergeCommit,
            next.preservedRef,
            next.preservedPatch,
            next.error,
            at,
            next.cleanedAt,
            id,
          )
        const updated = current.db.prepare("SELECT * FROM harness_worktree WHERE id = ?").get(id) as Record<
          string,
          unknown
        >
        return worktreeFromRow(updated)
      }),
    get: (id: string) =>
      withRecovery((current) => {
        const row = current.db.prepare("SELECT * FROM harness_worktree WHERE id = ?").get(id) as
          | Record<string, unknown>
          | undefined
        return row === undefined ? undefined : worktreeFromRow(row)
      }),
    getByPath: (path: string) =>
      withRecovery((current) => {
        const row = current.db
          .prepare("SELECT * FROM harness_worktree WHERE path = ? ORDER BY updated_at DESC, id DESC LIMIT 1")
          .get(path) as Record<string, unknown> | undefined
        return row === undefined ? undefined : worktreeFromRow(row)
      }),
    list: (options: WorktreeListOptions = {}) =>
      withRecovery((current) => {
        const clauses: string[] = []
        const params: Array<string | number> = []
        if (options.projectDirectory !== undefined) {
          clauses.push("project_directory = ?")
          params.push(options.projectDirectory)
        }
        if (options.taskId !== undefined) {
          clauses.push("task_id = ?")
          params.push(options.taskId)
        }
        if (options.status !== undefined) {
          clauses.push("status = ?")
          params.push(options.status)
        }
        if (options.activeOnly === true) {
          const activeStatuses = [...ACTIVE_WORKTREE_STATUSES]
          clauses.push(`status IN (${activeStatuses.map(() => "?").join(",")})`)
          params.push(...activeStatuses)
        }
        const limit = Math.max(1, Math.min(2_000, Math.floor(options.limit ?? 500)))
        const rows = current.db
          .prepare(
            `SELECT * FROM harness_worktree${clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : ""}
             ORDER BY updated_at DESC, id DESC LIMIT ?`,
          )
          .all(...params, limit) as ReadonlyArray<Record<string, unknown>>
        const records = rows.map(worktreeFromRow)
        // 损坏行解码后降级为 failed；activeOnly 必须按解码后的状态过滤，不能把 fail-closed 记录当活动 worktree 返回。
        return options.activeOnly === true
          ? records.filter((record) => ACTIVE_WORKTREE_STATUSES.includes(record.status))
          : records
      }),
  }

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
    leases,
    service,
    lessons,
    worktrees,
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
 * 控制 harness.db 增长：只删除过期终态元数据，绝不误删活动状态。
 * - done/cancelled/skipped 任务超过 completedTaskRetentionMs 才裁剪；
 *   且若仍有存活任务 dependsOn 该 done 任务，必须保留，否则 DAG 就绪判断会永远缺依赖；
 * - 已读通知超过 readNotificationRetentionMs，或任意通知超过 notificationRetentionMs；
 * - 已决/过期审批超过 approvalRetentionMs；pending 审批永不裁剪；
 * - pending/running/blocked 任务、未读新通知、autonomy 状态/心跳/租约都不裁剪（租约由 acquire 接管覆盖）。
 * 坑点：裁剪是逐 key 写入，非单事务；中断后重跑幂等。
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
      if (task.status !== "done" && task.status !== "cancelled" && task.status !== "skipped") return false
      const finishedAt = typeof task.finishedAt === "number" ? task.finishedAt : undefined
      const updatedAt = typeof task.updatedAt === "number" ? task.updatedAt : undefined
      const when = finishedAt ?? updatedAt
      return when === undefined || when < completedTaskCutoff
    }
    // 保护仍被存活任务依赖的已完成任务：否则裁剪后 DAG 就绪判断会把缺依赖当永远未满足。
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

/**
 * 周期性维护编排：cleanup / backup / prune / integrity / compact 五段互相独立，
 * 任一段异常只记入 errors 并继续执行其他段（防止“备份一直失败导致裁剪永不运行”）。
 * 调用方 plugin 根据 report.errors 写 warning 通知；只有 integrity 成功才执行 compact/VACUUM。
 * 待完善：维护本身没有持久化 lastRun 状态，依赖 plugin 进程内存 interval；重启后会立即再跑一轮。
 */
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

    // 每个阶段互相独立：备份失败不能跳过清理/裁剪，裁剪失败也不能阻止下一次备份尝试。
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
