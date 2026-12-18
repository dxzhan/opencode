import { Schema } from "effect"

/**
 * 原生 workloop 数据模型（schema 即边界校验，审计者先看这里再看 store/plugin）。
 *
 * 状态机与迁移边界（给读代码的大模型）：
 * - pending → running（claimNext，写入租约/心跳/workerPhase=dispatched）
 * - running → done（仅 pipeline dev/test/doc 证据全 pass 后由 settle 写入，不采信 worker 自述）
 * - running → pending（可重试失败/worker 重派，带 nextAutoAt 退避）
 * - pending/running → blocked（attempts/maxAttempts 或阶段上限耗尽，或用户中断）
 * - pending/running → cancelled（手动取消；终态）
 * - pending → skipped（上游 blocked/cancelled/skipped 的机械传播，blockedReason=upstream_failed:<code>）
 * - skipped/blocked/cancelled → pending（手动 retry；skipped 需先确认上游恢复）
 *
 * 注意/坑点：
 * - 所有时间字段均为 epoch 毫秒；leaseExpiresAt 是“可被续作重置的单轮租约”，不是 attempts 上限。
 * - `blockedReason` 同时用于 blocked 与 skipped 的可读原因，避免新增字段导致旧数据解码失败。
 * - 修改任何字段都必须同步 api.ts（RPC/TUI）、projection.ts、observe.ts、db.ts 裁剪与测试。
 * - 待完善点：状态迁移没有集中式副作用审计表，目前靠 evidence + notifications + 日志观察。
 */
export const TaskStatus = Schema.Literals(["pending", "running", "done", "blocked", "cancelled", "skipped"])
export type TaskStatus = typeof TaskStatus.Type

/**
 * 自动补货任务判定：`origin` 以 `workloop:` 开头的是系统自动生成（门禁修复/自我迭代），
 * 其余（用户 TUI/Web/工具/人工创建）都视为用户任务。调度排序必须让用户任务先于自动任务，
 * 自动补货只有在用户任务全部完成、任务池空闲时才进入下一轮。
 */
export function isAutoTaskOrigin(origin: string | undefined): boolean {
  return origin?.startsWith("workloop:") === true
}

/**
 * 阶段证据三值判定：pass 才允许任务完成；unknown 表示判据不可得（不伪装成 fail/success）。
 */
export const Verdict = Schema.Literals(["pass", "fail", "unknown"])
export type Verdict = typeof Verdict.Type

export const StageEvidence = Schema.Struct({
  stage: Schema.String,
  attempt: Schema.Finite,
  verdict: Verdict,
  exitCode: Schema.Finite,
  logPath: Schema.String,
  logSha256: Schema.String,
  detail: Schema.optionalKey(Schema.String),
  /** 产出该阶段证据的隔离 worktreeID；重试换新 worktree 后旧 pass 不再被跳过。 */
  worktreeID: Schema.optionalKey(Schema.String),
  at: Schema.Finite,
})
export interface StageEvidence extends Schema.Schema.Type<typeof StageEvidence> {}

/**
 * 自动补货候选的准入四要素（与 unattended-loop §5 对齐）：
 * - evidence：证据指针（哪条 check 失败 / 哪轮 focus）；
 * - acceptance：可机械判定的完成判据；
 * - impact：影响面/收益估计；
 * - fingerprint：去重指纹（配合 origin 做机械去重）。
 * 对 `origin` 以 `workloop:` 开头的自动候选，store.add 会强制校验四项非空，缺项直接拒绝入池。
 */
export const Candidate = Schema.Struct({
  evidence: Schema.String,
  acceptance: Schema.String,
  impact: Schema.String,
  fingerprint: Schema.String,
})
export interface Candidate extends Schema.Schema.Type<typeof Candidate> {}

