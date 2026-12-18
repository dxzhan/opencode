import { describe, expect, test } from "bun:test"
import { action } from "./updater-action"
import {
  buildLocalAutomationPrompt,
  decodePolicy,
  localAutomationArgs,
  localAutomationDecision,
  localStagedAvailable,
  localUpdateAction,
} from "./updater"

describe("updater", () => {
  test("reads update policy from JSONC", () => {
    expect(decodePolicy('{ // preference\n "update": "notify",\n}')).toBe("notify")
    expect(decodePolicy('{ "update": "disable" }')).toBe("disable")
    expect(decodePolicy('{ "update": "auto" }')).toBe("auto")
    expect(decodePolicy('{ "update": "invalid" }')).toBeUndefined()
  })

  test("maps the v1 update policy", () => {
    expect(decodePolicy('{ "autoupdate": false }')).toBe("disable")
    expect(decodePolicy('{ "autoupdate": "notify" }')).toBe("notify")
    expect(decodePolicy('{ "autoupdate": true }')).toBe("auto")
  })

  test("reports every available release", () => {
    expect(action("1.2.3", "1.2.4", "notify")).toBe("notify")
    expect(action("1.2.3", "1.3.0", "notify")).toBe("notify")
    expect(action("1.2.3", "2.0.0", "notify")).toBe("notify")
    expect(action("1.2.3", "1.2.3", "notify")).toBe("none")
  })

  test("automatically installs every available release when enabled", () => {
    expect(action("1.2.3", "1.2.4", "auto")).toBe("auto")
    expect(action("1.2.3", "1.2.3", "auto")).toBe("none")
  })

  test("skips when updates are disabled", () => {
    expect(action("1.2.3", "1.2.4", "disable")).toBe("none")
  })

  test("reports up-to-date only when versions match", () => {
    expect(action("1.2.3", "1.2.3", "notify")).toBe("none")
  })

  test("local package (official+local build metadata) notifies only when official moves ahead", () => {
    expect(localUpdateAction("2.5.1+local.20261216120641", "2.5.1", "notify")).toBe("none")
    expect(localUpdateAction("2.5.1+local.20261216120641", "2.5.2", "notify")).toBe("notify")
    expect(localUpdateAction("2.5.1+local.20261216120641", "2.5.2", "auto")).toBe("notify")
    expect(localUpdateAction("2.5.1+local.20261216120641", "2.5.2", "disable")).toBe("none")
  })

  test("staged local package is installable only when newer (or same official core rebuild)", () => {
    expect(localStagedAvailable("2.5.2+local.20261216130000", "2.5.1+local.20261216120641")).toBe(true)
    expect(localStagedAvailable("2.5.1+local.20261216130000", "2.5.1+local.20261216120641")).toBe(true)
    expect(localStagedAvailable("2.5.1+local.20261216120641", "2.5.1+local.20261216120641")).toBe(false)
    expect(localStagedAvailable("2.5.0+local.20261216130000", "2.5.1+local.20261216120641")).toBe(false)
    expect(localStagedAvailable("not-a-version", "2.5.1+local.20261216120641")).toBe(false)
  })

  test("local automation prompt merges upstream, builds, packs, e2e, stages, but never deploys", () => {
    const prompt = buildLocalAutomationPrompt({
      sourceDir: "/repo/opencode",
      localVersion: "2.5.1+local.a",
      upstreamVersion: "2.5.1",
      officialVersion: "2.5.2",
      stageDir: "/state/local-update",
    })
    expect(prompt).toContain("git pull official dev")
    expect(prompt).toContain("official 是官方上游")
    expect(prompt).toContain("origin 是本机定制 fork")
    expect(prompt).toContain("git push origin HEAD")
    expect(prompt).toContain("禁止推送到 official")
    expect(prompt).not.toContain("origin/dev")
    expect(prompt).toContain("/repo/opencode/script/sandbox/sandbox.sh build")
    expect(prompt).toContain("/repo/opencode/script/sandbox/sandbox.sh pack")
    expect(prompt).toContain("e2e --scenario workloop")
    expect(prompt).toContain("stage --dir /state/local-update")
    expect(prompt).toContain("禁止运行 sandbox.sh deploy")
    expect(prompt).toContain("2.5.2")
  })

  test("local automation uses an isolated standalone server and retries stale/failed runs within bounds", () => {
    expect(localAutomationArgs("do work")).toEqual(["--standalone", "run", "do work"])
    const base = {
      version: "2.6.3",
      status: "running" as const,
      startedAt: "2026-12-18T00:00:00.000Z",
      log: "/tmp/auto.log",
    }
    expect(
      localAutomationDecision({ existing: undefined, alive: false, now: 1_000, officialVersion: "2.6.3" }),
    ).toEqual({ action: "start", attempts: 1 })
    expect(
      localAutomationDecision({
        existing: { ...base, pid: 10, attempts: 1 },
        alive: true,
        now: 1_000,
        officialVersion: "2.6.3",
      }),
    ).toEqual({ action: "skip", reason: "already-running" })
    // 进程已死但状态仍 running（service 重启/被终止残留）：按失败回收并允许重试
    expect(
      localAutomationDecision({
        existing: { ...base, pid: 10, attempts: 1 },
        alive: false,
        now: 1_000,
        officialVersion: "2.6.3",
      }),
    ).toEqual({ action: "start", attempts: 2 })
    expect(
      localAutomationDecision({
        existing: { ...base, status: "failed", attempts: 1, nextRetryAt: "2026-12-18T00:10:00.000Z" },
        alive: false,
        now: Date.parse("2026-12-18T00:05:00.000Z"),
        officialVersion: "2.6.3",
      }),
    ).toEqual({ action: "skip", reason: "retry-cooldown" })
    expect(
      localAutomationDecision({
        existing: { ...base, status: "failed", attempts: 3, nextRetryAt: "2026-12-18T00:00:00.000Z" },
        alive: false,
        now: Date.parse("2026-12-18T01:00:00.000Z"),
        officialVersion: "2.6.3",
      }),
    ).toEqual({ action: "skip", reason: "previous-failed" })
    expect(
      localAutomationDecision({
        existing: { ...base, status: "succeeded" },
        alive: false,
        now: 1_000,
        officialVersion: "2.6.3",
      }),
    ).toEqual({ action: "skip", reason: "already-succeeded" })
  })

  test("reports when latest is lower (rollback)", () => {
    expect(action("1.2.4", "1.2.3", "notify")).toBe("notify")
  })

  test("accepts strict release version variants", () => {
    expect(action("v1.2.3", " 1.2.4\n", "notify")).toBe("notify")
    expect(action("1.2.3-alpha.1", "1.2.3-alpha.2", "notify")).toBe("notify")
    expect(action("0.0.0-dev-17403", "0.0.0-dev-17403.2", "notify")).toBe("notify")
    expect(action("0.0.0-next-17403", "0.0.0-beta-17404", "notify")).toBe("notify")
    expect(action("1.2.3+old", "1.2.3+new", "notify")).toBe("none")
    expect(action("v1.2.3+old", "1.2.3", "notify")).toBe("none")
  })

  test("preserves strict validity", () => {
    const invalid = [
      "=1.2.3",
      "V1.2.3",
      "1.2",
      "1.2.3.4",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.2.3-01",
      "1.2.3-",
      "1.2.3+",
      "1.2.3-alpha..1",
      "1.2.3_alpha",
      "9007199254740992.0.0",
      "0.9007199254740992.0",
      "0.0.9007199254740992",
    ]
    invalid.forEach((version) => expect(action("1.2.3", version, "notify"), version).toBe("none"))
  })

  test("handles numeric limits without losing precision", () => {
    expect(action("9007199254740991.0.0", "9007199254740991.0.1", "notify")).toBe("notify")
    expect(action("9007199254740990.0.0", "9007199254740991.0.0", "notify")).toBe("notify")
  })

  test("preserves equality for oversized numeric prerelease identifiers", () => {
    expect(action("1.0.0-9007199254740992", "1.0.0-9007199254740993", "notify")).toBe("none")
    expect(action("1.0.0-9007199254740991", "1.0.0-9007199254740992", "notify")).toBe("notify")
  })

  test("rejects versions longer than semver's limit before trimming", () => {
    expect(action("1.2.3", `${" ".repeat(251)}1.2.3`, "notify")).toBe("none")
    expect(action("1.2.3", `1.2.4+${"a".repeat(250)}`, "notify")).toBe("notify")
  })
})
