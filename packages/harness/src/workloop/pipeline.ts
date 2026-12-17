/**
 * workloop 流水线证据执行器（dev/test/doc 等阶段）。
 *
 * 审计导览：
 * - 配置解析：优先全局项目记忆 `.../harness/superagent/pipeline.toml`，只读回退 `<项目>/.ai/superagent/pipeline.toml`；
 *   `assertProjectAgnostic` 会在执行前拒绝未声明 project_specific 却命中项目专有模式的命令。
 * - 证据结算：每个阶段 spawn 命令，检查 exit code 与 assert；任何非 pass 返回 blockedReason，由 plugin 的
 *   failTask 决定有界重试或 blocked。已 pass 阶段在重试时跳过（按 stage 名去重）。
 * - 日志：写 `<global.data>/harness/workloop/runs/<project>/<code>/<stage>-attempt-N.log`，并记录 sha256。
 * - 坑点/待完善（给审计者）：
 *   * 当前用 spawnSync，会阻塞事件循环直到阶段结束；单项目串行时不会并行监控其他 worker，但会让心跳/租约
 *     刷新暂停，极端长阶段可能被误判假死。后续应改为 async spawn 并分段刷新心跳。
 *   * run 日志目前没有自动保留期裁剪，长期运行会增长；需在 db maintenance 或独立清理任务处理。
 *   * 配置里的命令属于高信任输入，worker guard 禁止改 pipeline.toml，但人工仍需审查配置变更。
 */
import { spawnSync } from "node:child_process"
import { createHash, type Hash } from "node:crypto"
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { projectMemoryName } from "../memory.js"
import { projectHarnessRoot } from "../project-paths.js"
import { redactSecrets } from "../redact.js"
import { collectArtifactPaths, evaluateAssertions, type Artifact, type AssertResult } from "./assert.js"
import { CodedError } from "./errors.js"
import type { StageEvidence, Task, Verdict } from "./model.js"
import { parsePipeline, type PipelineConfig, type StageConfig } from "./toml.js"

export interface StageRunOptions {
  readonly projectRoot: string
  /** OpenCode 全局数据目录；设置后配置优先读全局抽取副本，日志也只写全局 data，不污染项目目录。 */
  readonly dataDirectory?: string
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
    return join(resolve(dataDirectory), "harness", "workloop", "runs", projectMemoryName(projectRoot))
  }
  return join(resolve(projectRoot), ".ai", "state", "workloop", "runs")
}

export function loadPipeline(projectRoot: string, dataDirectory?: string): PipelineConfig | undefined {
  const path = pipelinePath(projectRoot, dataDirectory)
  if (!existsSync(path)) return undefined
  return parsePipeline(readFileSync(path, "utf8"))
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")

function hashArtifact(fd: number): { sha256: string; size: number } {
  const hash: Hash = createHash("sha256")
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let size = 0
  let position = 0
  while (true) {
    const bytesRead = readSync(fd, buffer, 0, buffer.length, position)
    if (bytesRead <= 0) break
    hash.update(buffer.subarray(0, bytesRead))
    size += bytesRead
    position += bytesRead
  }
  return { sha256: hash.digest("hex"), size }
}

/**
 * 采集断言产物：只接受普通文件，拒绝符号链接/目录/FIFO/设备；分块流式哈希，
 * 避免大文件整读造成内存放大，也避免设备/FIFO 在同步读取时把流水线挂死。
 */
function artifact(path: string, projectRoot: string): Artifact | undefined {
  const full = isAbsolute(path) ? path : resolve(projectRoot, path)
  try {
    const stat = lstatSync(full)
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    const fd = openSync(full, "r")
    try {
      if (!fstatSync(fd).isFile()) return undefined
      return { path, ...hashArtifact(fd) }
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

/**
 * 执行任务尚未通过的流水线阶段。
 * 返回 evidence（本次新增）与 ok/blockedReason；通过阶段不会重复写 evidence。
 * 坑点：本函数同步阻塞（见文件头说明）；抛错由调用方 failTask 处理为失败重试/阻塞。
 */
export function runTaskStages(task: Task, options: StageRunOptions, now = Date.now()): StageRunResult {
  const pipeline = loadPipeline(options.projectRoot, options.dataDirectory)
  if (!pipeline) {
    throw new CodedError("E_PIPELINE_MISSING", `缺流水线配置：${pipelinePath(options.projectRoot, options.dataDirectory)}`, 2)
  }
  assertProjectAgnostic(pipeline)
  const root = resolve(options.projectRoot)
  const logs = runDirectory(options.projectRoot, options.dataDirectory)
  const evidence: StageEvidence[] = []
  const prior = task.evidence ?? []
  const passed = new Set(prior.filter((item) => item.verdict === "pass").map((item) => item.stage))
  for (const stage of pipeline.stages) {
    if (passed.has(stage.code)) continue
    const attempt = prior.filter((item) => item.stage === stage.code).length + 1
    const done = runStage(stage, task, root, logs, attempt, now)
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
 * 执行单个阶段并落盘日志 + 断言评估。
 * 边界：timeout_ms 由 spawnSync 强制；输出完整写日志并计算 sha256；断言 indeterminate 记 unknown，
 * 不把“判据不可得”伪装成 pass/fail。阶段名用于重试跳过，改阶段名会重新执行并重算证据。
 */
function runStage(
  stage: StageConfig,
  task: Task,
  root: string,
  logs: string,
  attempt: number,
  now: number,
): StageEvidence {
  const safeCode = task.code.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+$/, "_") || "_"
  const runDir = join(logs, safeCode)
  mkdirSync(runDir, { recursive: true })
  const logPath = join(runDir, `${stage.code}-attempt-${attempt}.log`)
  const result = spawnSync(stage.cmd[0] ?? "", stage.cmd.slice(1), {
    cwd: root,
    encoding: "utf8",
    timeout: stage.timeout_ms,
    env: process.env,
    maxBuffer: 16 * 1024 * 1024,
  })
  const stdout = result.stdout ?? ""
  const stderr = result.stderr ?? ""
  const spawnError = result.error ? `\n[spawn-error] ${result.error.message}` : ""
  const log = redactSecrets(`${stdout}${stderr}${spawnError}`)
  writeFileSync(logPath, log, "utf8")
  const exitCode = result.status ?? 127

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
    at: now,
  }
}
