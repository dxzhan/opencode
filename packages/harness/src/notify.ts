import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Cause, Effect, Schema } from "effect"
import { redactSecrets } from "./redact.js"
import { CodedError } from "./workloop/errors.js"

export const NotificationLevel = Schema.Literals(["info", "success", "warning", "error"])
export type NotificationLevel = typeof NotificationLevel.Type

/**
 * 通知推送投递状态（仅带 sessionID 的通知需要 host push）：
 * - pending：已持久化在 feed 中等待投递/重试（pushNextAt 到期后由 tick 重试）；
 * - sent：host push 已接受；
 * - failed：达到重试上限仍失败，保留 pushLastError 供审计，不伪装成功。
 * 关键可靠性点：通知正文先落 feed，推送失败不会丢失通知本体；进程在 add 与推送之间崩溃时，
 * 下一次 tick 仍能从 pending 记录恢复投递。
 */
export const NotificationPushState = Schema.Literals(["pending", "sent", "failed"])
export type NotificationPushState = typeof NotificationPushState.Type

export const Notification = Schema.Struct({
  id: Schema.String,
  level: NotificationLevel,
  kind: Schema.String,
  title: Schema.String,
  body: Schema.String,
  createdAt: Schema.Finite,
  readAt: Schema.optionalKey(Schema.Finite),
  taskCode: Schema.optionalKey(Schema.String),
  approvalId: Schema.optionalKey(Schema.String),
  sessionID: Schema.optionalKey(Schema.String),
  pushState: Schema.optionalKey(NotificationPushState),
  pushAttempts: Schema.optionalKey(Schema.Finite),
  pushNextAt: Schema.optionalKey(Schema.Finite),
  pushUpdatedAt: Schema.optionalKey(Schema.Finite),
  pushLastError: Schema.optionalKey(Schema.String),
})
export interface Notification extends Schema.Schema.Type<typeof Notification> {}

const decodeNotification = Schema.decodeUnknownOption(Schema.fromJsonString(Notification))

export const DEFAULT_PUSH_MAX_ATTEMPTS = 5
export const DEFAULT_PUSH_RETRY_BASE_MS = 30_000
export const DEFAULT_PUSH_RETRY_MAX_MS = 15 * 60_000

/** 推送失败后的指数退避（有界），attempts 从 1 开始计数。 */
export function pushRetryDelayMs(attempts: number): number {
  return Math.min(DEFAULT_PUSH_RETRY_MAX_MS, DEFAULT_PUSH_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1))
}

function withoutPushRetry(notification: Notification): Notification {
  const copy = { ...notification }
  delete copy.pushNextAt
  delete copy.pushLastError
  return copy
}

export interface AddNotificationInput {
  readonly level?: NotificationLevel
  readonly kind: string
  readonly title: string
  readonly body: string
  readonly taskCode?: string
  readonly approvalId?: string
  readonly sessionID?: string
  readonly now?: number
}

export interface ListNotificationOptions {
  readonly unreadOnly?: boolean
  readonly limit?: number
}

const prefixFor = (directory: string) => `harness/notify/${encodeURIComponent(directory)}/entry/`

