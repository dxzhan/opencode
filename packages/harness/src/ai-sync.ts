import { createHash, randomUUID } from "node:crypto"
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  AI_LEGACY_DEFAULT_PREFIXES,
  isLegacyDefaultPath,
  materializedDefaultFiles as materializedDefaultFilesFromBundle,
} from "./bootstrap.js"
import { CodedError } from "./workloop/errors.js"

/**
 * ~/.ai 同步/初始化/健康检查（原生 TypeScript，不依赖旧 shell/python 脚本）。
 *
 * 审计导览（给读代码的大模型/人类审计者）：
 * - 职责：在部署无 ~/.ai 时初始化“仍需要文件承载的覆盖层”，已有 ~/.ai 时按 manifest 基线做三向合并
 *   （缺失自动补、本地未改过的默认自动升级、用户改过且默认变化→保留用户并生成 pending_conflict），
 *   以及 doctor 只读检查、resolve 冲突、restore tombstone；不做模型/调度决策。
 * - 最高纪律三（自动处理优先/最小打扰）：安全动作（补缺失/升级未改默认/清备份）自动执行不询问；
 *   只有用户改动文件与新默认冲突才进入 pending，由 notify/approval/harness 工具询问；启动不 prompt。
 * - 最高纪律二（平滑演进）：写入前备份、manifest 原子 rename、文件锁防多 Location 并发、失败回滚、
 *   旧部署无 manifest 安全接管不覆盖已有内容、删除记 tombstone 不复活、只读失败显式报错由调用方回退内嵌默认。
 * - 边界/坑点：
 *   * 默认资产过滤：工作循环已原生化、不再需要默认物化的目录（旧 scripts/engine/adapters/gates/tools）
 *     不进入新部署覆盖层；旧部署已有同类文件保持只读 legacy，不删除、不改写；后续 AI-INTERNALIZE
 *     切片若继续原生化，只扩展此排除集合并写回归测试。
 *   * 文件 hash 基于 UTF-8 文本内容；manifest 基线安装在 state 中；`installedHash` 表示“上次内置安装版本”，
 *     `defaultHash` 表示“当前内置默认版本”，`baseHash`/userHash 用于三向 diff/冲突判断。
 *   * 不提供自动 apply-diff/语义合并：冲突保留用户文件+生成 diff 待确认（避免覆盖用户内容）；
 *     后续若实现三向行合并需单独切片与反向测试。
 *   * 备份保留默认 10 份/30 天；过期备份/temp/锁按同步时清理；doctor 不写盘。
 *   * 文件锁是本地文件系统锁，适配单机多 Location/多进程；不用于跨主机共享目录（与 harness.db 定位一致）。
 */
export const AI_SYNC_SCHEMA_VERSION = 1
export const AI_SYNC_LOCK_TTL_MS = 30_000
export const AI_SYNC_LOCK_WAIT_MS = 5_000
export const AI_SYNC_BACKUP_KEEP_COUNT = 10
export const AI_SYNC_BACKUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const AI_SYNC_STALE_TEMP_MS = 10 * 60 * 1000

export { AI_LEGACY_DEFAULT_PREFIXES, isLegacyDefaultPath } from "./bootstrap.js"

export type AiSyncEntryState = "synced" | "user_modified" | "tombstone" | "pending_conflict"

export interface AiSyncManifestEntry {
  /** 当前内置默认 hash（无默认时为 undefined；用于判断新版本默认是否变化）。 */
  defaultHash?: string
  /** 上次安装的内置默认 hash（用于判断用户是否改过本地文件）。 */
  installedHash?: string
  /** 上次用户确认保留的本地 hash（可选，用于 pending 对账）。 */
  userHash?: string
  state: AiSyncEntryState
  mode: number
  updatedAt: number
}

export interface AiSyncManifest {
  schemaVersion: typeof AI_SYNC_SCHEMA_VERSION
  bundleVersion: string
  updatedAt: number
  entries: Record<string, AiSyncManifestEntry>
}

export interface AiSyncPendingConflict {
  schemaVersion: 1
  path: string
  previousDefaultHash: string
  newDefaultHash: string
  userHash: string
  baseDefaultContent: string
  newDefaultContent: string
  userContent: string
  diff: string
  createdAt: number
}

export interface AiSyncIssue {
  code: string
  severity: "info" | "warning" | "error"
  path?: string
  message: string
  fixable: boolean
}

export interface AiSyncDoctorReport {
  root: string
  ok: boolean
  readonly: boolean
  manifestState: "missing" | "ok" | "corrupt"
  bundleVersion?: string
  pendingConflicts: string[]
  tombstones: string[]
  legacyFiles: string[]
  issues: AiSyncIssue[]
}

export interface AiSyncResult {
  root: string
  dryRun: boolean
  createdRoot: boolean
  bundleVersion: string
  added: string[]
  updated: string[]
  unchanged: number
  conflicts: string[]
  tombstones: string[]
  legacyFiles: string[]
  backups: string[]
  warnings: AiSyncIssue[]
  manifest: AiSyncManifest
}

