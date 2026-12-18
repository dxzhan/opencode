import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { EffectFlock } from "@opencode/util/effect-flock"
import {
  OPENCODE_ARTIFACT,
  OPENCODE_CHANNEL,
  OPENCODE_LOCAL,
  OPENCODE_SOURCE_PATH,
  OPENCODE_UPSTREAM_VERSION,
  OPENCODE_VERSION,
} from "../version"
import { Context, Duration, Effect, FileSystem, Layer, Option, Ref, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { parse, type ParseError } from "jsonc-parser"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { access, readFile } from "node:fs/promises"
import path from "node:path"
import { stripVTControlCharacters } from "node:util"
import { RetainedImage } from "./retained-image"
import { action, parseReleaseVersion, type Policy } from "./updater-action"
import { errorMessage } from "../util/error"

/**
 * 本地构建（channel=local 且通过 npm 安装）只做官方更新通知：
 * 本地版本是官方版本 + semver build metadata（如 2.5.1+local.20261216120641）。
 * `action` 按 semver 比较时忽略 build metadata：官方 2.5.1 与本机 2.5.1+local.x 视为同一
 * 发行（不误报），官方 2.5.2 视为更新（触发通知/合并构建部署循环）。
 * 策略固定 notify，绝不自动安装官方包覆盖本地改动。source checkout 不走这里。
 */
export function localUpdateAction(current: string, latest: string, policy: Policy): Policy | "none" {
  if (policy === "disable") return "none"
  return action(current, latest, "notify")
}

/** 暂存目录里由 sandbox.sh stage 写出的本地更新包描述。 */
export type LocalStagedPackage = {
  readonly name?: string
  readonly version: string
  readonly upstreamVersion?: string
  readonly mainTarball: string
  readonly mainSha256: string
  readonly platformTarball: string
  readonly platformSha256: string
  readonly binarySha256?: string
  readonly stagedAt?: string
}

/** 暂存版本是否比当前已安装本地版本更值得安装（同一官方 core 的本地重建也算新）。 */
export function localStagedAvailable(staged: string, current: string): boolean {
  const next = parseReleaseVersion(staged)
  const cur = parseReleaseVersion(current)
  if (!next || !cur) return false
  const a = next.core.split(".").map(Number)
  const b = cur.core.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!
  }
  return staged.trim().replace(/^v/, "") !== current.trim().replace(/^v/, "")
}

function safeTarballName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && path.basename(name) === name && !name.includes("..")
}

async function readLocalStaged(dir: string): Promise<LocalStagedPackage | undefined> {
  try {
    const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as Partial<LocalStagedPackage>
    if (typeof manifest.version !== "string" || !parseReleaseVersion(manifest.version)) return undefined
    if (!safeTarballName(manifest.mainTarball) || !safeTarballName(manifest.platformTarball)) return undefined
    if (typeof manifest.mainSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.mainSha256)) return undefined
    if (typeof manifest.platformSha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.platformSha256)) return undefined
    await access(path.join(dir, manifest.mainTarball))
    await access(path.join(dir, manifest.platformTarball))
    return manifest as LocalStagedPackage
  } catch {
    return undefined
  }
}

function fileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(file)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", reject)
    stream.on("end", () => resolve(hash.digest("hex")))
  })
}

type AutoUpdateState = {
  readonly version: string
  readonly pid?: number
  readonly status: "running" | "failed" | "succeeded"
  readonly startedAt: string
  readonly updatedAt?: string
  readonly log: string
  readonly attempts?: number
  readonly error?: string
  readonly nextRetryAt?: string
  readonly exitCode?: number | null
  readonly signal?: string | null
}

const AUTO_UPDATE_MAX_ATTEMPTS = 3
const AUTO_UPDATE_RETRY_DELAY_MS = 10 * 60 * 1000
const AUTO_UPDATE_LOCK_STALE_MS = 60 * 1000

/** 本地自动更新子进程固定参数：`--standalone` 使用私有 server，避免主 service 重启/停止时 ECONNRESET 打断合并构建。 */
export function localAutomationArgs(prompt: string): string[] {
  return ["--standalone", "run", prompt]
}

/**
 * 自动更新状态机（纯函数便于单测）：
 * - 同官方版本正在跑且 pid 存活 -> already-running；
 * - 已完成 -> already-succeeded；
 * - 进程已死但状态仍 running（父进程/service 被杀/崩溃遗留）按失败回收，允许在次数上限内重试；
 * - 失败后遵守 nextRetryAt 冷却，超过最大尝试次数不再无限重试（防刷屏）。
 */
export function localAutomationDecision(input: {
  readonly existing: AutoUpdateState | undefined
  readonly alive: boolean
  readonly now: number
  readonly officialVersion: string
  readonly maxAttempts?: number
}): { readonly action: "start"; readonly attempts: number } | { readonly action: "skip"; readonly reason: string; readonly staleFailure?: boolean } {
  const maxAttempts = Math.max(1, input.maxAttempts ?? AUTO_UPDATE_MAX_ATTEMPTS)
  const existing = input.existing
  if (existing === undefined || existing.version !== input.officialVersion) {
    return { action: "start", attempts: 1 }
  }
  if (existing.status === "succeeded") return { action: "skip", reason: "already-succeeded" }
  if (existing.status === "running" && input.alive) return { action: "skip", reason: "already-running" }
  const staleFailure = existing.status === "running" && !input.alive
  const attempts = existing.attempts ?? 1
  if (attempts >= maxAttempts) return { action: "skip", reason: "previous-failed", ...(staleFailure ? { staleFailure: true } : {}) }
  if (existing.nextRetryAt !== undefined) {
    const retryAt = Date.parse(existing.nextRetryAt)
    if (Number.isFinite(retryAt) && retryAt > input.now)
      return { action: "skip", reason: "retry-cooldown", ...(staleFailure ? { staleFailure: true } : {}) }
  }
  return { action: "start", attempts: attempts + 1 }
}

function manifestAdvanced(dir: string, localVersion: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) as { version?: unknown }
    return typeof manifest.version === "string" && localStagedAvailable(manifest.version, localVersion)
  } catch {
    return false
  }
}

function readAutoUpdateState(dir: string): AutoUpdateState | undefined {
  try {
    return JSON.parse(readFileSync(path.join(dir, "auto-state.json"), "utf8")) as AutoUpdateState
  } catch {
    return undefined
  }
}

