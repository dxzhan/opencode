import { describe, expect, test } from "bun:test"
import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import {
  APPROVAL_POLICIES,
  Approval,
  createApprovalStore,
  detectGate,
  policyFor,
} from "../src/approval.js"
import { redactSecrets } from "../src/redact.js"

function memoryStorage() {
  const map = new Map<string, Schema.Json>()
  const storage: StorageDomain = {
    get: (key) => Effect.sync(() => map.get(key)),
    set: (key, value) => Effect.sync(() => void map.set(key, value)),
    remove: (key) => Effect.sync(() => void map.delete(key)),
    scan: (options) =>
      Effect.sync(() => {
        const entries = [...map.entries()]
          .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, options.limit ?? 100)
          .map(([key, value]) => ({ key, value }))
        return { entries }
      }),
  }
  return { map, storage }
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

describe("native approval policy", () => {
  test("matches the five inherited human gates", () => {
    expect(detectGate("git push origin dev")).toBe("git_push")
    expect(detectGate(["rm", "-rf", "build"])).toBe("delete_data")
    expect(detectGate("restore backup.tar")).toBe("restore_backup")
    expect(detectGate("echo password=secret > .env")).toBe("change_secret")
    expect(detectGate("npm install left-pad")).toBe("install_dependency")
    expect(detectGate("echo hello")).toBeUndefined()
    expect(APPROVAL_POLICIES.every((policy) => policy.defaultAction === "deny")).toBe(true)
    expect(policyFor("git_push").ttlMs).toBe(24 * 3600_000)
    expect(() => policyFor("unknown")).toThrow(/E_APPROVAL_KIND_INVALID/)
  })

  test("redacts obvious credentials before persisting", () => {
    expect(redactSecrets("token sk-abcdefghijk and Bearer abc.def password=hunter2")).toBe(
      "token *** and Bearer *** password=***",
    )
  })
})

describe("native approval store", () => {
  test("requests idempotently, decides once, and passes only approved matching scopes", async () => {
    const { storage } = memoryStorage()
    const store = createApprovalStore(storage, "/project")
    const first = await run(
      store.request({
        kind: "git_push",
        action: "git push origin dev",
        reason: "publish branch",
        sessionID: "ses_a",
        now: 1_000,
      }),
    )
    expect(first.created).toBe(true)
    expect(first.approval).toMatchObject({
      kind: "git_push",
      status: "pending",
      defaultAction: "deny",
      requestedAt: 1_000,
      expiresAt: 1_000 + 24 * 3600_000,
    })
    expect(Schema.decodeUnknownSync(Approval)(first.approval)).toEqual(first.approval)

    const duplicate = await run(
      store.request({ kind: "git_push", action: "git push other", sessionID: "ses_a", now: 1_100 }),
    )
    expect(duplicate.created).toBe(false)
    expect(duplicate.approval.id).toBe(first.approval.id)

    const checkPending = await run(store.check({ kind: "git_push", sessionID: "ses_a", now: 1_200 }))
    expect(checkPending).toMatchObject({ allowed: false, created: false, approvalId: first.approval.id })

    const decided = await run(store.decide(first.approval.id, "approve", "ok", 1_300))
    expect(decided).toMatchObject({ status: "approved", decidedBy: "user", decisionNote: "ok" })
    await expect(run(store.decide(first.approval.id, "deny", undefined, 1_400))).rejects.toThrow(
      /E_APPROVAL_DECIDED/,
    )

    expect(await run(store.findApproved("git_push", { sessionID: "ses_a" }))).toMatchObject({ id: decided.id })
    expect(await run(store.findApproved("git_push", { sessionID: "ses_b" }))).toBeUndefined()
    expect((await run(store.check({ kind: "git_push", sessionID: "ses_a", now: 1_500 }))).allowed).toBe(true)
  })

  test("expires pending requests with the default deny action and isolates projects", async () => {
    const { storage } = memoryStorage()
    const one = createApprovalStore(storage, "/project-a")
    const two = createApprovalStore(storage, "/project-b")
    const requested = await run(
      one.request({ kind: "delete_data", action: "rm -rf data", taskCode: "T1", now: 1_000, ttlMs: 500 }),
    )
    expect(await run(two.list())).toEqual([])
    expect(await run(one.expire(1_499))).toEqual([])
    const expired = await run(one.expire(1_500))
    expect(expired).toHaveLength(1)
    expect(expired[0]).toMatchObject({
      id: requested.approval.id,
      status: "denied",
      decidedAt: 1_500,
      decidedBy: "expiry",
      decisionNote: "default=deny",
    })
    expect(await run(one.expire(2_000))).toEqual([])
    expect((await run(one.check({ kind: "delete_data", taskCode: "T1", now: 2_000 }))).allowed).toBe(false)
  })
})
