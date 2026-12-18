/**
 * 评审/团队/评估统一契约的机械校验层（与 `~/.ai/shared/contract.md` 对齐）。
 *
 * 目的：把原先仅靠 prompt 自律的枚举、证据状态、严重度与固定规则 verdict 落成可执行校验：
 * - 非法名称/枚举/缺字段/无证据却标 blocker/must_fix/声明 verdict 与规则推导不一致 => 直接拒绝；
 * - 评审工具 collect/run 收到不符合契约的输出时标 failed，不伪装 completed；
 * - 规则集中在此模块，agent/skill 只引用同一契约名，防止多套口径漂移。
 */
export const REVIEW_ROLE_IDS = [
  "critic",
  "architect-reviewer",
  "product-manager",
  "qa-reviewer",
  "senior-dev",
  "security-reviewer",
] as const
export type ReviewRoleId = (typeof REVIEW_ROLE_IDS)[number]

export const TEAM_ROLE_IDS = ["lead", "researcher", "reviewer", "worker", "verifier"] as const
export type TeamRoleId = (typeof TEAM_ROLE_IDS)[number]

export const FINDING_SEVERITIES = ["blocker", "must_fix", "should_fix", "suggestion", "info"] as const
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number]

export const EVIDENCE_STATUSES = [
  "confirmed",
  "strongly_supported",
  "insufficient_evidence",
  "rejected",
] as const
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number]

export const SOURCE_LEVELS = ["verified", "single_sample", "external", "experience"] as const
export type SourceLevel = (typeof SOURCE_LEVELS)[number]

export const VERDICTS = ["PASS", "FAIL", "SKIP", "UNKNOWN"] as const
export type Verdict = (typeof VERDICTS)[number]

export const TASK_OUTCOMES = ["done", "partial", "blocked", "failed", "unknown"] as const
export type TaskOutcome = (typeof TASK_OUTCOMES)[number]

export const WORKTREE_MODES = ["readonly-detached", "branch-write"] as const
export type WorktreeMode = (typeof WORKTREE_MODES)[number]

export const REVIEW_DEPTHS = ["multi_expert", "full_panel"] as const
export type ReviewDepth = (typeof REVIEW_DEPTHS)[number]

/** 机械阈值：自进化/重大变动至少 multi_expert（≥3 独立专家）；架构/核心/安全/评估器必须 full_panel（6 专家全员）。 */
export const MIN_REVIEW_ROLES_BY_DEPTH: Readonly<Record<ReviewDepth, number>> = {
  multi_expert: 3,
  full_panel: REVIEW_ROLE_IDS.length,
}

export interface ReviewFinding {
  readonly id?: string
  readonly severity: FindingSeverity
  readonly evidence_status: EvidenceStatus
  readonly location: string
  readonly claim: string
  readonly counterexample: string
  readonly evidence: string
  readonly recommendation: string
  readonly overlap_roles?: ReadonlyArray<string>
  readonly source_level?: SourceLevel
}

export interface ReviewCoverageItem {
  readonly dimension: string
  readonly status: Verdict
  readonly reason?: string
}

export interface ReviewReport {
  readonly role: string
  readonly findings: ReadonlyArray<ReviewFinding>
  readonly coverage: ReadonlyArray<ReviewCoverageItem>
  readonly verdict: Verdict
}

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const inSet = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value)

function validateFinding(raw: unknown, index: number): ParseResult<ReviewFinding> {
  if (!isRecord(raw)) return { ok: false, error: `findings[${index}] 不是对象` }
  if (!inSet(FINDING_SEVERITIES, raw.severity))
    return { ok: false, error: `findings[${index}].severity 非法：${String(raw.severity)}` }
  if (!inSet(EVIDENCE_STATUSES, raw.evidence_status))
    return { ok: false, error: `findings[${index}].evidence_status 非法：${String(raw.evidence_status)}` }
  for (const key of ["location", "claim", "counterexample", "evidence", "recommendation"] as const) {
    if (!nonEmpty(raw[key])) return { ok: false, error: `findings[${index}].${key} 不能为空` }
  }
  if (
    (raw.severity === "blocker" || raw.severity === "must_fix") &&
    raw.evidence_status !== "confirmed" &&
    raw.evidence_status !== "strongly_supported"
  ) {
    return {
      ok: false,
      error: `findings[${index}] 严重度 ${raw.severity} 需要 confirmed/strongly_supported 证据（当前 ${raw.evidence_status}）`,
    }
  }
  if (raw.overlap_roles !== undefined) {
    if (!Array.isArray(raw.overlap_roles) || raw.overlap_roles.some((item) => typeof item !== "string"))
      return { ok: false, error: `findings[${index}].overlap_roles 必须是字符串数组` }
  }
  if (raw.source_level !== undefined && !inSet(SOURCE_LEVELS, raw.source_level)) {
    return { ok: false, error: `findings[${index}].source_level 非法：${String(raw.source_level)}` }
  }
  return {
    ok: true,
    value: {
      ...(nonEmpty(raw.id) ? { id: raw.id.trim() } : {}),
      severity: raw.severity,
      evidence_status: raw.evidence_status,
      location: String(raw.location).trim(),
      claim: String(raw.claim).trim(),
      counterexample: String(raw.counterexample).trim(),
      evidence: String(raw.evidence).trim(),
      recommendation: String(raw.recommendation).trim(),
      ...(raw.overlap_roles === undefined ? {} : { overlap_roles: [...(raw.overlap_roles as ReadonlyArray<string>)] }),
      ...(raw.source_level === undefined ? {} : { source_level: raw.source_level }),
    },
  }
}

