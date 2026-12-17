import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect } from "effect"
import { CodedError } from "./errors.js"
import { DEFAULT_WORKER_LEASE_MS } from "./lease.js"
import { decodeTask, type StageEvidence, type Task, type TaskStatus } from "./model.js"

export interface AddTaskInput {
  readonly code: string
  readonly title?: string
  readonly brief: string
  readonly origin?: string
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

export function createWorkloopStore(storage: StorageDomain, directory: string) {
  const prefix = prefixFor(directory)

  const scan = () =>
    Effect.gen(function* () {
      const out: Task[] = []
      let after: string | undefined
      while (true) {
        const page = yield* storage.scan({ prefix, after, limit: 500 })
        for (const entry of page.entries) {
          if (typeof entry.value !== "string") continue
          const task = decodeTask(entry.value)
          if (task._tag === "Some") out.push(task.value)
        }
        if (page.next === undefined) return out
        after = page.next
      }
    })

  const write = (task: Task) => storage.set(keyFor(directory, task.id), JSON.stringify(task))

  const list = () => scan().pipe(Effect.map((tasks) => tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))))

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
      const tasks = yield* scan()
      if (tasks.some((task) => task.code === code))
        return yield* Effect.fail(new CodedError("E_WORKLOOP_DUPLICATE", `任务 code 已存在：${code}`, 1))
      const dependsOn = [...new Set(input.dependsOn ?? [])]
      assertDag(tasks, code, dependsOn)
      const now = Date.now()
      const task: Task = {
        id: crypto.randomUUID(),
        code,
        title: (input.title ?? code).trim() || code,
        brief: input.brief,
        ...(input.origin === undefined ? {} : { origin: input.origin }),
        directory,
        status: "pending",
        priority: input.priority ?? 50,
        dependsOn,
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.model === undefined ? {} : { model: input.model }),
        attempts: 0,
        maxAttempts: Math.max(1, input.maxAttempts ?? 2),
        createdAt: now,
        updatedAt: now,
      }
      yield* write(task)
      return task
    })

  const byCode = (code: string) => scan().pipe(Effect.map((tasks) => resolve(tasks, code)))

  const isReady = (task: Task, tasks: ReadonlyArray<Task>, now: number) => {
    if (task.status !== "pending") return false
    if (task.nextAutoAt !== undefined && task.nextAutoAt > now) return false
    const byCode = new Map(tasks.map((item) => [item.code, item]))
    return task.dependsOn.every((dep) => byCode.get(dep)?.status === "done")
  }

  const ready = (now = Date.now()) =>
    scan().pipe(
      Effect.map((tasks) =>
        tasks
          .filter((task) => isReady(task, tasks, now))
          .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      ),
    )

  const claimNext = (now = Date.now(), leaseMs = DEFAULT_WORKER_LEASE_MS) =>
    Effect.gen(function* () {
      const tasks = yield* scan()
      const next = tasks
        .filter((task) => isReady(task, tasks, now))
        .sort((a, b) => b.priority - a.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id))[0]
      if (!next) return undefined
      const claimed: Task = {
        ...drop(next, "blockedReason", "finishedAt", "nextAutoAt"),
        status: "running",
        attempts: next.attempts + 1,
        startedAt: now,
        heartbeatAt: now,
        leaseExpiresAt: now + leaseMs,
        updatedAt: now,
      }
      yield* write(claimed)
      return claimed
    })

  const update = (task: Task, patch: Partial<Omit<Task, "id" | "code" | "directory" | "createdAt">>) =>
    Effect.gen(function* () {
      const next: Task = { ...task, ...patch, updatedAt: Date.now() }
      yield* write(next)
      return next
    })

  const setStatus = (code: string, status: TaskStatus, patch: Partial<Omit<Task, "status">> = {}) =>
    byCode(code).pipe(Effect.flatMap((task) => update(task, { ...patch, status })))

  const retry = (code: string) =>
    byCode(code).pipe(
      Effect.flatMap((task) => {
        if (task.status !== "blocked" && task.status !== "cancelled")
          return Effect.fail(new CodedError("E_WORKLOOP_TRANSITION", `只有 blocked/cancelled 可重试，当前 ${task.status}`, 1))
        const next: Task = {
          ...drop(task, "blockedReason", "sessionID", "startedAt", "finishedAt", "nextAutoAt", "leaseExpiresAt", "heartbeatAt"),
          status: "pending",
          attempts: 0,
          updatedAt: Date.now(),
        }
        return write(next).pipe(Effect.as(next))
      }),
    )

  const cancel = (code: string) =>
    byCode(code).pipe(
      Effect.flatMap((task) => {
        if (task.status === "done") return Effect.fail(new CodedError("E_WORKLOOP_TRANSITION", "已完成任务不能取消", 1))
        return update(task, { status: "cancelled", finishedAt: Date.now() })
      }),
    )

  const requeueTask = (
    task: Task,
    input: { readonly nextAutoAt: number; readonly evidence?: readonly StageEvidence[]; readonly now?: number },
  ) =>
    Effect.gen(function* () {
      const now = input.now ?? Date.now()
      const next: Task = {
        ...drop(task, "blockedReason", "sessionID", "startedAt", "finishedAt", "leaseExpiresAt", "heartbeatAt"),
        status: "pending",
        nextAutoAt: input.nextAutoAt,
        updatedAt: now,
        ...(input.evidence === undefined ? {} : { evidence: [...input.evidence] }),
      }
      yield* write(next)
      return next
    })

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
        ...(input.evidence === undefined ? {} : { evidence: [...input.evidence] }),
      }
      yield* write(next)
      return next
    })

  return {
    directory,
    scan,
    list,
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
