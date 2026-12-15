export * as Workloop from "./workloop.js"

import { Context, Effect, Layer, Ref } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Workloop as WorkloopSchema } from "@opencode/schema/workloop"

/** The item and result shapes are shared with plugins: one definition in Schema, no adapter fields. */
export type Item = WorkloopSchema.Item
export type Result = WorkloopSchema.Result

/**
 * The work a plugin feeds the loop, in Effect terms. The Source owns where the pool lives and
 * how evidence is judged; the loop only runs one item at a time and hands the result back.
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
