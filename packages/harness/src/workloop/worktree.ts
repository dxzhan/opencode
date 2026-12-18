import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { projectHarnessRoot, projectMemoryKey } from "../project-paths.js"
import { CodedError } from "./errors.js"

/**
 * Workloop 任务级独立 worktree / branch 生命周期管理器（纯原生，不依赖模型自律）。
 *
 * 设计要点（给审计者）：
 * - 每个 worker 任务在独立 `<global.data>/harness/workloop/worktrees/<project>/...` 下拥有自己的
 *   git worktree 与 branch；base commit 在创建时冻结，主工作树只由主流程/lead 在 settle 合并。
 * - reviewer/verifier 使用 `readonly-detached`（detached HEAD，无 branch，写工具被 guard 机械拒绝）；
 *   worker 使用 `branch-write`，只能写 ownership 范围内的相对路径。
 * - 所有结构化状态存 harness.db 的 `harness_worktree` 表（唯一真源）；本文件只做确定性 git 操作与
 *   纯函数（路径/ownership/冲突判定/投影），不各自保存第二份状态。
 * - 清理安全侧：失败/中断/取消/崩溃恢复清理前，若 worktree 有未提交或未合并改动，先落 WIP commit、
 *   写 `refs/harness-workloop/preserved/...` 引用与 patch 文件，再移除 worktree/branch，绝不静默丢失改动。
 * - 合并唯一入口：`mergeTaskWorktree` 只在主流程 settle 调用（以不可变 commit SHA 合并）；冲突自动
 *   `merge --abort` 回滚主树。
 * - `review-worktree.sh` 是仓库内 round-dir 的团队评审 helper（已修复嵌套 round-dir/路径穿越/符号链接校验）；
 *   workloop 原生 reviewer 走 createReviewWorktree 登记 `harness_worktree` 的 readonly-detached 记录并复用同一 guard。
 */

export const WORKTREE_MODES = ["branch-write", "readonly-detached"] as const
export type WorktreeMode = (typeof WORKTREE_MODES)[number]

export const WORKTREE_STATUSES = ["creating", "active", "merging", "merged", "cleaned", "failed"] as const
export type WorktreeStatus = (typeof WORKTREE_STATUSES)[number]

export const ACTIVE_WORKTREE_STATUSES: ReadonlyArray<WorktreeStatus> = ["creating", "active", "merging"]
export const RECONCILE_WORKTREE_STATUSES: ReadonlyArray<WorktreeStatus> = [
  "creating",
  "active",
  "merging",
  "merged",
  "failed",
]

export function needsWorktreeReconcile(record: WorktreeRecord): boolean {
  return RECONCILE_WORKTREE_STATUSES.includes(record.status)
}

export interface WorktreeRecord {
  readonly id: string
  readonly projectDirectory: string
  readonly taskId: string
  readonly taskCode: string
  readonly role: string
  readonly mode: WorktreeMode
  readonly path: string
  readonly branch?: string
  readonly baseCommit: string
  readonly ownership: ReadonlyArray<string>
  readonly status: WorktreeStatus
  readonly sessionId?: string
  readonly resourceNamespace: string
  readonly mergeCommit?: string
  readonly preservedRef?: string
  readonly preservedPatch?: string
  readonly error?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly cleanedAt?: number
}

export interface WorktreeClaimInput {
  readonly id: string
  readonly projectDirectory: string
  readonly taskId: string
  readonly taskCode: string
  readonly role: string
  readonly mode: WorktreeMode
  readonly path: string
  readonly branch?: string
  readonly baseCommit: string
  readonly ownership: ReadonlyArray<string>
  readonly status: WorktreeStatus
  readonly sessionId?: string
  readonly resourceNamespace: string
  readonly at: number
}

export interface WorktreePatch {
  readonly status?: WorktreeStatus
  readonly sessionId?: string
  readonly path?: string
  readonly branch?: string
  readonly baseCommit?: string
  readonly ownership?: ReadonlyArray<string>
  readonly mergeCommit?: string
  readonly preservedRef?: string
  readonly preservedPatch?: string
  readonly error?: string
  readonly cleanedAt?: number
  readonly at?: number
}

export interface WorktreeConflict {
  readonly taskId: string
  readonly taskCode: string
  readonly path: string
  readonly branch?: string
  readonly overlapping: ReadonlyArray<string>
}

export type WorktreeClaimResult =
  | { readonly ok: true; readonly record: WorktreeRecord }
  | { readonly ok: false; readonly conflict: WorktreeConflict }

export interface WorktreeListOptions {
  readonly projectDirectory?: string
  readonly taskId?: string
  readonly status?: WorktreeStatus
  readonly activeOnly?: boolean
  readonly limit?: number
}

/** DB 表 `harness_worktree` 的存储接口；实现在 db.ts，内存测试可提供等价实现。 */
export interface WorktreeRegistry {
  readonly claim: (input: WorktreeClaimInput) => WorktreeClaimResult
  readonly update: (id: string, patch: WorktreePatch) => WorktreeRecord | undefined
  readonly get: (id: string) => WorktreeRecord | undefined
  /** 按受管 worktree 绝对路径反查记录，供 worktree 内会话定位主项目作用域。 */
  readonly getByPath: (path: string) => WorktreeRecord | undefined
  readonly list: (options?: WorktreeListOptions) => WorktreeRecord[]
}

