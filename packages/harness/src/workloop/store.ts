import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect } from "effect"
import { CodedError } from "./errors.js"
import { DEFAULT_WORKER_LEASE_MS } from "./lease.js"
import { decodeTask, isAutoTaskOrigin, type Candidate, type StageEvidence, type Task, type TaskStatus } from "./model.js"
import { normalizeOwnership } from "./worktree.js"

/**
 * 原生 workloop 任务存储（基于 StorageDomain 的 KV 语义，落在 harness.db 的 harness_state）。
 *
 * 审计导览（重要不变量/边界）：
 * - 隔离：key 前缀 `harness/workloop/<encodeURIComponent(directory)>/task/`，不同项目互不可见。
 * - DAG：add/update 会校验依赖存在、无自依赖、无环；ready/claimNext 只认所有前置 done 的 pending。
 * - 失败传播：任何任务进入 blocked/cancelled/skipped，会递归把其 pending 后继标 skipped
 *   （blockedReason=upstream_failed:<code>），避免后继永远占位 pending；add/update 把依赖指向失败上游
 *   时同样立即标 skipped 并向下传播；skipped 可手动 retry。
 * - 旧快照保护：Task.revision 在认领/重排/重试/取消/终态等生命周期迁移时递增；update/requeueTask/
 *   blockTask 落库前按 id 读取当前持久化任务并核对状态与 revision，旧执行快照（即使同为 running）
 *   返回 E_WORKLOOP_STALE；update 对同一执行内的 metadata patch 基于最新持久化任务合并，避免旧字段
 *   回滚并发更新。同一个执行身份下旧快照仍可合并普通字段（如 priority/title），但不得跨状态/重排覆盖。
 * - 状态迁移边界：retry 只允许 blocked/cancelled/skipped；blockTask/requeueTask 拒绝 done/cancelled/
 *   skipped 终态；claimNext 校验租约参数与任务新鲜度后才写 running，避免旧快照或非法参数破坏状态机。
 * - 候选四要素机械门禁：`origin` 以 `workloop:` 开头时必须带完整 candidate，缺项直接拒绝。
 * - 认领：claimNext 写 running/attempts+1/leaseExpiresAt/heartbeatAt/workerPhase=dispatched，并清掉上一轮
 *   session/stalledSince/blockedReason/nextAutoAt；保留 recoveryAttempts 等审计字段。
 * - 重试/重派：requeueTask 保留证据（由调用方给出）并清 session/lease；blockTask 写终态原因与证据；
 *   retry 手动重置 attempts 与调度字段，但保留已通过阶段证据（后续跳过 pass 阶段）。
 * - 坑点/待完善：
 *   * 没有跨 key 事务：scan 后写多个 key 期间若进程崩溃可能部分更新；由单项目串行 tick + 幂等重试兜底，
 *     但多进程并发写同一项目仍主要依赖 plugin 的跨进程 loop lease，不是存储层 CAS。
 *   * `reconcile` 是崩溃/部分写入的恢复入口：重算上游失败传播（幂等）并返回无法解码的损坏 key，
 *     tick 每拍调用它，避免“blocked 已落盘但后继 skipped 没写成功”留下永久 pending。
 *   * 损坏任务记录不会被静默伪装成不存在：scan 仍只返回可解码任务，但 reconcile 会显式返回
 *     `invalidKeys` 供 plugin 告警/通知，便于审计与人工修复。
 *   * `update` 允许任意 patch 改状态；生产路径应走 claimNext/requeueTask/blockTask/retry/cancel。
 */

export interface AddTaskInput {
  readonly code: string
  readonly title?: string
  readonly brief: string
  readonly origin?: string
  /** 自动候选准入四要素；`origin` 以 workloop: 开头时必填且四项非空。 */
  readonly candidate?: Candidate
  readonly priority?: number
  readonly dependsOn?: ReadonlyArray<string>
  readonly agent?: string
  readonly model?: string
  /** worktree 内可写相对路径/glob（worker guard 机械拒绝 ownership 之外写入）。 */
  readonly ownership?: ReadonlyArray<string>
  readonly maxAttempts?: number
}

const prefixFor = (directory: string) => `harness/workloop/${encodeURIComponent(directory)}/task/`
const keyFor = (directory: string, id: string) => `${prefixFor(directory)}${id}`

function drop<T extends object, K extends keyof T>(obj: T, ...keys: K[]): Omit<T, K> {
  const copy = { ...obj } as Record<string, unknown>
  for (const key of keys) delete copy[String(key)]
  return copy as Omit<T, K>
}

const failedStatuses = new Set<TaskStatus>(["blocked", "cancelled", "skipped"])
const terminalStatuses = new Set<TaskStatus>(["done", "cancelled", "skipped"])
const revisionOf = (task: Pick<Task, "revision">): number => task.revision ?? 0

/**
 * 纯函数：从任务快照选出 ready 任务。
 * 排序强约束：**用户任务永远优先于自动补货任务**（`workloop:*`），同类内再按
 * priority desc、createdAt asc、id 字典序；避免自动门禁任务 priority=95 抢占用户亲手提交的任务。
 * 依赖状态映射只构建一次，避免原来在 filter 内为每个任务重复建 Map 的 O(n²) 开销。
 */
export function selectReadyTasks(tasks: ReadonlyArray<Task>, now = Date.now()): Task[] {
  const byCode = new Map(tasks.map((task) => [task.code, task] as const))
  const classRank = (task: Pick<Task, "origin">) => (isAutoTaskOrigin(task.origin) ? 1 : 0)
  return tasks
    .filter((task) => {
      if (task.status !== "pending") return false
      if (task.nextAutoAt !== undefined && task.nextAutoAt > now) return false
      return task.dependsOn.every((dep) => byCode.get(dep)?.status === "done")
    })
    .sort(
      (a, b) =>
        classRank(a) - classRank(b) ||
        b.priority - a.priority ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    )
}

