import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { redactSecrets } from "./redact.js"
import { CodedError } from "./workloop/errors.js"

export const APPROVAL_KINDS = [
  "git_push",
  "delete_data",
  "restore_backup",
  "change_secret",
  "install_dependency",
] as const

export const ApprovalKind = Schema.Literals(APPROVAL_KINDS)
export type ApprovalKind = typeof ApprovalKind.Type

export const ApprovalStatus = Schema.Literals(["pending", "approved", "denied"])
export type ApprovalStatus = typeof ApprovalStatus.Type

export const ApprovalDecision = Schema.Literals(["approve", "deny"])
export type ApprovalDecision = typeof ApprovalDecision.Type

export const ApprovalDecider = Schema.Literals(["user", "expiry"])
export type ApprovalDecider = typeof ApprovalDecider.Type

export const Approval = Schema.Struct({
  id: Schema.String,
  kind: ApprovalKind,
  status: ApprovalStatus,
  defaultAction: Schema.Literal("deny"),
  action: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  taskCode: Schema.optionalKey(Schema.String),
  requestedAt: Schema.Finite,
  expiresAt: Schema.Finite,
  decidedAt: Schema.optionalKey(Schema.Finite),
  decidedBy: Schema.optionalKey(ApprovalDecider),
  decisionNote: Schema.optionalKey(Schema.String),
})
export interface Approval extends Schema.Schema.Type<typeof Approval> {}

const decodeApproval = Schema.decodeUnknownOption(Schema.fromJsonString(Approval))

export interface ApprovalPolicy {
  readonly kind: ApprovalKind
  readonly defaultAction: "deny"
  readonly ttlMs: number
  /** 线性时间匹配器：不可信工具输入不得交给可回溯正则，避免输入放大触发 ReDoS。 */
  readonly matches: (text: string) => boolean
}

const WORD_CHAR = /[A-Za-z0-9_]/
const NON_WORD = /[^A-Za-z0-9_]/

function hasWord(token: string, word: string): boolean {
  let from = 0
  while (from <= token.length - word.length) {
    const index = token.indexOf(word, from)
    if (index < 0) return false
    const before = index > 0 ? token[index - 1]! : ""
    const after = token[index + word.length] ?? ""
    if (!WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true
    from = index + 1
  }
  return false
}

function endsWithWord(token: string, word: string): boolean {
  if (!token.endsWith(word)) return false
  const before = token.length === word.length ? "" : token[token.length - word.length - 1]!
  return !WORD_CHAR.test(before)
}

function startsWithWord(token: string, word: string): boolean {
  if (!token.startsWith(word)) return false
  const next = token[word.length]
  return next === undefined || !WORD_CHAR.test(next)
}

const splitWhitespace = (segment: string): string[] => segment.split(/\s+/).filter(Boolean)

/** 包管理器安装命令：逐 token 线性扫描，支持全局选项插在子命令前，避免重复 token 的二次回溯。 */
function matchesInstallDependency(text: string): boolean {
  const families: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
    [["pip", "pip3"], ["install"]],
    [["npm", "pnpm"], ["i", "install", "add", "ci"]],
    [["yarn"], ["add", "install"]],
    [["bun"], ["i", "install", "add"]],
    [["apt", "apt-get", "apk"], ["install", "add"]],
    [["brew"], ["install"]],
    [["cargo"], ["add", "install"]],
  ]
  for (const segment of text.split(/[;&|\r\n]+/)) {
    const tokens = splitWhitespace(segment)
    const seen = families.map(() => false)
    for (const token of tokens) {
      for (let index = 0; index < families.length; index += 1) {
        if (!seen[index]) continue
        if (families[index]![1].some((subcommand) => startsWithWord(token, subcommand))) return true
      }
      for (let index = 0; index < families.length; index += 1) {
        if (families[index]![0].some((manager) => endsWithWord(token, manager))) seen[index] = true
      }
    }
  }
  return false
}

function isShortFlag(token: string, flag: string): boolean {
  if (!/^-[a-z]+$/i.test(token)) return false
  return token.slice(1).toLowerCase().includes(flag)
}

/** 删除数据闸门：rm 递归+强制标志、删除库表语句；按 token 线性判定，避免重复 token 触发回溯。 */
function matchesDeleteData(text: string): boolean {
  if (/\bdrop\s+(?:database|table)\b/.test(text)) return true
  for (const segment of text.split(/[;&|\r\n]+/)) {
    const tokens = splitWhitespace(segment)
    const rmIndex = tokens.findIndex((token) => hasWord(token, "rm"))
    if (rmIndex < 0) continue
    let recursive = false
    let force = false
    for (const token of tokens.slice(rmIndex + 1)) {
      if (startsWithWord(token, "--recursive") || isShortFlag(token, "r")) recursive = true
      if (startsWithWord(token, "--force") || isShortFlag(token, "f")) force = true
    }
    if (recursive && force) return true
  }
  return false
}