function writeAutoUpdateState(dir: string, state: AutoUpdateState): void {
  mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, "auto-state.json.tmp")
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(tmp, path.join(dir, "auto-state.json"))
}

function processAlive(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function safeFilePart(text: string): string {
  return text.replace(/[^A-Za-z0-9._+-]/g, "_")
}

/** 官方更新触发本地 opencode run 会话时用的固定任务说明（导出便于测试断言）。 */
export function buildLocalAutomationPrompt(input: {
  readonly sourceDir: string
  readonly localVersion: string
  readonly upstreamVersion: string
  readonly officialVersion: string
  readonly stageDir: string
}) {
  const sandbox = path.join(input.sourceDir, "script/sandbox/sandbox.sh")
  return [
    `你在 ${input.sourceDir} 工作。请自动完成本机本地构建包的官方更新准备，不要向用户提问。`,
    `当前状态：本机安装本地构建 ${input.localVersion}（官方基线 ${input.upstreamVersion}），官方已发布 ${input.officialVersion}。`,
    "目标：把官方新版合并进本仓库源码，构建/测试本地成品包，并把已验证的成品包 stage 到暂存目录；之后由用户在当前 opencode 会话里用 /update 安装（不要自行部署）。",
    "远端约定：official 是官方上游（只从这里拉取官方代码），origin 是本机定制 fork（本地修改推送到这里）；禁止向 official 推送。",
    "步骤：",
    "1. 用 git status 检查仓库并保留所有本地修改；如有未提交的本地改动先提交，不要 git reset --hard、不要 git clean、不要丢弃已有改动。",
    "2. 同步官方代码：运行 git pull official dev（如仓库默认 rebase 则用 git pull --no-rebase official dev；只从 official 拉取，禁止从 origin 拉官方代码）。",
    "3. 遇到冲突时保留本地沙箱、本地版本号、官方更新通知、/update 暂存安装与 workloop 改动；解决后完成 merge commit。",
    "4. 依次运行以下命令并确认每步退出码为 0（需要时先 sandbox up）：",
    `   bash ${sandbox} up`,
    `   bash ${sandbox} build`,
    `   bash ${sandbox} pack`,
    `   bash ${sandbox} e2e --scenario workloop`,
    `   bash ${sandbox} stage --dir ${input.stageDir}`,
    "   若 e2e/stage 失败，先修复并重跑；不要绕过检查、不要伪造成功。",
    "5. 仅在验证与 stage 成功后，把本地提交推送到定制 fork：git push origin HEAD（分支尚无 upstream 时用 git push -u origin HEAD）；禁止推送到 official。",
    "6. 禁止运行 sandbox.sh deploy，禁止停止/重启/杀掉正在运行的 opencode 服务；部署留给用户在会话里 /update 完成。",
    `7. 完成条件：e2e 通过、stage 写出 ${path.join(input.stageDir, "manifest.json")}（版本应大于 ${input.localVersion}）且本地提交已 push 到 origin。在最终回复里列出实际执行的命令与结果。`,
  ].join("\n")
}

function startLocalAutomation(input: {
  readonly dir: string
  readonly sourceDir: string
  readonly localVersion: string
  readonly upstreamVersion: string
  readonly officialVersion: string
}):
  | { readonly status: "started"; readonly pid?: number; readonly log: string }
  | { readonly status: "skipped"; readonly reason: string; readonly pid?: number; readonly log?: string }
  | { readonly status: "failed"; readonly reason: string } {
  const existing = readAutoUpdateState(input.dir)
  if (existing?.version === input.officialVersion) {
    const alive = processAlive(existing.pid)
    const decision = localAutomationDecision({
      existing,
      alive,
      now: Date.now(),
      officialVersion: input.officialVersion,
    })
    if (decision.action === "skip") {
      // 陈旧 running 状态（进程已死）顺手回收为 failed，避免状态文件永远停在 running 误导排查。
      if (decision.staleFailure) {
        try {
          writeAutoUpdateState(input.dir, {
            ...existing,
            status: "failed",
            updatedAt: new Date().toISOString(),
            error: existing.error ?? "previous automation process exited without updating state",
            nextRetryAt: new Date(Date.now() + AUTO_UPDATE_RETRY_DELAY_MS).toISOString(),
          })
        } catch {}
      }
      return { status: "skipped", reason: decision.reason, pid: existing.pid, log: existing.log }
    }
  }
  const lockPath = path.join(input.dir, "auto.lock")
  try {
    mkdirSync(input.dir, { recursive: true })
    try {
      const fd = openSync(lockPath, "wx")
      closeSync(fd)
    } catch (error) {
      // 清理明显陈旧的崩溃残留锁（正常情况下锁仅在 spawn 瞬间持有）。
      const stat = statSync(lockPath)
      if (Date.now() - stat.mtimeMs < AUTO_UPDATE_LOCK_STALE_MS) throw error
      unlinkSync(lockPath)
      const fd = openSync(lockPath, "wx")
      closeSync(fd)
    }
  } catch {
    return { status: "skipped", reason: "locked" }
  }
  const logPath = path.join(input.dir, `auto-update-${safeFilePart(input.officialVersion)}.log`)
  try {
    const raced = readAutoUpdateState(input.dir)
    const decision = localAutomationDecision({
      existing: raced,
      alive: processAlive(raced?.pid),
      now: Date.now(),
      officialVersion: input.officialVersion,
    })
    if (decision.action === "skip") {
      return { status: "skipped", reason: decision.reason, ...(raced?.pid === undefined ? {} : { pid: raced.pid }), ...(raced?.log === undefined ? {} : { log: raced.log }) }
    }
    const attempts = decision.attempts
    const startedAt = new Date().toISOString()
    const prompt = buildLocalAutomationPrompt({
      sourceDir: input.sourceDir,
      localVersion: input.localVersion,
      upstreamVersion: input.upstreamVersion,
      officialVersion: input.officialVersion,
      stageDir: input.dir,
    })
    const logFd = openSync(logPath, "a")
    let child
    try {
      writeFileSync(
        logFd,
        `\n=== local update automation attempt ${attempts} started ${startedAt} (standalone) ===\n`,
        { encoding: "utf8" },
      )
      child = spawn(process.execPath, localAutomationArgs(prompt), {
        cwd: input.sourceDir,
        detached: true,
        stdio: ["ignore", logFd, logFd],
        env: {
          ...process.env,
          OPENCODE_LOCAL_UPDATE_AUTOMATION_CHILD: "1",
          // 子进程独立运行，不再触发其它自动更新检查。
          OPENCODE_DISABLE_AUTOUPDATE: "1",
        },
      })
    } finally {
      closeSync(logFd)
    }
    const childPid = child.pid
    const persist = (state: AutoUpdateState) => {
      try {
        writeAutoUpdateState(input.dir, state)
      } catch {}
    }
    const runningState: AutoUpdateState = {
      version: input.officialVersion,
      ...(childPid === undefined ? {} : { pid: childPid }),
      status: "running",
      startedAt,
      updatedAt: startedAt,
      log: logPath,
      attempts,
    }
    persist(runningState)
    // 父进程存活时监听子进程退出并落地最终状态；父进程重启后下一次检查会按 dead pid 收口并允许重试。
    child.once("error", (error) => {
      persist({
        ...runningState,
        status: "failed",
        updatedAt: new Date().toISOString(),
        error: `spawn failed: ${error.message}`,
        nextRetryAt: new Date(Date.now() + AUTO_UPDATE_RETRY_DELAY_MS).toISOString(),
      })
    })
    child.once("exit", (code, signal) => {
      const success = manifestAdvanced(input.dir, input.localVersion)
      const updatedAt = new Date().toISOString()
      persist(
        success
          ? {
              ...runningState,
              status: "succeeded",
              updatedAt,
              exitCode: code,
              signal,
            }
          : {
              ...runningState,
              status: "failed",
              updatedAt,
              exitCode: code,
              signal,
              error: `automation exited without staging a newer manifest (exit=${code ?? "null"}, signal=${signal ?? "null"}); see ${logPath}`,
              nextRetryAt: new Date(Date.now() + AUTO_UPDATE_RETRY_DELAY_MS).toISOString(),
            },
      )
    })
    child.unref()
    return { status: "started", ...(childPid === undefined ? {} : { pid: childPid }), log: logPath }
  } catch (error) {
    try {
      writeAutoUpdateState(input.dir, {
        version: input.officialVersion,
        status: "failed",
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        log: logPath,
        error: errorMessage(error),
        ...(existing?.attempts === undefined ? {} : { attempts: existing.attempts }),
        nextRetryAt: new Date(Date.now() + AUTO_UPDATE_RETRY_DELAY_MS).toISOString(),
      })
    } catch {}
    return { status: "failed", reason: errorMessage(error) }
  } finally {
    try {
      unlinkSync(lockPath)
    } catch {}
  }
}

export const methods = ["curl", "npm", "pnpm", "bun", "yarn", "vp", "brew", "winget"] as const

export type Method = (typeof methods)[number]
export type RunResult = { readonly type: "available" | "installed"; readonly version: string }
export type CheckResult = RunResult | { readonly type: "unavailable"; readonly message: string }

export class UpgradeError extends Error {
  readonly title: string
  readonly detail: string
  readonly command?: string
  readonly retry: string

  constructor(
    input: {
      readonly title: string
      readonly detail: string
      readonly command?: string
      readonly retry: string
    },
    options?: ErrorOptions,
  ) {
    super(input.detail, options)
    this.name = "UpgradeError"
    this.title = input.title
    this.detail = input.detail
    this.command = input.command
    this.retry = input.retry
  }
}

const decodeVpPackages = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String }))),
)
const decodeManifestVersion = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)

