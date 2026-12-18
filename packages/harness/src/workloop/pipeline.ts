/**
 * workloop 流水线证据执行器（dev/test/doc 等阶段）。
 *
 * 审计导览：
 * - 配置解析：优先全局项目记忆 `.../harness/superagent/pipeline.toml`，只读回退 `<项目>/.ai/superagent/pipeline.toml`；
 *   `assertProjectAgnostic` 会在执行前拒绝未声明 project_specific 却命中项目专有模式的命令。
 * - 证据结算：每个阶段 spawn 命令，检查 exit code 与 assert；任何非 pass 返回 blockedReason，由 plugin 的
 *   failTask 决定有界重试或 blocked。已 pass 阶段在重试时跳过（按 stage 名去重）。
 * - 日志：写 `<global.data>/harness/workloop/runs/<project>/<code>/<stage>-attempt-N.log`，并记录 sha256。
 * - 执行路径：插件生产路径使用 `runTaskStagesAsync`（异步子进程 + 异步日志写入 + 周期进度回调），
 *   阶段执行期间不阻塞事件循环，插件用进度回调续租/刷新心跳，避免长阶段超过 90s 租约后被 fence 丢弃；
 *   同步 `runTaskStages` 保留给兼容调用与测试。
 * - 坑点/待完善（给审计者）：
 *   * 子进程输出按流上限 MAX_STAGE_OUTPUT_BYTES 截断并终止，避免无界内存放大；超时先 SIGTERM 再 SIGKILL。
 *   * run 日志目前没有自动保留期裁剪，长期运行会增长；需在 db maintenance 或独立清理任务处理。
 *   * 配置里的命令属于高信任输入，worker guard 禁止改 pipeline.toml，但人工仍需审查配置变更。
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash, type Hash } from "node:crypto"
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs"
import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { projectHarnessRoot, projectMemoryKey } from "../project-paths.js"
import { redactSecrets } from "../redact.js"
import {
  collectArtifactPaths,
  evaluateAssertions,
  resolveContainedPath,
  type Artifact,
  type AssertResult,
} from "./assert.js"
import { CodedError } from "./errors.js"
import type { StageEvidence, Task, Verdict } from "./model.js"
import { parsePipeline, type PipelineConfig, type StageConfig } from "./toml.js"

export interface StageRunOptions {
  readonly projectRoot: string
  /** 任务隔离 worktree 路径；设置后阶段命令与断言产物在该目录执行，配置/日志仍按 projectRoot 解析。 */
  readonly workdir?: string
  /** 当前 worktree 记录 ID；阶段 pass 证据绑定它，重试换 worktree 后旧 pass 自动失效。 */
  readonly worktreeID?: string
  /** 阶段子进程附加环境变量（资源命名空间等），隔离测试端口/缓存/临时目录。 */
  readonly env?: Readonly<Record<string, string>>
  /** OpenCode 全局数据目录；设置后配置优先读全局抽取副本，日志也只写全局 data，不污染项目目录。 */
  readonly dataDirectory?: string
  /**
   * 异步流水线期间的周期性进度回调（例如插件续租/心跳）；回调抛错只记忽略，绝不改变阶段结论。
   * 同步路径不调用该回调。
   */
  readonly onProgress?: () => void
  /** 进度回调间隔（毫秒），默认 10s；短于租约 TTL，测试可缩小。 */
  readonly progressIntervalMs?: number
}

export function pipelinePath(projectRoot: string, dataDirectory?: string): string {
  if (dataDirectory) {
    // 主路径：官方项目记忆 harness/superagent/pipeline.toml（唯一真源）。
    const global = join(projectHarnessRoot(dataDirectory, projectRoot), "superagent", "pipeline.toml")
    if (existsSync(global)) return global
  }
  // 旧项目 `.ai` 只读回退，便于未迁移项目继续验证；新写入/迁移只落官方项目记忆。
  return join(resolve(projectRoot), ".ai", "superagent", "pipeline.toml")
}

export function runDirectory(projectRoot: string, dataDirectory?: string): string {
  if (dataDirectory) {
    return join(resolve(dataDirectory), "harness", "workloop", "runs", projectMemoryKey(dataDirectory, projectRoot))
  }
  return join(resolve(projectRoot), ".ai", "state", "workloop", "runs")
}