const GIT_ARG_OPTIONS = new Set([
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
  "--super-prefix",
])

function isPushToken(token: string): boolean {
  return token.startsWith("push") && (token.length === 4 || !WORD_CHAR.test(token[4]!))
}

/** 子命令检测：允许全局选项及其参数位于子命令前，同时识别紧贴参数的短选项写法。 */
function matchesGitPush(text: string): boolean {
  for (const segment of text.split(/[;&|]+/)) {
    const tokens = splitWhitespace(segment)
    for (let start = 0; start < tokens.length; start += 1) {
      if (!endsWithWord(tokens[start]!, "git")) continue
      let index = start + 1
      while (index < tokens.length) {
        const token = tokens[index]!
        if (isPushToken(token)) return true
        const eq = token.indexOf("=")
        const name = eq >= 0 ? token.slice(0, eq) : token
        if (GIT_ARG_OPTIONS.has(name)) {
          index += eq >= 0 ? 1 : 2
          continue
        }
        if (token.startsWith("-c") && token.length > 2) {
          index += 1
          continue
        }
        if (/^--?[a-z][a-z0-9-]*(?:=.*)?$/i.test(token)) {
          index += 1
          continue
        }
        break
      }
    }
  }
  return false
}

function keywordAssigned(text: string, keyword: string): boolean {
  let from = 0
  while (from < text.length) {
    const index = text.indexOf(keyword, from)
    if (index < 0) return false
    let cursor = index + keyword.length
    while (cursor < text.length && /\s/.test(text[cursor]!)) cursor += 1
    const next = text[cursor]
    if (next === ":" || next === "=") return true
    from = index + 1
  }
  return false
}

const DOT_ENV = "." + "env"

/** 凭据写入类闸门：手工线性扫描，避免 `BEGIN ... PRIVATE KEY` 在重复前缀输入上二次回溯。 */
function matchesChangeSecret(text: string): boolean {
  let from = 0
  while (true) {
    const index = text.indexOf(DOT_ENV, from)
    if (index < 0) break
    const next = text[index + DOT_ENV.length]
    if (next === undefined || NON_WORD.test(next)) return true
    from = index + 1
  }
  if (keywordAssigned(text, "password") || keywordAssigned(text, "secret") || keywordAssigned(text, "token")) {
    return true
  }
  if (/\bapi[_-]?key\b/.test(text) || /\bid_(?:rsa|ed25519)\b/.test(text)) return true
  // 线性识别私钥块起始与结束标记：允许多个字母/空格位于两者之间，避免原 `[A-Z ]*` 二次回溯。
  let sawBegin = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!
    if (!((ch >= "a" && ch <= "z") || ch === " ")) {
      sawBegin = false
      continue
    }
    if (text.startsWith("begin ", index)) sawBegin = true
    if (sawBegin && text.startsWith("private key", index)) return true
  }
  return false
}

/**
 * The five human-gate classes inherited from the legacy SuperAgent plugin.
 * Matching is intentionally conservative: a hit asks for approval, a miss is
 * not a promise that an action is safe. All matchers are linear-time on
 * adversarial input (no nested/ambiguous regex quantifiers).
 */
export const APPROVAL_POLICIES: ReadonlyArray<ApprovalPolicy> = [
  { kind: "git_push", defaultAction: "deny", ttlMs: 24 * 3600_000, matches: matchesGitPush },
  { kind: "delete_data", defaultAction: "deny", ttlMs: 12 * 3600_000, matches: matchesDeleteData },
  {
    kind: "restore_backup",
    defaultAction: "deny",
    ttlMs: 12 * 3600_000,
    matches: (text) => /\brestore\b/.test(text),
  },
  { kind: "change_secret", defaultAction: "deny", ttlMs: 24 * 3600_000, matches: matchesChangeSecret },
  { kind: "install_dependency", defaultAction: "deny", ttlMs: 4 * 3600_000, matches: matchesInstallDependency },
] as const

export function isApprovalKind(value: string): value is ApprovalKind {
  return APPROVAL_POLICIES.some((policy) => policy.kind === value)
}