const installNames: Record<Method, string> = {
  curl: "The OpenCode installer",
  npm: "npm",
  pnpm: "pnpm",
  bun: "Bun",
  yarn: "Yarn",
  vp: "Vite+",
  brew: "Homebrew",
  winget: "WinGet",
}

const wingetPackage = "Anomaly.OpenCode"
const wingetArgs = [
  "--id",
  wingetPackage,
  "--exact",
  "--source",
  "winget",
  "--accept-source-agreements",
  "--disable-interactivity",
]

function conciseDetail(input: string) {
  const lines = stripVTControlCharacters(input)
    .trim()
    .replaceAll("\r", "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
  const tail = lines.slice(-12).join("\n")
  const clipped = tail.length > 2_000
  const detail = clipped ? `…${tail.slice(-1_999)}` : tail
  if (!detail) return
  if (lines.length <= 12 && !clipped) return detail
  return `${detail}\n\nOutput shortened to the last 12 lines.`
}

function errorDetail(cause: unknown): string {
  if (cause instanceof AppProcess.AppProcessError) {
    const stderr = conciseDetail(cause.stderr ?? "")
    if (stderr) return stderr
    if (cause.cause !== undefined) return errorDetail(cause.cause)
    return cause.message
  }
  if (cause instanceof Error) {
    const detail = cause.cause === undefined ? undefined : errorDetail(cause.cause)
    if (!detail || detail === cause.message) return cause.message
    return `${cause.message}: ${detail}`
  }
  return errorMessage(cause)
}

function resultDetail(result: { code: number; stdout: string; stderr: string }) {
  return (
    conciseDetail(result.stderr) ??
    conciseDetail(result.stdout) ??
    `The command exited with code ${result.code} without any error output.`
  )
}

export interface Interface {
  readonly run: (onInstall?: (version: string) => void) => Effect.Effect<RunResult | undefined>
  readonly check: () => Effect.Effect<CheckResult | undefined, Error>
  readonly apply: (version: string) => Effect.Effect<void, Error>
  readonly method: () => Effect.Effect<Method | undefined>
  /** Explains how to update a copy that Volta or mise manages, which `method` leaves undetected. */
  readonly managed: (version?: string) => Effect.Effect<UpgradeError | undefined, Error>
  readonly latest: (method?: Method) => Effect.Effect<string, Error>
  readonly upgrade: (method: Method, version: string) => Effect.Effect<void, Error>
  readonly removal: (
    method: Method,
  ) => { readonly command: ReadonlyArray<string>; readonly run: Effect.Effect<void, Error> } | undefined
}

export class Service extends Context.Service<Service, Interface>()("@opencode/cli/Updater") {}

export function decodePolicy(text: string): Policy | undefined {
  // The CLI only projects this host-level preference instead of initializing
  // the location-scoped server configuration graph.
  const errors: ParseError[] = []
  const input: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || typeof input !== "object" || input === null) return
  if ("update" in input) {
    const value = input.update
    if (value === "disable" || value === "notify" || value === "auto") return value
    return
  }
  if (!("autoupdate" in input)) return
  if (input.autoupdate === false) return "disable"
  if (input.autoupdate === "notify") return "notify"
  if (input.autoupdate === true) return "auto"
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const global = yield* Global.Service
  // 本地更新暂存目录：sandbox.sh stage 写到这里；会话内 /update 从这里安装本地成品包。
  const localUpdateDir = process.env.OPENCODE_LOCAL_UPDATE_DIR ?? path.join(global.state, "local-update")
  // 官方更新检查接口源；默认官方地址，可用环境变量指向镜像/代理（也用于自动化测试）。
  const updateOrigin = (process.env.OPENCODE_UPDATE_API_ORIGIN ?? "https://opencode.ai").replace(/\/+$/, "")
  const appProcess = yield* AppProcess.Service
  const flock = yield* EffectFlock.Service
  const installedVersion = yield* Ref.make(OPENCODE_VERSION)
  const channel = OPENCODE_CHANNEL.replace(/[^a-zA-Z0-9._-]/g, "-")
  const executable = yield* fs.realPath(process.execPath).pipe(Effect.orElseSucceed(() => process.execPath))
  const installedPackage = yield* Effect.gen(function* () {
    const directory = path.dirname(path.dirname(executable))
    const manifest: { name: string; bin?: Record<string, string> } = yield* fs
      .readFileString(path.join(directory, "package.json"))
      .pipe(Effect.flatMap((text) => Effect.try(() => JSON.parse(text))))
    // Source invocations run inside Bun or Node, which may themselves be npm packages.
    if (!/^@opencode(?:-ai)?\/cli(?:-node)?$/.test(manifest.name)) return
    if (Object.values(manifest.bin ?? {}).some((bin) => path.resolve(directory, bin) === executable))
      return manifest.name
  }).pipe(Effect.orElseSucceed(() => undefined))
  // 本地构建的已安装 npm 包：不是源码 checkout，更新只通知、不自替换官方包。
  const localPackage = OPENCODE_LOCAL && installedPackage !== undefined
  // "opencode" is Homebrew Core's formula; the others are published to anomalyco/tap.
  const installedFormula = ["opencode", "opencode-beta", "opencode-v2"].find((name) =>
    executable.includes(`${path.sep}Cellar${path.sep}${name}${path.sep}`),
  )
  // WinGet extracts portable packages into a directory named after the package identifier.
  const installedWinget = /[\\/]winget[\\/]packages[\\/]anomaly\.opencode_/i.test(executable)
  // Volta packages (tools/image/packages) and mise's npm backend (installs/npm-<name>) keep their own record of the
  // installed version, so updating the copy in place would leave it stale. npm globals under a Volta or mise Node
  // (tools/image/node, installs/node) are ordinary npm installs.
  const installedOwner = !installedPackage
    ? undefined
    : /[\\/]tools[\\/]image[\\/]packages[\\/]/.test(executable)
      ? { name: "Volta", command: "volta install " }
      : /[\\/]installs[\\/]npm-[^\\/]+[\\/]/.test(executable)
        ? { name: "mise", command: "mise use -g npm:" }
        : undefined
  // npm keeps global packages in <prefix>/lib/node_modules on POSIX. The npm on PATH may belong to another Node
  // install (fnm, nvm, mise) or prefix, so target the prefix that owns the running binary. Windows uses
  // <prefix>\node_modules, which Bun and pnpm global installs share, so it keeps the npm on PATH.
  const packageDirectory = path.dirname(path.dirname(executable))
  const npmPackageDirectory = installedPackage ? path.join("/lib/node_modules", installedPackage) : undefined
  const npmPrefix =
    npmPackageDirectory &&
    !installedOwner &&
    process.platform !== "win32" &&
    packageDirectory.endsWith(npmPackageDirectory)
      ? packageDirectory.slice(0, -npmPackageDirectory.length) || undefined
      : undefined
  const npmPrefixArgs = npmPrefix ? ["--prefix", npmPrefix] : []
  const npmBin = npmPrefix ? path.join(npmPrefix, "bin") : undefined
  const prefixNpm =
    npmBin && (yield* fs.exists(path.join(npmBin, "npm")).pipe(Effect.orElseSucceed(() => false)))
      ? path.join(npmBin, "npm")
      : undefined
  const npm = prefixNpm ?? "npm"

  const readPolicy = Effect.fnUntraced(function* () {
    const values = yield* Effect.forEach(["config.json", "opencode.json", "opencode.jsonc"], (name) =>
      fs.readFileString(path.join(global.config, name)).pipe(
        Effect.map(decodePolicy),
        Effect.orElseSucceed(() => undefined),
      ),
    )
    return values.findLast((value) => value !== undefined) ?? "notify"
  })

  const exec = Effect.fnUntraced(function* (
    command: string[],
    timeout: Duration.Input = "30 seconds",
    extraEnv?: Record<string, string>,
  ) {
    // The prefix's npm and the package's postinstall run `node` from PATH, which may be missing or belong to another
    // Node install, so put the prefix's own node first.
    const env = {
      ...(command[0] === prefixNpm ? { PATH: [npmBin, process.env.PATH].filter(Boolean).join(path.delimiter) } : {}),
      ...extraEnv,
    }
    const options = Object.keys(env).length > 0 ? { env, extendEnv: true } : undefined
    return yield* appProcess
      .run(ChildProcess.make(command[0], command.slice(1), options), {
        timeout,
        maxOutputBytes: 100_000,
        maxErrorBytes: 100_000,
      })
      .pipe(
        Effect.map((result) => ({
          code: result.exitCode,
          stdout: result.stdout.toString("utf8"),
          stderr: result.stderr.toString("utf8"),
        })),
      )
  })

  const readStagedLocal = Effect.fnUntraced(function* () {
    const staged = yield* Effect.promise(() => readLocalStaged(localUpdateDir))
    if (!staged) return undefined
    if (!localStagedAvailable(staged.version, OPENCODE_VERSION)) return undefined
    return staged
  })

  const triggerLocalAutomation = Effect.fnUntraced(function* (officialVersion: string) {
    const flag = (process.env.OPENCODE_LOCAL_UPDATE_AUTOMATION ?? "").trim().toLowerCase()
    if (flag === "0" || flag === "false" || flag === "off") return
    if (process.env.OPENCODE_LOCAL_UPDATE_AUTOMATION_CHILD === "1") return
    const sourceDir = (process.env.OPENCODE_SOURCE_PATH || OPENCODE_SOURCE_PATH || "").trim()
    if (!sourceDir || !existsSync(path.join(sourceDir, ".git"))) {
      yield* Effect.logWarning("local update automation skipped", { reason: "source-unavailable", sourceDir })
      return
    }
    const result = yield* Effect.sync(() =>
      startLocalAutomation({
        dir: localUpdateDir,
        sourceDir,
        localVersion: OPENCODE_VERSION,
        upstreamVersion: OPENCODE_UPSTREAM_VERSION,
        officialVersion,
      }),
    )
    if (result.status === "started")
      yield* Effect.logInfo("local update automation started", {
        officialVersion,
        pid: result.pid,
        log: result.log,
        sourceDir,
      })
    else if (result.status === "skipped")
      yield* Effect.logInfo("local update automation skipped", {
        officialVersion,
        reason: result.reason,
        pid: result.pid,
        log: result.log,
      })
    else yield* Effect.logWarning("local update automation failed", { officialVersion, reason: result.reason })
  })

  const installLocalStaged = Effect.fn("cli.updater.applyLocal")(function* (version: string) {
    const staged = yield* Effect.promise(() => readLocalStaged(localUpdateDir))
    // 通知里的版本可能是官方版本号（例如 2.5.2），暂存包版本是本地构建号（2.5.2+local.x）；
    // 只要 upstreamVersion 对得上，就安装本地暂存包，绝不安装官方包覆盖本地构建。
    if (!staged || (staged.version !== version && staged.upstreamVersion !== version))
      return yield* Effect.fail(
        new Error(`找不到已暂存的本地更新 ${version}；请先在源码仓库运行 sandbox.sh stage 更新到 ${localUpdateDir}`),
      )
    const targetVersion = staged.version
    if (!npmPrefix)
      return yield* Effect.fail(new Error("无法确定 npm 全局 prefix，无法通过 /update 安装本地更新。"))
    const mainPath = path.join(localUpdateDir, staged.mainTarball)
    const platformPath = path.join(localUpdateDir, staged.platformTarball)
    const [mainSha, platformSha] = yield* Effect.promise(() => Promise.all([fileSha256(mainPath), fileSha256(platformPath)]))
    if (mainSha !== staged.mainSha256 || platformSha !== staged.platformSha256)
      return yield* Effect.fail(new Error("暂存本地更新包 sha256 不符（可能被改动或未复制完整），请重新运行 sandbox.sh stage。"))
    const result = yield* exec(
      [
        npm,
        "install",
        "--global",
        ...npmPrefixArgs,
        "--offline",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
        platformPath,
        mainPath,
      ],
      "5 minutes",
      {
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
        NPM_CONFIG_CACHE: path.join(global.cache, "npm-local-update"),
      },
    )
    if (result.code !== 0) return yield* Effect.fail(new Error(`npm 安装本地更新失败：${resultDetail(result)}`))
    const installedVersionText = yield* fs
      .readFileString(path.join(packageDirectory, "package.json"))
      .pipe(Effect.orElseSucceed(() => "{}"))
    let installedPkgVersion: string | undefined
    try {
      installedPkgVersion = (JSON.parse(installedVersionText) as { version?: string }).version
    } catch {}
    if (installedPkgVersion !== targetVersion)
      return yield* Effect.fail(new Error(`安装后 package.json 版本=${installedPkgVersion ?? "unknown"}，期望 ${targetVersion}`))
    if (staged.binarySha256) {
      const installedBinary = path.resolve(packageDirectory, "bin", "opencode.exe")
      const binSha = yield* Effect.promise(() => fileSha256(installedBinary)).pipe(
        Effect.catch(() => Effect.fail(new Error(`安装后找不到可执行文件：${installedBinary}`))),
      )
      if (binSha !== staged.binarySha256)
        return yield* Effect.fail(new Error(`安装后二进制 sha256 不符（${binSha.slice(0, 12)} != ${staged.binarySha256.slice(0, 12)}）`))
    }
    yield* Ref.set(installedVersion, targetVersion)
    yield* Effect.logInfo("updated OpenCode local package", {
      from: OPENCODE_VERSION,
      to: targetVersion,
      dir: localUpdateDir,
    })
  })

  const curlPath = path.resolve(
    global.home,
    ".opencode",
    "bin",
    process.platform === "win32" ? "opencode.exe" : "opencode",
  )
  const curlBinary = yield* fs.realPath(curlPath).pipe(Effect.orElseSucceed(() => curlPath))

  // On Windows a bare `bash` may be the WSL launcher, which cannot run the installer against Windows paths.
  const installerBash = Effect.fnUntraced(function* () {
    if (process.platform !== "win32") return "bash"
    if (process.env.OPENCODE_GIT_BASH_PATH) return process.env.OPENCODE_GIT_BASH_PATH
    const git = yield* exec(["git", "--exec-path"]).pipe(Effect.orElseSucceed(() => undefined))
    const bash = git?.code === 0 ? path.resolve(git.stdout.trim(), "..", "..", "..", "bin", "bash.exe") : undefined
    if (bash && (yield* fs.exists(bash).pipe(Effect.orElseSucceed(() => false)))) return bash
    return yield* Effect.fail(
      new UpgradeError({
        title: "Git Bash is required to update OpenCode",
        detail: "The OpenCode installer runs with Git Bash on Windows, and it was not found.",
        retry: "Install Git for Windows or set OPENCODE_GIT_BASH_PATH, then run opencode upgrade again.",
      }),
    )
  })

  const method = Effect.fnUntraced(function* () {
    if (executable === curlBinary) return "curl"
    if (installedFormula) return "brew"
    if (installedWinget) return "winget"
    if (!installedPackage || installedOwner) return

    const parts = executable.toLowerCase().split(path.sep).map((part) => part.replace(/^\./, ""))
    const checks: Array<{ method: Method; command: string[] }> = [
      { method: "npm", command: [npm, "list", "-g", "--depth=0", ...npmPrefixArgs, installedPackage] },
      { method: "pnpm", command: ["pnpm", "list", "-g", "--depth=0", installedPackage] },
      { method: "bun", command: ["bun", "pm", "ls", "-g"] },
      { method: "yarn", command: ["yarn", "global", "list"] },
      { method: "vp", command: ["vp", "list", "-g", "--json", installedPackage] },
    ]
    checks.sort((a, b) => Number(parts.includes(b.method)) - Number(parts.includes(a.method)))
    const results = yield* Effect.forEach(
      checks,
      (check) =>
        exec(check.command).pipe(
          Effect.orElseSucceed(() => ({ code: 1, stdout: "", stderr: "" })),
          Effect.map((result) => ({ check, result })),
        ),
      { concurrency: "unbounded" },
    )
    return results.find((result) => {
      if (result.check.method !== "vp") return result.result.stdout.includes(installedPackage)
      // Vite+ repeats the filter in its successful no-match message, so substring detection would be a false positive.
      return Option.exists(decodeVpPackages(result.result.stdout), (packages) =>
        packages.some((item) => item.name === installedPackage),
      )
    })?.check.method
  })

  const removalCommand = (method: Method) => {
    if (method === "winget") return ["winget", "uninstall", ...wingetArgs]
    if (method === "curl" || method === "brew" || !installedPackage) return undefined
    const commands = {
      npm: [npm, "uninstall", "--global", ...npmPrefixArgs, installedPackage],
      pnpm: ["pnpm", "remove", "--global", installedPackage],
      bun: ["bun", "remove", "--global", installedPackage],
      yarn: ["yarn", "global", "remove", installedPackage],
      vp: ["vp", "uninstall", "-g", installedPackage],
    }
    return commands[method]
  }

  const removal = (method: Method) => {
    const command = removalCommand(method)
    if (!command) return undefined
    return {
      command,
      run: retaining(
        method,
        exec(command, "5 minutes").pipe(
          Effect.flatMap((result) => (result.code === 0 ? Effect.void : Effect.fail(new Error(resultDetail(result))))),
        ),
        global.tmp,
      ),
    }
  }

  const release = Effect.fnUntraced(function* (method?: Method) {
    const distribution = method === "brew" ? "homebrew" : "npm"
    // Homebrew Core builds its formula on its own schedule, so the tap release does not describe it.
    const core = method === "brew" && installedFormula === "opencode"
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetch(
          core
            ? "https://formulae.brew.sh/api/formula/opencode.json"
            : `${updateOrigin}/update/api/${encodeURIComponent(OPENCODE_LOCAL ? "latest" : channel)}/${encodeURIComponent(OPENCODE_ARTIFACT)}/${distribution}?current=${encodeURIComponent(OPENCODE_VERSION)}`,
          {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          },
        ),
      catch: (cause) =>
        new UpgradeError(
          {
            title: "Could not check for OpenCode updates",
            detail: errorDetail(cause),
            retry: "Check your network, then run opencode upgrade again.",
          },
          { cause },
        ),
    })
    if (!response.ok)
      return yield* Effect.fail(
        new UpgradeError({
          title: "Could not check for OpenCode updates",
          detail: `The update service returned HTTP ${response.status}.`,
          retry: "Try again in a few minutes.",
        }),
      )
    const data: { version?: string; metadata?: { package?: string }; versions?: { stable?: string } } =
      yield* Effect.tryPromise({
        try: () => response.json(),
        catch: (cause) =>
          new UpgradeError(
            {
              title: "Could not read the OpenCode update information",
              detail: errorDetail(cause),
              retry: "Try again in a few minutes.",
            },
            { cause },
          ),
      })
    const version = core ? data.versions?.stable : data.version
    const packageName = core ? "opencode" : data.metadata?.package
    if (!version || !packageName)
      return yield* Effect.fail(
        new UpgradeError({
          title: "Could not read the OpenCode update information",
          detail: "The update service returned incomplete release information.",
          retry: "Try again in a few minutes.",
        }),
      )
    return { package: packageName, version }
  })

  // WinGet moderates every submission, so only its own index knows which release it can install.
  const wingetVersion = Effect.fnUntraced(function* () {
    const failure = (detail: string, cause?: unknown) =>
      new UpgradeError(
        {
          title: "Could not check for OpenCode updates",
          detail,
          command: ["winget", "search", ...wingetArgs].join(" "),
          retry: "Fix the issue above, then run opencode upgrade again.",
        },
        cause === undefined ? undefined : { cause },
      )
    const result = yield* exec(["winget", "search", ...wingetArgs], "1 minute").pipe(
      Effect.mapError((cause) => failure(errorDetail(cause), cause)),
    )
    // Column headers are localized, but the result row always lists the identifier followed by the version.
    const version = result.stdout
      .split(/\r?\n|\r/)
      .map((line) => line.trim().split(/\s+/))
      .flatMap((tokens) => {
        const index = tokens.findIndex((token) => token.toLowerCase() === wingetPackage.toLowerCase())
        return index === -1 ? [] : tokens.slice(index + 1, index + 2)
      })
      .find((token) => parseReleaseVersion(token))
    if (result.code !== 0 || !version) return yield* Effect.fail(failure(resultDetail(result)))
    return version
  })

  const latest = (selected?: Method) =>
    (selected ? Effect.succeed(selected) : method()).pipe(
      Effect.flatMap((method) =>
        method === "winget" ? wingetVersion() : release(method).pipe(Effect.map((data) => data.version)),
      ),
    )

  const managedError = (owner: { name: string; command: string }, target: string) =>
    new UpgradeError({
      title: `OpenCode is managed by ${owner.name}`,
      detail: `This copy was installed with ${owner.name}, which keeps its own record of the installed version, so OpenCode won't update it directly.`,
      command: `${owner.command}${target}`,
      retry: "Run the command above, then restart OpenCode.",
    })

  const managedMessage = (error: UpgradeError) => `${error.title}. Update it with ${error.command}`

  const managed = Effect.fnUntraced(function* (input?: string) {
    if (!installedOwner) return
    if (input !== undefined && !parseReleaseVersion(input))
      return yield* Effect.fail(new Error(`Invalid version: ${input}`))
    const data = yield* release("npm")
    return managedError(installedOwner, `${data.package}@${input?.trim().replace(/^v/, "") ?? data.version}`)
  })

  const temporaryDirectory = (prefix: string) =>
    Effect.acquireRelease(fs.makeTempDirectory({ directory: global.cache, prefix }), (directory) =>
      fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore),
    )

  // On Windows the installer must delete or replace the running binary, which only works
  // while another link to it exists (see RetainedImage). Upgrades keep that link in the
  // cache; uninstall has already removed the cache, so it uses the temporary directory.
  const retaining = <A, E, R>(method: Method, effect: Effect.Effect<A, E, R>, directory = global.cache) => {
    if (process.platform !== "win32" || method === "brew") return effect
    // Only the installed binary is at stake; source checkouts run inside bun or node.
    const owned =
      method === "curl"
        ? executable === curlBinary
        : method === "winget"
          ? installedWinget
          : installedPackage !== undefined
    if (!owned) return effect
    return Effect.scoped(RetainedImage.retain(directory, "upgrade").pipe(Effect.andThen(effect))).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    )
  }

  const runUpgrade = (input: {
    readonly method: Method
    readonly command: string[]
    readonly displayCommand?: string[]
    readonly title?: string
    readonly retry?: string
  }) => {
    const failure = (detail: string, cause?: unknown) =>
      new UpgradeError(
        {
          title: input.title ?? `${installNames[input.method]} could not install OpenCode`,
          detail,
          command: (input.displayCommand ?? input.command).join(" "),
          retry: input.retry ?? "Fix the issue above, then run opencode upgrade again.",
        },
        cause === undefined ? undefined : { cause },
      )
    return exec(input.command, "5 minutes").pipe(
      Effect.flatMap((result) =>
        result.code === 0 ? Effect.succeed(result) : Effect.fail(failure(resultDetail(result))),
      ),
      Effect.mapError((cause) =>
        cause instanceof UpgradeError
          ? cause
          : failure(
              cause instanceof AppProcess.AppProcessError && cause.stderr === undefined && cause.cause === undefined
                ? `Failed to update with ${input.method}`
                : errorDetail(cause),
              cause,
            ),
      ),
    )
  }

  const localMergeMessage = (latest: string) =>
    `本地包 @opencode/cli@${OPENCODE_VERSION} 基于官方 ${OPENCODE_UPSTREAM_VERSION}，官方已发布 ${latest}。` +
    `请合并官方源码后重新打包并部署本地包（sandbox.sh build → pack → e2e → deploy），不要在本地包上直接安装官方包。`

  const upgrade = Effect.fnUntraced(function* (method: Method, input: string) {
    if (!parseReleaseVersion(input)) return yield* Effect.fail(new Error(`Invalid version: ${input}`))
    const version = input.trim().replace(/^v/, "")
    if (localPackage) return yield* Effect.fail(new Error(localMergeMessage(version)))
    const packageName =
      method === "winget"
        ? wingetPackage
        : method === "brew" && installedFormula === "opencode"
          ? "opencode"
          : (yield* release(method)).package
    const target = `${packageName}@${version}`
    if (installedPackage && packageName !== installedPackage && (method === "pnpm" || method === "yarn")) {
      return yield* Effect.fail(new Error(`Reinstall ${target} with ${method} to migrate from ${installedPackage}.`))
    }
    const commands: Record<Exclude<Method, "bun" | "curl" | "brew" | "winget">, string[]> = {
      // Keep the old package: uninstalling it can unlink the replacement command.
      npm: [
        npm,
        "install",
        "--global",
        ...npmPrefixArgs,
        `--allow-scripts=${packageName}`,
        ...((OPENCODE_ARTIFACT === "cli" && !installedPackage?.endsWith("/cli-node")) ||
        (installedPackage && packageName !== installedPackage)
          ? ["--force"]
          : []),
        target,
      ],
      pnpm: ["pnpm", "add", "--global", `--allow-build=${packageName}`, target],
      yarn: ["yarn", "global", "add", target],
      vp:
        installedPackage && packageName !== installedPackage
          ? ["vp", "install", "-g", "--force", target]
          : ["vp", "update", "-g", target],
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        // Other OpenCode processes may be installing at the same time. Wait longer than the
        // slowest install (curl runs two 5-minute commands).
        yield* flock.acquire("cli-upgrade", undefined, { timeoutMs: Duration.toMillis("15 minutes") })
        if (method === "bun") {
          // Bun does not prune old versions from its shared package cache.
          yield* fs.makeDirectory(global.cache, { recursive: true })
          const cache = yield* temporaryDirectory("update-")
          return yield* retaining(
            method,
            runUpgrade({
              method,
              command: ["bun", "install", "--global", "--trust", "--cache-dir", cache, target],
              displayCommand: ["bun", "install", "--global", "--trust", target],
            }),
          )
        }
        if (method === "curl") {
          const bash = yield* installerBash()
          yield* fs.makeDirectory(global.cache, { recursive: true })
          const directory = yield* temporaryDirectory("update-")
          const installer = path.join(directory, "install")
          yield* runUpgrade({
            method,
            command: ["curl", "-fsSL", "-o", installer, "https://opencode.ai/v2/install"],
            displayCommand: ["curl", "-fsSL", "https://opencode.ai/v2/install"],
            title: "Could not download the OpenCode installer",
            retry: "Check your network, then run opencode upgrade again.",
          })
          return yield* retaining(
            method,
            runUpgrade({
              method,
              command: [bash, installer, "--version", version, "--no-modify-path"],
              displayCommand: ["opencode", "upgrade", version, "--method", "curl"],
              title: "The OpenCode installer failed",
            }),
          )
        }
        if (method === "brew") return yield* runUpgrade({ method, command: ["brew", "upgrade", packageName] })
        if (method === "winget")
          return yield* retaining(
            method,
            runUpgrade({
              method,
              command: [
                "winget",
                "upgrade",
                ...wingetArgs,
                "--version",
                version,
                "--silent",
                "--accept-package-agreements",
              ],
            }),
          )
        return yield* retaining(method, runUpgrade({ method, command: commands[method] }))
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof UpgradeError
          ? cause
          : new UpgradeError(
              {
                title: "Could not prepare the OpenCode upgrade",
                detail: errorDetail(cause),
                retry: "Fix the issue above, then run opencode upgrade again.",
              },
              { cause },
            ),
      ),
    )
    // A package manager can succeed while updating a different copy, for example another prefix. pnpm keeps each
    // version in its own store directory, so the running copy never changes there.
    if (installedPackage !== packageName || !(method === "npm" || method === "bun" || method === "yarn")) return
    const installed = yield* fs.readFileString(path.join(packageDirectory, "package.json")).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeManifestVersion(text))?.version),
      Effect.orElseSucceed(() => undefined),
    )
    if (installed !== version)
      return yield* Effect.fail(
        new UpgradeError({
          title: `${installNames[method]} did not update this copy of OpenCode`,
          detail: `${installNames[method]} reported success, but ${executable} is still version ${installed ?? "unknown"}.`,
          retry: `Update the copy at ${executable} with the package manager that installed it, then run opencode upgrade again.`,
        }),
      )
  })

  const inspect = Effect.fnUntraced(function* () {
    if (
      (OPENCODE_LOCAL && !localPackage) ||
      ["1", "true"].includes(process.env.OPENCODE_DISABLE_AUTOUPDATE?.toLowerCase() ?? "")
    ) {
      yield* Effect.logInfo("update check skipped", {
        reason: OPENCODE_LOCAL ? "local-install" : "disabled",
        version: OPENCODE_VERSION,
        channel: OPENCODE_CHANNEL,
      })
      return undefined
    }
    const policy = yield* readPolicy()
    if (policy === "disable") {
      yield* Effect.logInfo("update check skipped", { reason: "policy-disabled" })
      return undefined
    }

    const current = yield* Ref.get(installedVersion)
    // 本地包若已通过 sandbox.sh stage 暂存了新版本，通知直接指向这个本地成品版本。
    if (localPackage) {
      const staged = yield* readStagedLocal()
      if (staged) {
        yield* Effect.logInfo("OpenCode local update staged", {
          current,
          latest: staged.version,
          dir: localUpdateDir,
        })
        return { policy: "notify" as const, version: staged.version }
      }
    }
    // 本地包固定查官方 latest/npm 发布渠道，不依赖 npm 安装方式探测；只用于通知。
    const version = localPackage ? (yield* release("npm")).version : yield* latest()
    yield* Effect.logInfo("update check", {
      current,
      latest: version,
      ...(localPackage ? { upstream: OPENCODE_UPSTREAM_VERSION } : {}),
    })
    // 本地包按合并的官方基线判断是否官方有更新；策略固定 notify（不自动覆盖本地构建）。
    const next = localPackage
      ? localUpdateAction(current, version, policy)
      : action(current, version, policy)
    if (next === "none") {
      yield* Effect.logInfo("update check done", { action: "up-to-date" })
      return undefined
    }
    yield* Effect.logInfo("OpenCode update available", { current, latest: version, action: next })
    if (localPackage) yield* triggerLocalAutomation(version)
    return { policy: next, version }
  })

  const install = Effect.fnUntraced(function* (version: string) {
    const detected = yield* method()
    if (!detected) {
      yield* Effect.logWarning("update skipped: installation method not found")
      return false
    }
    const current = yield* Ref.get(installedVersion)
    yield* upgrade(detected, version)
    yield* Ref.set(installedVersion, version)
    yield* Effect.logInfo("updated OpenCode", { from: current, to: version, method: detected })
    return true
  })

  const apply = Effect.fn("cli.updater.apply")(function* (version: string) {
    if (localPackage) return yield* installLocalStaged(version)
    if (yield* install(version)) return
    const error = yield* managed(version)
    return yield* Effect.fail(
      new Error(
        error
          ? managedMessage(error)
          : "Could not detect the installation method. Update with your package manager or download the latest release.",
      ),
    )
  })

  const check = Effect.fn("cli.updater.check")(function* () {
    if (OPENCODE_LOCAL) {
      if (!localPackage)
        return {
          type: "unavailable" as const,
          message: "This build runs from a source checkout. Use an installed OpenCode release to check for updates.",
        }
      const policy = yield* readPolicy()
      if (policy === "disable")
        return { type: "unavailable" as const, message: "Update checks are disabled by configuration." }
      // 1) 暂存目录已有 sandbox.sh stage 写出的本地成品包：/update 直接安装本地新版本。
      const staged = yield* readStagedLocal()
      if (staged && staged.version !== OPENCODE_VERSION)
        return { type: "available" as const, version: staged.version }
      // 2) 还没有本地成品包：感知官方新版，并告诉用户先合并+stage 再到 /update。
      const data = yield* release("npm")
      if (localUpdateAction(OPENCODE_VERSION, data.version, policy) === "none") return undefined
      return {
        type: "unavailable" as const,
        message: `官方 ${data.version} 已发布，本地包尚未生成。请合并官方源码后运行 sandbox.sh stage 更新到 ${localUpdateDir}，再回到 /update 安装本地新版本。`,
      }
    }
    const detected = yield* method()
    if (!detected && installedOwner) {
      const data = yield* release("npm")
      if (action(OPENCODE_VERSION, data.version, "auto") === "none") return undefined
      return {
        type: "unavailable" as const,
        message: managedMessage(managedError(installedOwner, `${data.package}@${data.version}`)),
      }
    }
    if (!detected)
      return {
        type: "unavailable" as const,
        message:
          "Could not detect the installation method. Update with your package manager or download the latest release.",
      }
    const version = yield* latest(detected)
    if (!parseReleaseVersion(version)) return yield* Effect.fail(new Error(`Invalid version: ${version}`))
    const current = yield* Ref.get(installedVersion)
    if (action(current, version, "auto") === "none") {
      // An earlier check may have installed the update while this client is still running.
      return action(OPENCODE_VERSION, current, "auto") === "none"
        ? undefined
        : { type: "installed" as const, version: current }
    }
    return { type: "available" as const, version }
  })

  const run = Effect.fn("cli.updater.run")(
    function* (onInstall: (version: string) => void = () => {}) {
      const result = yield* inspect()
      if (!result) return undefined
      if (result.policy === "notify") return { type: "available" as const, version: result.version }
      onInstall(result.version)
      if (!(yield* install(result.version))) return yield* Effect.fail(new Error("Installation method not found"))
      return { type: "installed" as const, version: result.version }
    },
    Effect.catch((error) => Effect.logWarning("update check failed", { error }).pipe(Effect.as(undefined))),
  )

  return Service.of({ run, check, apply, method, managed, latest, upgrade, removal })
})

export const layer = Layer.effect(Service, make)

export * as Updater from "./updater"
export { action, type Action, type Policy } from "./updater-action"