/** 固定规则推导 review verdict（不以模型票数/自信措辞决定）。 */
export function deriveReviewVerdict(
  findings: ReadonlyArray<ReviewFinding>,
  coverage: ReadonlyArray<Pick<ReviewCoverageItem, "status">>,
): Verdict {
  const blocker = findings.some(
    (item) =>
      (item.severity === "blocker" || item.severity === "must_fix") &&
      (item.evidence_status === "confirmed" || item.evidence_status === "strongly_supported"),
  )
  if (blocker) return "FAIL"
  if (coverage.some((item) => item.status === "FAIL")) return "FAIL"
  if (coverage.some((item) => item.status === "UNKNOWN")) return "UNKNOWN"
  if (findings.some((item) => item.evidence_status === "insufficient_evidence")) return "UNKNOWN"
  if (coverage.length > 0 && coverage.every((item) => item.status === "SKIP")) return "SKIP"
  return "PASS"
}

export function validateReviewReport(raw: unknown): ParseResult<ReviewReport> {
  if (!isRecord(raw)) return { ok: false, error: "report 不是对象" }
  if (!nonEmpty(raw.role)) return { ok: false, error: "role 不能为空" }
  if (!Array.isArray(raw.findings)) return { ok: false, error: "findings 必须是数组" }
  if (!Array.isArray(raw.coverage) || raw.coverage.length === 0)
    return { ok: false, error: "coverage 必须是非空数组（含未覆盖声明）" }
  const findings: ReviewFinding[] = []
  for (let index = 0; index < raw.findings.length; index += 1) {
    const parsed = validateFinding(raw.findings[index], index)
    if (!parsed.ok) return parsed
    findings.push(parsed.value)
  }
  const coverage: ReviewCoverageItem[] = []
  for (let index = 0; index < raw.coverage.length; index += 1) {
    const item = raw.coverage[index]
    if (!isRecord(item)) return { ok: false, error: `coverage[${index}] 不是对象` }
    if (!nonEmpty(item.dimension)) return { ok: false, error: `coverage[${index}].dimension 不能为空` }
    if (!inSet(VERDICTS, item.status))
      return { ok: false, error: `coverage[${index}].status 非法：${String(item.status)}` }
    coverage.push({
      dimension: item.dimension.trim(),
      status: item.status,
      ...(nonEmpty(item.reason) ? { reason: item.reason.trim() } : {}),
    })
  }
  if (!inSet(VERDICTS, raw.verdict)) return { ok: false, error: `verdict 非法：${String(raw.verdict)}` }
  const expected = deriveReviewVerdict(findings, coverage)
  if (raw.verdict !== expected) {
    return { ok: false, error: `verdict=${raw.verdict} 与固定规则推导 ${expected} 不一致` }
  }
  return { ok: true, value: { role: raw.role.trim(), findings, coverage, verdict: raw.verdict } }
}

/**
 * 从最终回复提取 ```review-json 代码块（或整段 JSON）并按契约校验。
 * 未找到/非法 JSON => 返回错误，调用方必须把评审结果视为未完成而不是"无发现/成功"。
 */
/**
 * 多专家评审面板机械校验（供 Harness 自进化/重大/架构变动门禁使用）：
 * - 角色必须是契约固定 ID、不得重复/冒名；
 * - multi_expert 至少 3 个独立专家；full_panel 必须 6 个专家全部覆盖；
 * - 汇总 verdict 固定规则：任一 FAIL => FAIL；否则任一 UNKNOWN => UNKNOWN；全 SKIP => SKIP；否则 PASS。
 * 未达人数/缺角色/重复角色/非法报告直接拒绝，不把单人或不足覆盖伪装为多专家评审。
 */
export function validateReviewPanel(
  reports: ReadonlyArray<ReviewReport>,
  depth: ReviewDepth,
): ParseResult<{ readonly depth: ReviewDepth; readonly roles: ReadonlyArray<ReviewRoleId>; readonly verdict: Verdict }> {
  if (!inSet(REVIEW_DEPTHS, depth)) return { ok: false, error: `review_depth 非法：${String(depth)}` }
  const roles: ReviewRoleId[] = []
  for (const report of reports) {
    if (!inSet(REVIEW_ROLE_IDS, report.role)) return { ok: false, error: `未知评审角色：${report.role}` }
    if (roles.includes(report.role)) return { ok: false, error: `评审角色重复：${report.role}` }
    roles.push(report.role)
  }
  const required = MIN_REVIEW_ROLES_BY_DEPTH[depth]
  if (roles.length < required) {
    return { ok: false, error: `review_depth=${depth} 至少需要 ${required} 个独立评审专家，当前 ${roles.length}` }
  }
  if (depth === "full_panel" && !REVIEW_ROLE_IDS.every((role) => roles.includes(role))) {
    return { ok: false, error: `full_panel 必须覆盖全部角色：${REVIEW_ROLE_IDS.join(", ")}` }
  }
  const verdict: Verdict = reports.some((report) => report.verdict === "FAIL")
    ? "FAIL"
    : reports.some((report) => report.verdict === "UNKNOWN")
      ? "UNKNOWN"
      : reports.every((report) => report.verdict === "SKIP")
        ? "SKIP"
        : "PASS"
  return { ok: true, value: { depth, roles, verdict } }
}

export function parseReviewConclusion(text: string): ParseResult<ReviewReport> {
  const trimmed = text.trim()
  const match = /```(?:review-json|json)\s*\n([\s\S]*?)\n```/i.exec(trimmed)
  const candidate = match?.[1]?.trim() ?? (trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed : undefined)
  if (candidate === undefined) return { ok: false, error: "缺少结构化 review-json 输出块（不得只用散文结论）" }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch (error) {
    return { ok: false, error: `review-json 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  return validateReviewReport(parsed)
}
