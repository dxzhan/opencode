import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect } from "effect"
import { CodedError } from "./errors.js"
import { DEFAULT_WORKER_LEASE_MS } from "./lease.js"
import { decodeTask, type Candidate, type StageEvidence, type Task, type TaskStatus } from "./model.js"

/**
 * 原生 workloop 任务存储（基于 StorageDomain 的 KV 语义，落在 harness.db 的 harness_state）。
 *
 * 审计导览（重要不变量/边界）：
 * - 隔离：key 前缀 `harness/workloop/<encodeURIComponent(directory)>/task/`，不同项目互不可见。
 * - DAG：add/update 会校验依赖存在、无自依赖、无环；ready/claimNext 只认所有前置 done 的 pending。
 * - 失败传播：任何任务进入 blocked/cancelled/skipped，会递归把其 pending 后继标 skipped
 *   （blockedReason=upstream_failed:<code>），避免后继永远占位 pending；skipped 可手动 retry。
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

/**
 * 纯函数：从任务快照选出 ready 任务（priority desc、createdAt asc、id 字典序）。
 * 依赖状态映射只构建一次，避免原来在 filter 内为每个任务重复建 Map 的 O(n²) 开销。
 */
export function selectReadyTasks(tasks: ReadonlyArray<Task>, now = Date.now()): Task[] {
  const byCode = new Map(tasks.map((task) => [task.code, task] as const))
  return tasks
    .filter((task) => {
      if (task.status !== "pending") return false
      if (task.nextAutoAt !== undefined && task.nextAutoAt > now) return false
      return task.dependsOn.every((dep) => byCode.get(dep)?.status === "done")
    })
    .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/**
 * 纯函数：一次反向邻接表 + 队列求出所有需要因上游失败而 skipped 的 pending 任务。
 * 原实现每轮重建 Map 并全表扫描到不动点，深度依赖链在逆序存储下是 O(n²)；
 * 这里每个任务/依赖边只处理常数次，同时保留“dependsOn 声明顺序中的第一个失败上游”作为 blockedReason。
 */
export function findUpstreamSkips(tasks: ReadonlyArray<Task>, now: number): Task[] {
  const statusByCode = new Map(tasks.map((task) => [task.code, task.status] as const))
  const dependentsByCode = new Map<string, number[]>()
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]!
    if (task.status !== "pending") continue
    for (const dep of task.dependsOn) {
      const dependents = dependentsByCode.get(dep)
      if (dependents === undefined) dependentsByCode.set(dep, [index])
      else dependents.push(index)
    }
  }

  const skippedIndexes = new Set<number>()
  const queue: string[] = []
  for (const task of tasks) {
    if (failedStatuses.has(task.status)) queue.push(task.code)
  }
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
      return status !== undefined && failedStatuses.has(status)
    })
    if (upstream === undefined) continue
    skipped.push({
      ...drop(task, "nextAutoAt", "blockedReason"),
      status: "skipped",
      blockedReason: `upstream_failed:${upstream}`,
      finishedAt: now,
      updatedAt: now,
    })
  }
  return skipped
}

export interface WorkloopReconcileResult {
  /** 修正上游失败传播后的完整任务快照（含本次新标 skipped 的任务），可直接供 tick 使用。 */
  readonly tasks: Task[]
  readonly skipped: Task[]
  /** 无法解码或目录不匹配的 task key：显式暴露给调用方告警，不静默当作不存在。 */
  readonly invalidKeys: string[]
}

