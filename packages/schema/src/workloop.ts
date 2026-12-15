export * as Workloop from "./workloop.js"

import { Schema } from "effect"
import { optional } from "./schema.js"

/** One unit of work a plugin's Source hands the native loop. */
export const Item = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** What the worker is told. The Source owns the wording; the loop adds nothing. */
  brief: Schema.String,
  /** Registered agent name, such as "superagent-worker". */
  agent: optional(Schema.String),
  /** "providerID/modelID", or "providerID/modelID#variant". */
  model: optional(Schema.String),
})
export interface Item extends Schema.Schema.Type<typeof Item> {}

export const Result = Schema.Struct({
  item: Item,
  sessionID: Schema.String,
  /** The worker's final text, for the Source to weigh. Never evidence on its own. */
  text: Schema.String,
  /** Why the worker ended badly, when it did. The Source decides what that means. */
  error: optional(Schema.String),
})
export interface Result extends Schema.Schema.Type<typeof Result> {}

/**
 * The work a plugin feeds the loop. The plugin owns where the pool lives and how evidence is
 * judged; the loop only runs one item at a time and hands the result back.
 */
export interface Source {
  /** The next item to run, or undefined when the pool is empty right now. */
  readonly next: () => Promise<Item | undefined>
  /** Record the result. The Source owns retries, DAG successors, evidence and the ledger. */
  readonly settle: (result: Result) => Promise<void>
  /** Try to create work when the pool is empty. Returns how many items it added. */
  readonly replenish?: () => Promise<number>
}