export interface AiSyncOptions {
  readonly root: string
  readonly defaults?: Readonly<Record<string, string>>
  readonly bundleVersion?: string
  readonly now?: number
  readonly dryRun?: boolean
  readonly lockTtlMs?: number
  readonly lockWaitMs?: number
  readonly backupKeepCount?: number
  readonly backupMaxAgeMs?: number
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function stateDir(root: string): string {
  return join(resolve(root), ".harness")
}

export function aiSyncManifestPath(root: string): string {
  return join(stateDir(root), "manifest.json")
}

export function aiSyncPendingDir(root: string): string {
  return join(stateDir(root), "pending")
}

export function aiSyncBackupDir(root: string): string {
  return join(stateDir(root), "backups")
}

export function aiSyncLockPath(root: string): string {
  return join(stateDir(root), "lock")
}

/** 新部署初始化/升级只物化仍需要的覆盖层默认文件（排除已原生化旧脚本/门禁等目录）。 */
export async function materializedDefaultFiles(
  defaults?: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>>> {
  return materializedDefaultFilesFromBundle(defaults)
}

function isEmptyManifestFile(rel: string): boolean {
  return rel.endsWith("/") || rel.includes("\0")
}

function safePath(root: string, relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "")
  if (isEmptyManifestFile(normalized) || normalized.startsWith("/") || normalized.split("/").some((part) => part === ".." || part === "")) {
    throw new CodedError("E_AI_PATH", `非法相对路径：${relativePath}`, 2)
  }
  const base = resolve(root)
  const target = resolve(base, normalized)
  if (target !== base && !target.startsWith(`${base}/`)) {
    throw new CodedError("E_AI_PATH", `路径逃逸：${relativePath}`, 2)
  }
  return target
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function parseManifest(text: string): AiSyncManifest | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return undefined
    if (parsed.schemaVersion !== AI_SYNC_SCHEMA_VERSION) return undefined
    if (typeof parsed.bundleVersion !== "string" || typeof parsed.updatedAt !== "number") return undefined
    if (!isRecord(parsed.entries)) return undefined
    const entries: Record<string, AiSyncManifestEntry> = {}
    for (const [path, raw] of Object.entries(parsed.entries)) {
      if (!isRecord(raw)) return undefined
      const state = raw.state
      if (state !== "synced" && state !== "user_modified" && state !== "tombstone" && state !== "pending_conflict") {
        return undefined
      }
      entries[path] = {
        ...(typeof raw.defaultHash === "string" ? { defaultHash: raw.defaultHash } : {}),
        ...(typeof raw.installedHash === "string" ? { installedHash: raw.installedHash } : {}),
        ...(typeof raw.userHash === "string" ? { userHash: raw.userHash } : {}),
        state,
        mode: typeof raw.mode === "number" ? raw.mode : 0o644,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
      }
    }
    return {
      schemaVersion: AI_SYNC_SCHEMA_VERSION,
      bundleVersion: parsed.bundleVersion,
      updatedAt: parsed.updatedAt,
      entries,
    }
  } catch {
    return undefined
  }
}

function readManifestSync(root: string): { manifest?: AiSyncManifest; state: "missing" | "ok" | "corrupt" } {
  const path = aiSyncManifestPath(root)
  if (!existsSync(path)) return { state: "missing" }
  const text = readFileSyncSafe(path)
  if (text === undefined) return { state: "corrupt" }
  const manifest = parseManifest(text)
  return manifest === undefined ? { state: "corrupt" } : { manifest, state: "ok" }
}