export interface GitResult {
  readonly ok: boolean
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

const GIT_TIMEOUT_MS = 30_000

export function runGit(args: ReadonlyArray<string>, cwd: string): GitResult {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  })
  const errorText = result.error === undefined ? "" : result.error.message
  return {
    ok: result.status === 0 && result.error === undefined,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: `${result.stderr ?? ""}${errorText === "" ? "" : `\n${errorText}`}`.trim(),
  }
}

export function safeSegment(value: string, fallback = "item"): string {
  const normalized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "")
  return normalized === "" ? fallback : normalized.slice(0, 80)
}

const WINDOWS_PATHS = process.platform === "win32"
const separators = (value: string): string => (WINDOWS_PATHS ? value.replace(/\\/g, "/") : value)

export function normalizeOwnership(input: ReadonlyArray<string> | undefined): string[] {
  if (input === undefined || input.length === 0) return ["**"]
  const out: string[] = []
  for (const raw of input) {
    if (typeof raw !== "string") {
      throw new CodedError("E_WORKTREE_INPUT", "ownership 必须是字符串路径数组", 2)
    }
    if (/[\0\r\n]/.test(raw)) {
      throw new CodedError("E_WORKTREE_INPUT", "ownership 不得包含控制字符", 2)
    }
    const value = separators(raw.trim()).replace(/^\.\//, "").replace(/\/+$/, "")
    if (value === "") continue
    if (value.startsWith("/") || value.split("/").some((part) => part === "..")) {
      throw new CodedError("E_WORKTREE_INPUT", `ownership 路径必须是仓内相对路径：${raw}`, 2)
    }
    out.push(value)
  }
  return out.length === 0 ? ["**"] : [...new Set(out)]
}

export function normalizeRelPath(value: string): string {
  const parts: string[] = []
  for (const part of separators(value).split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.join("/")
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function globToRegExp(pattern: string): RegExp {
  let out = "^"
  for (let index = 0; index < pattern.length; index += 1) {
    const ch = pattern[index]!
    if (ch === "*") {
      if (pattern[index + 1] === "*") {
        out += ".*"
        index += 1
      } else {
        out += "[^/]*"
      }
      continue
    }
    if (ch === "?") {
      out += "[^/]"
      continue
    }
    out += escapeRegex(ch)
  }
  return new RegExp(`${out}$`)
}

function patternMatchesPath(pattern: string, relPath: string): boolean {
  if (pattern === "**") return true
  if (pattern.endsWith("/**")) {
    const prefix = pattern.slice(0, -3)
    if (relPath === prefix || relPath.startsWith(`${prefix}/`)) return true
  }
  if (globToRegExp(pattern).test(relPath)) return true
  if (!/[*?]/.test(pattern)) {
    return relPath === pattern || relPath.startsWith(`${pattern}/`)
  }
  return false
}

/** ownership 匹配：支持 `**`、通配符、`dir/**` 前缀与裸文件/目录路径。 */
export function ownershipMatches(ownership: ReadonlyArray<string>, relPath: string): boolean {
  const normalized = normalizeRelPath(relPath)
  return normalizeOwnership(ownership).some((pattern) => patternMatchesPath(pattern, normalized))
}

function patternStaticPrefix(pattern: string): string[] {
  const parts = pattern.split("/")
  const out: string[] = []
  for (const part of parts) {
    if (/[*?]/.test(part)) break
    out.push(part)
  }
  return out
}

function patternsOverlap(a: string, b: string): boolean {
  if (a === "**" || b === "**") return true
  const aLiteral = !/[*?]/.test(a)
  const bLiteral = !/[*?]/.test(b)
  if (aLiteral && bLiteral) return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
  if (aLiteral) {
    if (patternMatchesPath(b, normalizeRelPath(a))) return true
    const prefix = patternStaticPrefix(b).join("/")
    return a === prefix || a.startsWith(`${prefix}/`) || prefix.startsWith(`${a}/`)
  }
  if (bLiteral) {
    if (patternMatchesPath(a, normalizeRelPath(b))) return true
    const prefix = patternStaticPrefix(a).join("/")
    return b === prefix || b.startsWith(`${prefix}/`) || prefix.startsWith(`${b}/`)
  }
  const pa = patternStaticPrefix(a)
  const pb = patternStaticPrefix(b)
  const max = Math.min(pa.length, pb.length)
  for (let index = 0; index < max; index += 1) {
    if (pa[index] !== pb[index]) return false
  }
  // 静态前缀一致且至少一方继续到通配段：保守认为可能重叠；静态前缀分叉则明确不重叠。
  return true
}

/** 两个 ownership 声明是否可能写同一路径（保守判定，用于机械拒绝并发 ownership 冲突）。 */
export function ownershipsOverlap(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  const left = normalizeOwnership(a)
  const right = normalizeOwnership(b)
  for (const pa of left) {
    for (const pb of right) {
      if (patternsOverlap(pa, pb)) return true
    }
  }
  return false
}

/** 计算相对 root 的仓内路径；绝对路径越界、`..` 逃逸或符号链接逃出 root 返回 undefined。 */
export function relativeInsideRoot(root: string, candidate: string): string | undefined {
  const absRoot = resolve(root)
  const absCandidate = isAbsolute(candidate) ? resolve(candidate) : resolve(absRoot, candidate)
  const realRoot = (() => {
    try {
      return realpathSync(absRoot)
    } catch {
      return absRoot
    }
  })()
  const tail: string[] = []
  let probe = absCandidate
  let resolvedExisting: string | undefined
  while (true) {
    let exists = false
    try {
      lstatSync(probe)
      exists = true
    } catch {
      exists = false
    }
    if (exists) {
      try {
        resolvedExisting = realpathSync(probe)
      } catch {
        // 悬空符号链接/不可解析路径：写穿它可能落到任意目标，fail-closed 拒绝。
        return undefined
      }
      break
    }
    const parent = dirname(probe)
    if (parent === probe) {
      resolvedExisting = probe
      break
    }
    tail.unshift(basename(probe))
    probe = parent
  }
  const target = tail.length === 0 ? resolvedExisting! : resolve(resolvedExisting!, ...tail)
  const rel = relative(realRoot, target)
  if (rel === "") return ""
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined
  return rel.split(sep).join("/")
}

export function isPathInside(root: string, candidate: string): boolean {
  return relativeInsideRoot(root, candidate) !== undefined
}

export interface GitRepoInfo {
  readonly repoRoot: string
  readonly head: string
}

export function detectGitRepo(directory: string): GitRepoInfo | undefined {
  const root = runGit(["rev-parse", "--show-toplevel"], directory)
  if (!root.ok) return undefined
  const repoRoot = resolve(root.stdout.trim())
  const head = runGit(["rev-parse", "HEAD"], repoRoot)
  if (!head.ok) return undefined
  return { repoRoot, head: head.stdout.trim() }
}

export function resolveCommit(repoRoot: string, ref = "HEAD"): string | undefined {
  const result = runGit(["rev-parse", "--verify", `${ref}^{commit}`], repoRoot)
  return result.ok ? result.stdout.trim() : undefined
}

export function worktreeRootFor(dataDirectory: string, projectDirectory: string): string {
  return join(
    resolve(dataDirectory),
    "harness",
    "workloop",
    "worktrees",
    safeSegment(projectMemoryKey(dataDirectory, projectDirectory)),
  )
}

export function taskWorktreePath(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly taskCode: string
  readonly taskId: string
}): string {
  return join(
    worktreeRootFor(input.dataDirectory, input.projectDirectory),
    `${safeSegment(input.taskCode, "task")}-${safeSegment(input.taskId.slice(0, 8), "run")}`,
  )
}

export function taskBranchName(taskCode: string, taskId: string): string {
  return `workloop/${safeSegment(taskCode, "task")}-${safeSegment(taskId.slice(0, 8), "run")}`
}

export function resourceNamespaceFor(projectDirectory: string, taskCode: string, taskId: string): string {
  const abs = resolve(projectDirectory)
  const base = safeSegment(abs.split(/[\\/]/).at(-1) ?? "project")
  const digest = createHash("sha256").update(abs).digest("hex").slice(0, 8)
  return `${base}-${digest}/${safeSegment(taskCode, "task")}-${safeSegment(taskId.slice(0, 8), "run")}`
}

/** 任务级临时资源目录（TMPDIR/TMP/TEMP 与测试缓存命名空间），仅位于受管 workloop tmp 根下。 */
export function resourceTmpRootFor(dataDirectory: string, resourceNamespace: string): string {
  return join(resolve(dataDirectory), "harness", "workloop", "tmp", safeSegment(resourceNamespace, "resource"))
}

export function registeredWorktrees(repoRoot: string): Array<{ path: string; head?: string; branch?: string; detached: boolean }> {
  const result = runGit(["worktree", "list", "--porcelain"], repoRoot)
  if (!result.ok) return []
  const out: Array<{ path: string; head?: string; branch?: string; detached: boolean }> = []
  let current: { path?: string; head?: string; branch?: string; detached?: boolean } = {}
  const flush = () => {
    if (current.path !== undefined) {
      out.push({
        path: current.path,
        ...(current.head === undefined ? {} : { head: current.head }),
        ...(current.branch === undefined ? {} : { branch: current.branch }),
        detached: current.detached === true,
      })
    }
    current = {}
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      flush()
      continue
    }
    if (line.startsWith("worktree ")) current.path = resolve(line.slice("worktree ".length).trim())
    else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length).trim()
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "")
    else if (line.trim() === "detached") current.detached = true
  }
  flush()
  return out
}