/** Native notification feed: per-project records in harness.db, no self-built project library. */
export function createNotificationStore(storage: StorageDomain, directory: string) {
  const prefix = prefixFor(directory)

  const scan = () =>
    Effect.gen(function* () {
      const out: Notification[] = []
      let after: string | undefined
      while (true) {
        const page = yield* storage.scan({ prefix, after, limit: 500 })
        for (const entry of page.entries) {
          if (typeof entry.value !== "string") continue
          const notification = decodeNotification(entry.value)
          if (notification._tag === "Some") out.push(notification.value)
        }
        if (page.next === undefined) break
        after = page.next
      }
      return out.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
    })

  const write = (notification: Notification) =>
    storage.set(`${prefix}${notification.id}`, JSON.stringify(notification))

  const readOne = (id: string) =>
    storage.get(`${prefix}${id}`).pipe(
      Effect.map((raw) => {
        if (typeof raw !== "string") return undefined
        const decoded = decodeNotification(raw)
        return decoded._tag === "Some" ? decoded.value : undefined
      }),
    )

  const add = (input: AddNotificationInput) =>
    Effect.gen(function* () {
      const kind = input.kind.trim()
      const title = input.title.trim()
      const body = input.body.trim()
      if (!kind || !title || !body) {
        return yield* Effect.fail(new CodedError("E_NOTIFY_INPUT", "kind/title/body 不能为空", 2))
      }
      const createdAt = input.now ?? Date.now()
      const notification: Notification = {
        id: crypto.randomUUID(),
        level: input.level ?? "info",
        kind,
        title: redactSecrets(title),
        body: redactSecrets(body),
        createdAt,
        ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
        ...(input.sessionID === undefined
          ? {}
          : {
              sessionID: input.sessionID,
              // 带会话的通知默认进入待投递队列：即使立即推送前进程崩溃，下一拍也能恢复投递。
              pushState: "pending" as const,
              pushAttempts: 0,
              pushNextAt: createdAt,
              pushUpdatedAt: createdAt,
            }),
      }
      yield* write(notification)
      return notification
    })

  const list = (options: ListNotificationOptions = {}) =>
    scan().pipe(
      Effect.map((notifications) => {
        const filtered = options.unreadOnly ? notifications.filter((item) => item.readAt === undefined) : notifications
        return options.limit === undefined ? filtered : filtered.slice(0, Math.max(0, options.limit))
      }),
    )

  /**
   * 一次扫描同时产出最新 N 条通知与全部未读数：
   * TUI snapshot 原来分别 list({limit:20}) 与 list({unreadOnly:true}) 导致每次轮询两次全量 scan。
   */
  const summary = (limit = 20) =>
    scan().pipe(
      Effect.map((notifications) => ({
        notifications: notifications.slice(0, Math.max(0, limit)),
        unread: notifications.filter((item) => item.readAt === undefined).length,
      })),
    )

  /** 单条确认按 id 直接单 key 读取/写入，避免为定位一条通知扫描整个 feed。 */
  const ack = (id: string, now = Date.now()) =>
    Effect.gen(function* () {
      const current = yield* readOne(id)
      if (!current) return yield* Effect.fail(new CodedError("E_NOTIFICATION_NOT_FOUND", `通知不存在: ${id}`, 2))
      if (current.readAt !== undefined) return current
      const next: Notification = { ...current, readAt: now }
      yield* write(next)
      return next
    })

  const ackAll = (now = Date.now()) =>
    Effect.gen(function* () {
      const notifications = yield* scan()
      const updated: Notification[] = []
      for (const item of notifications) {
        if (item.readAt !== undefined) continue
        const next: Notification = { ...item, readAt: now }
        yield* write(next)
        updated.push(next)
      }
      return updated
    })

  /** 到期待重试的推送通知：只挑 pending 且 pushNextAt（缺省 createdAt）已到期的记录。 */
  const listDuePushes = (now = Date.now()) =>
    scan().pipe(
      Effect.map((notifications) =>
        notifications
          .filter(
            (item) =>
              item.sessionID !== undefined &&
              item.pushState === "pending" &&
              (item.pushNextAt ?? item.createdAt) <= now,
          )
          .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
      ),
    )

  const recordPushSuccess = (id: string, now = Date.now()) =>
    Effect.gen(function* () {
      const current = yield* readOne(id)
      if (current === undefined) return undefined
      const next: Notification = {
        ...withoutPushRetry(current),
        pushState: "sent",
        pushAttempts: (current.pushAttempts ?? 0) + 1,
        pushUpdatedAt: now,
      }
      yield* write(next)
      return next
    })

  /**
   * 记录一次推送失败：未达上限按指数退避排下一次重试；达到上限标 failed 并保留脱敏错误，
   * 通知记录本身保持可读未读，不把投递失败伪装成 sent。
   */
  const recordPushFailure = (id: string, error: string, now = Date.now()) =>
    Effect.gen(function* () {
      const current = yield* readOne(id)
      if (current === undefined) return undefined
      const attempts = (current.pushAttempts ?? 0) + 1
      const lastError = redactSecrets(error).slice(0, 500)
      const permanentlyFailed = attempts >= DEFAULT_PUSH_MAX_ATTEMPTS
      const base = withoutPushRetry(current)
      const next: Notification = permanentlyFailed
        ? {
            ...base,
            pushState: "failed",
            pushAttempts: attempts,
            pushUpdatedAt: now,
            pushLastError: lastError,
          }
        : {
            ...base,
            pushState: "pending",
            pushAttempts: attempts,
            pushNextAt: now + pushRetryDelayMs(attempts),
            pushUpdatedAt: now,
            pushLastError: lastError,
          }
      yield* write(next)
      return next
    })

  return {
    directory,
    scan,
    list,
    summary,
    add,
    ack,
    ackAll,
    listDuePushes,
    recordPushSuccess,
    recordPushFailure,
  }
}

