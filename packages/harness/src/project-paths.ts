import path from "node:path"

/**
 * 官方项目记忆路径（OpenCode HomeMemory 个人工作区）的共享路径解析。
 *
 * 决策（2026-12-17 用户确认）：
 * - `<global.data>/files/memory/projects/<project>/harness/` 是 harness 项目相关内容的唯一真源；
 * - 不再使用 `~/.ai/project/...`；旧项目根目录 `<project>/.ai/` 降级为 legacy 只读回退；
 * - `<project>` 名为项目目录 basename 安全化（与 OpenCode HomeMemoryPlugin 约定一致）。
 *
 * 独立成模块避免 bootstrap.ts（携带大体积 default-bundle）与 memory.ts 互相引入。
 */
export function projectMemoryName(projectDirectory: string): string {
  const base = path.basename(path.resolve(projectDirectory)).replace(/[^A-Za-z0-9._-]+/g, "-")
  return base || "project"
}

export function projectMemoryRoot(dataDirectory: string, projectDirectory: string): string {
  return path.join(path.resolve(dataDirectory), "files", "memory", "projects", projectMemoryName(projectDirectory))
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
