import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openHarnessDbAt } from "../src/db.js"
import { createLoopLeaseController, loopLeaseKey } from "../src/workloop/loop-lease.js"

/**
 * 租约/重入 fencing 测试（给审计者）：
 * - 正样本：同 owner 续期、不同 owner 互斥。
 * - 反向样本：过期后新实例以更高 epoch 接管；旧实例 renew/verify 必须失败；旧实例不能释放新租约。
 * - 重入场景：清理退出会释放租约，新实例可立即接管；DB 重开后租约仍持久化。
 */
describe("workloop loop lease and fencing", () => {
  test("同一 owner 续期、不同 owner 互斥，清理释放后可立即接管", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-loop-lease-"))
    const db = openHarnessDbAt(root)
    try {
      const first = createLoopLeaseController({ leases: db.leases, directory: "/project", owner: "owner-a" })
      const second = createLoopLeaseController({ leases: db.leases, directory: "/project", owner: "owner-b" })
      expect(loopLeaseKey("/project")).toBe("workloop:%2Fproject")

      const acquired = first.ensure(1_000, 500)
      expect(acquired.acquired).toBe(true)
      expect(acquired.lease).toMatchObject({ owner: "owner-a", epoch: 1, acquiredAt: 1_000, expiresAt: 1_500 })
      const busy = second.ensure(1_100, 500)
      expect(busy).toMatchObject({ acquired: false, holder: { owner: "owner-a", epoch: 1 } })
      expect(first.verify(1_200)).toBe(true)
      expect(second.verify(1_200)).toBe(false)

      expect(first.ensure(1_400, 500).lease?.expiresAt).toBe(1_900)
      expect(first.release()).toBe(true)
      expect(second.ensure(1_450, 500)).toMatchObject({ acquired: true, lease: { owner: "owner-b", epoch: 2 } })
    } finally {
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test("过期租约被新实例接管后，旧实例假死恢复也无法续期或释放（fence）", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-loop-lease-"))
    const db = openHarnessDbAt(root)
    try {
      const oldInstance = createLoopLeaseController({ leases: db.leases, directory: "/project", owner: "zombie" })
      const newInstance = createLoopLeaseController({ leases: db.leases, directory: "/project", owner: "new" })
      const lease = oldInstance.ensure(1_000, 100)
      expect(lease.lease?.epoch).toBe(1)

      // 旧实例超过 TTL 未续期（假死），新实例接管并递增 epoch。
      const takeover = newInstance.ensure(1_200, 1_000)
      expect(takeover).toMatchObject({ acquired: true, lease: { owner: "new", epoch: 2, expiresAt: 2_200 } })

      // 旧实例恢复：本地仍拿着旧 epoch，renew/verify 都失败；release 也不能删掉新租约。
      expect(oldInstance.renew(1_300, 1_000)).toBeUndefined()
      expect(oldInstance.verify(1_300)).toBe(false)
      expect(oldInstance.release()).toBe(false)
      expect(newInstance.verify(1_400)).toBe(true)
      expect(db.leases.inspect(loopLeaseKey("/project"))).toMatchObject({ owner: "new", epoch: 2 })
    } finally {
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test("非法租约时间窗口被拒绝且不写入/不破坏已有租约；非有限 verify 失败关闭", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-loop-lease-"))
    const db = openHarnessDbAt(root)
    try {
      const controller = createLoopLeaseController({ leases: db.leases, directory: "/project", owner: "owner-a" })
      for (const [now, ttl] of [
        [1_000, 0],
        [1_000, -5],
        [1_000, Number.NaN],
        [1_000, Number.POSITIVE_INFINITY],
        [Number.NaN, 500],
        [Number.MAX_VALUE, Number.MAX_VALUE],
      ] as const) {
        expect(() => controller.ensure(now, ttl)).toThrow(/E_LOOP_LEASE_INPUT/)
      }
      expect(db.leases.inspect(loopLeaseKey("/project"))).toBeUndefined()
      expect(controller.ensure(1_000, 500)).toMatchObject({ acquired: true, lease: { expiresAt: 1_500 } })
      expect(() => controller.renew(1_100, 0)).toThrow(/E_LOOP_LEASE_INPUT/)
      expect(() => controller.renew(Number.POSITIVE_INFINITY, 500)).toThrow(/E_LOOP_LEASE_INPUT/)
      expect(controller.verify(Number.NaN)).toBe(false)
      expect(controller.verify(1_200)).toBe(true)
      expect(db.leases.inspect(loopLeaseKey("/project"))).toMatchObject({ owner: "owner-a", expiresAt: 1_500 })
    } finally {
      db.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test("租约持久化在 harness.db，重开 DB 后仍由旧 owner 持有直到过期", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-loop-lease-"))
    try {
      const first = openHarnessDbAt(root)
      const oldInstance = createLoopLeaseController({ leases: first.leases, directory: "/project", owner: "old" })
      expect(oldInstance.ensure(1_000, 1_000).acquired).toBe(true)
      first.close()

      const reopened = openHarnessDbAt(root)
      try {
        const other = createLoopLeaseController({ leases: reopened.leases, directory: "/project", owner: "other" })
        expect(other.ensure(1_500, 1_000)).toMatchObject({ acquired: false, holder: { owner: "old", epoch: 1 } })
        expect(other.ensure(2_001, 1_000)).toMatchObject({ acquired: true, lease: { owner: "other", epoch: 2 } })
      } finally {
        reopened.close()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
