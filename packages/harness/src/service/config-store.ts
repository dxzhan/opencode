import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { HarnessDb } from "../db.js"
import { loopProjectPaths, pipelinePaths, validateLoopProject, validatePipeline } from "./store.js"

export type WorkloopConfigFile = "loop-project" | "pipeline"

export interface WorkloopConfigView {
  readonly file: WorkloopConfigFile
  readonly exists: boolean
  readonly sourcePath: string
  readonly targetPath: string
  readonly legacySource: boolean
  readonly content: string
  readonly sha256: string
  readonly valid: boolean
  readonly validationError?: string
  readonly parsed?: unknown
}

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex")

export function readWorkloopConfig(
  dataDirectory: string,
  directory: string,
  file: WorkloopConfigFile,
): WorkloopConfigView {
  const paths =
    file === "loop-project" ? loopProjectPaths(directory, dataDirectory) : pipelinePaths(directory, dataDirectory)
  const validation = file === "loop-project" ? validateLoopProject(paths.content) : validatePipeline(paths.content)
  const base = {
    file,
    exists: paths.exists,
    sourcePath: paths.sourcePath,
    targetPath: paths.globalPath,
    legacySource: paths.legacy,
    content: paths.content,
    sha256: sha256(paths.content),
  }
  if (validation.ok) return { ...base, valid: true, parsed: validation.parsed }
  return { ...base, valid: false, validationError: validation.error }
}

export function backupDirectoryFor(dataDirectory: string): string {
  return join(dataDirectory, "harness", "workloop", "config-backups")
}

function uniqueBackupPath(dir: string, file: WorkloopConfigFile, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").replace("Z", "")
  let candidate = join(dir, `${stamp}-${file}.toml.bak`)
  let index = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${stamp}-${index}-${file}.toml.bak`)
    index += 1
  }
  return candidate
}

export interface WriteConfigResult {
  readonly ok: boolean
  readonly message: string
  readonly backupPath?: string
  readonly sourcePath?: string
  readonly targetPath?: string
  readonly sha256?: string
  readonly validationError?: string
}

/**
 * 保存配置：严格校验 → 比对 expectedHash（防并发覆盖）→ 备份旧内容 → 临时文件原子替换 → 写审计。
 * 边界：只写全局记忆目录 targetPath（不写项目目录）；旧项目 `.ai` 只作为读取来源并在结果里标注 legacySource。
 */
export function writeWorkloopConfig(
  db: HarnessDb,
  dataDirectory: string,
  directory: string,
  input: { file: WorkloopConfigFile; content: string; expectedHash?: string },
  actor = "web",
): WriteConfigResult {
  const current = readWorkloopConfig(dataDirectory, directory, input.file)
  if (typeof input.content !== "string")
    return { ok: false, message: "content 必须是字符串" }
  const validation = input.file === "loop-project" ? validateLoopProject(input.content) : validatePipeline(input.content)
  if (!validation.ok) {
    return { ok: false, message: `配置校验失败：${validation.error}`, validationError: validation.error }
  }
  if (input.expectedHash !== undefined && input.expectedHash !== current.sha256) {
    return {
      ok: false,
      message: "配置在页面打开后被其他进程修改（hash 不匹配），请刷新后重新编辑",
      validationError: "E_CONFIG_CONFLICT",
    }
  }
  const now = Date.now()
  const targetPath = current.targetPath
  const backupDir = backupDirectoryFor(dataDirectory)
  mkdirSync(backupDir, { recursive: true })
  let backupPath: string | undefined
  if (current.exists && current.content.length > 0) {
    backupPath = uniqueBackupPath(backupDir, input.file, now)
    writeFileSync(backupPath, current.content, "utf8")
  }
  mkdirSync(dirname(targetPath), { recursive: true })
  const temp = `${targetPath}.${process.pid}.${now}.tmp`
  try {
    writeFileSync(temp, input.content, "utf8")
    renameSync(temp, targetPath)
  } catch (error) {
    try {
      rmSync(temp, { force: true })
    } catch {
      // 清理失败不覆盖原始错误
    }
    db.service.appendAudit({
      projectDirectory: directory,
      actor,
      action: `config.write.${input.file}`,
      target: targetPath,
      result: "error",
      detail: { error: error instanceof Error ? error.message : String(error) },
    })
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  const nextHash = sha256(input.content)
  db.service.appendAudit({
    projectDirectory: directory,
    actor,
    action: `config.write.${input.file}`,
    target: targetPath,
    result: "ok",
    detail: {
      sourcePath: current.sourcePath,
      targetPath,
      legacySource: current.legacySource,
      backupPath: backupPath ?? null,
      sha256: nextHash,
    },
  })
  db.service.appendEvent({
    projectDirectory: directory,
    kind: "config.updated",
    level: "info",
    message: `已更新 ${input.file === "loop-project" ? "loop-project.toml" : "pipeline.toml"}`,
    data: { file: input.file, targetPath, backupPath: backupPath ?? null, sha256: nextHash },
  })
  return {
    ok: true,
    message: `${input.file === "loop-project" ? "loop-project.toml" : "pipeline.toml"} 已保存并校验通过`,
    ...(backupPath === undefined ? {} : { backupPath }),
    sourcePath: current.sourcePath,
    targetPath,
    sha256: nextHash,
  }
}

export function readConfigBackups(dataDirectory: string): string[] {
  const dir = backupDirectoryFor(dataDirectory)
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".bak"))
      .sort()
      .reverse()
      .slice(0, 50)
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}