function readFileSyncSafe(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

function readFileText(root: string, relativePath: string): string | undefined {
  const target = safePath(root, relativePath)
  if (!existsSync(target)) return undefined
  try {
    if (!statSync(target).isFile()) return undefined
    return readFileSync(target, "utf8")
  } catch {
    return undefined
  }
}

function hashFile(root: string, relativePath: string): string | undefined {
  const text = readFileText(root, relativePath)
  return text === undefined ? undefined : sha256(text)
}

function atomicWriteSync(target: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.tmp-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(temp, content, { encoding: "utf8", mode })
    renameSync(temp, target)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

function writeManifest(root: string, manifest: AiSyncManifest): void {
  atomicWriteSync(aiSyncManifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`, 0o644)
}

function pendingFilePath(root: string, relativePath: string): string {
  return join(aiSyncPendingDir(root), `${encodeURIComponent(relativePath)}.json`)
}

function readPending(root: string, relativePath: string): AiSyncPendingConflict | undefined {
  const path = pendingFilePath(root, relativePath)
  if (!existsSync(path)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(parsed)) return undefined
    if (parsed.schemaVersion !== 1 || parsed.path !== relativePath) return undefined
    if (typeof parsed.newDefaultHash !== "string" || typeof parsed.userHash !== "string") return undefined
    return parsed as unknown as AiSyncPendingConflict
  } catch {
    return undefined
  }
}

function writePending(root: string, pending: AiSyncPendingConflict): void {
  atomicWriteSync(pendingFilePath(root, pending.path), `${JSON.stringify(pending, null, 2)}\n`, 0o644)
}

function removePending(root: string, relativePath: string): void {
  rmSync(pendingFilePath(root, relativePath), { force: true })
}

function listPendingPaths(root: string): string[] {
  const dir = aiSyncPendingDir(root)
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"))
      if (isRecord(parsed) && typeof parsed.path === "string") out.push(parsed.path)
    } catch {
      // 损坏 pending 文件在 doctor 中报告；这里只收集可解析路径。
    }
  }
  return out
}

function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\.\d+Z$/, "")
}

function backupExisting(root: string, relativePath: string, now: number): string | undefined {
  const target = safePath(root, relativePath)
  if (!existsSync(target)) return undefined
  const dest = join(aiSyncBackupDir(root), backupStamp(now), relativePath)
  try {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, readFileSync(target), { mode: statSync(target).mode & 0o777 })
    return dest
  } catch {
    return undefined
  }
}

function pruneBackups(root: string, now: number, keepCount: number, maxAgeMs: number): void {
  const dir = aiSyncBackupDir(root)
  if (!existsSync(dir)) return
  let names: string[] = []
  try {
    names = readdirSync(dir).sort().reverse()
  } catch {
    return
  }
  names.forEach((name, index) => {
    if (index < keepCount) return
    const path = join(dir, name)
    try {
      if (now - statSync(path).mtimeMs > maxAgeMs || index >= keepCount) rmSync(path, { recursive: true, force: true })
    } catch {
      // 清理失败留待下次同步；不阻断主流程。
    }
  })
}

function cleanupStaleTemp(root: string, now: number): void {
  const base = stateDir(root)
  if (!existsSync(base)) return
  const walk = (dir: string): void => {
    let entries: Array<{ name: string; isDirectory: () => boolean }> = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.tmp-[A-Za-z0-9-]+$/.test(entry.name) && entry.name !== "lock") continue
      try {
        if (entry.name === "lock") continue
        if (now - statSync(full).mtimeMs > AI_SYNC_STALE_TEMP_MS) rmSync(full, { force: true })
      } catch {
        // 临时文件清理尽力而为，不阻断同步。
      }
    }
  }
  walk(base)
}

interface LockRecord {
  owner: string
  pid: number
  createdAt: number
  expiresAt: number
}

function readLock(path: string): LockRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(parsed)) return undefined
    if (typeof parsed.owner !== "string" || typeof parsed.createdAt !== "number" || typeof parsed.expiresAt !== "number") {
      return undefined
    }
    return {
      owner: parsed.owner,
      pid: typeof parsed.pid === "number" ? parsed.pid : -1,
      createdAt: parsed.createdAt,
      expiresAt: parsed.expiresAt,
    }
  } catch {
    return undefined
  }
}

async function acquireLock(root: string, now: number, ttlMs: number, waitMs = AI_SYNC_LOCK_WAIT_MS): Promise<{ owner: string; release: () => void }> {
  try {
    mkdirSync(stateDir(root), { recursive: true })
  } catch (error) {
    throw new CodedError("E_AI_INIT_FAILED", `无法创建 ~/.ai 状态目录（只读？）：${errorMessage(error)}`, 1)
  }
  const path = aiSyncLockPath(root)
  const owner = randomUUID()
  const deadline = now + waitMs
  const attempt = async (): Promise<boolean> => {
    try {
      const record: LockRecord = { owner, pid: typeof process !== "undefined" ? process.pid : -1, createdAt: now, expiresAt: now + ttlMs }
      await writeFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 })
      return true
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST") {
        // 目录不可写/只读时显式抛出，由调用方决定是否降级回退内嵌默认。
        throw new CodedError("E_AI_INIT_FAILED", `无法创建 ~/.ai 锁：${errorMessage(error)}`, 1)
      }
      const existing = readLock(path)
      if (existing === undefined || existing.expiresAt <= now) {
        rmSync(path, { force: true })
        return false
      }
      return false
    }
  }
  while (true) {
    if (await attempt()) {
      return {
        owner,
        release: () => {
          const currentLock = readLock(path)
          if (currentLock?.owner === owner) rmSync(path, { force: true })
        },
      }
    }
    if (Date.now() >= deadline) throw new CodedError("E_AI_LOCK_TIMEOUT", `等待 ~/.ai 同步锁超时（${path}）`, 1)
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
  }
}

/** 生成简易 unified diff（用于 pending 冲突展示；不追求 git 级算法，只保证上下文与增删可读）。 */
function lineDiff(oldText: string, newText: string): string {
  const oldLines = oldText.split("\n")
  const newLines = newText.split("\n")
  const maxLines = 400
  if (oldLines.length > maxLines || newLines.length > maxLines) {
    return `--- default (${oldLines.length} lines)\n+++ user (${newLines.length} lines)\n# 文件较大，省略逐行 diff；请查看完整内容文件`
  }
  const n = oldLines.length
  const m = newLines.length
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i]![j] = oldLines[i] === newLines[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const lines: string[] = ["--- default", "+++ user"]
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      if (i === 0 || j === 0 || oldLines[i - 1] !== newLines[j - 1]) lines.push(` ${oldLines[i]}`)
      i += 1
      j += 1
      continue
    }
    if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push(`-${oldLines[i]}`)
      i += 1
    } else {
      lines.push(`+${newLines[j]}`)
      j += 1
    }
  }
  while (i < n) lines.push(`-${oldLines[i++]}`)
  while (j < m) lines.push(`+${newLines[j++]}`)
  return lines.join("\n")
}

