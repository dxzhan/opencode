import type { Task, TaskStatus } from "./model.js"
import type { TaskDetail, TaskStats, TaskSummary, WorkloopSnapshot } from "./api.js"

/** Elapsed worker time: startedAt → finishedAt, or now while still running. */
export function taskElapsedMs(task: Task, now = Date.now()): number | undefined {
  if (task.startedAt === undefined) return undefined
  const end = task.finishedAt ?? (task.status === "running" ? now : task.updatedAt)
  return Math.max(0, end - task.startedAt)
}

export function taskStats(tasks: ReadonlyArray<Task>): TaskStats {
  const counts: Record<TaskStatus, number> = { pending: 0, running: 0, done: 0, blocked: 0, cancelled: 0 }
  for (const task of tasks) counts[task.status] += 1
  return counts
}

export function projectTaskSummary(task: Task, now = Date.now()): TaskSummary {
  const elapsedMs = taskElapsedMs(task, now)
  return {
    id: task.id,
    code: task.code,
    title: task.title,
    status: task.status,
    priority: task.priority,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    ...(task.nextAutoAt === undefined ? {} : { nextAutoAt: task.nextAutoAt }),
    ...(task.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: task.leaseExpiresAt }),
    ...(task.heartbeatAt === undefined ? {} : { heartbeatAt: task.heartbeatAt }),
    ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
    ...(task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason }),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
  }
}

export function projectTaskDetail(task: Task, now = Date.now()): TaskDetail {
  const elapsedMs = taskElapsedMs(task, now)
  return {
    id: task.id,
    code: task.code,
    title: task.title,
    brief: task.brief,
    ...(task.origin === undefined ? {} : { origin: task.origin }),
    directory: task.directory,
    status: task.status,
    priority: task.priority,
    dependsOn: [...task.dependsOn],
    ...(task.agent === undefined ? {} : { agent: task.agent }),
    ...(task.model === undefined ? {} : { model: task.model }),
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    ...(task.blockedReason === undefined ? {} : { blockedReason: task.blockedReason }),
    ...(task.sessionID === undefined ? {} : { sessionID: task.sessionID }),
    ...(task.nextAutoAt === undefined ? {} : { nextAutoAt: task.nextAutoAt }),
    ...(task.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: task.leaseExpiresAt }),
    ...(task.heartbeatAt === undefined ? {} : { heartbeatAt: task.heartbeatAt }),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    ...(task.startedAt === undefined ? {} : { startedAt: task.startedAt }),
    ...(task.finishedAt === undefined ? {} : { finishedAt: task.finishedAt }),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    evidence: [...(task.evidence ?? [])],
  }
}

export function projectSnapshot(
  tasks: ReadonlyArray<Task>,
  directory: string,
  now = Date.now(),
): WorkloopSnapshot {
  return {
    directory,
    generatedAt: now,
    stats: taskStats(tasks),
    tasks: tasks.map((task) => projectTaskSummary(task, now)),
  }
}
