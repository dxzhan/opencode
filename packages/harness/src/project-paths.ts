import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * 官方项目记忆路径（OpenCode HomeMemory 个人工作区）的共享路径解析。
 *
 * 决策（2026-12-17 用户确认）：
 * - `<global.data>/files/memory/projects/<project>/harness/` 是 harness 项目相关内容的唯一真源；
 * - 不再使用 `~/.ai/project/...`；旧项目根目录 `<project>/.ai/` 降级为 legacy 只读回退；
 * - `<project>` 默认取项目目录 basename 安全化名称（与官方 HomeMemory 约定一致）。
 *
 * 同名目录防冲突（2026-12-18）：
 * - 不同路径可能有相同 basename（例如 `/edata/ai/opencode` 与 `/home/sam/.config/opencode`），
 *   若直接共用 `projects/opencode` 会把一个项目的 `loop-project.toml`/pipeline/skills/经验错误共享给另一个项目，
 *   导致 service 启动后其它 location/session 自动跑起不属于它的 workloop。
 * - 采用 `<projects>/.owners/<basename>.json` 记录首个占用该 basename 的项目绝对路径（原子 wx 写入）；
 *   已有项目若没有 owner 文件，会从 `harness/.import.json` 或 `harness/experience/lessons.md` 的
 *   `project:` 元数据推断归属，保持存量路径不变。
 * - 归属不匹配时使用确定性的 `<basename>-<sha256(absDir) 前8位>` 目录，避免共享配置与相互覆盖。
 */

export function projectMemoryName(projectDirectory: string): string {
  const base = path.basename(path.resolve(projectDirectory)).replace(/[^A-Za-z0-9._-]+/g, "-")
  return base || "project"
}

function projectsRoot(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), "files", "memory", "projects")
}

function ownersDirectory(dataDirectory: string): string {
  return path.join(projectsRoot(dataDirectory), ".owners")
}

function ownerRegistryPath(dataDirectory: string, basename: string): string {
  return path.join(ownersDirectory(dataDirectory), `${basename}.json`)
}

function readOwner(dataDirectory: string, basename: string): string | undefined {
  try {
    const parsed = JSON.parse(readFileSync(ownerRegistryPath(dataDirectory, basename), "utf8")) as {
      projectDirectory?: unknown
    }
    return typeof parsed.projectDirectory === "string" && parsed.projectDirectory.trim() !== ""
      ? path.resolve(parsed.projectDirectory)
      : undefined
  } catch {
    return undefined
  }
}

function writeOwnerIfAbsent(dataDirectory: string, basename: string, projectDirectory: string): string {
  const target = ownerRegistryPath(dataDirectory, basename)
  try {
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(
      target,
      `${JSON.stringify({ schemaVersion: 1, basename, projectDirectory, claimedAt: new Date().toISOString() }, null, 2)}\n`,
      { encoding: "utf8", flag: "wx", mode: 0o600 },
    )
    return projectDirectory
  } catch {
    // 并发/已存在：以已落盘的 owner 为准（先到先得，不覆盖用户已有归属）。
    return readOwner(dataDirectory, basename) ?? projectDirectory
  }
}

function inferExistingOwner(dataDirectory: string, basename: string): string | undefined {
  const root = path.join(projectsRoot(dataDirectory), basename, "harness")
  try {
    const manifest = JSON.parse(readFileSync(path.join(root, ".import.json"), "utf8")) as {
      projectDirectory?: unknown
    }
    if (typeof manifest.projectDirectory === "string" && manifest.projectDirectory.trim() !== "")
      return path.resolve(manifest.projectDirectory)
  } catch {
    // 无 manifest 继续尝试 lessons 投影元数据
  }
  try {
    const lessons = readFileSync(path.join(root, "experience", "lessons.md"), "utf8")
    const match = /^project:\s*(.+?)\s*$/m.exec(lessons)
    if (match?.[1]) return path.resolve(match[1])
  } catch {
    // 无投影
  }
  return undefined
}

function hashedName(basename: string, projectDirectory: string): string {
  return `${basename}-${createHash("sha256").update(path.resolve(projectDirectory)).digest("hex").slice(0, 8)}`
}

/**
 * 解析项目在官方个人工作区中的稳定目录名。
 * 纯读取（不主动写 owner）：已有 owner 匹配/可推断匹配返回 basename；冲突返回 hash 后缀；
 * 新建项目（目标目录尚不存在）返回 basename，由 claimProjectMemoryOwner 原子占用。
 */
export function projectMemoryKey(dataDirectory: string, projectDirectory: string): string {
  const abs = path.resolve(projectDirectory)
  const basename = projectMemoryName(abs)
  const owner = readOwner(dataDirectory, basename)
  if (owner !== undefined) return owner === abs ? basename : hashedName(basename, abs)
  const inferred = inferExistingOwner(dataDirectory, basename)
  if (inferred !== undefined) return inferred === abs ? basename : hashedName(basename, abs)
  // 尚无 owner/归属证据时按默认 basename 解析，保持与存量/测试直接构造的目录路径兼容；
  // 插件启动时由 claimProjectMemoryOwner 原子占用（或冲突时改走 hash 后缀）。
  return basename
}

/**
 * 首次启动时占用项目目录名（仅在无归属证据且 basename 目录尚未存在时写入 owner 文件）。
 * 若已有目录归属其它项目/已存在无归属证据目录，则不抢占，稳定返回 hash 名称。
 */
export function claimProjectMemoryOwner(dataDirectory: string, projectDirectory: string): string {
  const abs = path.resolve(projectDirectory)
  const basename = projectMemoryName(abs)
  const existing = readOwner(dataDirectory, basename)
  if (existing !== undefined) return existing === abs ? basename : hashedName(basename, abs)
  const inferred = inferExistingOwner(dataDirectory, basename)
  if (inferred !== undefined) {
    if (inferred !== abs) return hashedName(basename, abs)
    const owner = writeOwnerIfAbsent(dataDirectory, basename, abs)
    return owner === abs ? basename : hashedName(basename, abs)
  }
  const owner = writeOwnerIfAbsent(dataDirectory, basename, abs)
  return owner === abs ? basename : hashedName(basename, abs)
}

export function projectMemoryRoot(dataDirectory: string, projectDirectory: string): string {
  return path.join(projectsRoot(dataDirectory), projectMemoryKey(dataDirectory, projectDirectory))
}

export function projectHarnessRoot(dataDirectory: string, projectDirectory: string): string {
  return path.join(projectMemoryRoot(dataDirectory, projectDirectory), "harness")
}

/**
 * 旧项目根目录 `.ai` 路径：只作为只读 legacy 回退，绝不由 harness 主动写回。
 * 保留独立 helper 让 bootstrap / registry / docs 使用同一约定，避免各层拼路径漂移。
 */
export function legacyProjectHarnessRoot(projectDirectory: string): string {
  return path.join(path.resolve(projectDirectory), ".ai")
}