function warn(code: string, message: string, path?: string): AiSyncIssue {
  return { code, severity: "warning", message, fixable: false, ...(path === undefined ? {} : { path }) }
}

/**
 * 执行一次同步（启动自动调用或 harness sync 工具调用）。
 * 流程：加锁 → 读取 manifest（损坏则备份重建）→ 按三向规则生成计划 → 写备份/文件/pending/manifest → 清理 → 释放锁。
 * 只读失败抛 CodedError(E_AI_INIT_FAILED/E_AI_LOCK_TIMEOUT)，调用方应捕获并继续使用内嵌默认。
 */
export async function syncHarnessHome(options: AiSyncOptions): Promise<AiSyncResult> {
  const root = resolve(options.root)
  const now = options.now ?? Date.now()
  const bundleVersion = options.bundleVersion ?? "local"
  const defaults = await materializedDefaultFiles(options.defaults)
  const dryRun = options.dryRun === true
  const warnings: AiSyncIssue[] = []
  const createdRoot = !existsSync(root)
  if (!dryRun) {
    try {
      mkdirSync(root, { recursive: true })
    } catch (error) {
      throw new CodedError("E_AI_INIT_FAILED", `无法创建 ~/.ai 目录：${errorMessage(error)}`, 1)
    }
  }
  const lock = dryRun
    ? undefined
    : await acquireLock(root, now, options.lockTtlMs ?? AI_SYNC_LOCK_TTL_MS, options.lockWaitMs)
  try {
    const loaded = readManifestSync(root)
    let manifest: AiSyncManifest
    if (loaded.state === "ok" && loaded.manifest !== undefined) {
      manifest = loaded.manifest
    } else {
      if (loaded.state === "corrupt" && !dryRun) {
        const corrupt = join(aiSyncBackupDir(root), `corrupt-manifest-${backupStamp(now)}-${randomUUID().slice(0, 6)}.json`)
        mkdirSync(dirname(corrupt), { recursive: true })
        try {
          renameSync(aiSyncManifestPath(root), corrupt)
          warnings.push(warn("E_AI_MANIFEST_CORRUPT", `manifest 损坏，已备份到 ${corrupt} 并重建`, "manifest.json"))
        } catch {
          warnings.push(warn("E_AI_MANIFEST_CORRUPT", "manifest 损坏且无法备份，将在同步中重建", "manifest.json"))
        }
      } else if (loaded.state === "corrupt") {
        warnings.push(warn("E_AI_MANIFEST_CORRUPT", "manifest 损坏（dry-run 不修复）", "manifest.json"))
      }
      manifest = { schemaVersion: AI_SYNC_SCHEMA_VERSION, bundleVersion, updatedAt: now, entries: {} }
    }

    const added: string[] = []
    const updated: string[] = []
    const conflicts: string[] = []
    const tombstones: string[] = []
    const backups: string[] = []
    const legacyFiles: string[] = []
    let unchanged = 0
    const nextEntries: Record<string, AiSyncManifestEntry> = { ...manifest.entries }
    const writes: Array<{ path: string; content: string; mode: number }> = []
    const pendingWrites: AiSyncPendingConflict[] = []
    const pendingRemovals: string[] = []

    // 扫描旧部署中存在的 legacy 可执行文件，只记录/只读兼容，不纳入默认集合也不删除。
    if (existsSync(root)) {
      const scanLegacy = (dir: string, prefix: string): void => {
        let entries: Array<{ name: string; isDirectory: () => boolean }> = []
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name
          if (rel === ".harness") continue
          if (entry.isDirectory()) {
            if (AI_LEGACY_DEFAULT_PREFIXES.some((p) => rel.startsWith(p.replace(/\/$/, "")))) {
              const walk = (sub: string): void => {
                let items: Array<{ name: string; isDirectory: () => boolean }> = []
                try { items = readdirSync(sub, { withFileTypes: true }) } catch { return }
                for (const item of items) {
                  const p = join(sub, item.name)
                  const relative = p.slice(root.length + 1).replace(/\\/g, "/")
                  if (item.isDirectory()) walk(p)
                  else legacyFiles.push(relative)
                }
              }
              walk(join(dir, entry.name))
            } else {
              scanLegacy(join(dir, entry.name), rel)
            }
          }
        }
      }
      scanLegacy(root, "")
      legacyFiles.sort()
    }

    for (const [relativePath, defaultContent] of Object.entries(defaults).sort(([a], [b]) => a.localeCompare(b))) {
      if (isLegacyDefaultPath(relativePath)) continue
      const defaultHash = sha256(defaultContent)
      const localContent = readFileText(root, relativePath)
      const localHash = localContent === undefined ? undefined : sha256(localContent)
      const entry = manifest.entries[relativePath]

      if (entry === undefined) {
        // 无 manifest / 新路径：缺失直接新增（默认增强）；已有文件安全接管，不覆盖。
        if (localHash === undefined) {
          added.push(relativePath)
          if (!dryRun) writes.push({ path: relativePath, content: defaultContent, mode: 0o644 })
          nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: 0o644, updatedAt: now }
        } else if (localHash === defaultHash) {
          unchanged += 1
          nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
        } else {
          unchanged += 1
          nextEntries[relativePath] = {
            defaultHash,
            installedHash: defaultHash,
            userHash: localHash,
            state: "user_modified",
            mode: currentMode(root, relativePath),
            updatedAt: now,
          }
        }
        continue
      }

      if (entry.state === "tombstone") {
        if (localHash === undefined) {
          tombstones.push(relativePath)
          nextEntries[relativePath] = { ...entry, defaultHash, updatedAt: now }
        } else if (localHash === defaultHash) {
          unchanged += 1
          nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
        } else {
          unchanged += 1
          nextEntries[relativePath] = {
            defaultHash,
            installedHash: defaultHash,
            userHash: localHash,
            state: "user_modified",
            mode: currentMode(root, relativePath),
            updatedAt: now,
          }
        }
        continue
      }

      if (localHash === undefined) {
        // 已安装过的内置默认被用户删除：记 tombstone，默认不复活；doctor/restore 可见可恢复。
        tombstones.push(relativePath)
        nextEntries[relativePath] = { ...entry, defaultHash, state: "tombstone", updatedAt: now }
        continue
      }

      const previousDefaultHash = entry.defaultHash
      const previousInstalledHash = entry.installedHash
      if (entry.state === "pending_conflict") {
        if (localHash === defaultHash) {
          pendingRemovals.push(relativePath)
          unchanged += 1
          nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
        } else if (previousDefaultHash !== defaultHash) {
          conflicts.push(relativePath)
          nextEntries[relativePath] = { ...entry, defaultHash, state: "pending_conflict", updatedAt: now }
          if (!dryRun && localContent !== undefined) {
            const base = options.defaults?.[relativePath] ?? defaultContent
            pendingWrites.push({
              schemaVersion: 1,
              path: relativePath,
              previousDefaultHash: previousDefaultHash ?? sha256(base),
              newDefaultHash: defaultHash,
              userHash: localHash,
              baseDefaultContent: base,
              newDefaultContent: defaultContent,
              userContent: localContent,
              diff: lineDiff(defaultContent, localContent),
              createdAt: now,
            })
          }
        } else {
          conflicts.push(relativePath)
          nextEntries[relativePath] = { ...entry, updatedAt: now }
        }
        continue
      }

      if (entry.state === "user_modified") {
        if (localHash === defaultHash) {
          if (previousDefaultHash !== defaultHash) {
            pendingRemovals.push(relativePath)
            updated.push(relativePath)
            nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
          } else {
            unchanged += 1
            nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
          }
        } else if (previousDefaultHash !== defaultHash) {
          // 用户改过且默认更新：保留用户版，生成 pending diff 等用户确认（不覆盖、不阻塞）。
          conflicts.push(relativePath)
          nextEntries[relativePath] = { ...entry, defaultHash, userHash: localHash, state: "pending_conflict", updatedAt: now }
          if (!dryRun && localContent !== undefined) {
            pendingWrites.push({
              schemaVersion: 1,
              path: relativePath,
              previousDefaultHash: previousDefaultHash ?? defaultHash,
              newDefaultHash: defaultHash,
              userHash: localHash,
              baseDefaultContent: localContent,
              newDefaultContent: defaultContent,
              userContent: localContent,
              diff: lineDiff(defaultContent, localContent),
              createdAt: now,
            })
          }
        } else {
          unchanged += 1
          nextEntries[relativePath] = { ...entry, defaultHash, updatedAt: now }
        }
        continue
      }

      // entry.state === "synced"
      const localWasModified = previousInstalledHash !== undefined && localHash !== previousInstalledHash
      if (localWasModified) {
        if (localHash === defaultHash) {
          unchanged += 1
          nextEntries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: currentMode(root, relativePath), updatedAt: now }
        } else if (previousDefaultHash !== defaultHash) {
          conflicts.push(relativePath)
          nextEntries[relativePath] = { ...entry, defaultHash, userHash: localHash, state: "pending_conflict", updatedAt: now }
          if (!dryRun && localContent !== undefined) {
            pendingWrites.push({
              schemaVersion: 1,
              path: relativePath,
              previousDefaultHash: previousDefaultHash ?? defaultHash,
              newDefaultHash: defaultHash,
              userHash: localHash,
              baseDefaultContent: localContent,
              newDefaultContent: defaultContent,
              userContent: localContent,
              diff: lineDiff(defaultContent, localContent),
              createdAt: now,
            })
          }
        } else {
          unchanged += 1
          nextEntries[relativePath] = { ...entry, userHash: localHash, state: "user_modified", updatedAt: now }
        }
        continue
      }

      if (previousDefaultHash === defaultHash && localHash === defaultHash) {
        unchanged += 1
        nextEntries[relativePath] = { ...entry, updatedAt: now }
        continue
      }

      // 用户未改过且默认更新（或首次建立基线）：安全自动升级，先备份再原子写。
      updated.push(relativePath)
      if (!dryRun) {
        const backup = backupExisting(root, relativePath, now)
        if (backup !== undefined) backups.push(backup)
        writes.push({ path: relativePath, content: defaultContent, mode: currentMode(root, relativePath) })
      }
      nextEntries[relativePath] = {
        defaultHash,
        installedHash: defaultHash,
        state: "synced",
        mode: currentMode(root, relativePath),
        updatedAt: now,
      }
    }

    const finalManifest: AiSyncManifest = { schemaVersion: AI_SYNC_SCHEMA_VERSION, bundleVersion, updatedAt: now, entries: nextEntries }
    if (!dryRun) {
      // 事务性近似回滚：写前快照每个将被修改/新增/删除的文件与 manifest；任一步失败恢复原状并抛封闭错误码。
      const touched = new Set<string>()
      for (const item of writes) touched.add(safePath(root, item.path))
      for (const pending of pendingWrites) touched.add(pendingFilePath(root, pending.path))
      for (const path of pendingRemovals) touched.add(pendingFilePath(root, path))
      touched.add(aiSyncManifestPath(root))
      const snapshots = new Map<string, { content: string; mode: number } | undefined>()
      for (const target of touched) {
        if (!existsSync(target)) {
          snapshots.set(target, undefined)
          continue
        }
        try {
          snapshots.set(target, { content: readFileSync(target, "utf8"), mode: statSync(target).mode & 0o777 })
        } catch {
          snapshots.set(target, undefined)
        }
      }
      const rollback = (): void => {
        for (const [target, snapshot] of snapshots) {
          try {
            if (snapshot === undefined) rmSync(target, { force: true })
            else atomicWriteSync(target, snapshot.content, snapshot.mode)
          } catch {
            // 回滚二次失败无法在这里恢复，保留原始错误并交给 doctor/人工处理。
          }
        }
      }
      try {
        for (const item of writes) atomicWriteSync(safePath(root, item.path), item.content, item.mode)
        for (const pending of pendingWrites) writePending(root, pending)
        for (const path of pendingRemovals) removePending(root, path)
        writeManifest(root, finalManifest)
        cleanupStaleTemp(root, now)
        pruneBackups(root, now, options.backupKeepCount ?? AI_SYNC_BACKUP_KEEP_COUNT, options.backupMaxAgeMs ?? AI_SYNC_BACKUP_MAX_AGE_MS)
      } catch (error) {
        rollback()
        throw new CodedError("E_AI_INIT_FAILED", `同步写入失败，已回滚：${errorMessage(error)}`, 1)
      }
    }
    return {
      root,
      dryRun,
      createdRoot,
      bundleVersion,
      added,
      updated,
      unchanged,
      conflicts,
      tombstones,
      legacyFiles,
      backups,
      warnings,
      manifest: finalManifest,
    }
  } finally {
    lock?.release()
  }
}

