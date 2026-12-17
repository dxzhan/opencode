import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { probeWorkloopService, readWorkloopServiceState } from "@opencode/harness/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.workloop.commands.status,
  Effect.fn("cli.workloop.status")(function* (input) {
    const global = yield* Global.Service
    const stateDirectory = process.env.OPENCODE_WORKLOOP_STATE_DIR ?? global.state
    const state = readWorkloopServiceState(stateDirectory)
    if (state === undefined) {
      if (input.json) process.stdout.write(JSON.stringify({ status: "stopped" }) + "\n")
      else process.stdout.write("workloop service: stopped\n")
      return
    }
    const probe = yield* Effect.promise(() => probeWorkloopService(state.url))
    if (input.json) {
      process.stdout.write(
        JSON.stringify({
          ...state,
          healthy: probe.ok,
          ...(probe.error === undefined ? {} : { probeError: probe.error }),
          ...(probe.body === undefined ? {} : { health: probe.body }),
        }) + "\n",
      )
      return
    }
    if (probe.ok) {
      process.stdout.write(
        [
          `workloop service: ${state.status === "ready" ? "ready" : state.status}`,
          `url:           ${state.url}`,
          `pid:           ${state.pid}`,
          `version:       ${state.version}`,
          `main server:   ${state.mainServerOnline === false ? "offline (read-only degradation)" : "online"}`,
        ].join("\n") + "\n",
      )
      return
    }
    process.stdout.write(
      [
        `workloop service: unhealthy (${probe.error ?? `HTTP ${probe.status ?? "?"}`})`,
        `url:           ${state.url}`,
        ...(state.error === undefined ? [] : [`last error:    ${state.error}`]),
        ...(state.restartCount === undefined ? [] : [`restarts:      ${state.restartCount}`]),
      ].join("\n") + "\n",
    )
  }),
)
