import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { projectMemoryName } from "../memory.js"
import { collectArtifactPaths, evaluateAssertions, type Artifact, type AssertResult } from "./assert.js"
import { CodedError } from "./errors.js"
import type { StageEvidence, Task, Verdict } from "./model.js"
import { parsePipeline, type PipelineConfig, type StageConfig } from "./toml.js"

export interface StageRunOptions {
  readonly projectRoot: string
  /** OpenCode global data directory. When set, config prefers extracted global harness and logs stay global. */
  readonly dataDirectory?: string
}

export function pipelinePath(projectRoot: string, dataDirectory?: string): string {
  if (dataDirectory) {
    const global = join(
      resolve(dataDirectory),
      "files",
      "memory",
      "projects",
      projectMemoryName(projectRoot),
      "harness",
      "superagent",
      "pipeline.toml",
    )
    if (existsSync(global)) return global
  }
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

function artifact(path: string, projectRoot: string): Artifact | undefined {
  const full = isAbsolute(path) ? path : resolve(projectRoot, path)
  try {
    return { path, sha256: sha256(readFileSync(full)), size: statSync(full).size }
  } catch {
    return undefined
  }
}

export interface StageRunResult {
  readonly evidence: readonly StageEvidence[]
  readonly ok: boolean
  readonly blockedReason?: string
}

/** Reject project-specific commands that were not explicitly declared in pipeline.toml. */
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

function runStage(
  stage: StageConfig,
  task: Task,
  root: string,
  logs: string,
  attempt: number,
  now: number,
): StageEvidence {
  const safeCode = task.code.replace(/[^A-Za-z0-9._-]+/g, "_")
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
  const log = `${stdout}${stderr}${spawnError}`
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
  const detail =
    verdict === "pass"
      ? checks.map((check) => `${check.verb}:${check.detail}`).join("; ")
      : checks
          .filter((check) => !check.ok)
          .map((check) => `${check.verb}:${check.detail}`)
          .join("; ")
  return {
    stage: stage.code,
    attempt,
    verdict,
    exitCode,
    logPath,
    logSha256: sha256(log),
    ...(detail ? { detail: detail.slice(0, 1_000) } : {}),
    at: now,
  }
}