function currentMode(root: string, relativePath: string): number {
  try {
    return statSync(safePath(root, relativePath)).mode & 0o777
  } catch {
    return 0o644
  }
}

function isWritableDirectory(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** 只读 doctor：不写任何文件（manifest 损坏也不修复），返回问题列表/计划/legacy/pending 状态。 */
export async function doctorHarnessHome(options: {
  readonly root: string
  readonly defaults?: Readonly<Record<string, string>>
  readonly now?: number
}): Promise<AiSyncDoctorReport> {
  const root = resolve(options.root)
  const defaults = await materializedDefaultFiles(options.defaults)
  const issues: AiSyncIssue[] = []
  const loaded = readManifestSync(root)
  const writable = existsSync(root) ? isWritableDirectory(root) : isWritableDirectory(dirname(root))
  if (!existsSync(root)) {
    issues.push({ code: "E_AI_ROOT_MISSING", severity: "warning", message: "~/.ai 目录不存在，可由 harness sync 初始化", fixable: true, path: root })
  } else if (!writable) {
    issues.push({ code: "E_AI_INIT_READONLY", severity: "warning", message: "~/.ai 目录只读，使用内嵌默认只读回退", fixable: false, path: root })
  }
  if (loaded.state === "corrupt") {
    issues.push({ code: "E_AI_MANIFEST_CORRUPT", severity: "error", message: "manifest 损坏，sync 会备份并重建", fixable: true, path: aiSyncManifestPath(root) })
  }
  const pendingConflicts = listPendingPaths(root)
  for (const path of pendingConflicts) {
    issues.push({ code: "E_AI_CONFLICT", severity: "info", message: `待确认升级冲突：${path}（保留用户版）`, path, fixable: false })
  }
  const tombstones: string[] = []
  const manifest = loaded.state === "ok" ? loaded.manifest : undefined
  if (manifest !== undefined) {
    for (const [path, entry] of Object.entries(manifest.entries)) {
      if (entry.state === "tombstone") {
        tombstones.push(path)
        issues.push({ code: "E_AI_TOMBSTONE", severity: "info", message: `用户已删除默认文件，可 restore 恢复：${path}`, path, fixable: false })
      }
      if (entry.state !== "tombstone" && hashFile(root, path) === undefined) {
        issues.push({ code: "E_AI_MISSING_FILE", severity: "warning", message: `manifest 记录存在但文件缺失：${path}`, path, fixable: true })
      }
    }
  } else if (existsSync(root)) {
    for (const path of Object.keys(defaults)) {
      if (hashFile(root, path) === undefined) {
        issues.push({ code: "E_AI_MISSING_DEFAULT", severity: "warning", message: `默认文件缺失，可由 sync 补齐：${path}`, path, fixable: true })
      }
    }
  }
  const legacyFiles: string[] = []
  if (existsSync(root)) {
    const visit = (dir: string, prefix: string): void => {
      let entries: Array<{ name: string; isDirectory: () => boolean }> = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (rel === ".harness") continue
        if (entry.isDirectory()) visit(join(dir, entry.name), rel)
        else if (isLegacyDefaultPath(rel)) legacyFiles.push(rel)
      }
    }
    visit(root, "")
    legacyFiles.sort()
    for (const file of legacyFiles) {
      issues.push({ code: "E_AI_LEGACY_FILE", severity: "info", message: `旧脚本/门禁资产仅只读兼容：${file}`, path: file, fixable: false })
    }
  }
  // 轻量格式检查：已物化的 JSON 文件必须是合法 JSON；损坏的直接提示（不自动改用户内容）。
  if (existsSync(root)) {
    const checkJson = (dir: string, prefix: string): void => {
      let entries: Array<{ name: string; isDirectory: () => boolean }> = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (rel === ".harness") continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) checkJson(full, rel)
        else if (entry.name.endsWith(".json")) {
          try {
            JSON.parse(readFileSync(full, "utf8"))
          } catch {
            issues.push({ code: "E_AI_INVALID_JSON", severity: "warning", message: `JSON 格式损坏：${rel}`, path: rel, fixable: false })
          }
        }
      }
    }
    checkJson(root, "")
  }
  const ok = !issues.some((issue) => issue.severity === "error")
  return {
    root,
    ok,
    readonly: !writable,
    manifestState: loaded.state,
    ...(manifest === undefined ? {} : { bundleVersion: manifest.bundleVersion }),
    pendingConflicts,
    tombstones,
    legacyFiles,
    issues,
  }
}