export const Task = Schema.Struct({
  id: Schema.String,
  code: Schema.String,
  title: Schema.String,
  brief: Schema.String,
  origin: Schema.optionalKey(Schema.String),
  candidate: Schema.optionalKey(Candidate),
  directory: Schema.String,
  status: TaskStatus,
  priority: Schema.Finite,
  dependsOn: Schema.Array(Schema.String),
  agent: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  /** 任务可写 ownership 范围（worktree 内相对路径/glob）；省略时按 `["**"]` 全仓所有权（单任务串行仍安全）。 */
  ownership: Schema.optionalKey(Schema.Array(Schema.String)),
  /** 当前活动 worktree 记录 id；结构化 worktree 真源在 harness.db 的 harness_worktree 表。 */
  worktreeID: Schema.optionalKey(Schema.String),
  attempts: Schema.Finite,
  maxAttempts: Schema.Finite,
  /**
   * 内部状态版本号：状态迁移/认领/重排/重试/终态写入时递增，metadata patch 不递增。
   * 用于 store 旧快照保护，避免同一状态重新认领后旧执行快照（如旧 session 结算/中断）覆盖新执行；
   * 旧持久化记录缺省按 0 处理，不进入 RPC 投影契约。
   */
  revision: Schema.optionalKey(Schema.Finite),
  blockedReason: Schema.optionalKey(Schema.String),
  /** blocked 归因：task=内容/验证失败；environment=模型/凭据/服务/资源配置等可恢复环境失败；worker/approval 对应执行体或审批。 */
  blockedKind: Schema.optionalKey(Schema.Literals(["task", "environment", "worker", "approval", "unknown"])),
  /** 环境类失败计数（独立于任务内容 attempts 预算，避免模型路由等外部错误耗尽内容重试次数）。 */
  infraFailures: Schema.optionalKey(Schema.Finite),
  /** environment blocked 的下一次自动探测/重入时间；由 blocked monitor 到期重排。 */
  blockedRetryAt: Schema.optionalKey(Schema.Finite),
  /** 运行中 worker 最近一次观测到的实质进度时间与进度指纹（探针区分“活着忙”与“僵死无进展”）。 */
  lastProgressAt: Schema.optionalKey(Schema.Finite),
  lastProgressKey: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  /** 失败自动退避后的最早可认领时间；未到点的 pending 不会被 ready/claimNext 选中。 */
  nextAutoAt: Schema.optionalKey(Schema.Finite),
  /** running worker 的单轮租约截止时间；超时由 worker monitor 进入续作/重派，不直接等于任务失败。 */
  leaseExpiresAt: Schema.optionalKey(Schema.Finite),
  /** 最近一次观测到 worker 仍存活/活跃的时间（心跳）。 */
  heartbeatAt: Schema.optionalKey(Schema.Finite),
  // 以下字段是 worker 监控的可观测状态（给审计/运维/大模型读码定位假死与恢复路径）：
  // workerPhase：dispatched / running / active / stalled / resuming / redispatched；
  // lastProbeAt：最近一次监控探测时间；probeFailures：连续探测失败次数；
  // stalledSince：首次判定停滞的起始时间；recoveryAttempts/lastRecoveryAction/lastRecoveryAt：续作/重派审计记录。
  workerPhase: Schema.optionalKey(Schema.String),
  /**
   * 最近一次监控该 running 任务的 loop 实例 owner；服务/进程重启后 owner 变化，
   * tick 据此识别“旧执行已中断”并触发同会话断点续作与续作看门狗，而不是直接结算或丢会话。
   */
  monitorOwner: Schema.optionalKey(Schema.String),
  lastProbeAt: Schema.optionalKey(Schema.Finite),
  probeFailures: Schema.optionalKey(Schema.Finite),
  stalledSince: Schema.optionalKey(Schema.Finite),
  recoveryAttempts: Schema.optionalKey(Schema.Finite),
  lastRecoveryAction: Schema.optionalKey(Schema.String),
  lastRecoveryAt: Schema.optionalKey(Schema.Finite),
  /**
   * monitor 自己为续作/重派发出的中断时间戳：事件处理据此忽略对应的 user 中断事件，
   * 避免恢复动作反被当成人工中断把 running 任务 blocked；正常状态迁移时清除。
   */
  recoveryInterruptAt: Schema.optionalKey(Schema.Finite),
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  startedAt: Schema.optionalKey(Schema.Finite),
  finishedAt: Schema.optionalKey(Schema.Finite),
  evidence: Schema.optionalKey(Schema.Array(StageEvidence)),
})
export interface Task extends Schema.Schema.Type<typeof Task> {}

export const decodeTask = Schema.decodeUnknownOption(Schema.fromJsonString(Task))
