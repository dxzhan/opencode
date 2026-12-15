import type { Effect } from "effect"
import type { Workloop } from "@opencode/schema/workloop"

export interface WorkloopDomain {
  /** Feed this Location's native loop from a pool this plugin owns. */
  readonly register: (source: Workloop.Source) => Effect.Effect<void>
}