export function isRegisteredWorktree(repoRoot: string, path: string): boolean {
  const target = resolve(path)
  return registeredWorktrees(repoRoot).some((entry) => resolve(entry.path) === target)
}

export interface CreateWorktreeResult {
  readonly ok: boolean
  readonly error?: string
}

export function createGitWorktree(input: {
  readonly repoRoot: string
  readonly path: string
  readonly baseCommit: string
  readonly mode: WorktreeMode
  readonly branch?: string
}): CreateWorktreeResult {
  if (existsSync(input.path) || isRegisteredWorktree(input.repoRoot, input.path)) {
    return { ok: false, error: `worktree path already exists: ${input.path}` }
  }
  mkdirSync(dirname(input.path), { recursive: true })
  if (input.mode === "readonly-detached") {
    const added = runGit(["worktree", "add", "--detach", input.path, input.baseCommit], input.repoRoot)
    if (!added.ok) return { ok: false, error: added.stderr || "git worktree add failed" }
    return { ok: true }
  }
  if (input.branch === undefined || input.branch.trim() === "") {
    return { ok: false, error: "branch-write worktree requires a branch" }
  }
  const added = runGit(["worktree", "add", "-b", input.branch, input.path, input.baseCommit], input.repoRoot)
  if (!added.ok) return { ok: false, error: added.stderr || "git worktree add failed" }
  return { ok: true }
}

