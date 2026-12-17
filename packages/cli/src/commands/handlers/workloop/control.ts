import path from "node:path"
import { Effect, Option } from "effect"
import { Global } from "@opencode/util/global"
import { openHarnessDbAt } from "@opencode/harness/db"
import { discoverProjects } from "@opencode/harness/service/store"
import {
  mainServiceAuthHeaders,
  readMainServiceRegistration,
} from "@opencode/harness/service/state"
import {
  readWorkloopControlView,
  workloopControlMessage,
  writeWorkloopControl,
  type WorkloopControlMode,
} from "@opencode/harness/workloop/control"
import { createWorkloopStore } from "@opencode/harness/workloop/store"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

/**
 * `opencode workloop control --mode enabled|paused|stopped [--global] [--directory DIR]`
 *
 * 审计要点：
 * - 直接写独立 harness.db 的全局/项目开关，不依赖 workloop service 或主 server 在线；
 *   各插件实例下一拍（<=15s）读取同一 DB 状态立即生效；也能在修复“其它项目 service 启动就自动跑”时先全局停止。
 * - stopped 时同时把范围内 running 任务退回 pending（不丢任务/不增 attempts），并尽力通过主 server API
 *   中断原 worker session；主服务离线/会话不存在不阻塞开关落地。
 * - mode 使用封闭枚举，非法值显式报错退出，不猜测；不写项目目录/官方数据库。
 */
export default Runtime.handler(
  Commands.commands.workloop.commands.control,
  Effect.fn("cli.workloop.control")(function* (input) {
    const global = yield* Global.Service
    const rawMode = Option.getOrUndefined(input.mode)?.trim().toLowerCase()
    if (rawMode !== "enabled" && rawMode !== "paused" && rawMode !== "stopped") {
      return yield* Effect.fail(
        new Error("workloop control 需要 --mode enabled|paused|stopped"),
      )
    }
    const mode: WorkloopControlMode = rawMode
    const scope: "global" | "project" = input.global ? "global" : "project"
    const reason = Option.getOrUndefined(input.reason)
    const directory = path.resolve(Option.getOrUndefined(input.directory) ?? process.cwd())
    const stateDirectory = process.env.OPENCODE_WORKLOOP_STATE_DIR ?? global.state
    const db = openHarnessDbAt(global.data)
    try {
      yield* writeWorkloopControl(db.storage, {
        scope,
        ...(scope === "project" ? { directory } : {}),
        mode,
        updatedBy: "cli",
        ...(reason === undefined ? {} : { reason }),
      })
      if (mode === "stopped") {
        const targets =
          scope === "global"
            ? (yield* Effect.promise(() => discoverProjects(db))).map((item) => item.directory)
            : [directory]
        const registration = readMainServiceRegistration(stateDirectory)
        for (const target of targets) {
          const store = createWorkloopStore(db.storage, target)
          const tasks = yield* store.list().pipe(Effect.catchCause(() => Effect.succeed([])))
          for (const task of tasks) {
            if (task.status !== "running") continue
            const sessionID = task.sessionID
            yield* store
              .requeueTask(task, { nextAutoAt: Date.now(), now: Date.now() })
              .pipe(Effect.catchCause(() => Effect.void))
            if (sessionID !== undefined && registration !== undefined) {
              yield* Effect.promise(() =>
                fetch(
                  new URL(`/api/session/${encodeURIComponent(sessionID)}/interrupt`, registration.url),
                  {
                    method: "POST",
                    headers: { ...mainServiceAuthHeaders(registration), "content-type": "application/json" },
                    body: JSON.stringify({ resume: false }),
                    signal: AbortSignal.timeout(5_000),
                  },
                ).then(
                  () => undefined,
                  () => undefined,
                ),
              )
            }
          }
        }
      }
      const view = yield* readWorkloopControlView(db.storage, directory, process.env)
      process.stdout.write(
        [
          workloopControlMessage(mode),
          `scope:     ${scope}${scope === "project" ? ` (${directory})` : ""}`,
          `effective: ${view.effective} · ${view.reason}`,
          `global:    ${view.global.mode} · project: ${view.project.mode}`,
        ].join("\n") + "\n",
      )
    } finally {
      db.close()
    }
  }),
)