export type NotificationPushOutcome = { readonly ok: true } | { readonly ok: false; readonly error: string }
export type NotificationPushSender = (notification: Notification) => Effect.Effect<NotificationPushOutcome>

/** 尝试一次推送并落盘结果；sender 抛错/失败都转为 failed 记录，不让推送异常吞掉通知或伪装 sent。 */
export function deliverNotificationPush(
  store: NotificationStore,
  notification: Notification,
  send: NotificationPushSender,
  now = Date.now(),
) {
  return Effect.gen(function* () {
    const outcome = yield* send(notification).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed<NotificationPushOutcome>({ ok: false, error: `push sender defect: ${Cause.pretty(cause)}` }),
      ),
    )
    if (outcome.ok) return yield* store.recordPushSuccess(notification.id, now)
    return yield* store.recordPushFailure(notification.id, outcome.error, now)
  })
}

export interface PushRetryReport {
  readonly attempted: number
  readonly sent: number
  readonly retryScheduled: number
  readonly permanentlyFailed: number
  /** 单条通知落盘结果失败（例如存储写错误）的条数；仅在 >0 时出现，不伪装成已重试/已发送。 */
  readonly errored?: number
}

/**
 * 扫描到期推送并逐个重试（tick 每拍调用）。
 * 单条通知的投递/落盘异常被隔离并计入 `errored`，不中断同一批其它通知的重试；
 * 该通知保持 pending 等待下一拍恢复，错误同时写日志供审计。
 */
export function retryDueNotificationPushes(
  store: NotificationStore,
  send: NotificationPushSender,
  now = Date.now(),
): Effect.Effect<PushRetryReport> {
  return Effect.gen(function* () {
    const due = yield* store.listDuePushes(now)
    const report = { attempted: 0, sent: 0, retryScheduled: 0, permanentlyFailed: 0 }
    let errored = 0
    for (const notification of due) {
      report.attempted += 1
      const outcome = yield* deliverNotificationPush(store, notification, send, now).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catchCause((cause) => Effect.succeed({ ok: false as const, cause })),
      )
      if (!outcome.ok) {
        errored += 1
        yield* Effect.logWarning("failed to record notification push outcome; will retry next tick", {
          id: notification.id,
          cause: outcome.cause,
        })
        continue
      }
      const updated = outcome.value
      if (updated?.pushState === "sent") report.sent += 1
      else if (updated?.pushState === "failed") report.permanentlyFailed += 1
      else report.retryScheduled += 1
    }
    return errored === 0 ? report : { ...report, errored }
  })
}

export type NotificationStore = ReturnType<typeof createNotificationStore>