/**
 * 纯函数：一次反向邻接表 + 队列求出所有需要因上游失败而 skipped 的 pending 任务。
 * 原实现每轮重建 Map 并全表扫描到不动点，深度依赖链在逆序存储下是 O(n²)；
 * 这里每个任务/依赖边只处理常数次，同时保留“dependsOn 声明顺序中的第一个失败上游”作为 blockedReason。
 */
export function findUpstreamSkips(tasks: ReadonlyArray<Task>, now: number): Task[] {
  const statusByCode = new Map(tasks.map((task) => [task.code, task.status] as const))
  const dependentsByCode = new Map<string, number[]>()
  const missingDependencyCodes: string[] = []
  const missingSeen = new Set<string>()
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]!
    if (task.status !== "pending") continue
    for (const dep of task.dependsOn) {
      const dependents = dependentsByCode.get(dep)
      if (dependents === undefined) dependentsByCode.set(dep, [index])
      else dependents.push(index)
      // 依赖目标不在可解码任务快照中（被删除/损坏/目录不匹配）与失败上游等价：
      // pending 任务永远无法满足 done 前置条件，必须机械标 skipped 而不是永久卡在 pending。
      if (!statusByCode.has(dep) && !missingSeen.has(dep)) {
        missingSeen.add(dep)
        missingDependencyCodes.push(dep)
      }
    }
  }

  const skippedIndexes = new Set<number>()
  const queue: string[] = []
  for (const task of tasks) {
    if (failedStatuses.has(task.status)) queue.push(task.code)
  }
  queue.push(...missingDependencyCodes)
  const processedCodes = new Set<string>()
  while (queue.length > 0) {
    const code = queue.pop()!
    if (processedCodes.has(code)) continue
    processedCodes.add(code)
    const dependents = dependentsByCode.get(code)
    if (dependents === undefined) continue
    for (const index of dependents) {
      if (skippedIndexes.has(index)) continue
      skippedIndexes.add(index)
      const skippedCode = tasks[index]!.code
      statusByCode.set(skippedCode, "skipped")
      queue.push(skippedCode)
    }
  }

  const skipped: Task[] = []
  for (let index = 0; index < tasks.length; index += 1) {
    if (!skippedIndexes.has(index)) continue
    const task = tasks[index]!
    const upstream = task.dependsOn.find((dep) => {
      const status = statusByCode.get(dep)
      return status === undefined || failedStatuses.has(status)
    })
    if (upstream === undefined) continue
    skipped.push({
      ...drop(task, "nextAutoAt", "blockedReason"),
      status: "skipped",
      revision: revisionOf(task) + 1,
      blockedReason: `upstream_failed:${upstream}`,
      finishedAt: now,
      updatedAt: now,
    })
  }
  return skipped
}

/**
 * 纯函数：上游恢复为 done 后，找出可自动解除 `upstream_failed:*` 的 skipped 任务。
 * 边界：只恢复因上游失败被机械跳过、且所有 dependsOn 均存在并已 done 的任务；
 * 其它原因 skipped（或上游仍失败/仅 pending/running）绝不自动恢复；恢复后状态回到 pending、revision+1，
 * 清除 blockedReason/finishedAt/nextAutoAt，保证下游仍等待其真正完成而不是跳过它。
 */
export function findUpstreamRestores(tasks: ReadonlyArray<Task>, now: number): Task[] {
  const statusByCode = new Map(tasks.map((task) => [task.code, task.status] as const))
  const restored: Task[] = []
  for (const task of tasks) {
    if (task.status !== "skipped" || task.blockedReason?.startsWith("upstream_failed:") !== true) continue
    if (task.dependsOn.length === 0) continue
    if (!task.dependsOn.every((dep) => statusByCode.get(dep) === "done")) continue
    restored.push({
      ...drop(task, "blockedReason", "finishedAt", "nextAutoAt"),
      status: "pending",
      revision: revisionOf(task) + 1,
      updatedAt: now,
    })
  }
  return restored
}

export interface WorkloopReconcileResult {
  /** 修正上游失败传播/恢复后的完整任务快照（含本次新标 skipped 与恢复 pending 的任务），可直接供 tick 使用。 */
  readonly tasks: Task[]
  readonly skipped: Task[]
  /** 上游恢复为 done 后自动解除 upstream_failed.skip 的任务（revision+1，清 blockedReason/finishedAt）。 */
  readonly restored: Task[]
  /** 无法解码或目录不匹配的 task key：显式暴露给调用方告警，不静默当作不存在。 */
  readonly invalidKeys: string[]
}

/** 工具执行前 worker guard 所需的 running worker 最小投影（避免每次工具调用全量解码任务池）。 */
export interface RunningWorkerTask {
  readonly id: string
  readonly code: string
  readonly status: "running"
  readonly sessionID: string
  readonly createdAt: number
}

interface RunningWorkerIndexRecord {
  readonly id: string
  readonly code: string
  readonly sessionID: string
  readonly createdAt: number
}

function decodeRunningWorkerIndex(raw: unknown): RunningWorkerIndexRecord | undefined {
  if (typeof raw !== "string") return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed === null || typeof parsed !== "object") return undefined
    const record = parsed as Record<string, unknown>
    if (
      typeof record.id !== "string" ||
      typeof record.code !== "string" ||
      typeof record.sessionID !== "string" ||
      typeof record.createdAt !== "number" ||
      !Number.isFinite(record.createdAt)
    )
      return undefined
    return {
      id: record.id,
      code: record.code,
      sessionID: record.sessionID,
      createdAt: record.createdAt,
    }
  } catch {
    return undefined
  }
}

const runningWorkerIndexRecord = (task: Task): RunningWorkerIndexRecord | undefined =>
  task.status === "running" && task.sessionID !== undefined
    ? { id: task.id, code: task.code, sessionID: task.sessionID, createdAt: task.createdAt }
    : undefined

