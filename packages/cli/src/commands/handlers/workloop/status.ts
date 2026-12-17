import { existsSync } from "node:fs"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { harnessDbPath, openHarnessDbAt } from "@opencode/harness/db"
import { probeWorkloopService, readWorkloopServiceState } from "@opencode/harness/service"
import { readWorkloopControlView, type WorkloopControlView } from "@opencode/harness/workloop/control"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.workloop.commands.status,
  Effect.fn("cli.workloop.status")(function* (input) {
    const global = yield* Global.Service
    const stateDirectory = process.env.OPENCODE_WORKLOOP_STATE_DIR ?? global.state
    const state = readWorkloopServiceState(stateDirectory)
    let control: WorkloopControlView | undefined
    if (existsSync(harnessDbPath(global.data))) {
      const db = openHarnessDbAt(global.data)
      try {
        control = yield* readWorkloopControlView(db.storage, process.cwd(), process.env)
      } finally {
        db.close()
      }
    }
    if (state === undefined) {
      if (input.json) process.stdout.write(JSON.stringify({ status: "stopped", ...(control === undefined ? {} : { control }) }) + "\n")
      else {
        process.stdout.write("workloop service: stopped\n")
        if (control !== undefined) {
          process.stdout.write(`workloop switch: effective=${control.effective} (global=${control.global.mode}, project=${control.project.mode}, ${control.reason})\n`)
        }
      }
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
          ...(control === undefined ? {} : { control }),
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
          ...(control === undefined
            ? []
            : [`workloop switch: effective=${control.effective} (global=${control.global.mode}, project=${control.project.mode}, ${control.reason})`]),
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