/** 读取 manifest/pending/tombstone 摘要（harness status 允许只读）。 */
export async function harnessAiSyncStatus(rootInput: string): Promise<{
  root: string
  exists: boolean
  manifestState: "missing" | "ok" | "corrupt"
  bundleVersion?: string
  synced: number
  userModified: string[]
  pendingConflicts: string[]
  tombstones: string[]
  updatedAt?: number
  readonly: boolean
}> {
  const root = resolve(rootInput)
  const exists = existsSync(root)
  const loaded = readManifestSync(root)
  const manifest = loaded.manifest
  const entries = manifest?.entries ?? {}
  return {
    root,
    exists,
    manifestState: loaded.state,
    ...(manifest === undefined ? {} : { bundleVersion: manifest.bundleVersion, updatedAt: manifest.updatedAt }),
    synced: Object.values(entries).filter((entry) => entry.state === "synced").length,
    userModified: Object.entries(entries).filter(([, entry]) => entry.state === "user_modified").map(([path]) => path).sort(),
    pendingConflicts: listPendingPaths(root),
    tombstones: Object.entries(entries).filter(([, entry]) => entry.state === "tombstone").map(([path]) => path).sort(),
    readonly: exists ? !isWritableDirectory(root) : !isWritableDirectory(dirname(root)),
  }
}

