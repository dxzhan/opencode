import { describe, expect, test } from "bun:test"
import {
  deriveReviewVerdict,
  parseReviewConclusion,
  validateReviewReport,
  type ReviewFinding,
  type ReviewReport,
} from "../src/review-contract.js"

const baseReport = (overrides: Partial<ReviewReport> = {}): ReviewReport => ({
  role: "security-reviewer",
  findings: [],
  coverage: [{ dimension: "security", status: "PASS", reason: "checked input validation" }],
  verdict: "PASS",
  ...overrides,
})

const finding = (overrides: Partial<ReviewFinding> = {}): ReviewFinding => ({
  severity: "must_fix",
  evidence_status: "confirmed",
  location: "src/a.ts:12",
  claim: "untrusted input reaches shell",
  counterexample: "input `a; echo pwned`",
  evidence: "reproduced with unit test",
  recommendation: "use argv array instead of shell string",
  overlap_roles: [],
  ...overrides,
})

describe("mechanical review contract", () => {
  test("validates structured review-json and rejects prose/malformed/invalid enum", () => {
    const text = "findings...\n```review-json\n" + JSON.stringify(baseReport()) + "\n```"
    const parsed = parseReviewConclusion(text)
    expect(parsed.ok).toBe(true)
    expect(parseReviewConclusion("no findings, looks good").ok).toBe(false)
    expect(
      validateReviewReport({
        ...baseReport(),
        findings: [{ ...finding(), severity: "critical" }],
      }).ok,
    ).toBe(false)
    expect(
      validateReviewReport({
        ...baseReport(),
        coverage: [],
      }).ok,
    ).toBe(false)
  })

  test("rejects blocker/must_fix without confirmed/strong evidence and rejects verdict mismatch", () => {
    const unproven = validateReviewReport(
      baseReport({
        findings: [finding({ evidence_status: "insufficient_evidence", severity: "blocker" })],
        verdict: "PASS",
      }),
    )
    expect(unproven.ok).toBe(false)
    if (!unproven.ok) expect(unproven.error).toContain("需要 confirmed/strongly_supported")

    const mismatch = validateReviewReport(
      baseReport({
        findings: [finding()],
        verdict: "PASS",
      }),
    )
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.error).toContain("固定规则推导 FAIL")
  })

  test("derives fixed-rule verdicts for pass, fail, unknown, skip", () => {
    expect(deriveReviewVerdict([], [{ status: "PASS" }])).toBe("PASS")
    expect(deriveReviewVerdict([finding()], [{ status: "PASS" }])).toBe("FAIL")
    expect(deriveReviewVerdict([], [{ status: "UNKNOWN" }])).toBe("UNKNOWN")
    expect(
      deriveReviewVerdict(
        [finding({ severity: "should_fix", evidence_status: "insufficient_evidence" })],
        [{ status: "PASS" }],
      ),
    ).toBe("UNKNOWN")
    expect(deriveReviewVerdict([], [{ status: "SKIP" }])).toBe("SKIP")
    expect(
      deriveReviewVerdict([finding({ severity: "blocker", evidence_status: "rejected" })], [{ status: "PASS" }]),
    ).toBe("PASS")
  })

  test("accepts whole JSON without fence and normalizes trimmed fields", () => {
    const parsed = parseReviewConclusion(
      JSON.stringify(
        baseReport({
          findings: [finding({ location: " src/a.ts:12 " })],
          verdict: "FAIL",
        }),
      ),
    )
    expect(parsed.ok).toBe(true)
    if (parsed.ok) expect(parsed.value.findings[0]?.location).toBe("src/a.ts:12")
  })
})