export interface DirtyPathsResult {
  readonly ok: boolean
  readonly paths: string[]
  readonly error?: string
}

export function worktreeDirtyPathsChecked(path: string): DirtyPathsResult {
  if (!existsSync(path)) return { ok: true, paths: [] }
  const status = runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], path)
  if (!status.ok) return { ok: false, paths: [], error: status.stderr || "git status failed" }
  const records = status.stdout.split("\0")
  const out: string[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]!
    if (record.length < 4) continue
    const statusCode = record.slice(0, 2)
    const first = record.slice(3)
    if (first !== "") out.push(first)
    if (statusCode.includes("R") || statusCode.includes("C")) {
      const second = records[index + 1]
      if (second !== undefined && second !== "") out.push(second)
      index += 1
    }
  }
  return { ok: true, paths: [...new Set(out)] }
}

export function worktreeDirtyPaths(path: string): string[] {
  return worktreeDirtyPathsChecked(path).paths
}

/**
 * 主工作树脏路径（排除仓库内其它已注册 worktree 目录，如 review-worktree.sh 的 round-dir），
 * 并把 git status 失败显式返回给调用方 fail-closed。
 */
export function mainTreeDirtyPaths(repoRoot: string): DirtyPathsResult {
  const status = worktreeDirtyPathsChecked(repoRoot)
  if (!status.ok) return status
  const otherRoots = registeredWorktrees(repoRoot)
    .map((entry) => resolve(entry.path))
    .filter((entry) => entry !== resolve(repoRoot))
    .filter((entry) => isPathInside(repoRoot, entry))
  const paths = status.paths.filter((relPath) => {
    const abs = resolve(repoRoot, relPath)
    return !otherRoots.some((root) => abs === root || isPathInside(root, abs))
  })
  return { ok: true, paths }
}

export function worktreeHead(path: string): string | undefined {
  if (!existsSync(path)) return undefined
  const result = runGit(["rev-parse", "HEAD"], path)
  return result.ok ? result.stdout.trim() : undefined
}

function commitWorktreeChanges(path: string, message: string): { ok: boolean; head?: string; error?: string } {
  const added = runGit(["add", "-A"], path)
  if (!added.ok) return { ok: false, error: added.stderr || "git add failed" }
  const diff = runGit(["diff", "--cached", "--quiet"], path)
  if (diff.ok) {
    const head = worktreeHead(path)
    return head === undefined ? { ok: false, error: "worktree HEAD unavailable" } : { ok: true, head }
  }
  const committed = runGit(
    ["-c", "user.name=harness-workloop", "-c", "user.email=harness-workloop@local", "commit", "-m", message],
    path,
  )
  if (!committed.ok) return { ok: false, error: committed.stderr || "git commit failed" }
  const head = worktreeHead(path)
  return head === undefined ? { ok: false, error: "worktree HEAD unavailable" } : { ok: true, head }
}

export interface PreservedWorktreeChanges {
  readonly preservedRef?: string
  readonly preservedPatch?: string
  readonly commit?: string
}

function preserveCommitChanges(input: {
  readonly dataDirectory: string
  readonly repoRoot: string
  readonly projectDirectory: string
  readonly record: WorktreeRecord
  readonly head: string
  readonly now: number
}): PreservedWorktreeChanges {
  const { record, head } = input
  if (head === record.baseCommit) return {}
  const stamp = new Date(input.now).toISOString().replace(/[:.]/g, "-")
  const safeCode = safeSegment(record.taskCode, "task")
  const unique = `${safeSegment(record.id, "record").slice(0, 12)}-${stamp}-${randomUUID().slice(0, 8)}`
  const existingRef =
    record.preservedRef !== undefined && resolveCommit(input.repoRoot, record.preservedRef) === head
      ? record.preservedRef
      : undefined
  const ref =
    existingRef ??
    `refs/harness-workloop/preserved/${safeSegment(projectMemoryKey(input.dataDirectory, input.projectDirectory))}/${safeCode}-${unique}`
  if (existingRef === undefined) {
    const update = runGit(["update-ref", ref, head], input.repoRoot)
    if (!update.ok) return { commit: head }
  }
  if (
    existingRef !== undefined &&
    record.preservedPatch !== undefined &&
    existsSync(record.preservedPatch)
  ) {
    return { preservedRef: ref, preservedPatch: record.preservedPatch, commit: head }
  }
  const patch = runGit(["diff", "--binary", record.baseCommit, head], input.repoRoot)
  let preservedPatch: string | undefined
  if (patch.ok && patch.stdout !== "") {
    const patchDir = join(
      resolve(input.dataDirectory),
      "harness",
      "workloop",
      "worktree-preserved",
      safeSegment(projectMemoryKey(input.dataDirectory, input.projectDirectory)),
    )
    mkdirSync(patchDir, { recursive: true })
    preservedPatch = join(patchDir, `${safeCode}-${unique}.patch`)
    writeFileSync(preservedPatch, patch.stdout, { encoding: "utf8", flag: "wx" })
  }
  return { preservedRef: ref, preservedPatch, commit: head }
}