export function loadPipeline(projectRoot: string, dataDirectory?: string): PipelineConfig | undefined {
  const path = pipelinePath(projectRoot, dataDirectory)
  if (!existsSync(path)) return undefined
  return parsePipeline(readFileSync(path, "utf8"))
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")

function hashArtifact(fd: number, expectedSize: number): { sha256: string; size: number } {
  const hash: Hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let position = 0
  // 只读取 open 后 fstat 的大小：若文件被并发持续追加，不会无限循环消耗 CPU/内存。
  while (position < expectedSize) {
    const length = Math.min(buffer.length, expectedSize - position)
    const bytesRead = readSync(fd, buffer, 0, length, position)
    if (bytesRead <= 0) break
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
  return { sha256: hash.digest("hex"), size: expectedSize }
}

/**
 * 采集断言产物：只接受普通文件，拒绝符号链接/目录/FIFO/设备；分块流式哈希，
 * 避免大文件整读造成内存放大，也避免设备/FIFO 在同步读取时把流水线挂死。
 */
function artifact(path: string, projectRoot: string): Artifact | undefined {
  try {
    const full = resolveContainedPath(projectRoot, path, "断言产物")
    const stat = lstatSync(full)
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile()) return undefined
      return { path, ...hashArtifact(fd, opened.size) }
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

export interface StageRunResult {
  readonly evidence: readonly StageEvidence[]
  readonly ok: boolean
  readonly blockedReason?: string
}

/**
 * 拒绝未显式声明 `project_specific = true` 的项目专有命令模式：
 * 防止通用模板阶段偷偷依赖某个项目路径/工具，导致换项目静默失败。
 * 命中时抛 E_PROJECT_COUPLED（退出码 2，属于配置不可用而非阶段失败）。
 */
function assertProjectAgnostic(pipeline: PipelineConfig): void {
  for (const stage of pipeline.stages) {
    if (stage.project_specific) continue
    const command = stage.cmd.join(" ")
    const hit = pipeline.project_coupled_patterns.find((pattern) => pattern !== "" && command.includes(pattern))
    if (hit !== undefined) {
      throw new CodedError(
        "E_PROJECT_COUPLED",
        `stage.${stage.code} 命令含项目专有模式 "${hit}"，请在 pipeline.toml 标 project_specific = true 或改用项目无关命令`,
        2,
      )
    }
  }
}

const MAX_STAGE_OUTPUT_BYTES = 16 * 1024 * 1024
export const DEFAULT_STAGE_PROGRESS_INTERVAL_MS = 10_000

interface StageProcessResult {
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
  readonly status: number | null
}

interface PreparedStage {
  readonly stage: StageConfig
  readonly attempt: number
}

function prepareTaskStages(task: Task, options: StageRunOptions) {
  const pipeline = loadPipeline(options.projectRoot, options.dataDirectory)
  if (!pipeline) {
    throw new CodedError("E_PIPELINE_MISSING", `缺流水线配置：${pipelinePath(options.projectRoot, options.dataDirectory)}`, 2)
  }
  assertProjectAgnostic(pipeline)
  const root = resolve(options.workdir ?? options.projectRoot)
  const logs = runDirectory(options.projectRoot, options.dataDirectory)
  const prior = task.evidence ?? []
  const passed = new Set(
    prior
      .filter(
        (item) =>
          item.verdict === "pass" && (options.worktreeID === undefined || item.worktreeID === options.worktreeID),
      )
      .map((item) => item.stage),
  )
  const stages: PreparedStage[] = []
  for (const stage of pipeline.stages) {
    if (passed.has(stage.code)) continue
    const attempt = prior.filter((item) => item.stage === stage.code).length + 1
    stages.push({ stage, attempt })
  }
  return { root, logs, stages }
}

/**
 * 执行任务尚未通过的流水线阶段（同步兼容路径）。
 * 返回 evidence（本次新增）与 ok/blockedReason；通过阶段不会重复写 evidence。
 * 抛错由调用方 failTask 处理为失败重试/阻塞；插件生产路径使用 runTaskStagesAsync 避免阻塞事件循环。
 */
export function runTaskStages(task: Task, options: StageRunOptions, now = Date.now()): StageRunResult {
  const { root, logs, stages } = prepareTaskStages(task, options)
  const evidence: StageEvidence[] = []
  for (const { stage, attempt } of stages) {
    const done = runStageSync(stage, task, root, logs, attempt, now, options["env"], options.worktreeID)
    evidence.push(done)
    if (done.verdict !== "pass") {
      return {
        evidence,
        ok: false,
        blockedReason: `${stage.code}:${done.verdict}:${done.detail ?? "rejected"}`,
      }
    }
  }
  return { evidence, ok: true }
}

/**
 * 异步流水线执行路径：子进程与日志写入不阻塞事件循环；阶段语义、证据、脱敏与同步版一致。
 * 任一阶段非 pass 立即停止并返回 blockedReason，由调用方按既有重试/阻塞策略处理。
 */
export async function runTaskStagesAsync(
  task: Task,
  options: StageRunOptions,
  now = Date.now(),
): Promise<StageRunResult> {
  const { root, logs, stages } = prepareTaskStages(task, options)
  const notifyProgress = () => {
    try {
      options.onProgress?.()
    } catch {
      // 存活/进度上报只是旁路信号，自身失败不能改变阶段退出码或证据结论。
    }
  }
  let progress: ReturnType<typeof setInterval> | undefined
  if (options.onProgress !== undefined) {
    notifyProgress()
    progress = setInterval(
      notifyProgress,
      Math.max(1, options.progressIntervalMs ?? DEFAULT_STAGE_PROGRESS_INTERVAL_MS),
    )
    progress.unref?.()
  }
  const evidence: StageEvidence[] = []
  try {
    for (const { stage, attempt } of stages) {
      const done = await runStageAsync(stage, task, root, logs, attempt, now, options["env"], options.worktreeID)
      evidence.push(done)
      if (done.verdict !== "pass") {
        return {
          evidence,
          ok: false,
          blockedReason: `${stage.code}:${done.verdict}:${done.detail ?? "rejected"}`,
        }
      }
    }
    return { evidence, ok: true }
  } finally {
    if (progress !== undefined) clearInterval(progress)
  }
}

function stagePaths(stage: StageConfig, task: Task, logs: string, attempt: number) {
  const safeCode = task.code.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+$/, "_") || "_"
  const runDir = join(logs, safeCode)
  return { runDir, logPath: join(runDir, `${stage.code}-attempt-${attempt}.log`) }
}

function formatStageLog(result: StageProcessResult): string {
  const stdout = result.stdout ?? ""
  const stderr = result.stderr ?? ""
  const spawnError = result.error ? `\n[spawn-error] ${result.error.message}` : ""
  return redactSecrets(`${stdout}${stderr}${spawnError}`)
}

/**
 * 阶段结果落证据：日志已由调用方写入 logPath；断言 indeterminate 记 unknown，
 * 不把“判据不可得”伪装成 pass/fail。阶段名用于重试跳过，改阶段名会重新执行并重算证据。
 */
function buildStageEvidence(
  stage: StageConfig,
  task: Task,
  root: string,
  runDir: string,
  logPath: string,
  attempt: number,
  now: number,
  exitCode: number,
  log: string,
  worktreeID?: string,
): StageEvidence {
  const artifacts = collectArtifactPaths(stage.assert)
    .map((path) => artifact(path, root))
    .filter((item): item is Artifact => item !== undefined)
  const checks: AssertResult[] =
    stage.assert.length > 0
      ? evaluateAssertions(stage.assert, { exitCode, projectRoot: root, runDir, artifacts })
      : [{ verb: "exit == 0", ok: exitCode === 0, detail: `exit=${exitCode}` }]
  const verdict: Verdict = checks.some((check) => !check.ok && !check.indeterminate)
    ? "fail"
    : checks.some((check) => check.indeterminate)
      ? "unknown"
      : checks.every((check) => check.ok)
        ? "pass"
        : "fail"
  const rawDetail =
    verdict === "pass"
      ? checks.map((check) => `${check.verb}:${check.detail}`).join("; ")
      : checks
          .filter((check) => !check.ok)
          .map((check) => `${check.verb}:${check.detail}`)
          .join("; ")
  // 断言 detail 可能回显 JSON 字段值，落任务证据/阻塞原因前同样脱敏并截断。
  const detail = redactSecrets(rawDetail).slice(0, 1_000)
  return {
    stage: stage.code,
    attempt,
    verdict,
    exitCode,
    logPath,
    logSha256: sha256(log),
    ...(detail ? { detail } : {}),
    ...(worktreeID === undefined ? {} : { worktreeID }),
    at: now,
  }
}

async function ensureRunDir(runDir: string): Promise<void> {
  const fs = await import("node:fs/promises")
  await fs.mkdir(runDir, { recursive: true })
}

/**
 * 执行单个阶段并落盘日志 + 断言评估（同步兼容路径）。
 * 边界：timeout_ms 由 spawnSync 强制；输出完整写日志并计算 sha256；断言 indeterminate 记 unknown，
 * 不把“判据不可得”伪装成 pass/fail。阶段名用于重试跳过，改阶段名会重新执行并重算证据。
 */
function runStageSync(
  stage: StageConfig,
  task: Task,
  root: string,
  logs: string,
  attempt: number,
  now: number,
  extraEnv?: Readonly<Record<string, string>>,
  worktreeID?: string,
): StageEvidence {
  const { runDir, logPath } = stagePaths(stage, task, logs, attempt)
  mkdirSync(runDir, { recursive: true })
  const result = spawnSync(stage.cmd[0] ?? "", stage.cmd.slice(1), {
    cwd: root,
    encoding: "utf8",
    timeout: stage.timeout_ms,
    env: { ...process.env, ...(extraEnv ?? {}) },
    maxBuffer: MAX_STAGE_OUTPUT_BYTES,
  })
  const log = formatStageLog({
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { error: result.error } : {}),
    status: result.status,
  })
  writeFileSync(logPath, log, "utf8")
  // spawnSync 超时/超限/启动失败时可能仍返回 status=0（例如子进程捕获 SIGTERM 后 exit 0），
  // 但 error 已存在；一律映射为非零退出码，不能把失败/超时误记为 pass。
  const exitCode = result.error !== undefined ? 127 : (result.status ?? 127)
  return buildStageEvidence(stage, task, root, runDir, logPath, attempt, now, exitCode, log, worktreeID)
}

/**
 * 异步子进程：流式收集 stdout/stderr 且保持与 spawnSync 一致的输出顺序（stdout 后 stderr）与
 * 16MiB/流上限；超时/超限先 SIGTERM，1s 后 SIGKILL，2.5s 兜底 resolve，绝不无限挂住事件循环。
 */
function spawnStageAsync(
  stage: StageConfig,
  root: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<StageProcessResult> {
  return new Promise((resolveStage) => {
    const child = spawn(stage.cmd[0] ?? "", stage.cmd.slice(1), {
      cwd: root,
      env: { ...process["env"], ...(extraEnv ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
      // 非 Windows 独立进程组：超时/超限时终止整棵子进程树，避免 sh 被杀后孙进程继续占管道/CPU。
      detached: process.platform !== "win32",
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let terminated = false
    let spawnError: Error | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let forced: ReturnType<typeof setTimeout> | undefined

    const killChild = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && child.pid !== undefined) {
          process.kill(-child.pid, signal)
          return
        }
      } catch {
        // 进程组已不存在时回退只杀直接子进程。
      }
      try {
        child.kill(signal)
      } catch {
        // 子进程已退出时 signal 失败可忽略。
      }
    }

    const finish = (status: number | null) => {
      if (settled) return
      settled = true
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      if (forced !== undefined) clearTimeout(forced)
      // 超时/超限/启动失败一旦触发，即使子进程捕获 SIGTERM 后自行 exit 0 也必须落非零失败。
      const effectiveStatus = terminated || spawnError !== undefined ? 127 : (status ?? 127)
      resolveStage({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        ...(spawnError === undefined ? {} : { error: spawnError }),
        status: effectiveStatus,
      })
    }
    const terminate = (error: Error) => {
      terminated = true
      spawnError ??= error
      killChild("SIGTERM")
      if (killTimer === undefined) {
        killTimer = setTimeout(() => {
          killChild("SIGKILL")
        }, 1_000)
        killTimer.unref?.()
      }
      if (forced === undefined) {
        forced = setTimeout(() => finish(null), 2_500)
        forced.unref?.()
      }
    }
    const append = (chunks: Buffer[], chunk: Buffer | string, stream: "stdout" | "stderr") => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const current = stream === "stdout" ? stdoutBytes : stderrBytes
      const remaining = MAX_STAGE_OUTPUT_BYTES - current
      if (remaining <= 0 || buffer.length > remaining) {
        const slice = remaining > 0 ? buffer.subarray(0, remaining) : undefined
        if (slice !== undefined) {
          chunks.push(slice)
          if (stream === "stdout") stdoutBytes += slice.length
          else stderrBytes += slice.length
        }
        terminate(
          new Error(
            `spawnSync ${stage.cmd[0] ?? ""} ENOBUFS (stdout or stderr buffer reached maxBuffer size limit)`,
          ),
        )
        return
      }
      chunks.push(buffer)
      if (stream === "stdout") stdoutBytes += buffer.length
      else stderrBytes += buffer.length
    }

    child.stdout?.on("data", (chunk: Buffer | string) => append(stdoutChunks, chunk, "stdout"))
    child.stderr?.on("data", (chunk: Buffer | string) => append(stderrChunks, chunk, "stderr"))
    child.on("error", (error) => {
      spawnError ??= error
      finish(null)
    })
    child.on("close", (code) => finish(code ?? null))
    timeoutTimer = setTimeout(() => {
      const error = new Error(`spawnSync ${stage.cmd[0] ?? ""} ETIMEDOUT`)
      error.name = "SystemError"
      terminate(error)
    }, Math.max(1, stage.timeout_ms))
  })
}

async function runStageAsync(
  stage: StageConfig,
  task: Task,
  root: string,
  logs: string,
  attempt: number,
  now: number,
  extraEnv?: Readonly<Record<string, string>>,
  worktreeID?: string,
): Promise<StageEvidence> {
  const { runDir, logPath } = stagePaths(stage, task, logs, attempt)
  await ensureRunDir(runDir)
  const result = await spawnStageAsync(stage, root, extraEnv)
  const log = formatStageLog(result)
  await writeFile(logPath, log, "utf8")
  return buildStageEvidence(stage, task, root, runDir, logPath, attempt, now, result.status ?? 127, log, worktreeID)
}
