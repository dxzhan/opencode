import { randomUUID } from "node:crypto"
import type { HarnessLeaseRecord, HarnessLeases } from "../db.js"
import { CodedError } from "./errors.js"

/**
 * workloop tick 的跨进程实例租约与 fencing 控制器。
 *
 * 审计要点（给读代码的大模型）：
 * - 目的：同一项目只允许一个活跃 tick 实例执行扫描/认领，避免多服务进程或插件重入后重复认领。
 * - 假死恢复：租约带 expiresAt；旧实例假死超过 TTL 后，新实例用更高 epoch 接管；旧实例恢复后
 *   调用 renew/verify 会因 owner/epoch 不匹配而失败，必须自停，不能覆盖新实例的心跳/任务状态。
 * - 边界：租约只保证“逻辑互斥 + 可观测”，不替代任务级 leaseExpiresAt（worker 运行超时另由
 *   worker monitor 判断）；不要把 SQLite 租约当作分布式事务或 exactly-once 保证。
 * - 坑点：调用方在真正落库（认领任务、写 heartbeat、写入完成态）前必须再 verify 一次，防止
 *   “检查租约后还没写入就被接管”的窗口；本模块只提供检查，不替调用方兜底。
 * - 待完善点：当前 TTL 是常量，后续可由 loop-project.toml 配置；多项目共享 DB 时按项目 key 隔离。
 */
export const LOOP_LEASE_TTL_MS = 90_000

/** 项目目录 -> 稳定租约键；使用 encodeURIComponent 避免目录里的 `/` 等字符影响审计与定位。 */
export function loopLeaseKey(directory: string): string {
  return `workloop:${encodeURIComponent(directory)}`
}

export interface LoopLeaseEnsureResult {
  readonly acquired: boolean
  readonly lease?: HarnessLeaseRecord
  readonly holder?: HarnessLeaseRecord
}

export interface LoopLeaseSnapshot {
  readonly key: string
  readonly owner: string
  readonly held: boolean
  readonly owned: boolean
  readonly expired: boolean
  readonly holder?: HarnessLeaseRecord
}

export interface LoopLeaseController {
  readonly key: string
  readonly owner: string
  readonly ensure: (now: number, ttlMs?: number) => LoopLeaseEnsureResult
  readonly renew: (now: number, ttlMs?: number) => HarnessLeaseRecord | undefined
  readonly verify: (now?: number) => boolean
  readonly release: () => boolean
  readonly inspect: (now?: number) => LoopLeaseSnapshot
  /** 当前本地持有的租约记录（未持有或被接管时为 undefined）；用于心跳写入 owner/epoch 审计。 */
  readonly current: () => HarnessLeaseRecord | undefined
}

/**
 * 创建某个插件实例的租约控制器。
 * `owner` 默认随机 UUID；测试或多实例模拟时可显式传入不同 owner。
 */
export function createLoopLeaseController(input: {
  readonly leases: HarnessLeases
  readonly directory: string
  readonly owner?: string
}): LoopLeaseController {
  const key = loopLeaseKey(input.directory)
  const owner = input.owner ?? randomUUID()
  let held: HarnessLeaseRecord | undefined

  const validateLeaseWindow = (now: number, ttlMs: number): void => {
    if (!Number.isFinite(now))
      throw new CodedError("E_LOOP_LEASE_INPUT", `租约 now 必须是有限毫秒时间戳：${now}`, 2)
    if (!Number.isFinite(ttlMs) || ttlMs <= 0)
      throw new CodedError("E_LOOP_LEASE_INPUT", `租约 ttlMs 必须是 > 0 的有限数字：${ttlMs}`, 2)
    if (!Number.isFinite(now + ttlMs))
      throw new CodedError("E_LOOP_LEASE_INPUT", `租约到期时间溢出：now=${now} ttlMs=${ttlMs}`, 2)
  }

  const ensure = (now: number, ttlMs = LOOP_LEASE_TTL_MS): LoopLeaseEnsureResult => {
    // 参数必须在任何读写前校验：非法/零 TTL 会产生“拿到即过期”的租约，让两个实例同时认为自己持有。
    validateLeaseWindow(now, ttlMs)
    if (held !== undefined) {
      // 先尝试按 owner+epoch 续期；成功说明仍持有，失败说明已被接管/回收，进入重新竞争。
      const renewed = input.leases.renew(key, owner, held.epoch, now, ttlMs)
      if (renewed !== undefined) {
        held = renewed
        return { acquired: true, lease: renewed }
      }
      held = undefined
    }
    const result = input.leases.acquire(key, owner, now, ttlMs)
    if (result.acquired) {
      held = result.lease
      return { acquired: true, lease: result.lease }
    }
    return { acquired: false, holder: result.holder }
  }

  const renew = (now: number, ttlMs = LOOP_LEASE_TTL_MS) => {
    validateLeaseWindow(now, ttlMs)
    if (held === undefined) return undefined
    const renewed = input.leases.renew(key, owner, held.epoch, now, ttlMs)
    if (renewed === undefined) {
      held = undefined
      return undefined
    }
    held = renewed
    return renewed
  }

  const verify = (now = Date.now()) => {
    if (!Number.isFinite(now)) return false
    if (held === undefined) return false
    const row = input.leases.inspect(key)
    if (row === undefined) {
      held = undefined
      return false
    }
    if (row.owner !== owner || row.epoch !== held.epoch || row.expiresAt <= now) {
      // 租约已被新实例接管或已过期：清空本地句柄，后续调用必须重新 ensure。
      held = undefined
      return false
    }
    held = row
    return true
  }

  const release = () => {
    if (held === undefined) return false
    const released = input.leases.release(key, owner, held.epoch)
    held = undefined
    return released
  }

  const inspect = (now = Date.now()): LoopLeaseSnapshot => {
    const holder = input.leases.inspect(key)
    return {
      key,
      owner,
      held: held !== undefined,
      owned: holder !== undefined && holder.owner === owner && holder.epoch === held?.epoch,
      expired: holder !== undefined && holder.expiresAt <= now,
      ...(holder === undefined ? {} : { holder }),
    }
  }

  const current = () => held

  return { key, owner, ensure, renew, verify, release, inspect, current }
}