export function createWorkloopStore(storage: StorageDomain, directory: string) {
  const prefix = prefixFor(directory)
  const directoryPrefix = prefix.slice(0, -"task/".length)
  const runningPrefix = `${directoryPrefix}running/`
  const runningIndexMarkerKey = `${directoryPrefix}worker-index-v1`
  const runningIndexKey = (id: string) => `${runningPrefix}${id}`

  const inspect = () =>
    Effect.gen(function* () {
      const tasks: Task[] = []
      const invalidKeys: string[] = []
      let after: string | undefined
      while (true) {
        const page = yield* storage.scan({ prefix, after, limit: 500 })
        for (const entry of page.entries) {
          if (typeof entry.value !== "string") {
            invalidKeys.push(entry.key)
            continue
          }
          const task = decodeTask(entry.value)
          // 项目隔离防御：即使 key 前缀因损坏/误写落入本项目命名空间，payload.directory 与当前
          // store 目录不一致的记录也绝不返回，避免其它工作目录的数据泄漏进当前项目的 tool/TUI/调度。
          if (task._tag !== "Some" || task.value.directory !== directory) {
            invalidKeys.push(entry.key)
            continue
          }
          tasks.push(task.value)
        }
        if (page.next === undefined) return { tasks, invalidKeys }
        after = page.next
      }
    })

  const scan = () => inspect().pipe(Effect.map((result) => result.tasks))

  /**
   * 写任务时同步维护 running 索引：
   * - 进入/保持在 running 且带 sessionID：先写索引再写任务，崩溃窗口也只留下保守的 stale 拦截记录；
   * - 其它状态：先写任务再删索引，崩溃窗口最多留下不会放行的旧索引，不会漏拦正在运行的 worker。
   * - 已知上一条持久化任务（previous）时，running 索引投影未变化就跳过重复索引写：
   *   tick 心跳只改 lastProbeAt/heartbeatAt 等字段，索引里的 id/code/sessionID/createdAt 不变，
   *   避免每个 running worker 每拍多写一条无意义的索引记录。
   */
  const write = (task: Task, previous?: Task) =>
    Effect.gen(function* () {
      // 写前 schema 校验：任何非法状态/NaN/缺字段/不可序列化值都在落盘前拒绝，避免写坏记录后下次 scan 变成 invalidKey。
      let encoded: string
      try {
        encoded = JSON.stringify(task)
      } catch (error) {
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_INPUT",
            `任务记录无法序列化，拒绝写入：${task.code}（${error instanceof Error ? error.message : String(error)}）`,
            2,
          ),
        )
      }
      const validated = decodeTask(encoded)
      if (validated._tag !== "Some")
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", `任务记录不符合 schema，拒绝写入：${task.code}`, 2),
        )
      const record = runningWorkerIndexRecord(task)
      if (record !== undefined) {
        const previousRecord = previous === undefined ? undefined : runningWorkerIndexRecord(previous)
        const unchanged =
          previousRecord !== undefined &&
          previousRecord.id === record.id &&
          previousRecord.code === record.code &&
          previousRecord.sessionID === record.sessionID &&
          previousRecord.createdAt === record.createdAt
        if (!unchanged) yield* storage.set(runningIndexKey(task.id), JSON.stringify(record))
        yield* storage.set(keyFor(directory, task.id), encoded)
        return
      }
      yield* storage.set(keyFor(directory, task.id), encoded)
      yield* storage.remove(runningIndexKey(task.id))
    })

  /**
   * 仅返回运行中的 worker 任务（含 sessionID），供工具执行前 guard 使用。
   * 索引存在标记时只扫描 `running/` 前缀；升级前/直接写入的旧记录在首次调用时懒回填一次
   * （全量 scan + 重建索引 + 写标记），之后每次工具调用不再解码/排序整个任务池。
   */
  const listRunningWorkers = () =>
    Effect.gen(function* () {
      const marker = yield* storage.get(runningIndexMarkerKey)
      if (marker === true) {
        const running: RunningWorkerTask[] = []
        let after: string | undefined
        let needsRebuild = false
        while (true) {
          const page = yield* storage.scan({ prefix: runningPrefix, after, limit: 500 })
          for (const entry of page.entries) {
            const record = decodeRunningWorkerIndex(entry.value)
            if (record === undefined) {
              // 索引记录本身损坏/不可解码：不能静默漏掉可能仍在 running 的 worker，
              // 清标记后走一次全量重建，以任务记录为唯一真源。
              needsRebuild = true
              continue
            }
            const task = yield* readStoredTask(record.id)
            const actual = task === undefined ? undefined : runningWorkerIndexRecord(task)
            if (actual === undefined) {
              // 索引残留指向已结束/已删除任务（例如终态写后删索引前崩溃）：删除陈旧索引。
              yield* storage.remove(entry.key)
              continue
            }
            if (
              actual.id !== record.id ||
              actual.code !== record.code ||
              actual.sessionID !== record.sessionID ||
              actual.createdAt !== record.createdAt
            ) {
              // 部分写入/崩溃窗口导致索引与任务不一致（例如索引已写新 session、任务仍是旧 session）：
              // 以任务真源修复索引并返回真实 running worker，避免 guard 放行真正在跑的旧 session。
              yield* storage.set(runningIndexKey(actual.id), JSON.stringify(actual))
            }
            running.push({
              id: actual.id,
              code: actual.code,
              status: "running",
              sessionID: actual.sessionID,
              createdAt: actual.createdAt,
            })
          }
          if (page.next === undefined) break
          after = page.next
        }
        if (!needsRebuild) {
          return running.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        }
        yield* storage.remove(runningIndexMarkerKey)
      }
      // 首次懒回填或索引损坏重建：旧数据/测试直接写入的 task key 也保证不漏拦（安全性优先于一次性开销）。
      const tasks = (yield* scan())
        .filter((task) => task.status === "running" && task.sessionID !== undefined)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      const runningIds = new Set(tasks.map((task) => task.id))
      let after: string | undefined
      while (true) {
        const page = yield* storage.scan({ prefix: runningPrefix, after, limit: 500 })
        for (const entry of page.entries) {
          const id = entry.key.slice(runningPrefix.length)
          if (!runningIds.has(id)) yield* storage.remove(entry.key)
        }
        if (page.next === undefined) break
        after = page.next
      }
      for (const task of tasks) {
        const record = runningWorkerIndexRecord(task)
        if (record !== undefined) yield* storage.set(runningIndexKey(task.id), JSON.stringify(record))
      }
      yield* storage.set(runningIndexMarkerKey, true)
      return tasks.map((task) => ({
        id: task.id,
        code: task.code,
        status: "running" as const,
        sessionID: task.sessionID as string,
        createdAt: task.createdAt,
      }))
    })

  /**
   * 按 id 读取当前持久化任务（单 key get，不触发全量 scan）。
   * 状态迁移前用它做新鲜度校验：调用方内存里可能是长时间异步（pipeline/session probe）前的旧快照，
   * 若另一个进程/控制面已经把任务取消/完成/重排，旧快照不得用 update/requeue/block 覆盖新状态。
   */
  const readStoredTask = (id: string) =>
    storage.get(keyFor(directory, id)).pipe(
      Effect.map((value) => {
        if (typeof value !== "string") return undefined
        const decoded = decodeTask(value)
        if (decoded._tag !== "Some" || decoded.value.directory !== directory) return undefined
        return decoded.value
      }),
    )

  /**
   * 按 sessionID 查找当前 running worker 的完整任务：
   * 走已维护的 running 索引定位候选（通常只有 0~1 条），再单 key 读取任务并二次校验状态/会话，
   * 避免每次 session 事件都全量解码整个任务池。索引懒回填保证旧数据/直接写入记录同样可查到；
   * 排序沿用 listRunningWorkers（createdAt asc, id asc），与原 list().find 的首个匹配语义一致。
   */
  const findRunningTaskBySession = (sessionID: string) =>
    Effect.gen(function* () {
      const workers = yield* listRunningWorkers()
      for (const worker of workers) {
        if (worker.sessionID !== sessionID) continue
        const task = yield* readStoredTask(worker.id)
        if (task !== undefined && task.status === "running" && task.sessionID === sessionID) return task
      }
      return undefined
    })

  /**
   * 旧快照保护：必须同时满足“仍存在 + 状态相同 + revision 相同”；对 running 还核对执行归属
   * （sessionID/startedAt），兼容升级前没有 revision 的旧记录。任何一项不符都拒绝写入，
   * 避免旧执行（旧 session/旧 attempts）在同一状态重新认领后覆盖新执行。
   */
  const assertFreshTask = (task: Task) =>
    readStoredTask(task.id).pipe(
      Effect.flatMap((stored) => {
        if (stored === undefined)
          return Effect.fail(
            new CodedError("E_WORKLOOP_STALE", `任务已不存在或已被并发删除：${task.code}`, 1),
          )
        if (stored.status !== task.status)
          return Effect.fail(
            new CodedError(
              "E_WORKLOOP_STALE",
              `任务状态已变化（快照 ${task.status}，当前 ${stored.status}）：${task.code}`,
              1,
            ),
          )
        if (revisionOf(stored) !== revisionOf(task))
          return Effect.fail(
            new CodedError(
              "E_WORKLOOP_STALE",
              `任务执行版本已变化（快照 rev ${revisionOf(task)}，当前 rev ${revisionOf(stored)}）：${task.code}`,
              1,
            ),
          )
        if (
          task.status === "running" &&
          (stored.sessionID !== task.sessionID || stored.startedAt !== task.startedAt)
        )
          return Effect.fail(
            new CodedError(
              "E_WORKLOOP_STALE",
              `任务执行归属已变化（快照 session=${task.sessionID ?? "none"}，当前 session=${stored.sessionID ?? "none"}）：${task.code}`,
              1,
            ),
          )
        return Effect.void
      }),
    )

  const list = () => scan().pipe(Effect.map((tasks) => tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))))

  /**
   * 失败上游传播：把依赖 blocked/cancelled/skipped 的 pending 任务标 skipped。
   * 边界：只处理 pending；running/done 不回溯改写；基于当前任务快照求闭包，后继写回由调用方随后可见。
   * 坑点：若并发新增依赖会由 add 的入口检查补上 skipped；依赖闭包由 findUpstreamSkips 一次算出。
   */
  const propagateSkips = (tasks: ReadonlyArray<Task>, now: number) =>
    Effect.gen(function* () {
      const skipped = findUpstreamSkips(tasks, now)
      for (const task of skipped) {
        const stored = yield* readStoredTask(task.id)
        // skipped 由 snapshot（revision N）派生为 revision N+1；写回前确认持久化记录仍是同一 pending 源快照，
        // 防止并发取消/重排后的任务被旧传播快照覆盖。
        if (
          stored === undefined ||
          stored.status !== "pending" ||
          revisionOf(stored) + 1 !== revisionOf(task)
        )
          return yield* Effect.fail(
            new CodedError(
              "E_WORKLOOP_STALE",
              `任务状态已变化，放弃写入上游失败传播：${task.code}`,
              1,
            ),
          )
        yield* write(task)
      }
      return skipped
    })

  /**
   * 崩溃/部分写入后的幂等对账入口：
   * - 重新计算并落盘 pending 后继的上游失败传播（`findUpstreamSkips` 纯函数可安全重放）；
   * - 同一轮返回修正后的任务快照与无法解码/目录不匹配的损坏 key，调用方可据此告警而非静默丢失记录。
   * 若写回失败则原样向上抛错（不吞错）；下次 tick 重试即可继续收敛。
   */
  const reconcile = (now = Date.now()) =>
    Effect.gen(function* () {
      const snapshot = yield* inspect()
      const skipped = yield* propagateSkips(snapshot.tasks, now)
      const skippedById = new Map(skipped.map((task) => [task.id, task] as const))
      const afterSkips = snapshot.tasks.map((task) => skippedById.get(task.id) ?? task)
      const restored = findUpstreamRestores(afterSkips, now)
      for (const task of restored) {
        const stored = yield* readStoredTask(task.id)
        // 与失败传播一致：写前确认持久化记录仍是同一 skipped 源快照，避免旧快照覆盖并发 retry/cancel。
        if (
          stored === undefined ||
          stored.status !== "skipped" ||
          revisionOf(stored) + 1 !== revisionOf(task)
        )
          return yield* Effect.fail(
            new CodedError(
              "E_WORKLOOP_STALE",
              `任务状态已变化，放弃写入上游恢复：${task.code}`,
              1,
            ),
          )
        yield* write(task, stored)
      }
      const restoredById = new Map(restored.map((task) => [task.id, task] as const))
      return {
        tasks: afterSkips.map((task) => restoredById.get(task.id) ?? task),
        skipped,
        restored,
        invalidKeys: snapshot.invalidKeys,
      } satisfies WorkloopReconcileResult
    })

  const resolve = (tasks: ReadonlyArray<Task>, ref: string) => {
    const task = tasks.find((item) => item.id === ref || item.code === ref)
    if (!task) throw new CodedError("E_WORKLOOP_NOT_FOUND", `任务不存在：${ref}`, 2)
    return task
  }

  /** 输入校验在 add 与 update 共用，避免 RPC/Web 更新绕过 maxAttempts/priority 边界。 */
  const validateTaskPriority = (priority: number) =>
    Number.isFinite(priority)
      ? Effect.void
      : Effect.fail(new CodedError("E_WORKLOOP_INPUT", `priority 必须是有限数字：${priority}`, 2))

  const validateTaskMaxAttempts = (maxAttempts: number) =>
    Number.isInteger(maxAttempts) && maxAttempts >= 1
      ? Effect.void
      : Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", `maxAttempts 必须是 >= 1 的整数：${maxAttempts}`, 2),
        )

  const validateNonNegativeInteger = (label: string, value: number) =>
    Number.isInteger(value) && value >= 0
      ? Effect.void
      : Effect.fail(new CodedError("E_WORKLOOP_INPUT", `${label} 必须是 >= 0 的整数：${value}`, 2))

  const validateFiniteTimestamp = (label: string, value: number) =>
    Number.isFinite(value)
      ? Effect.void
      : Effect.fail(new CodedError("E_WORKLOOP_INPUT", `${label} 必须是有限毫秒时间戳：${value}`, 2))

  const validateLeaseMs = (leaseMs: number) =>
    Number.isFinite(leaseMs) && leaseMs > 0
      ? Effect.void
      : Effect.fail(new CodedError("E_WORKLOOP_INPUT", `leaseMs 必须是 > 0 的有限数字：${leaseMs}`, 2))

  const assertBlockableStatus = (task: Task, action: string) =>
    terminalStatuses.has(task.status)
      ? Effect.fail(
          new CodedError(
            "E_WORKLOOP_TRANSITION",
            `终态任务不能${action}（当前 ${task.status}）：${task.code}`,
            1,
          ),
        )
      : Effect.void

  const assertDag = (tasks: ReadonlyArray<Task>, code: string, dependsOn: ReadonlyArray<string>) => {
    const byCode = new Map(tasks.map((task) => [task.code, task]))
    for (const dep of dependsOn) {
      if (dep === code) throw new CodedError("E_WORKLOOP_DAG", `任务不能依赖自身：${code}`, 1)
      if (!byCode.has(dep)) throw new CodedError("E_WORKLOOP_DAG", `依赖不存在：${dep}`, 1)
    }
    const edges = new Map<string, ReadonlyArray<string>>()
    for (const task of tasks) edges.set(task.code, task.dependsOn)
    edges.set(code, dependsOn)
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string): void => {
      if (visited.has(node)) return
      if (visiting.has(node)) throw new CodedError("E_WORKLOOP_DAG", `依赖成环：${node}`, 1)
      visiting.add(node)
      for (const dep of edges.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    visit(code)
  }

  const add = (input: AddTaskInput) =>
    Effect.gen(function* () {
      const code = input.code.trim()
      if (!code) return yield* Effect.fail(new CodedError("E_WORKLOOP_INPUT", "code 不能为空", 2))
      const priority = input.priority ?? 50
      yield* validateTaskPriority(priority)
      const maxAttempts = input.maxAttempts ?? 2
      yield* validateTaskMaxAttempts(maxAttempts)
      if (input.origin !== undefined && typeof input.origin !== "string")
        return yield* Effect.fail(new CodedError("E_WORKLOOP_INPUT", "origin 必须是字符串", 2))
      if (
        input.dependsOn !== undefined &&
        (!Array.isArray(input.dependsOn) || input.dependsOn.some((item) => typeof item !== "string"))
      )
        return yield* Effect.fail(new CodedError("E_WORKLOOP_INPUT", "dependsOn 必须是字符串数组", 2))
      // 候选准入四要素是机械门禁：自动候选缺证据/完成判据/收益/指纹 => 拒绝入池，不靠模型自觉补全。
      const candidate = input.candidate as unknown
      const candidateValid =
        candidate === undefined
          ? undefined
          : candidate !== null &&
            typeof candidate === "object" &&
            !Array.isArray(candidate) &&
            ["evidence", "acceptance", "impact", "fingerprint"].every((key) => {
              const value = (candidate as Record<string, unknown>)[key]
              return typeof value === "string" && value.trim() !== ""
            })
      if (candidate !== undefined && candidateValid !== true) {
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", "candidate 四要素 evidence/acceptance/impact/fingerprint 必须全部非空", 2),
        )
      }
      if (input.origin?.startsWith("workloop:") === true && candidate === undefined) {
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_INPUT",
            "workloop:* 自动候选必须提供 candidate 四要素（证据指针、机械完成判据、影响/收益、去重指纹）",
            2,
          ),
        )
      }
      const tasks = yield* scan()
      if (tasks.some((task) => task.code === code))
        return yield* Effect.fail(new CodedError("E_WORKLOOP_DUPLICATE", `任务 code 已存在：${code}`, 1))
      const dependsOn = [...new Set((input.dependsOn ?? []) as ReadonlyArray<string>)]
      assertDag(tasks, code, dependsOn)
      const ownership =
        input.ownership === undefined
          ? undefined
          : yield* Effect.try({
              try: () => normalizeOwnership(input.ownership),
              catch: (error) =>
                error instanceof CodedError ? error : new CodedError("E_WORKLOOP_INPUT", String(error), 2),
            })
      const now = Date.now()
      const byCode = new Map(tasks.map((task) => [task.code, task] as const))
      const upstream = dependsOn.find((dep) => {
        const status = byCode.get(dep)?.status
        return status !== undefined && failedStatuses.has(status)
      })
      const task: Task = {
        id: crypto.randomUUID(),
        code,
        title: (input.title ?? code).trim() || code,
        brief: input.brief,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        ...(input.candidate === undefined ? {} : { candidate: input.candidate }),
        directory,
        status: upstream === undefined ? "pending" : "skipped",
        priority,
        dependsOn,
        ...(upstream === undefined ? {} : { blockedReason: `upstream_failed:${upstream}`, finishedAt: now }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(ownership === undefined ? {} : { ownership }),
        attempts: 0,
        maxAttempts,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      }
      yield* write(task)
      return task
    })

  const byCode = (code: string) => scan().pipe(Effect.map((tasks) => resolve(tasks, code)))

  /**
   * ready 判据：pending + 未到 nextAutoAt + 所有前置任务状态严格为 done。
   * 注意：cancelled/skipped 不算满足；后继会被 propagateSkips 标 skipped，而不是被错误放行。
   */
  const ready = (now = Date.now()) => scan().pipe(Effect.map((tasks) => selectReadyTasks(tasks, now)))

  /**
   * 认领下一个 ready 任务（按 priority desc、createdAt asc、id 字典序，保证确定性）。
   * 写入单轮租约 leaseExpiresAt 与 worker 监控初始字段；认领本身在 store 层不是 CAS，
   * 跨进程互斥由 plugin 持有 harness_lease 后调用保证（见 loop-lease.ts 审计说明）。
   */
  const claimNext = (now = Date.now(), leaseMs = DEFAULT_WORKER_LEASE_MS) =>
    Effect.gen(function* () {
      yield* validateFiniteTimestamp("now", now)
      yield* validateLeaseMs(leaseMs)
      if (!Number.isFinite(now + leaseMs))
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", `leaseExpiresAt 溢出：now=${now} leaseMs=${leaseMs}`, 2),
        )
      const tasks = yield* scan()
      const next = selectReadyTasks(tasks, now)[0]
      if (!next) return undefined
      // 写认领前按 id 复核：scan 与写之间若被并发取消/重排，旧 pending 快照不得覆盖当前状态。
      yield* assertFreshTask(next)
      // 认领即进入 dispatched：清掉上一轮会话/停滞状态，但保留 recoveryAttempts 作为跨重派的审计累计。
      const claimed: Task = {
        ...drop(
          next,
          "blockedReason",
          "blockedKind",
          "blockedRetryAt",
          "finishedAt",
          "nextAutoAt",
          "sessionID",
          "stalledSince",
          "lastProgressKey",
          "recoveryInterruptAt",
          "monitorOwner",
          "worktreeID",
        ),
        status: "running",
        attempts: next.attempts + 1,
        revision: revisionOf(next) + 1,
        startedAt: now,
        heartbeatAt: now,
        lastProbeAt: now,
        lastProgressAt: now,
        probeFailures: 0,
        workerPhase: "dispatched",
        leaseExpiresAt: now + leaseMs,
        updatedAt: now,
      }
      yield* write(claimed)
      return claimed
    })

  const update = (task: Task, patch: Partial<Omit<Task, "id" | "code" | "directory" | "createdAt" | "revision">>) =>
    Effect.gen(function* () {
      // 运行时边界：即便调用方绕过 TS 类型塞入不可变字段/revision，也直接拒绝而不是静默改写/忽略。
      const forbiddenKeys = new Set(["id", "code", "directory", "createdAt", "revision"])
      const safePatch: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
        if (forbiddenKeys.has(key))
          return yield* Effect.fail(
            new CodedError("E_WORKLOOP_INPUT", `update 不允许修改不可变字段：${key}`, 2),
          )
        safePatch[key] = value
      }
      if (
        safePatch.dependsOn !== undefined &&
        (!Array.isArray(safePatch.dependsOn) || safePatch.dependsOn.some((item) => typeof item !== "string"))
      )
        return yield* Effect.fail(new CodedError("E_WORKLOOP_INPUT", "dependsOn 必须是字符串数组", 2))
      let normalizedPatch = (
        safePatch.dependsOn === undefined
          ? safePatch
          : { ...safePatch, dependsOn: [...new Set(safePatch.dependsOn as ReadonlyArray<string>)] }
      ) as Partial<Omit<Task, "id" | "code" | "directory" | "createdAt" | "revision">>
      if (normalizedPatch.priority !== undefined) yield* validateTaskPriority(normalizedPatch.priority)
      if (normalizedPatch.maxAttempts !== undefined) yield* validateTaskMaxAttempts(normalizedPatch.maxAttempts)
      if (normalizedPatch.ownership !== undefined) {
        const ownership = yield* Effect.try({
          try: () => normalizeOwnership(normalizedPatch.ownership),
          catch: (error) =>
            error instanceof CodedError ? error : new CodedError("E_WORKLOOP_INPUT", String(error), 2),
        })
        normalizedPatch = { ...normalizedPatch, ownership }
      }
      if (normalizedPatch.attempts !== undefined)
        yield* validateNonNegativeInteger("attempts", normalizedPatch.attempts)
      if (normalizedPatch.infraFailures !== undefined)
        yield* validateNonNegativeInteger("infraFailures", normalizedPatch.infraFailures)
      if (normalizedPatch.probeFailures !== undefined)
        yield* validateNonNegativeInteger("probeFailures", normalizedPatch.probeFailures)
      if (normalizedPatch.recoveryAttempts !== undefined)
        yield* validateNonNegativeInteger("recoveryAttempts", normalizedPatch.recoveryAttempts)
      if (normalizedPatch.nextAutoAt !== undefined)
        yield* validateFiniteTimestamp("nextAutoAt", normalizedPatch.nextAutoAt)
      const stored = yield* readStoredTask(task.id)
      if (stored === undefined)
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_STALE", `任务已不存在或已被并发删除：${task.code}`, 1),
        )
      // 显式对齐当前非 running 状态（例如重复写 blocked+新证据）是允许的幂等写法；
      // 其余跨 revision 写入一律视为旧执行快照拒绝（尤其 running 同状态重排后的旧 session）。
      const alignsCurrentStatus =
        normalizedPatch.status !== undefined &&
        normalizedPatch.status === stored.status &&
        stored.status !== "running"
      if (revisionOf(stored) !== revisionOf(task) && !alignsCurrentStatus)
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_STALE",
            `任务执行版本已变化（快照 rev ${revisionOf(task)}，当前 rev ${revisionOf(stored)}）：${task.code}`,
            1,
          ),
        )
      // 旧快照更新：除显式对齐当前状态的幂等写法外，状态已变化就拒绝，避免把取消/完成/重排覆盖回旧状态。
      if (stored.status !== task.status && normalizedPatch.status !== stored.status) {
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_STALE",
            `任务状态已变化（快照 ${task.status}，当前 ${stored.status}）：${task.code}`,
            1,
          ),
        )
      }
      // 始终基于最新持久化任务合并 patch，避免旧快照里的字段把并发更新的字段回滚。
      const base = stored
      const needsDagCheck = normalizedPatch.dependsOn !== undefined
      const now = Date.now()
      let next: Task = { ...base, ...normalizedPatch, updatedAt: now }
      const statusNeedsPropagation = (item: Task) =>
        item.status === "blocked" || item.status === "cancelled" || item.status === "skipped"
      if (!needsDagCheck && !statusNeedsPropagation(next)) {
        next =
          next.status === base.status
            ? { ...next, ...(base.revision === undefined ? {} : { revision: base.revision }) }
            : { ...next, revision: revisionOf(base) + 1 }
        yield* write(next, stored)
        return next
      }
      // 一次全量扫描同时服务 DAG 校验与失败传播，避免同一 update 内重复 scan。
      const tasks = yield* scan()
      if (needsDagCheck) {
        assertDag(tasks, base.code, normalizedPatch.dependsOn!)
        // 与 add 一致：把 pending 任务的依赖改成已失败上游时，必须立即机械标 skipped 并继续向下传播，
        // 不能先返回一个永远不可 ready 的 pending 等下一拍 reconcile 兜底。
        if (next.status === "pending") {
          const byCode = new Map(tasks.map((item) => [item.code, item] as const))
          const upstream = next.dependsOn.find((dep) => {
            const status = byCode.get(dep)?.status
            return status !== undefined && failedStatuses.has(status)
          })
          if (upstream !== undefined) {
            next = {
              ...drop(next, "nextAutoAt"),
              status: "skipped",
              blockedReason: `upstream_failed:${upstream}`,
              finishedAt: now,
              updatedAt: now,
            }
          }
        }
      }
      // revision 不受 patch 控制：只有真实状态迁移才递增，同一执行内的 metadata patch 保持 revision。
      next =
        next.status === base.status
          ? { ...next, ...(base.revision === undefined ? {} : { revision: base.revision }) }
          : { ...next, revision: revisionOf(base) + 1 }
      yield* write(next, stored)
      if (statusNeedsPropagation(next)) {
        const replaced = tasks.map((item) => (item.id === next.id ? next : item))
        if (!tasks.some((item) => item.id === next.id)) replaced.push(next)
        yield* propagateSkips(replaced, now)
      }
      return next
    })

  const setStatus = (code: string, status: TaskStatus, patch: Partial<Omit<Task, "status">> = {}) =>
    byCode(code).pipe(Effect.flatMap((task) => update(task, { ...patch, status })))

  /**
   * 手动 retry：只允许 blocked/cancelled/skipped；重置 attempts/session/lease 与 transient 监控字段，
   * 但保留已 pass 阶段证据，使流水线跳过已通过阶段而不重复消耗时间。
   * 上游仍处于失败态或依赖缺失时拒绝重试：否则任务会先回到 pending 再被下一拍 reconcile 立即重标 skipped，
   * 造成“重试成功但状态又被自动撤销”的假成功；要求先恢复上游（上游 pending/done 可等待完成）。
   */
  const retry = (code: string) =>
    Effect.gen(function* () {
      const tasks = yield* scan()
      const task = resolve(tasks, code)
      if (task.status !== "blocked" && task.status !== "cancelled" && task.status !== "skipped")
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_TRANSITION", `只有 blocked/cancelled/skipped 可重试，当前 ${task.status}`, 1),
        )
      const byCodeMap = new Map(tasks.map((item) => [item.code, item] as const))
      const blockedUpstream = task.dependsOn.find((dep) => {
        const status = byCodeMap.get(dep)?.status
        return status === undefined || failedStatuses.has(status)
      })
      if (blockedUpstream !== undefined)
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_TRANSITION",
            `上游任务尚未恢复（${blockedUpstream}），不能重试：${task.code}`,
            1,
          ),
        )
      // 扫描与写回之间仍可能被并发取消/重试；写前复核状态与 revision，避免重复迁移。
      yield* assertFreshTask(task)
      // 手动 retry 重置失败阶段尝试，但保留已 pass 阶段证据，使流水线后续跳过已通过阶段。
      const passed = task.evidence?.filter((item) => item.verdict === "pass") ?? []
      const next: Task = {
        ...drop(
          task,
          "blockedReason",
          "blockedKind",
          "blockedRetryAt",
          "infraFailures",
          "sessionID",
          "startedAt",
          "finishedAt",
          "nextAutoAt",
          "leaseExpiresAt",
          "heartbeatAt",
          "recoveryInterruptAt",
          "workerPhase",
          "monitorOwner",
          "stalledSince",
          "lastProbeAt",
          "probeFailures",
          "lastProgressAt",
          "lastProgressKey",
          "worktreeID",
          "evidence",
        ),
        status: "pending",
        attempts: 0,
        revision: revisionOf(task) + 1,
        updatedAt: Date.now(),
        ...(passed.length === 0 ? {} : { evidence: passed }),
      }
      yield* write(next)
      return next
    })

  const cancel = (code: string) =>
    Effect.gen(function* () {
      const tasks = yield* scan()
      const task = resolve(tasks, code)
      if (terminalStatuses.has(task.status))
        return yield* Effect.fail(
          new CodedError(
            "E_WORKLOOP_TRANSITION",
            `终态任务不能取消（当前 ${task.status}）：${task.code}`,
            1,
          ),
        )
      yield* assertFreshTask(task)
      const now = Date.now()
      const next: Task = {
        ...drop(task, "nextAutoAt", "leaseExpiresAt", "heartbeatAt", "recoveryInterruptAt", "worktreeID"),
        status: "cancelled",
        revision: revisionOf(task) + 1,
        finishedAt: now,
        updatedAt: now,
      }
      yield* write(next)
      yield* propagateSkips(
        tasks.map((item) => (item.id === next.id ? next : item)),
        now,
      )
      return next
    })

  /** 证据历史只增不减：阶段 max_attempts 与审计依赖累计证据，不能再用本轮证据覆盖旧失败记录。 */
  const appendEvidence = (task: Task, evidence: readonly StageEvidence[] | undefined) =>
    evidence === undefined ? {} : { evidence: [...(task.evidence ?? []), ...evidence] }

  /**
   * 失败自动重排队（有界重试/worker 重派共用）：回到 pending 并写 nextAutoAt，清掉会话与租约，
   * 但保留 recoveryAttempts 等审计字段并追加传入 evidence（供流水线/诊断）。不改变 attempts，attempts 只增不减。
   */
  const requeueTask = (
    task: Task,
    input: { readonly nextAutoAt: number; readonly evidence?: readonly StageEvidence[]; readonly now?: number },
  ) =>
    Effect.gen(function* () {
      yield* assertBlockableStatus(task, "重排")
      yield* validateFiniteTimestamp("nextAutoAt", input.nextAutoAt)
      const now = input.now ?? Date.now()
      yield* validateFiniteTimestamp("now", now)
      yield* assertFreshTask(task)
      const next: Task = {
        ...drop(
          task,
          "blockedReason",
          "blockedKind",
          "blockedRetryAt",
          "sessionID",
          "startedAt",
          "finishedAt",
          "leaseExpiresAt",
          "heartbeatAt",
          "recoveryInterruptAt",
          "worktreeID",
        ),
        status: "pending",
        nextAutoAt: input.nextAutoAt,
        revision: revisionOf(task) + 1,
        updatedAt: now,
        ...appendEvidence(task, input.evidence),
      }
      yield* write(next)
      return next
    })

  /**
   * 终态阻塞（attempts/阶段重试耗尽、用户中断、session 丢失等）并传播 skipped 到后继。
   * 坑点：blocked 不会自动恢复，需要人工 retry 或重开任务；原因会进入通知/观测/死信列表。
   */
  const blockTask = (
    task: Task,
    reason: string,
    input: { readonly evidence?: readonly StageEvidence[]; readonly now?: number } = {},
  ) =>
    Effect.gen(function* () {
      yield* assertBlockableStatus(task, "阻塞")
      const now = input.now ?? Date.now()
      yield* validateFiniteTimestamp("now", now)
      yield* assertFreshTask(task)
      const next: Task = {
        ...drop(task, "nextAutoAt", "leaseExpiresAt", "heartbeatAt", "recoveryInterruptAt"),
        status: "blocked",
        revision: revisionOf(task) + 1,
        blockedReason: reason,
        finishedAt: now,
        updatedAt: now,
        ...appendEvidence(task, input.evidence),
      }
      yield* write(next)
      const tasks = yield* scan()
      const replaced = tasks.map((item) => (item.id === next.id ? next : item))
      if (!tasks.some((item) => item.id === next.id)) replaced.push(next)
      yield* propagateSkips(replaced, now)
      return next
    })

  return {
    directory,
    scan,
    list,
    listRunningWorkers,
    findRunningTaskBySession,
    reconcile,
    byCode,
    ready,
    claimNext,
    add,
    update,
    setStatus,
    retry,
    cancel,
    requeueTask,
    blockTask,
  }
}

export type WorkloopStore = ReturnType<typeof createWorkloopStore>
