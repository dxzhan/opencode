import { describe, expect } from "bun:test"
import { Effect, Layer, Schedule } from "effect"
import { TestLLM } from "@opencode/ai/testing"
import { ChatCompletions } from "@opencode/ai/apis"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Workloop, type Item, type Result } from "@opencode/core/workloop"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { tempLocationLayer } from "../fixture/location"
import { offlineModels } from "../fixture/models"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Finished the item.", "work") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([Session.node, LocationServiceMap.node, Job.node, KV.node, Workloop.node, Location.node]),
      [
      Global.node.replace(tempGlobalLayer),
      Location.node.replace(tempLocationLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "workloop",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("workloop"), providerID: Provider.ID.make("test") })

interface Feed {
  next: Item | undefined
  added: number
  readonly results: Result[]
}

function source(feed: Feed) {
  return {
    next: Effect.sync(() => feed.next),
    settle: (result: Result) =>
      Effect.sync(() => {
        feed.results.push(result)
      }),
    replenish: Effect.sync(() => {
      if (feed.added > 0) feed.next = item("refilled")
      return feed.added
    }),
  } satisfies Workloop.Source
}

const item = (id: string): Item => ({ id, title: `Work ${id}`, brief: `Do ${id} and report the evidence.` })

function project() {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    const workloop = yield* Workloop.Service
    const feed: Feed = { next: item("first"), added: 0, results: [] }
    yield* workloop.register(location.directory, source(feed))
    const sessions = yield* Session.Service
    const session = yield* sessions.create({ title: "Loop root", model, location: { directory: location.directory } })
    // Internal plugins activate on the first Session work, not on create.
    yield* sessions.prompt({ sessionID: session.id, text: "Start the loop." })
    yield* sessions.wait(session.id)
    return { feed, session, sessions }
  })
}

// The loop dispatches from a plugin fiber, so a test observes it through the Source.
function eventually<A>(effect: Effect.Effect<A, unknown>, done: (value: A) => boolean) {
  return effect.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis") }),
    Effect.timeout("10 seconds"),
    Effect.orDie,
  )
}

describe("workloop plugin", () => {
  it.live("runs the next item in its own session and settles with the worker's text", () =>
    Effect.gen(function* () {
      const { feed, session } = yield* project()
      yield* eventually(
        Effect.sync(() => feed.results.length),
        (count) => count > 0,
      )
      expect(feed.results[0]).toMatchObject({ item: { id: "first" }, text: expect.stringContaining("Finished") })
      // The worker is a session of its own, not the session that happened to activate the plugin.
      expect(feed.results[0]!.sessionID).not.toBe(session.id)
    }),
  )

  it.live("asks the source to replenish an empty pool and runs what it added", () =>
    Effect.gen(function* () {
      const location = yield* Location.Service
      const workloop = yield* Workloop.Service
      const feed: Feed = { next: undefined, added: 1, results: [] }
      yield* workloop.register(location.directory, source(feed))
      const sessions = yield* Session.Service
      const root = yield* sessions.create({
        title: "Loop root",
        model,
        location: { directory: location.directory },
      })
      yield* sessions.prompt({ sessionID: root.id, text: "Start the loop." })
      yield* sessions.wait(root.id)
      yield* eventually(
        Effect.sync(() => feed.results.length),
        (count) => count > 0,
      )
      expect(feed.results[0]).toMatchObject({ item: { id: "refilled" } })
    }),
  )

  it.live("starts no session when the pool is empty and replenish adds nothing", () =>
    Effect.gen(function* () {
      const location = yield* Location.Service
      const workloop = yield* Workloop.Service
      const feed: Feed = { next: undefined, added: 0, results: [] }
      yield* workloop.register(location.directory, source(feed))
      const sessions = yield* Session.Service
      const root = yield* sessions.create({
        title: "Loop root",
        model,
        location: { directory: location.directory },
      })
      yield* sessions.prompt({ sessionID: root.id, text: "Start the loop." })
      yield* sessions.wait(root.id)
      yield* Effect.sleep("300 millis")
      expect(feed.results).toEqual([])
      // Only the root session exists: the loop did not invent work.
      expect((yield* sessions.list({})).data).toHaveLength(1)
    }),
  )
})