export function policyFor(kind: string): ApprovalPolicy {
  const policy = APPROVAL_POLICIES.find((item) => item.kind === kind)
  if (!policy) throw new CodedError("E_APPROVAL_KIND_INVALID", `未知闸门类别: ${kind}`, 2)
  return policy
}

/** Detect a human-gate class from a command string or argv list. */
export function detectGate(input: string | ReadonlyArray<string>): ApprovalKind | undefined {
  const raw = typeof input === "string" ? input : input.join(" ")
  // 只做分类前归一化：把 shell 续行反斜杠合并为空格，再去掉 shell 引号/反斜杠拼接，
  // 防止引号/反斜杠/续行拼接绕过；原命令文本保持不变，真正执行仍由调用方传入的原始输入决定。
  const text = raw.replace(/\\\r?\n/g, " ").replace(/["'`\\]/g, "").toLowerCase()
  return APPROVAL_POLICIES.find((policy) => policy.matches(text))?.kind
}

export interface ApprovalScope {
  readonly sessionID?: string
  readonly taskCode?: string
}

export interface RequestApprovalInput extends ApprovalScope {
  readonly kind: string
  readonly action?: string
  readonly reason?: string
  readonly ttlMs?: number
  readonly now?: number
}

export interface CheckApprovalInput extends ApprovalScope {
  readonly kind: string
  readonly action?: string
  readonly reason?: string
  readonly now?: number
}

export interface ApprovalCheck {
  readonly allowed: boolean
  readonly kind: ApprovalKind
  readonly approvalId?: string
  readonly approval?: Approval
  readonly created: boolean
}

/** 闸门单次求值结果：同时返回本次结算出的过期记录，供调用方补发过期通知而无需二次扫描。 */
export interface ApprovalGateResult extends ApprovalCheck {
  readonly expired: ReadonlyArray<Approval>
}

const prefixFor = (directory: string) => `harness/approval/${encodeURIComponent(directory)}/request/`

const matchesScope = (approval: Approval, scope: ApprovalScope): boolean => {
  // 精确作用域匹配：无 sessionID/taskCode 的审批不得作为任意会话/任务的通配授权。
  return approval.sessionID === scope.sessionID && approval.taskCode === scope.taskCode
}

/** Approval records live per project in harness.db; no project database is created. */
export function createApprovalStore(storage: StorageDomain, directory: string) {
  const prefix = prefixFor(directory)

  const scan = () =>
    Effect.gen(function* () {
      const out: Approval[] = []
      let after: string | undefined
      while (true) {
        const page = yield* storage.scan({ prefix, after, limit: 500 })
        for (const entry of page.entries) {
          if (typeof entry.value !== "string") continue
          const approval = decodeApproval(entry.value)
          if (approval._tag === "Some") out.push(approval.value)
        }
        if (page.next === undefined) break
        after = page.next
      }
      return out.sort((a, b) => a.requestedAt - b.requestedAt || a.id.localeCompare(b.id))
    })

  const write = (approval: Approval) =>
    storage.set(`${prefix}${approval.id}`, JSON.stringify(approval))

  /** 在已扫描到的审批快照上原地结算过期项并写回，供 request/check 共用单次扫描。 */
  const expireInPlace = (approvals: Approval[], now: number) =>
    Effect.gen(function* () {
      const expired: Approval[] = []
      for (let index = 0; index < approvals.length; index += 1) {
        const item = approvals[index]!
        if (item.status !== "pending" || item.expiresAt > now) continue
        const next: Approval = {
          ...item,
          status: "denied",
          decidedAt: now,
          decidedBy: "expiry",
          decisionNote: `default=${item.defaultAction}`,
        }
        yield* write(next)
        approvals[index] = next
        expired.push(next)
      }
      return expired
    })

  const scopeFor = (input: ApprovalScope): ApprovalScope => ({
    ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
    ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
  })

  const request = (input: RequestApprovalInput) =>
    Effect.gen(function* () {
      const policy = policyFor(input.kind)
      const kind = policy.kind
      const now = input.now ?? Date.now()
      const ttlMs = input.ttlMs ?? policy.ttlMs
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
        return yield* Effect.fail(new CodedError("E_APPROVAL_INPUT", `ttlMs 必须是正数: ${ttlMs}`, 2))
      }
      // 一次全量扫描内完成过期结算与同 scope 未决复用，避免原实现 expire + scan 两次扫描。
      const approvals = yield* scan()
      yield* expireInPlace(approvals, now)
      const scope = scopeFor(input)
      const pending = approvals.find(
        (item) => item.kind === kind && item.status === "pending" && matchesScope(item, scope),
      )
      if (pending) return { approval: pending, created: false }
      const approval: Approval = {
        id: crypto.randomUUID(),
        kind,
        status: "pending",
        defaultAction: policy.defaultAction,
        ...(input.action === undefined ? {} : { action: redactSecrets(input.action) }),
        ...(input.reason === undefined ? {} : { reason: redactSecrets(input.reason) }),
        ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
        ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
        requestedAt: now,
        expiresAt: now + ttlMs,
      }
      yield* write(approval)
      return { approval, created: true }
    })

  /** 按 id 直接单 key 读取（写入 key 即 prefix + approval.id），避免 decide/get 每次全量扫描审批表。 */
  const get = (id: string) =>
    storage.get(`${prefix}${id}`).pipe(
      Effect.map((raw) => {
        if (typeof raw !== "string") return undefined
        const decoded = decodeApproval(raw)
        return decoded._tag === "Some" ? decoded.value : undefined
      }),
      Effect.flatMap((approval) =>
        approval === undefined
          ? Effect.fail(new CodedError("E_APPROVAL_NOT_FOUND", `审批不存在: ${id}`, 2))
          : Effect.succeed(approval),
      ),
    )

  const list = () => scan()

  const findApproved = (kind: string, scope: ApprovalScope) =>
    scan().pipe(
      Effect.map((approvals) =>
        approvals.findLast(
          (item) => item.kind === kind && item.status === "approved" && matchesScope(item, scope),
        ),
      ),
    )

  const findPending = (kind: string, scope: ApprovalScope, now = Date.now()) =>
    scan().pipe(
      Effect.map((approvals) =>
        approvals.find(
          (item) =>
            item.kind === kind && item.status === "pending" && item.expiresAt > now && matchesScope(item, scope),
        ),
      ),
    )

  const expire = (now = Date.now()) =>
    Effect.gen(function* () {
      const approvals = yield* scan()
      return yield* expireInPlace(approvals, now)
    })

  const decide = (id: string, decision: ApprovalDecision, note?: string, now = Date.now()) =>
    Effect.gen(function* () {
      const current = yield* get(id)
      if (current.status !== "pending") {
        return yield* Effect.fail(new CodedError("E_APPROVAL_DECIDED", `审批已收口: ${id}`, 1))
      }
      const next: Approval = {
        ...current,
        status: decision === "approve" ? "approved" : "denied",
        decidedAt: now,
        decidedBy: "user",
        ...(note === undefined || note.trim() === "" ? {} : { decisionNote: redactSecrets(note) }),
      }
      yield* write(next)
      return next
    })

  /**
   * Gate one action in a single scan: settle expired requests, pass on an approved record,
   * otherwise reuse or create a pending approval, and return the expired records for notifications.
   */
  const gate = (input: CheckApprovalInput) =>
    Effect.gen(function* () {
      const policy = policyFor(input.kind)
      const kind = policy.kind
      const now = input.now ?? Date.now()
      const approvals = yield* scan()
      const expired = yield* expireInPlace(approvals, now)
      const scope = scopeFor(input)
      const approved = approvals.findLast(
        (item) => item.kind === kind && item.status === "approved" && matchesScope(item, scope),
      )
      if (approved) {
        return {
          allowed: true,
          kind,
          approvalId: approved.id,
          approval: approved,
          created: false,
          expired,
        } satisfies ApprovalGateResult
      }
      const pending = approvals.find(
        (item) =>
          item.kind === kind && item.status === "pending" && item.expiresAt > now && matchesScope(item, scope),
      )
      if (pending) {
        return {
          allowed: false,
          kind,
          approvalId: pending.id,
          approval: pending,
          created: false,
          expired,
        } satisfies ApprovalGateResult
      }
      const approval: Approval = {
        id: crypto.randomUUID(),
        kind,
        status: "pending",
        defaultAction: policy.defaultAction,
        ...(input.action === undefined ? {} : { action: redactSecrets(input.action) }),
        ...(input.reason === undefined ? {} : { reason: redactSecrets(input.reason) }),
        ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
        ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
        requestedAt: now,
        expiresAt: now + policy.ttlMs,
      }
      yield* write(approval)
      return {
        allowed: false,
        kind,
        approvalId: approval.id,
        approval,
        created: true,
        expired,
      } satisfies ApprovalGateResult
    })

  /** Gate one action: pass on an approved record, otherwise create/reuse a pending approval. */
  const check = (input: CheckApprovalInput) =>
    gate(input).pipe(
      Effect.map(({ expired: _expired, ...result }) => result satisfies ApprovalCheck),
    )

  return { directory, scan, list, get, request, expire, decide, findApproved, findPending, check, gate }
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>
