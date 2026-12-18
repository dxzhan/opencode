import { describe, expect, test } from "bun:test"
import {
  deriveReviewVerdict,
  parseReviewConclusion,
  validateReviewPanel,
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

  test("multi-expert panel validation rejects single expert / duplicate roles / missing full panel", () => {
    const role = (name: ReviewReport["role"], verdict: ReviewReport["verdict"] = "PASS"): ReviewReport =>
      baseReport({ role: name, verdict, findings: verdict === "FAIL" ? [finding()] : [] })
    expect(validateReviewPanel([role("critic")], "multi_expert").ok).toBe(false)
    expect(validateReviewPanel([role("critic"), role("critic"), role("qa-reviewer")], "multi_expert").ok).toBe(false)
    expect(
      validateReviewPanel(
        [role("critic"), role("qa-reviewer"), role("security-reviewer")],
        "multi_expert",
      ),
    ).toMatchObject({ ok: true, value: { verdict: "PASS" } })
    expect(
      validateReviewPanel(
        [role("critic"), role("qa-reviewer"), role("security-reviewer")],
        "full_panel",
      ).ok,
    ).toBe(false)
    const full = [
      "critic",
      "architect-reviewer",
      "product-manager",
      "qa-reviewer",
      "senior-dev",
      "security-reviewer",
    ] as const
    expect(validateReviewPanel(full.map((item) => role(item)), "full_panel")).toMatchObject({
      ok: true,
      value: { verdict: "PASS" },
    })
    expect(
      validateReviewPanel([...full.map((item) => role(item, item === "security-reviewer" ? "UNKNOWN" : "PASS"))], "full_panel"),
    ).toMatchObject({ ok: true, value: { verdict: "UNKNOWN" } })
    expect(
      validateReviewPanel([...full.map((item) => role(item, item === "architect-reviewer" ? "FAIL" : "PASS"))], "full_panel"),
    ).toMatchObject({ ok: true, value: { verdict: "FAIL" } })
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
