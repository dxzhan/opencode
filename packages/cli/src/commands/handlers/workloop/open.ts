import { spawn } from "node:child_process"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { probeWorkloopService, readWorkloopServiceState } from "@opencode/harness/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.workloop.commands.open,
  Effect.fn("cli.workloop.open")(function* (input) {
    const global = yield* Global.Service
    const stateDirectory = process.env.OPENCODE_WORKLOOP_STATE_DIR ?? global.state
    const state = readWorkloopServiceState(stateDirectory)
    if (state === undefined) {
      return yield* Effect.fail(
        new Error("workloop service 未运行：请先运行 `opencode service start` 或查看 `opencode workloop status`"),
      )
    }
    const probe = yield* Effect.promise(() => probeWorkloopService(state.url))
    if (!probe.ok) {
      return yield* Effect.fail(
        new Error(`workloop service 不可用（${state.url}）：${probe.error ?? `HTTP ${probe.status ?? "?"}`}`),
      )
    }
    process.stdout.write(state.url + "\n")
    if (input.print) return
    try {
      const [cmd, args] =
        process.platform === "darwin"
          ? ["open", [state.url]]
          : process.platform === "win32"
            ? ["cmd", ["/c", "start", "", state.url]]
            : ["xdg-open", [state.url]]
      const child = spawn(cmd as string, args as string[], { detached: true, stdio: "ignore" })
      child.once("error", () => {
        // 打开浏览器失败时 URL 已打印，由用户手动打开。
      })
      child.unref()
    } catch {
      // 无桌面环境时保持打印 URL 即可
    }
  }),
)