export function createWorkloopStore(storage: StorageDomain, directory: string) {
  const prefix = prefixFor(directory)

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

  const write = (task: Task) => storage.set(keyFor(directory, task.id), JSON.stringify(task))

  const list = () => scan().pipe(Effect.map((tasks) => tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))))

  /**
   * 失败上游传播：把依赖 blocked/cancelled/skipped 的 pending 任务标 skipped。
   * 边界：只处理 pending；running/done 不回溯改写；基于当前任务快照求闭包，后继写回由调用方随后可见。
   * 坑点：若并发新增依赖会由 add 的入口检查补上 skipped；依赖闭包由 findUpstreamSkips 一次算出。
   */
  const propagateSkips = (tasks: ReadonlyArray<Task>, now: number) =>
    Effect.gen(function* () {
      const skipped = findUpstreamSkips(tasks, now)
      for (const task of skipped) yield* write(task)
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
      return {
        tasks: snapshot.tasks.map((task) => skippedById.get(task.id) ?? task),
        skipped,
        invalidKeys: snapshot.invalidKeys,
      } satisfies WorkloopReconcileResult
    })

  const resolve = (tasks: ReadonlyArray<Task>, ref: string) => {
    const task = tasks.find((item) => item.id === ref || item.code === ref)
    if (!task) throw new CodedError("E_WORKLOOP_NOT_FOUND", `任务不存在：${ref}`, 2)
    return task
  }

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
      if (!Number.isFinite(priority))
        return yield* Effect.fail(new CodedError("E_WORKLOOP_INPUT", `priority 必须是有限数字：${priority}`, 2))
      const maxAttempts = input.maxAttempts ?? 2
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1)
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", `maxAttempts 必须是 >= 1 的整数：${maxAttempts}`, 2),
        )
      // 候选准入四要素是机械门禁：自动候选缺证据/完成判据/收益/指纹 => 拒绝入池，不靠模型自觉补全。
      const candidateValues =
        input.candidate === undefined
          ? undefined
          : [input.candidate.evidence, input.candidate.acceptance, input.candidate.impact, input.candidate.fingerprint]
      if (
        candidateValues !== undefined &&
        (candidateValues.some((value) => typeof value !== "string" || value.trim() === "") ||
          candidateValues.length !== 4)
      ) {
        return yield* Effect.fail(
          new CodedError("E_WORKLOOP_INPUT", "candidate 四要素 evidence/acceptance/impact/fingerprint 必须全部非空", 2),
        )
      }
      if (input.origin?.startsWith("workloop:") === true && candidateValues === undefined) {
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
      const dependsOn = [...new Set(input.dependsOn ?? [])]
      assertDag(tasks, code, dependsOn)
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
        attempts: 0,
        maxAttempts,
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
      const tasks = yield* scan()
      const next = selectReadyTasks(tasks, now)[0]
      if (!next) return undefined
      // 认领即进入 dispatched：清掉上一轮会话/停滞状态，但保留 recoveryAttempts 作为跨重派的审计累计。
      const claimed: Task = {
        ...drop(next, "blockedReason", "blockedKind", "blockedRetryAt", "finishedAt", "nextAutoAt", "sessionID", "stalledSince", "lastProgressKey"),
        status: "running",
        attempts: next.attempts + 1,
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

  const update = (task: Task, patch: Partial<Omit<Task, "id" | "code" | "directory" | "createdAt">>) =>
    Effect.gen(function* () {
      const normalizedPatch =
        patch.dependsOn === undefined ? patch : { ...patch, dependsOn: [...new Set(patch.dependsOn)] }
      const needsDagCheck = normalizedPatch.dependsOn !== undefined
      const now = Date.now()
      const next: Task = { ...task, ...normalizedPatch, updatedAt: now }
      const needsPropagation = next.status === "blocked" || next.status === "cancelled" || next.status === "skipped"
      if (!needsDagCheck && !needsPropagation) {
        yield* write(next)
        return next
      }
      // 一次全量扫描同时服务 DAG 校验与失败传播，避免同一 update 内重复 scan。
      const tasks = yield* scan()
      if (needsDagCheck) assertDag(tasks, task.code, normalizedPatch.dependsOn!)
      yield* write(next)
      if (needsPropagation) {
        const replaced = tasks.map((item) => (item.id === next.id ? next : item))
        if (!tasks.some((item) => item.id === next.id)) replaced.push(next)
        yield* propagateSkips(replaced, now)
      }
      return next
    })

  const setStatus = (code: string, status: TaskStatus, patch: Partial<Omit<Task, "status">> = {}) =>
    byCode(code).pipe(Effect.flatMap((task) => update(task, { ...patch, status })))

  /**
   * 手动 retry：只允许 blocked/cancelled/skipped；重置 attempts/session/lease/调度字段，
   * 但保留已 pass 阶段证据，使流水线跳过已通过阶段而不重复消耗时间。
   * 坑点：不自动校验上游是否已恢复；skipped 后继重试后若上游仍失败会保持 pending，等待上游 done。
   */
  const retry = (code: string) =>
    byCode(code).pipe(
      Effect.flatMap((task) => {
        if (task.status !== "blocked" && task.status !== "cancelled" && task.status !== "skipped")
          return Effect.fail(
            new CodedError("E_WORKLOOP_TRANSITION", `只有 blocked/cancelled/skipped 可重试，当前 ${task.status}`, 1),
          )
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
            "evidence",
          ),
          status: "pending",
          attempts: 0,
          updatedAt: Date.now(),
          ...(passed.length === 0 ? {} : { evidence: passed }),
        }
        return write(next).pipe(Effect.as(next))
      }),
    )

  const cancel = (code: string) =>
    Effect.gen(function* () {
      const tasks = yield* scan()
      const task = resolve(tasks, code)
      if (task.status === "done") return yield* Effect.fail(new CodedError("E_WORKLOOP_TRANSITION", "已完成任务不能取消", 1))
      const now = Date.now()
      const next: Task = {
        ...drop(task, "nextAutoAt", "leaseExpiresAt", "heartbeatAt"),
        status: "cancelled",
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
      const now = input.now ?? Date.now()
      const next: Task = {
        ...drop(task, "blockedReason", "blockedKind", "blockedRetryAt", "sessionID", "startedAt", "finishedAt", "leaseExpiresAt", "heartbeatAt"),
        status: "pending",
        nextAutoAt: input.nextAutoAt,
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
      const now = input.now ?? Date.now()
      const next: Task = {
        ...drop(task, "nextAutoAt", "leaseExpiresAt", "heartbeatAt"),
        status: "blocked",
        blockedReason: reason,
        finishedAt: now,
        updatedAt: now,
        ...appendEvidence(task, input.evidence),
      }
      yield* write(next)
      const tasks = yield* scan()
      yield* propagateSkips(
        tasks.map((item) => (item.id === next.id ? next : item)),
        now,
      )
      return next
    })

  return {
    directory,
    scan,
    list,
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
