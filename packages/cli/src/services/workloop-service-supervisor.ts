import { spawn, type ChildProcess } from "node:child_process"
import { Effect, Fiber } from "effect"
import { OPENCODE_VERSION } from "../version"
import { selfCommand } from "../util/process"
import { ServiceConfig } from "./service-config"
import {
  readWorkloopServiceState,
  removeWorkloopServiceState,
  writeWorkloopServiceState,
  WORKLOOP_SERVICE_DEFAULT_PORT,
  WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
  type WorkloopServiceState,
} from "@opencode/harness/service"

/**
 * opencode service 内的 workloop web 管理台子进程托管器。
 *
 * 生命周期契约（用户确认）：
 * - 仅随 `opencode serve --service`（后台 service）启动；在 server 关闭/重启/停止时随之停止。
 * - 独立子进程 `opencode workloop-service`：崩溃/端口冲突自动指数退避重启（1s→2s→…→30s），
 *   不阻断主 server 启动；状态写入 `<state>/workloop-service.json`（status=degraded/error/restartCount），
 *   `opencode workloop status` 与 TUI 可读取。
 * - 子进程收到 SIGTERM/SIGINT 或检测到 parent PID 消失时退出；父进程 finalizer 等待退出并兜底 SIGKILL。
 * - 测试环境（OPENCODE_TEST_HOME）且未配置 workloopPort 时使用随机端口(0)，避免并发 e2e 端口冲突。
 */

const MAX_BACKOFF_MS = 30_000
const MIN_BACKOFF_MS = 1_000
const STOP_WAIT_MS = 3_000

interface SupervisorOptions {
  readonly dataDirectory: string
  readonly stateDirectory: string
  readonly parentPid: number
}

export function startWorkloopServiceSupervisor(options: SupervisorOptions) {
  return Effect.gen(function* () {
    if (process.env.OPENCODE_WORKLOOP_DISABLED === "1") {
      return { stop: () => Effect.void }
    }
    const config = yield* ServiceConfig.read().pipe(Effect.catch(() => Effect.succeed({} as ServiceConfig.Info)))
    const configuredPort = config.workloopPort
    const envPort = process.env.OPENCODE_WORKLOOP_PORT
    const port =
      configuredPort ?? (envPort !== undefined && Number.isFinite(Number(envPort)) ? Number(envPort) : undefined) ??
      (process.env.OPENCODE_TEST_HOME ? 0 : WORKLOOP_SERVICE_DEFAULT_PORT)
    const state = { stopping: false, child: undefined as ChildProcess | undefined, restartCount: 0 }
    const id = crypto.randomUUID()
    const startedAt = Date.now()

    const writeDegraded = (error: string) => {
      const current = readWorkloopServiceState(options.stateDirectory)
      const next: WorkloopServiceState = {
        schemaVersion: WORKLOOP_SERVICE_STATE_SCHEMA_VERSION,
        id: current?.id ?? id,
        version: OPENCODE_VERSION,
        hostname: "127.0.0.1",
        port: current?.port ?? (port || WORKLOOP_SERVICE_DEFAULT_PORT),
        url: current?.url ?? `http://127.0.0.1:${port || WORKLOOP_SERVICE_DEFAULT_PORT}`,
        pid: current?.pid ?? 0,
        startedAt: current?.startedAt ?? startedAt,
        updatedAt: Date.now(),
        status: "degraded",
        error,
        restartCount: state.restartCount,
        parentPid: options.parentPid,
        dataDirectory: options.dataDirectory,
      }
      try {
        writeWorkloopServiceState(options.stateDirectory, next)
      } catch {
        // 状态写入失败不阻断主服务
      }
    }

    const spawnChild = () => {
      let command: string[]
      try {
        command = [
          ...selfCommand(),
          "workloop-service",
          "--hostname",
          "127.0.0.1",
          "--port",
          String(port),
          "--state-dir",
          options.stateDirectory,
          "--data-dir",
          options.dataDirectory,
          "--parent-pid",
          String(options.parentPid),
        ]
      } catch (error) {
        writeDegraded(`无法解析 CLI 入口：${error instanceof Error ? error.message : String(error)}`)
        return
      }
      const [executable, ...args] = command
      if (executable === undefined) return
      let stderrTail = ""
      const child = spawn(executable, args, {
        env: { ...process.env, OPENCODE_WORKLOOP_STATE_DIR: options.stateDirectory },
        stdio: ["ignore", "ignore", "pipe"],
      })
      state.child = child
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-2_000)
      })
      child.once("error", (error) => {
        writeDegraded(`workloop-service 启动失败：${error.message}`)
      })
      child.once("exit", (code, signal) => {
        state.child = undefined
        if (state.stopping) return
        state.restartCount += 1
        const reason = `workloop-service 退出（code=${code ?? "null"}, signal=${signal ?? "null"}${
          stderrTail.trim() === "" ? "" : `）：${stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ")}`
        }`
        writeDegraded(reason)
      })
    }

    const loop = async () => {
      let backoff = MIN_BACKOFF_MS
      while (!state.stopping) {
        const before = state.restartCount
        spawnChild()
        const child = state.child
        if (child !== undefined) {
          await new Promise<void>((resolve) => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve()
            child.once("exit", () => resolve())
          })
        }
        if (state.stopping) break
        if (state.restartCount === before) {
          // spawn 本身失败（无 child），也走退避
          state.restartCount += 1
        }
        await new Promise((resolve) => setTimeout(resolve, backoff))
        backoff = Math.min(MAX_BACKOFF_MS, backoff * 2)
        const current = readWorkloopServiceState(options.stateDirectory)
        if (current?.status === "ready") backoff = MIN_BACKOFF_MS
      }
    }

    const loopFiber = yield* Effect.forkScoped(Effect.promise(loop))
    let stopped = false
    const stop = Effect.fn("WorkloopServiceSupervisor.stop")(function* () {
      if (stopped) return
      stopped = true
      state.stopping = true
      yield* Effect.sync(() => {
        const child = state.child
        if (child !== undefined && child.exitCode === null) {
          try {
            child.kill("SIGTERM")
          } catch {
            // 进程已消失
          }
        }
      })
      yield* Effect.promise(async () => {
        const child = state.child
        if (child === undefined || child.exitCode !== null) return
        await Promise.race([
          new Promise<void>((resolve) => child.once("exit", () => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, STOP_WAIT_MS)),
        ])
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL")
          } catch {
            // 忽略
          }
        }
      })
      yield* Effect.sync(() => {
        try {
          const current = readWorkloopServiceState(options.stateDirectory)
          if (current?.pid !== undefined && current.pid > 0) {
            // 只在其状态属于本托管实例或已离线时移除，避免误删后继服务状态
            const ended = (() => {
              try {
                process.kill(current.pid, 0)
                return false
              } catch {
                return true
              }
            })()
            if (ended) removeWorkloopServiceState(options.stateDirectory)
          }
        } catch {
          // 忽略清理错误
        }
      })
      yield* Effect.ignore(Fiber.interrupt(loopFiber))
    })
    yield* Effect.addFinalizer(() => stop())
    return { stop }
  })
}
