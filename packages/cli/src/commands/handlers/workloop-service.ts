import { randomUUID } from "node:crypto"
import { Effect, Option } from "effect"
import { Global } from "@opencode/util/global"
import {
  startWorkloopServiceServer,
  workloopServiceStatePath,
  workloopServiceURL,
  writeWorkloopServiceState,
  WORKLOOP_SERVICE_DEFAULT_PORT,
  WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
  type WorkloopServiceState,
} from "@opencode/harness/service"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { OPENCODE_VERSION } from "../../version"

/**
 * 内部子进程入口：`opencode workloop-service`。
 * 由 `opencode serve --service` 的 workloop supervisor 启动并托管；也可前台手工运行用于开发/排障。
 * 边界：只监听 loopback；不重启/不拉起主 server；主 server 离线时管理台自动降级只读。
 */
export default Runtime.handler(
  Commands.commands["workloop-service"],
  Effect.fn("cli.workloop-service")(function* (input) {
    const global = yield* Global.Service
    const stateDirectory = Option.getOrUndefined(input.stateDir) ?? global.state
    const dataDirectory = Option.getOrUndefined(input.dataDir) ?? global.data
    const hostname = Option.getOrUndefined(input.hostname) ?? "127.0.0.1"
    const portOption = Option.getOrUndefined(input.port)
    const envPort = process.env.OPENCODE_WORKLOOP_PORT
    const port =
      portOption ??
      (envPort !== undefined && Number.isFinite(Number(envPort))
        ? Number(envPort)
        : WORKLOOP_SERVICE_DEFAULT_PORT)
    const parentPid = Option.getOrUndefined(input.parentPid)
    const id = randomUUID()
    const startedAt = Date.now()
    const url = workloopServiceURL(hostname, port)

    const server = yield* Effect.tryPromise({
      try: () =>
        startWorkloopServiceServer({
          dataDirectory,
          stateDirectory,
          version: OPENCODE_VERSION,
          hostname,
          port,
          ...(parentPid === undefined ? {} : { parentPid }),
        }),
      catch: (error) => {
        const message = error instanceof Error ? error.message : String(error)
        const degraded: WorkloopServiceState = {
          schemaVersion: WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
          id,
          version: OPENCODE_VERSION,
          hostname,
          port,
          url,
          pid: process.pid,
          startedAt,
          updatedAt: Date.now(),
          status: "degraded",
          error: message,
          ...(parentPid === undefined ? {} : { parentPid }),
          dataDirectory,
        }
        try {
          writeWorkloopServiceState(stateDirectory, degraded)
        } catch {
          // 状态写入失败不覆盖原始 listen 错误
        }
        return new Error(`workloop-service 启动失败：${message}`)
      },
    })
    yield* Effect.logInfo("workloop service listening", { url: server.url, state: workloopServiceStatePath(stateDirectory) })
    yield* Effect.addFinalizer(() => Effect.promise(() => server.close()))

    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          let shuttingDown = false
          const finish = () => {
            if (shuttingDown) return
            shuttingDown = true
            if (parentTimer !== undefined) clearInterval(parentTimer)
            server.close().then(
              () => resolve(),
              () => resolve(),
            )
          }
          process.once("SIGTERM", finish)
          process.once("SIGINT", finish)
          let parentTimer: ReturnType<typeof setInterval> | undefined
          if (parentPid !== undefined) {
            const checkParent = () => {
              try {
                process.kill(parentPid, 0)
              } catch {
                finish()
              }
            }
            parentTimer = setInterval(checkParent, 2_000)
            parentTimer.unref?.()
            checkParent()
          }
        }),
    )
  }),
)
