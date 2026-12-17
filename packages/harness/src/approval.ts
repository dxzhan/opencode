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
  readonly pattern: RegExp
}

/**
 * The five human-gate classes inherited from the legacy SuperAgent plugin.
 * Matching is intentionally conservative: a hit asks for approval, a miss is
 * not a promise that an action is safe.
 */
export const APPROVAL_POLICIES: ReadonlyArray<ApprovalPolicy> = [
  { kind: "git_push", defaultAction: "deny", ttlMs: 24 * 3600_000, pattern: /\bgit\s+push\b/i },
  { kind: "delete_data", defaultAction: "deny", ttlMs: 12 * 3600_000, pattern: /\brm\s+-rf\b|\bdrop\s+database\b/i },
  { kind: "restore_backup", defaultAction: "deny", ttlMs: 12 * 3600_000, pattern: /\brestore\b/i },
  { kind: "change_secret", defaultAction: "deny", ttlMs: 24 * 3600_000, pattern: /\.env\b|password\s*=|api[_-]?key/i },
  {
    kind: "install_dependency",
    defaultAction: "deny",
    ttlMs: 4 * 3600_000,
    pattern: /\bpip\s+install\b|\bnpm\s+(?:i|install)\b|\bapt\s+install\b/i,
  },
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
  const text = typeof input === "string" ? input : input.join(" ")
  return APPROVAL_POLICIES.find((policy) => policy.pattern.test(text))?.kind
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

const prefixFor = (directory: string) => `harness/approval/${encodeURIComponent(directory)}/request/`

const matchesScope = (approval: Approval, scope: ApprovalScope): boolean => {
  if (approval.sessionID !== undefined && approval.sessionID !== scope.sessionID) return false
  if (approval.taskCode !== undefined && approval.taskCode !== scope.taskCode) return false
  return true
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

  const get = (id: string) =>
    scan().pipe(
      Effect.map((approvals) => approvals.find((item) => item.id === id)),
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

  /** Gate one action: pass on an approved record, otherwise create/reuse a pending approval. */
  const check = (input: CheckApprovalInput) =>
    Effect.gen(function* () {
      const policy = policyFor(input.kind)
      const kind = policy.kind
      const now = input.now ?? Date.now()
      // 单次扫描完成过期结算、approved 匹配、pending 复用/新建；原来最多 5 次全量 scan。
      const approvals = yield* scan()
      yield* expireInPlace(approvals, now)
      const scope = scopeFor(input)
      const approved = approvals.findLast(
        (item) => item.kind === kind && item.status === "approved" && matchesScope(item, scope),
      )
      if (approved) {
        return { allowed: true, kind, approvalId: approved.id, approval: approved, created: false } satisfies ApprovalCheck
      }
      const pending = approvals.find(
        (item) =>
          item.kind === kind && item.status === "pending" && item.expiresAt > now && matchesScope(item, scope),
      )
      if (pending) {
        return { allowed: false, kind, approvalId: pending.id, approval: pending, created: false } satisfies ApprovalCheck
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
      return { allowed: false, kind, approvalId: approval.id, approval, created: true } satisfies ApprovalCheck
    })

  return { directory, scan, list, get, request, expire, decide, findApproved, findPending, check }
}

export type ApprovalStore = ReturnType<typeof createApprovalStore>