export type AiSyncResolveDecision = "accept-default" | "keep-user"

/** 处理待确认冲突：默认保留用户版；只有用户显式 resolve 才写入默认或保留决策。 */
export async function resolveHarnessSyncConflict(input: {
  readonly root: string
  readonly path: string
  readonly decision: AiSyncResolveDecision
  readonly now?: number
  readonly lockTtlMs?: number
  readonly lockWaitMs?: number
}): Promise<{ path: string; decision: AiSyncResolveDecision; state: AiSyncEntryState; backup?: string }> {
  const root = resolve(input.root)
  const now = input.now ?? Date.now()
  const relativePath = input.path.replace(/\\/g, "/").replace(/^\.\//, "")
  const lock = await acquireLock(root, now, input.lockTtlMs ?? AI_SYNC_LOCK_TTL_MS, input.lockWaitMs)
  try {
    const loaded = readManifestSync(root)
    if (loaded.state !== "ok" || loaded.manifest === undefined) {
      throw new CodedError("E_AI_MANIFEST_CORRUPT", "没有可用 manifest，无法处理冲突", 1)
    }
    const manifest = loaded.manifest
    const entry = manifest.entries[relativePath]
    const pending = readPending(root, relativePath)
    if (entry === undefined || entry.state !== "pending_conflict" || pending === undefined) {
      throw new CodedError("E_AI_NO_CONFLICT", `没有待确认冲突：${relativePath}`, 1)
    }
    const localContent = readFileText(root, relativePath)
    const localHash = localContent === undefined ? undefined : sha256(localContent)
    if (localHash !== pending.userHash) {
      throw new CodedError("E_AI_STALE", `冲突后本地文件又被修改，请重新 sync 后再决策：${relativePath}`, 1)
    }
    const backup = backupExisting(root, relativePath, now)
    if (input.decision === "accept-default") {
      atomicWriteSync(safePath(root, relativePath), pending.newDefaultContent, currentMode(root, relativePath))
      manifest.entries[relativePath] = {
        defaultHash: pending.newDefaultHash,
        installedHash: pending.newDefaultHash,
        state: "synced",
        mode: currentMode(root, relativePath),
        updatedAt: now,
      }
    } else {
      manifest.entries[relativePath] = {
        defaultHash: pending.newDefaultHash,
        installedHash: pending.newDefaultHash,
        userHash: localHash,
        state: "user_modified",
        mode: currentMode(root, relativePath),
        updatedAt: now,
      }
    }
    manifest.updatedAt = now
    removePending(root, relativePath)
    writeManifest(root, manifest)
    return {
      path: relativePath,
      decision: input.decision,
      state: manifest.entries[relativePath]!.state,
      ...(backup === undefined ? {} : { backup }),
    }
  } finally {
    lock.release()
  }
}

/** 显式恢复被用户删除（tombstone）的默认文件；不自动在同步中复活。 */
export async function restoreHarnessSyncedFile(input: {
  readonly root: string
  readonly path: string
  readonly defaults?: Readonly<Record<string, string>>
  readonly now?: number
  readonly lockTtlMs?: number
  readonly lockWaitMs?: number
}): Promise<{ path: string; restored: true }> {
  const root = resolve(input.root)
  const now = input.now ?? Date.now()
  const defaults = await materializedDefaultFiles(input.defaults)
  const relativePath = input.path.replace(/\\/g, "/").replace(/^\.\//, "")
  const content = defaults[relativePath]
  if (content === undefined) throw new CodedError("E_AI_UNKNOWN_DEFAULT", `不是可恢复的内置默认文件：${relativePath}`, 1)
  const lock = await acquireLock(root, now, input.lockTtlMs ?? AI_SYNC_LOCK_TTL_MS, input.lockWaitMs)
  try {
    const loaded = readManifestSync(root)
    if (loaded.state !== "ok" || loaded.manifest === undefined) {
      throw new CodedError("E_AI_MANIFEST_CORRUPT", "没有可用 manifest，无法 restore", 1)
    }
    const manifest = loaded.manifest
    const entry = manifest.entries[relativePath]
    if (entry === undefined || entry.state !== "tombstone") {
      throw new CodedError("E_AI_NOT_TOMBSTONE", `不是 tombstone 文件：${relativePath}`, 1)
    }
    const defaultHash = sha256(content)
    atomicWriteSync(safePath(root, relativePath), content, 0o644)
    manifest.entries[relativePath] = { defaultHash, installedHash: defaultHash, state: "synced", mode: 0o644, updatedAt: now }
    manifest.updatedAt = now
    writeManifest(root, manifest)
    return { path: relativePath, restored: true }
  } finally {
    lock.release()
  }
}
