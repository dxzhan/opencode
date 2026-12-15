export * as WorkloopPlugin from "./workloop.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Duration, Effect, Option, Ref, Schema, Stream } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Workloop as WorkloopSchema } from "@opencode/schema/workloop"
import { SessionSchema } from "../session/schema.js"
import { Workloop } from "../workloop.js"

/**
 * Drives a Source one item at a time: take the next item, run it in its own Session, hand the
 * result back to the Source, repeat. The Source owns all policy (evidence, retries, DAG,
 * ledger); this plugin only owns the loop and never judges a worker by its own words.
 */

/** How often the loop looks for work when no event wakes it. */
const TICK = Duration.seconds(15)
/** An empty pool repeats every tick; the warning is worth one line an hour, not one per tick. */
const EMPTY_QUIET = Duration.hours(1)
const PENDING = "workloop.pending"

// Only what settling needs: the Source can look the rest of its item up by id.
const Pending = Schema.Struct({
  sessionID: Schema.String,
  item: WorkloopSchema.Item,
})
type Pending = typeof Pending.Type
const decodePending = Schema.decodeUnknownOption(Schema.fromJsonString(Pending))

export const Plugin = define({
  id: "opencode.workloop",
  effect: Effect.fn(function* (ctx) {
    const workloop = yield* Workloop.Service
    const busy = yield* Ref.make(false)
    const lastEmpty = yield* Ref.make<number | undefined>(undefined)

    const readPending = () =>
      ctx.storage.get(PENDING).pipe(
        Effect.map((value) =>
          typeof value === "string" ? Option.getOrUndefined(decodePending(value)) : undefined,
        ),
      )

    // The worker's last words, for the Source to weigh. Evidence stays the Source's job.
    const finalText = (sessionID: SessionSchema.ID) =>
      ctx.session.context({ sessionID }).pipe(
        Effect.map((messages) => {
          const last = messages.findLast((message) => message.type === "assistant")
          if (last?.type !== "assistant") return ""
          return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
        }),
      )

    const settle = (pending: Pending, error?: string) =>
      Effect.gen(function* () {
        const source = yield* workloop.get(ctx.location.directory)
        yield* ctx.storage.remove(PENDING)
        if (source === undefined) return
        const text = yield* finalText(SessionSchema.ID.make(pending.sessionID)).pipe(
          Effect.catchCause(() => Effect.succeed("")),
        )
        yield* source
          .settle({
            item: pending.item,
            sessionID: pending.sessionID,
            text,
            ...(error === undefined ? {} : { error }),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("workloop: settle failed", { item: pending.item.id, cause }),
            ),
          )
      })

    const run = Effect.fn("Workloop.run")(function* () {
      const wasBusy = yield* Ref.modify(busy, (running) => [running, true])
      if (wasBusy) return
      yield* Effect.gen(function* () {
        if ((yield* readPending()) !== undefined) return
        const source = yield* workloop.get(ctx.location.directory)
        if (source === undefined) return
        let item = yield* source.next
        if (item === undefined && source.replenish !== undefined) {
          const added = yield* source.replenish
          if (added > 0) item = yield* source.next
        }
        if (item === undefined) {
          const now = Date.now()
          const last = yield* Ref.get(lastEmpty)
          if (last === undefined || now - last > Duration.toMillis(EMPTY_QUIET)) {
            yield* Ref.set(lastEmpty, now)
            yield* Effect.logWarning("workloop: pool is empty and replenish added nothing")
          }
          return
        }
        yield* Ref.set(lastEmpty, undefined)
        const session = yield* ctx.session.create({
          title: item.title,
          ...(item.agent === undefined ? {} : { agent: Agent.ID.make(item.agent) }),
          ...(item.model === undefined ? {} : { model: Model.Ref.parse(item.model) }),
        })
        // Written before the prompt: a worker that finishes instantly must still find its record.
        const pending: Pending = { sessionID: session.id, item }
        yield* ctx.storage.set(PENDING, JSON.stringify(pending))
        yield* ctx.session.prompt({ sessionID: session.id, text: item.brief })
      }).pipe(Effect.ensuring(Ref.set(busy, false)))
    })

    // A pending worker from an earlier process: still running => its event settles it later;
    // already idle => settle now, or nothing would ever wake it.
    yield* Effect.gen(function* () {
      const pending = yield* readPending()
      if (pending === undefined) return
      const messages = yield* ctx.session
        .context({ sessionID: SessionSchema.ID.make(pending.sessionID) })
        .pipe(Effect.catchCause(() => Effect.succeed([])))
      if (messages.at(-1)?.type === "idle") yield* settle(pending)
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("workloop: recovery failed", { cause })))

    yield* ctx.event
      .subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
      })
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const pending = yield* readPending()
            if (pending === undefined || pending.sessionID !== event.data.sessionID) return
            if (event.type === "session.execution.succeeded") return yield* settle(pending)
            if (event.type === "session.execution.failed")
              return yield* settle(pending, `execution failed: ${event.data.error.message}`)
            // A shutdown interrupt is not the item's verdict: keep it pending and settle on recovery.
            if (event.data.reason !== "user") return
            yield* settle(pending, "interrupted by the user")
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    // The loop runs in its own fiber: its Session work waits for plugin activation, and
    // activation waits for this setup to return. Running the first tick inline would deadlock.
    yield* Effect.gen(function* () {
      while (true) {
        yield* run().pipe(Effect.catchCause((cause) => Effect.logWarning("workloop: tick failed", { cause })))
        yield* Effect.sleep(TICK)
      }
    }).pipe(Effect.forkScoped({ startImmediately: true }))
  }),
})