/**
 * 在移除 worktree 前保住未提交/未合并改动：WIP commit + 保留 ref + patch 文件。
 * 仅在确有改动（head 与 baseCommit 不同）时写 ref/patch；无改动的干净 worktree 不产生垃圾。
 * worktree 目录已被外部删除但 branch 仍有提交时，同样从 branch 头保留 ref+patch，避免清理孤分支时丢改动。
 */
export function preserveWorktreeChanges(input: {
  readonly dataDirectory: string
  readonly repoRoot: string
  readonly projectDirectory: string
  readonly record: WorktreeRecord
  readonly now?: number
}): PreservedWorktreeChanges {
  const { record } = input
  if (record.mode === "readonly-detached") return {}
  const now = input.now ?? Date.now()
  if (existsSync(record.path)) {
    const committed = commitWorktreeChanges(record.path, `wip: preserve ${record.taskCode} worktree`)
    if (!committed.ok || committed.head === undefined) return {}
    return preserveCommitChanges({
      dataDirectory: input.dataDirectory,
      repoRoot: input.repoRoot,
      projectDirectory: input.projectDirectory,
      record,
      head: committed.head,
      now,
    })
  }
  if (record.branch === undefined) return {}
  const branchHead = resolveCommit(input.repoRoot, `refs/heads/${record.branch}`)
  if (branchHead === undefined) return {}
  return preserveCommitChanges({
    dataDirectory: input.dataDirectory,
    repoRoot: input.repoRoot,
    projectDirectory: input.projectDirectory,
    record,
    head: branchHead,
    now,
  })
}

function isAncestorCommit(repoRoot: string, ancestor: string, descendant: string): boolean {
  return runGit(["merge-base", "--is-ancestor", ancestor, descendant], repoRoot).ok
}

export interface MergeWorktreeResult {
  readonly ok: boolean
  readonly merged: boolean
  readonly mergeCommit?: string
  readonly error?: string
}

/**
 * 唯一的合并入口（主流程 settle/lead 调用）：先提交 worktree 内改动到 branch，再 no-ff 合并入主树。
 * 冲突/失败立即 `merge --abort` 回滚主树，不留下半合并状态；合并成功返回 merge commit sha。
 */
export function mergeTaskWorktree(input: {
  readonly repoRoot: string
  readonly record: WorktreeRecord
}): MergeWorktreeResult {
  const { record } = input
  if (record.mode !== "branch-write" || record.branch === undefined) {
    return { ok: false, merged: false, error: "worktree is not a branch-write worktree" }
  }
  if (!existsSync(record.path)) {
    return { ok: false, merged: false, error: `worktree path missing: ${record.path}` }
  }
  const committed = commitWorktreeChanges(record.path, `workloop: complete ${record.taskCode}`)
  if (!committed.ok || committed.head === undefined) {
    return { ok: false, merged: false, error: committed.error ?? "worktree commit failed" }
  }
  const head = committed.head
  const base = record.baseCommit
  if (isAncestorCommit(input.repoRoot, head, "HEAD")) {
    return { ok: true, merged: false }
  }
  if (head === base) {
    return { ok: true, merged: false }
  }
  // 合并前最后一道机械 ownership 校验：即便 shell/测试绕过工具级 guard 产出了越界文件，
  // 也不得进入主树；越界即拒绝合并并由清理路径保留改动为 ref+patch。
  const changed = runGit(["diff", "--no-renames", "--name-only", "-z", base, head], input.repoRoot)
  if (!changed.ok) {
    return { ok: false, merged: false, error: changed.stderr || "git diff failed before merge" }
  }
  const changedPaths = changed.stdout.split("\0").filter((line) => line !== "")
  const outsideOwnership = changedPaths.filter((relPath) => !ownershipMatches(record.ownership, relPath))
  if (outsideOwnership.length > 0) {
    return {
      ok: false,
      merged: false,
      error: `worktree ownership violation: ${outsideOwnership.slice(0, 10).join(", ")}`,
    }
  }
  // 用不可变 commit SHA 而非可移动 branch 名合并，关闭校验后分支被推进/重指向的 TOCTOU。
  const merged = runGit(
    ["merge", "--no-ff", "-m", `merge workloop task ${record.taskCode}`, head],
    input.repoRoot,
  )
  if (!merged.ok) {
    runGit(["merge", "--abort"], input.repoRoot)
    return { ok: false, merged: false, error: merged.stderr || "git merge failed" }
  }
  const mergeCommit = resolveCommit(input.repoRoot, "HEAD")
  return { ok: true, merged: true, ...(mergeCommit === undefined ? {} : { mergeCommit }) }
}

