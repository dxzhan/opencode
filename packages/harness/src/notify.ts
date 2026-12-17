import type { StorageDomain } from "@opencode/plugin/effect/storage"
import { Effect, Schema } from "effect"
import { redactSecrets } from "./redact.js"
import { CodedError } from "./workloop/errors.js"

export const NotificationLevel = Schema.Literals(["info", "success", "warning", "error"])
export type NotificationLevel = typeof NotificationLevel.Type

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
})
export interface Notification extends Schema.Schema.Type<typeof Notification> {}

const decodeNotification = Schema.decodeUnknownOption(Schema.fromJsonString(Notification))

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

  const add = (input: AddNotificationInput) =>
    Effect.gen(function* () {
      const kind = input.kind.trim()
      const title = input.title.trim()
      const body = input.body.trim()
      if (!kind || !title || !body) {
        return yield* Effect.fail(new CodedError("E_NOTIFY_INPUT", "kind/title/body 不能为空", 2))
      }
      const notification: Notification = {
        id: crypto.randomUUID(),
        level: input.level ?? "info",
        kind,
        title: redactSecrets(title),
        body: redactSecrets(body),
        createdAt: input.now ?? Date.now(),
        ...(input.taskCode === undefined ? {} : { taskCode: input.taskCode }),
        ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
        ...(input.sessionID === undefined ? {} : { sessionID: input.sessionID }),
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

  const ack = (id: string, now = Date.now()) =>
    Effect.gen(function* () {
      const notifications = yield* scan()
      const current = notifications.find((item) => item.id === id)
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

  return { directory, scan, list, summary, add, ack, ackAll }
}

export type NotificationStore = ReturnType<typeof createNotificationStore>
