export * as Workloop from "./workloop.js"

import { Context, Effect, Layer, Ref } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import type { SessionSchema } from "./session/schema.js"

/**
 * One unit of work a Source hands the loop. The Source owns what an item means; the loop only
 * runs it in a session and hands the result back.
 */
export interface Item {
  readonly id: string
  readonly title: string
  /** What the worker is told. The Source owns the wording; the loop adds nothing. */
  readonly brief: string
  readonly agent?: Agent.ID
  readonly model?: Model.Ref
}

export interface Result {
  readonly item: Item
  readonly sessionID: SessionSchema.ID
  /** The worker's final text, for the Source to weigh. Never evidence on its own. */
  readonly text: string
  /** Why the worker ended badly, when it did. The Source decides what that means. */
  readonly error?: string
}

/**
 * The work a loop draws from. Implemented by a plugin that knows where the pool lives
 * (a project database, a ledger, an issue tracker).
 */
export interface Source {
  /** The next item to run, or undefined when the pool is empty right now. */
  readonly next: Effect.Effect<Item | undefined>
  /** Record the result. The Source owns retries, DAG successors, evidence and the ledger. */
  readonly settle: (result: Result) => Effect.Effect<void>
  /** Try to create work when the pool is empty. Returns how many items it added. */
  readonly replenish?: Effect.Effect<number>
}

export interface Interface {
  /** One Source per Location directory: a plugin of one project must not feed the loop of another. */
  readonly register: (directory: string, source: Source) => Effect.Effect<void>
  readonly get: (directory: string) => Effect.Effect<Source | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Workloop") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sources = yield* Ref.make<ReadonlyMap<string, Source>>(new Map())
    return Service.of({
      register: Effect.fn("Workloop.register")(function* (directory, source) {
        yield* Ref.update(sources, (current) => new Map(current).set(directory, source))
      }),
      get: Effect.fn("Workloop.get")(function* (directory) {
        return (yield* Ref.get(sources)).get(directory)
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