export interface CleanupWorktreeResult {
  readonly removed: boolean
  readonly preservedRef?: string
  readonly preservedPatch?: string
  /** 合并中崩溃但主树已包含该分支头（已在合并成功后的窗口）；调用方应收敛为 merged 而非重新执行。 */
  readonly mergedAlready?: boolean
  readonly error?: string
}

/**
 * 清理 worktree + branch：失败/中断/取消时先 preserve 未提交改动为 ref+patch，再移除；
 * 只删除位于受管 worktree 根下的未注册残留目录，不递归删除任意路径；
 * 孤分支（worktree 目录已不存在但 branch 有未合并提交）删除前同样保留 ref+patch；
 * 清理成功后同步删除该任务的隔离临时资源目录。
 */
export function cleanupTaskWorktree(input: {
  readonly dataDirectory: string
  readonly repoRoot: string
  readonly projectDirectory: string
  readonly record: WorktreeRecord
  readonly preserve: boolean
  readonly now?: number
}): CleanupWorktreeResult {
  const { record, repoRoot } = input
  const managedRoot = worktreeRootFor(input.dataDirectory, input.projectDirectory)
  const relManaged = relativeInsideRoot(managedRoot, record.path)
  if (relManaged === undefined || relManaged === "") {
    return { removed: false, error: `refusing to clean worktree outside managed root: ${record.path}` }
  }
  if (
    record.mode === "branch-write" &&
    record.branch !== undefined &&
    !/^workloop\/[A-Za-z0-9._-]+$/.test(record.branch)
  ) {
    return { removed: false, error: `refusing to clean unexpected branch name: ${record.branch}` }
  }
  let preserved: PreservedWorktreeChanges = {}
  const now = input.now ?? Date.now()
  const branchHeadBefore =
    record.mode === "branch-write" && record.branch !== undefined
      ? existsSync(record.path)
        ? worktreeHead(record.path)
        : resolveCommit(repoRoot, `refs/heads/${record.branch}`)
      : undefined
  const dirtyCheck = existsSync(record.path) ? worktreeDirtyPathsChecked(record.path) : { ok: true, paths: [] as string[] }
  // git status 失败时按“可能脏”处理，禁止把失败当干净后 force/rmSync 丢改动。
  const dirtyBefore = dirtyCheck.ok ? dirtyCheck.paths.length > 0 : existsSync(record.path)
  const mergedAlready =
    record.mode === "branch-write" &&
    branchHeadBefore !== undefined &&
    branchHeadBefore !== record.baseCommit &&
    isAncestorCommit(repoRoot, branchHeadBefore, "HEAD")
  const branchUnmerged =
    record.mode === "branch-write" &&
    branchHeadBefore !== undefined &&
    branchHeadBefore !== record.baseCommit &&
    !mergedAlready
  // 不可变式：只要有未提交改动，或分支未合并且调用方要保留/分支本身未合并，就必须先 preserve；
  // 合并已落地的崩溃窗口不再重复 preserve；调用方 preserve=false 也不能跳过未合并分支的保存。
  const shouldPreserve =
    record.mode === "branch-write" && (dirtyBefore || (!mergedAlready && (input.preserve || branchUnmerged)))
  const needsPreserve = dirtyBefore || (!mergedAlready && branchUnmerged)
  if (shouldPreserve) {
    preserved = preserveWorktreeChanges({
      dataDirectory: input.dataDirectory,
      repoRoot,
      projectDirectory: input.projectDirectory,
      record,
      now,
    })
    if (needsPreserve && preserved.preservedRef === undefined) {
      return {
        removed: false,
        ...(preserved.preservedPatch === undefined ? {} : { preservedPatch: preserved.preservedPatch }),
        error: "failed to preserve worktree changes as ref; refusing to remove worktree/branch",
      }
    }
  }
  if (record.status === "merging" && !mergedAlready) {
    // 仅当主树确有本次合并的 MERGE_HEAD 且目标匹配本任务分支头时才 abort；
    // 合并已成功（mergedAlready）或主树在做别的 merge 时绝不越权清理。
    const mergeHead = runGit(["rev-parse", "--verify", "MERGE_HEAD"], repoRoot)
    if (mergeHead.ok) {
      const expected = branchHeadBefore ?? (record.branch === undefined ? undefined : resolveCommit(repoRoot, `refs/heads/${record.branch}`))
      if (expected === undefined || mergeHead.stdout.trim() !== expected) {
        return {
          removed: false,
          ...(preserved.preservedRef === undefined ? {} : { preservedRef: preserved.preservedRef }),
          ...(preserved.preservedPatch === undefined ? {} : { preservedPatch: preserved.preservedPatch }),
          error: "refusing merge --abort: main MERGE_HEAD does not match task branch head",
        }
      }
      runGit(["merge", "--abort"], repoRoot)
    }
  }
  let removed = false
  let error: string | undefined
  if (isRegisteredWorktree(repoRoot, record.path)) {
    const result = runGit(["worktree", "remove", "--force", record.path], repoRoot)
    if (!result.ok) error = result.stderr || "git worktree remove failed"
    else removed = true
  } else if (existsSync(record.path)) {
    if (isPathInside(managedRoot, record.path)) {
      try {
        rmSync(record.path, { recursive: true, force: true })
        removed = true
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause)
      }
    } else {
      error = `refusing to remove unregistered path outside managed worktree root: ${record.path}`
    }
  } else {
    removed = true
  }
  runGit(["worktree", "prune"], repoRoot)
  if (removed && record.mode === "branch-write" && record.branch !== undefined) {
    const branchHead = resolveCommit(repoRoot, `refs/heads/${record.branch}`)
    // 分支已被并发删除/不存在 = 目标已不存在，按幂等清理成功处理，不制造永不收敛的 failed。
    if (branchHead !== undefined) {
      if (
        branchHead !== record.baseCommit &&
        !isAncestorCommit(repoRoot, branchHead, "HEAD") &&
        preserved.preservedRef === undefined
      ) {
        // 安全侧：即使调用方传 preserve=false，只要分支含未合并提交，删除前也必须保留 ref+patch。
        const safety = preserveCommitChanges({
          dataDirectory: input.dataDirectory,
          repoRoot,
          projectDirectory: input.projectDirectory,
          record,
          head: branchHead,
          now,
        })
        if (safety.preservedRef === undefined) {
          error = "refusing to delete unmerged branch without preservation"
        } else {
          preserved = { ...preserved, ...safety }
        }
      }
      if (error === undefined) {
        const deleted = runGit(["branch", "-D", record.branch], repoRoot)
        if (!deleted.ok) {
          error = deleted.stderr || "git branch delete failed"
          removed = false
        }
      }
    }
  }
  if (removed) {
    // 资源隔离目录随任务生命周期清理；仅清理受管 tmp 根内路径，越界一律拒绝。
    const managedTmpRoot = join(resolve(input.dataDirectory), "harness", "workloop", "tmp")
    const tmpRoot = resourceTmpRootFor(input.dataDirectory, record.resourceNamespace)
    if (existsSync(tmpRoot)) {
      if (!isPathInside(managedTmpRoot, tmpRoot)) {
        error = `refusing to remove resource tmp outside managed root: ${tmpRoot}`
        removed = false
      } else {
        try {
          rmSync(tmpRoot, { recursive: true, force: true })
        } catch (cause) {
          error = cause instanceof Error ? cause.message : String(cause)
          removed = false
        }
      }
    }
  }
  return {
    removed,
    ...(mergedAlready ? { mergedAlready: true } : {}),
    ...(preserved.preservedRef === undefined ? {} : { preservedRef: preserved.preservedRef }),
    ...(preserved.preservedPatch === undefined ? {} : { preservedPatch: preserved.preservedPatch }),
    ...(error === undefined ? {} : { error }),
  }
}

export interface WorktreeProjectionRow {
  readonly taskCode: string
  readonly mode: WorktreeMode
  readonly branch: string
  readonly baseCommit: string
  readonly ownership: string
  readonly status: WorktreeStatus
  readonly path: string
  readonly preserved: string
}

export function renderWorktreeProjection(input: {
  readonly template: string
  readonly projectDirectory: string
  readonly records: ReadonlyArray<WorktreeRecord>
  readonly generatedAt: number
}): string {
  const rows: WorktreeProjectionRow[] = input.records.map((record) => ({
    taskCode: record.taskCode,
    mode: record.mode,
    branch: record.branch ?? "(detached)",
    baseCommit: record.baseCommit,
    ownership: record.ownership.join(", "),
    status: record.status,
    path: record.path,
    preserved: record.preservedRef ?? record.preservedPatch ?? "",
  }))
  const table =
    rows.length === 0
      ? "| (none) | - | - | - | - | - | - | - |"
      : rows
          .map(
            (row) =>
              `| ${[row.taskCode, row.mode, row.branch, row.baseCommit, row.ownership, row.status, row.path, row.preserved]
                .map(markdownCell)
                .join(" | ")} |`,
          )
          .join("\n")
  const replacements: Record<string, string> = {
    project: input.projectDirectory.replace(/[\r\n]+/g, " "),
    generatedAt: new Date(input.generatedAt).toISOString(),
    count: String(rows.length),
    rows: table,
  }
  return input.template.replace(/\{\{(project|generatedAt|count|rows)\}\}/g, (_, key: string) => replacements[key] ?? "")
}

function markdownCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ")
}

export function writeWorktreeProjection(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly template: string
  readonly records: ReadonlyArray<WorktreeRecord>
  readonly now?: number
}): string {
  const now = input.now ?? Date.now()
  const content = renderWorktreeProjection({
    template: input.template,
    projectDirectory: input.projectDirectory,
    records: input.records,
    generatedAt: now,
  })
  const target = join(projectHarnessRoot(input.dataDirectory, input.projectDirectory), "workloop", "worktrees.md")
  mkdirSync(dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${now}.tmp`
  writeFileSync(temp, content, "utf8")
  renameSync(temp, target)
  return target
}

/** 从默认资产/已安装模板读取 worktree 投影模板；失败显式抛错不静默拼一份近似模板。 */
export function loadWorktreeTemplate(globalRoot: string, fallback?: string): string {
  const installed = join(globalRoot, "team", "templates", "worktree-state.md")
  if (existsSync(installed)) return readFileSync(installed, "utf8")
  if (fallback !== undefined) return fallback
  throw new CodedError("E_WORKTREE_TEMPLATE", `缺 worktree 投影模板：${installed}`, 2)
}

export interface ReconcileTaskRef {
  readonly id: string
  readonly code: string
  readonly status: string
  readonly sessionID?: string
}

export function isWorktreeRetainedForTask(
  record: WorktreeRecord,
  task: ReconcileTaskRef | undefined,
): boolean {
  if (task === undefined) return false
  // 仅 active 且同会话仍在运行的 worktree 可续作；creating/merging/failed/merged 都是中断态，
  // 必须清理（merging 先 abort 主树半合并）或保留改动，不能把半成品继续交给 worker。
  if (record.status !== "active") return false
  if (!existsSync(record.path)) return false
  return task.status === "running" && task.sessionID !== undefined
}

export interface ReconcileWorktreeOutcome {
  readonly record: WorktreeRecord
  readonly taskCode: string
  readonly updated?: WorktreeRecord
  readonly result: CleanupWorktreeResult
}

export interface ReconcileWorktreeReport {
  readonly retained: ReadonlyArray<WorktreeRecord>
  readonly cleaned: ReadonlyArray<ReconcileWorktreeOutcome>
}

/**
 * 崩溃/重入后的 worktree 对账（DB 记录为准，幂等可重放）：
 * - running 且已有 session 的活动任务保留其 worktree 供同会话断点续作；
 * - 终态/待办/无 session/creating 中断/merged 未清理/孤儿记录的 worktree 清理；
 * - 非 merged 清理前 preserve 未提交改动为 ref+patch，绝不静默丢失改动。
 */
export function reconcileWorktreeRecords(input: {
  readonly registry: WorktreeRegistry
  readonly projectDirectory: string
  readonly dataDirectory: string
  readonly repoRoot: string
  readonly tasks: ReadonlyArray<ReconcileTaskRef>
  readonly now?: number
}): ReconcileWorktreeReport {
  const retained: WorktreeRecord[] = []
  const cleaned: ReconcileWorktreeOutcome[] = []
  const records = input.registry
    .list({ projectDirectory: input.projectDirectory, limit: 1_000 })
    .filter((record) => RECONCILE_WORKTREE_STATUSES.includes(record.status))
  for (const record of records) {
    const task = input.tasks.find((item) => item.id === record.taskId)
    if (isWorktreeRetainedForTask(record, task)) {
      retained.push(record)
      continue
    }
    const preserve = record.status !== "merged"
    const result = cleanupTaskWorktree({
      dataDirectory: input.dataDirectory,
      repoRoot: input.repoRoot,
      projectDirectory: input.projectDirectory,
      record,
      preserve,
      ...(input.now === undefined ? {} : { now: input.now }),
    })
    const updated = input.registry.update(record.id, {
      status: result.removed
        ? "cleaned"
        : record.status === "creating" || record.status === "failed"
          ? "failed"
          : record.status,
      ...(result.preservedRef === undefined ? {} : { preservedRef: result.preservedRef }),
      ...(result.preservedPatch === undefined ? {} : { preservedPatch: result.preservedPatch }),
      error: result.error ?? "",
      ...(result.removed ? { cleanedAt: input.now ?? Date.now() } : {}),
      at: input.now ?? Date.now(),
    })
    cleaned.push({ record, taskCode: task?.code ?? record.taskCode, ...(updated === undefined ? {} : { updated }), result })
  }
  return { retained, cleaned }
}

export function activeConflictFor(input: {
  readonly active: ReadonlyArray<WorktreeRecord>
  readonly mode: WorktreeMode
  readonly path: string
  readonly branch?: string
  readonly ownership: ReadonlyArray<string>
}): WorktreeConflict | undefined {
  const targetPath = resolve(input.path)
  for (const existing of input.active) {
    if (resolve(existing.path) === targetPath) {
      return {
        taskId: existing.taskId,
        taskCode: existing.taskCode,
        path: existing.path,
        ...(existing.branch === undefined ? {} : { branch: existing.branch }),
        overlapping: [input.path],
      }
    }
    if (input.branch !== undefined && existing.branch === input.branch) {
      return {
        taskId: existing.taskId,
        taskCode: existing.taskCode,
        path: existing.path,
        branch: existing.branch,
        overlapping: [input.branch],
      }
    }
    if (input.mode !== "branch-write" || existing.mode !== "branch-write") continue
    if (!ownershipsOverlap(input.ownership, existing.ownership)) continue
    return {
      taskId: existing.taskId,
      taskCode: existing.taskCode,
      path: existing.path,
      ...(existing.branch === undefined ? {} : { branch: existing.branch }),
      overlapping: existing.ownership.filter((pattern) =>
        input.ownership.some((candidate) => patternsOverlap(pattern, candidate)),
      ),
    }
  }
  return undefined
}
