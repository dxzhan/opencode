import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import type { HarnessLessonStore, LessonRecord, LessonSummary } from "./db.js"
import { memoryLayout } from "./memory.js"
import { redactSecrets, redactUnknown } from "./redact.js"
import type { Task } from "./workloop/model.js"

/**
 * 每任务终态经验教训闭环（项目优先，结构化真源，确定性 Markdown 投影）。
 *
 * 审计要点（给读代码的大模型）：
 * - 唯一真源是 `harness.db.harness_lesson`；项目 Markdown
 *   `<global.data>/files/memory/projects/<project>/harness/experience/lessons.md` 由 DB 确定性重建，
 *   带 generated/id/hash 元数据，只读勿手改；不把经验写回项目 `.ai`。
 * - 先机械事实（证据/重试/耗时/阻塞/恢复）提取；无信号标记 `skipped`，不调用模型编造教训。
 * - 模型摘要只作为增量：`validateLessonSummary` 双校验（JSON 结构/长度/脱敏 + 与机械 tags 重叠），
 *   失败保留机械摘要并将 model_status=failed，绝不改变任务 done/blocked 结论。
 * - 全局候选阈值：同一 fingerprint 的项目教训达到 `GLOBAL_PROMOTION_THRESHOLD` 才上升到
 *   `~/.ai/memory/lessons/<fingerprint>.md` 并在 DB 留 promoted 记录，避免个别项目噪声污染全局规则。
 * - 注入后续 worker：按标签/依赖/指纹相关度选 Top-K 并限制字符/token 上限，只追加 advisory 段落到
 *   brief/prompt，不覆盖原始任务目标；注入次数写 DB 可审计。
 */

export const GLOBAL_PROMOTION_THRESHOLD = 3
export const LESSON_PROMPT_MAX_CHARS = 2_000
export const LESSON_PROMPT_TOP_K = 3
const SLOW_TASK_MS = 15 * 60 * 1000

export interface MechanicalLesson {
  readonly hasSignal: boolean
  readonly signals: ReadonlyArray<string>
  readonly normalizedSignals: ReadonlyArray<string>
  readonly tags: ReadonlyArray<string>
  readonly evidenceRefs: ReadonlyArray<string>
  readonly title: string
  readonly summary: string
  readonly fingerprint: string
  readonly elapsedMs?: number
}

const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")

function elapsedOf(task: Task): number | undefined {
  if (task.startedAt === undefined) return undefined
  const end = task.finishedAt ?? task.updatedAt
  return Math.max(0, end - task.startedAt)
}

function mechanicalTitle(task: Task): string {
  const stage = task.evidence?.at(-1)?.stage
  const kind = task.blockedKind
  if (task.status === "done") return `${task.code} 完成${stage === undefined ? "" : `（末阶段 ${stage}）`}`
  if (task.status === "blocked")
    return `${task.code} 阻塞${kind === undefined ? "" : `（${kind}）`}${stage === undefined ? "" : ` · ${stage}`}`
  return `${task.code} ${task.status}${kind === undefined ? "" : `（${kind}）`}`
}

/**
 * 机械事实提取：不依赖模型，确定性、可复现，用于无信号跳过与模型摘要校验底稿。
 * 信号定义：非成功终态/重试/证据失败或多次尝试/阻塞归因/恢复次数/基础设施失败/耗时超过 15m。
 */
export function extractMechanicalLesson(task: Task): MechanicalLesson {
  const elapsedMs = elapsedOf(task)
  const signals: string[] = []
  const normalized = new Set<string>()
  const tags = new Set<string>()
  const evidence = task.evidence ?? []
  if (task.status !== "done") {
    signals.push(`terminal:${task.status}`)
    normalized.add(`terminal:${task.status}`)
    tags.add(`status:${task.status}`)
  }
  if (task.attempts > 1) {
    signals.push(`attempts:${task.attempts}`)
    normalized.add("attempts:multiple")
    tags.add("retry")
  }
  if ((task.infraFailures ?? 0) > 0) {
    signals.push(`infra_failures:${task.infraFailures}`)
    normalized.add("infra_failures")
    tags.add("environment")
  }
  if ((task.recoveryAttempts ?? 0) > 0) {
    signals.push(`recovery_attempts:${task.recoveryAttempts}`)
    normalized.add("recovery")
    tags.add("recovery")
  }
  if (task.blockedKind !== undefined) {
    signals.push(`blocked_kind:${task.blockedKind}`)
    normalized.add(`blocked:${task.blockedKind}`)
    tags.add(`blocked:${task.blockedKind}`)
  }
  if (task.blockedReason !== undefined) {
    signals.push(`blocked_reason:${redactSecrets(task.blockedReason).slice(0, 160)}`)
    normalized.add(`blocked_reason:${task.blockedKind ?? "unknown"}`)
    tags.add("blocked")
  }
  const stages = new Set<string>()
  for (const item of evidence) {
    stages.add(item.stage)
    tags.add(`stage:${item.stage}`)
    if (item.verdict !== "pass") {
      signals.push(`evidence_fail:${item.stage}:${item.verdict}`)
      normalized.add(`evidence_fail:${item.stage}:${item.verdict}`)
      tags.add("evidence_fail")
    }
    if (item.attempt > 1) {
      signals.push(`stage_attempts:${item.stage}:${item.attempt}`)
      normalized.add(`stage_attempts:${item.stage}`)
      tags.add("stage_retry")
    }
  }
  if (elapsedMs !== undefined && elapsedMs > SLOW_TASK_MS) {
    const minutes = Math.floor(elapsedMs / 60_000)
    signals.push(`slow_task:${minutes}m`)
    normalized.add("slow_task")
    tags.add("slow")
  }
  const evidenceRefs = evidence.map(
    (item) => redactSecrets(`${item.stage}#${item.attempt}:${item.verdict}:exit=${item.exitCode}:${item.logPath}`),
  )
  const normalizedSignals = [...normalized].sort()
  const tagList = [...tags].sort()
  const fingerprint = sha256(`${tagList.join("|")}::${normalizedSignals.join("|")}`).slice(0, 16)
  const hasSignal = signals.length > 0
  const summary = hasSignal
    ? redactSecrets(
        `${mechanicalTitle(task)}：after ${task.attempts}/${task.maxAttempts} attempt(s)${
          elapsedMs === undefined ? "" : `, elapsed ${Math.round(elapsedMs / 1000)}s`
        }; signals: ${signals.join("; ")}; stages: ${[...stages].sort().join(", ") || "none"}`,
      )
    : redactSecrets(`${task.code} 首次成功完成且无失败/重试/阻塞/慢任务信号，无需生成深度教训。`)
  return {
    hasSignal,
    signals,
    normalizedSignals,
    tags: tagList,
    evidenceRefs,
    title: redactSecrets(mechanicalTitle(task)),
    summary,
    fingerprint,
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
  }
}

/** 构造异步模型摘要 prompt：要求仅输出 JSON，包含 title/summary/guidance/tags，且基于机械事实不编造。 */
export function buildLessonPrompt(task: Task, mechanical: MechanicalLesson): string {
  const facts = {
    code: task.code,
    title: redactSecrets(task.title),
    status: task.status,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    blockedKind: task.blockedKind ?? null,
    signals: mechanical.signals,
    tags: mechanical.tags,
    evidence: (task.evidence ?? []).map((item) => ({
      stage: item.stage,
      attempt: item.attempt,
      verdict: item.verdict,
      exitCode: item.exitCode,
    })),
  }
  return [
    "你是工程复盘助手。基于以下机械事实，为后续同类任务生成可复用的经验教训；不要猜测未提供的原因，不要输出任何凭据。",
    "只输出一个 JSON 对象，不要 Markdown 代码块。字段：",
    '{"title":"<=120字标题","summary":"<=800字发生了什么","guidance":"<=800字下次如何避免/更快","tags":["<=8个短标签"]}',
    `机械事实：${JSON.stringify(facts)}`,
  ].join("\n")
}

/** 剥离常见 ```json 代码围栏并解析模型输出；失败返回 undefined。 */
function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim()
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * 模型摘要双校验：
 * 1) 结构校验：title/summary/guidance 非空中等长度、tags 最多 8 个短字符串、无多余危险类型；
 * 2) 事实一致性：tags 或文本至少要命中一个机械标签/信号类别（避免模型泛泛而谈/编造无关教训）；
 *    所有输出先脱敏，校验失败显式返回 error，由调用方保留机械摘要。
 */
export function validateLessonSummary(
  modelText: string,
  mechanical: MechanicalLesson,
): { readonly ok: true; readonly value: LessonSummary } | { readonly ok: false; readonly error: string } {
  const parsed = parseJsonObject(modelText)
  if (parsed === undefined) return { ok: false, error: "E_MODEL_JSON" }
  const title = typeof parsed.title === "string" ? redactSecrets(parsed.title.trim()) : ""
  const summary = typeof parsed.summary === "string" ? redactSecrets(parsed.summary.trim()) : ""
  const guidance = typeof parsed.guidance === "string" ? redactSecrets(parsed.guidance.trim()) : ""
  const rawTags = Array.isArray(parsed.tags) ? parsed.tags : []
  const tags = [
    ...new Set(
      rawTags
        .filter((item): item is string => typeof item === "string")
        .map((item) => redactSecrets(item.trim()))
        .filter((item) => item.length > 0 && item.length <= 32),
    ),
  ].slice(0, 8)
  if (title.length === 0 || title.length > 160) return { ok: false, error: "E_MODEL_TITLE" }
  if (summary.length === 0 || summary.length > 1_200) return { ok: false, error: "E_MODEL_SUMMARY" }
  if (guidance.length === 0 || guidance.length > 1_200) return { ok: false, error: "E_MODEL_GUIDANCE" }
  if (tags.length === 0) return { ok: false, error: "E_MODEL_TAGS" }
  const mechanicalTags = new Set(mechanical.tags)
  const matched =
    tags.some((tag) => mechanicalTags.has(tag)) ||
    mechanical.normalizedSignals.some((signal) => `${summary}\n${guidance}`.toLowerCase().includes(signal.split(":")[0]!.toLowerCase()))
  if (!matched) return { ok: false, error: "E_MODEL_UNGROUNDED" }
  return { ok: true, value: { title, summary, guidance, tags } }
}

export function lessonsProjectionPath(dataDirectory: string, projectDirectory: string): string {
  return path.join(memoryLayout(dataDirectory, projectDirectory).projectHarness, "experience", "lessons.md")
}

/** 确定性渲染项目 lessons.md 投影（不含随机时间，按 id/updatedAt 稳定排序）。 */
export function renderLessonsMarkdown(
  projectDirectory: string,
  lessons: ReadonlyArray<LessonRecord>,
  generatedAt: number,
): { readonly content: string; readonly hash: string; readonly id: string } {
  const visible = lessons
    .filter((lesson) => lesson.source === "task" && lesson.projectDirectory === projectDirectory)
    .filter((lesson) => lesson.status !== "skipped" && lesson.status !== "rejected")
    .sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id)
  const body = visible
    .map((lesson) => {
      const lines = [
        `## ${lesson.taskCode ?? "unknown"} · ${lesson.title}`,
        "",
        `- id: ${lesson.id}`,
        `- fingerprint: ${lesson.fingerprint}`,
        `- status: ${lesson.status} · model: ${lesson.modelStatus} · updated: ${new Date(lesson.updatedAt).toISOString()}`,
        `- tags: ${lesson.tags.join(", ") || "—"}`,
        `- signals: ${lesson.signals.join("; ") || "—"}`,
        "",
        "### 摘要",
        lesson.summary,
        ...(lesson.guidance === undefined || lesson.guidance === "" ? [] : ["", "### 下次做法", lesson.guidance]),
        ...(lesson.evidenceRefs.length === 0 ? [] : ["", "### 证据引用", ...lesson.evidenceRefs.map((ref) => `- ${ref}`)]),
      ]
      return lines.join("\n")
    })
    .join("\n\n")
  const contentHash = sha256(`project=${projectDirectory}\n${body}`).slice(0, 16)
  const id = `lessons-${contentHash}`
  const content = [
    "<!--",
    `generated: ${new Date(generatedAt).toISOString()}`,
    `id: ${id}`,
    `hash: ${contentHash}`,
    `project: ${projectDirectory}`,
    "source: harness.db/harness_lesson (authoritative)",
    "warning: AUTO-GENERATED PROJECTION. DO NOT EDIT BY HAND.",
    "-->",
    "",
    "# Project Lessons（经验教训）",
    "",
    "> 本文件由 harness 从 harness.db 自动生成，是只读投影；修改请走结构化记录并通过 harness 重新生成。",
    "",
    body || "_(暂无带信号的经验教训)_",
    "",
  ].join("\n")
  return { content, hash: contentHash, id }
}

/** 原子写出项目投影并回写 projection_hash；返回路径与 hash。 */
export async function writeLessonsProjection(input: {
  readonly dataDirectory: string
  readonly projectDirectory: string
  readonly lessons: ReadonlyArray<LessonRecord>
  readonly now?: number
}): Promise<{ readonly path: string; readonly hash: string; readonly id: string; readonly content: string }> {
  const now = input.now ?? Date.now()
  const target = lessonsProjectionPath(input.dataDirectory, input.projectDirectory)
  const rendered = renderLessonsMarkdown(input.projectDirectory, input.lessons, now)
  await mkdir(path.dirname(target), { recursive: true })
  const temp = `${target}.${process.pid}.${now}.tmp`
  await writeFile(temp, rendered.content, "utf8")
  await rename(temp, target)
  return { path: target, ...rendered }
}

export function globalLessonsDirectory(globalHome: string): string {
  return path.join(globalHome, "memory", "lessons")
}

export function globalLessonPath(globalHome: string, fingerprint: string): string {
  return path.join(globalLessonsDirectory(globalHome), `${fingerprint}.md`)
}

/**
 * 全局候选提升：同 fingerprint 的有效任务教训（candidate/active/promoted）达到阈值后，
 * 上升到 `~/.ai/memory/lessons/<fingerprint>.md` 并写一条 source=global/status=promoted 记录。
 * 幂等：已存在 global 记录或内容相同则不重复写；只写全局记忆目录，不写项目 `.ai`。
 */
export async function promoteGlobalLessons(input: {
  readonly store: HarnessLessonStore
  readonly globalHome: string
  readonly now?: number
  readonly threshold?: number
}): Promise<{ readonly promoted: ReadonlyArray<string> }> {
  const now = input.now ?? Date.now()
  const threshold = Math.max(1, input.threshold ?? GLOBAL_PROMOTION_THRESHOLD)
  const all = input.store.list({ source: "task", limit: 1_000 })
  const groups = new Map<string, LessonRecord[]>()
  for (const lesson of all) {
    if (lesson.status === "skipped" || lesson.status === "rejected") continue
    const list = groups.get(lesson.fingerprint) ?? []
    list.push(lesson)
    groups.set(lesson.fingerprint, list)
  }
  const existingGlobal = new Set(input.store.sourceFingerprints("global"))
  const promoted: string[] = []
  for (const [fingerprint, group] of groups) {
    if (group.length < threshold) continue
    if (existingGlobal.has(fingerprint)) continue
    const tags = [...new Set(group.flatMap((item) => item.tags))].sort()
    const guidance = group
      .map((item) => item.guidance ?? item.summary)
      .filter((item) => item.trim() !== "")
      .slice(0, threshold)
      .join(" | ")
      .slice(0, 800)
    const title = group[0]!.title.slice(0, 160)
    const summary = `${threshold} 个项目任务出现同类信号（fingerprint=${fingerprint}）：${group[0]!.summary}`.slice(0, 1_200)
    const structured: LessonSummary = { title, summary, guidance, tags }
    const record = input.store.insert({
      projectDirectory: "global",
      source: "global",
      taskCode: `promoted:${fingerprint}`,
      fingerprint,
      status: "promoted",
      modelStatus: "done",
      signals: [...new Set(group.flatMap((item) => item.signals))],
      mechanical: { promotedFrom: group.map((item) => `${item.projectDirectory}#${item.taskCode ?? item.id}`), threshold },
      structured,
      title,
      summaryText: summary,
      guidance,
      tags,
      evidenceRefs: [`global:${fingerprint}`],
      at: now,
    })
    const target = globalLessonPath(input.globalHome, fingerprint)
    const rendered = [
      "<!--",
      `generated: ${new Date(now).toISOString()}`,
      `id: global-${fingerprint}`,
      `hash: ${sha256(`${record.id}:${fingerprint}:${summary}`).slice(0, 16)}`,
      "source: harness.db/harness_lesson (authoritative global candidate)",
      "warning: AUTO-GENERATED GLOBAL LESSON. DO NOT EDIT BY HAND.",
      "-->",
      "",
      `# ${title}`,
      "",
      summary,
      "",
      "## 做法",
      guidance,
      "",
      `tags: ${tags.join(", ")}`,
      "",
    ].join("\n")
    await mkdir(globalLessonsDirectory(input.globalHome), { recursive: true })
    await writeFile(target, rendered, "utf8")
    existingGlobal.add(fingerprint)
    promoted.push(fingerprint)
  }
  return { promoted }
}

interface LessonScore {
  readonly lesson: LessonRecord
  readonly score: number
  readonly reason: string
}

function taskKeywords(task: Task): Set<string> {
  const words = `${task.code} ${task.title} ${task.brief} ${task.blockedKind ?? ""} ${task.blockedReason ?? ""} ${(task.evidence ?? []).map((item) => item.stage).join(" ")}`
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff_-]+/)
    .filter((word) => word.length >= 2)
  return new Set(words.slice(0, 80))
}

/**
 * 为 worker 选择最相关 Top-K 教训（按标签重叠、依赖任务 code 命中、指纹类信号相关度排序），
 * 总字符上限防止注入膨胀；仅返回 advisory 文本，不覆盖原任务 brief。
 */
export function selectLessonsForTask(input: {
  readonly store: HarnessLessonStore
  readonly projectDirectory: string
  readonly task: Task
  readonly max?: number
  readonly maxChars?: number
  readonly now?: number
}): { readonly lessons: ReadonlyArray<LessonRecord>; readonly text: string; readonly ids: ReadonlyArray<number> } {
  const max = Math.max(0, input.max ?? LESSON_PROMPT_TOP_K)
  const maxChars = Math.max(200, input.maxChars ?? LESSON_PROMPT_MAX_CHARS)
  if (max === 0) return { lessons: [], text: "", ids: [] }
  const keywords = taskKeywords(input.task)
  const keywordList = [...keywords]
  const dependsOn = new Set(input.task.dependsOn)
  const candidates = [
    ...input.store.list({ source: "task", projectDirectory: input.projectDirectory, limit: 300 }),
    ...input.store.list({ source: "global", limit: 100 }),
  ].filter((lesson) => lesson.status !== "skipped" && lesson.status !== "rejected")
  const scored: LessonScore[] = []
  for (const lesson of candidates) {
    let score = 0
    const reasons: string[] = []
    if (lesson.taskCode !== undefined && dependsOn.has(lesson.taskCode)) {
      score += 8
      reasons.push("depends")
    }
    const tagMatches = lesson.tags.filter((tag) => {
      const normalized = tag.toLowerCase()
      return keywords.has(normalized) || keywordList.some((word) => normalized.includes(word) || word.includes(normalized))
    })
    if (tagMatches.length > 0) {
      score += tagMatches.length * 2
      reasons.push(`tag:${tagMatches.slice(0, 2).join(",")}`)
    }
    const haystack = `${lesson.title} ${lesson.summary} ${lesson.guidance ?? ""}`.toLowerCase()
    const keywordHits = keywordList.filter((word) => haystack.includes(word)).slice(0, 3)
    score += keywordHits.length
    if (keywordHits.length > 0) reasons.push(`text:${keywordHits.slice(0, 2).join(",")}`)
    if (lesson.source === "global") score += 1
    if (score <= 0) continue
    scored.push({ lesson, score: score + Math.min(lesson.injectedCount, 5) * 0.01, reason: reasons.join(" ") })
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.lesson.updatedAt - a.lesson.updatedAt ||
      b.lesson.id - a.lesson.id,
  )
  const picked: LessonRecord[] = []
  const lines: string[] = []
  let used = 0
  for (const item of scored.slice(0, max)) {
    const line = `- [${item.lesson.tags.slice(0, 4).join(",") || "lesson"}] ${item.lesson.title}: ${
      (item.lesson.guidance ?? item.lesson.summary).trim()
    }`
    const clipped = line.length > maxChars - used ? `${line.slice(0, Math.max(0, maxChars - used - 1))}…` : line
    if (clipped.trim() === "" || used + clipped.length > maxChars) continue
    picked.push(item.lesson)
    lines.push(clipped)
    used += clipped.length + 1
    if (picked.length >= max || used >= maxChars) break
  }
  const text =
    lines.length === 0
      ? ""
      : [
          "## 相关历史教训（advisory，来自项目经验库；如与当前任务冲突以当前任务目标与验证证据为准）",
          ...lines,
        ].join("\n")
  return { lessons: picked, text, ids: picked.map((lesson) => lesson.id) }
}

export function mergeTaskBriefWithLessons(brief: string, lessonText: string): string {
  return lessonText.trim() === "" ? brief : `${brief}\n\n${lessonText}`
}

export async function readProjectLessonsProjection(
  dataDirectory: string,
  projectDirectory: string,
): Promise<string | undefined> {
  return readFile(lessonsProjectionPath(dataDirectory, projectDirectory), "utf8").catch(() => undefined)
}

export function lessonInsertInputFromMechanical(input: {
  readonly projectDirectory: string
  readonly task: Task
  readonly mechanical: MechanicalLesson
  readonly at?: number
}) {
  const { task, mechanical } = input
  const at = input.at ?? Date.now()
  return {
    projectDirectory: input.projectDirectory,
    source: "task" as const,
    taskCode: task.code,
    taskId: task.id,
    fingerprint: mechanical.fingerprint,
    status: mechanical.hasSignal ? ("candidate" as const) : ("skipped" as const),
    modelStatus: mechanical.hasSignal ? ("pending" as const) : ("skipped" as const),
    signals: mechanical.signals,
    mechanical: redactUnknown({
      status: task.status,
      attempts: task.attempts,
      maxAttempts: task.maxAttempts,
      blockedKind: task.blockedKind ?? null,
      recoveryAttempts: task.recoveryAttempts ?? 0,
      infraFailures: task.infraFailures ?? 0,
      elapsedMs: mechanical.elapsedMs ?? null,
      evidence: (task.evidence ?? []).map((item) => ({
        stage: item.stage,
        attempt: item.attempt,
        verdict: item.verdict,
        exitCode: item.exitCode,
      })),
    }) as Record<string, unknown>,
    title: mechanical.title,
    summaryText: mechanical.summary,
    tags: mechanical.tags,
    evidenceRefs: mechanical.evidenceRefs,
    at,
  }
}

/**
 * 终态复盘扫描的记忆表：task.id -> 已验证 lesson 记录非 pending 的任务签名。
 * 只在 lesson 记录已终结（skipped/done/failed/running）时写入；pending 任务每拍仍需重查以推进模型摘要，
 * 因此不会被错误缓存。键集合每拍按当前终态任务裁剪，避免已删除/重开任务在内存中无界增长。
 */
export type RetrospectiveCache = Map<string, string>

/**
 * 任务签名覆盖 extractMechanicalLesson / lessonInsertInputFromMechanical 读取的全部字段：
 * 任一字段变化（重试、证据变化、阻塞原因变化）都会 cache miss 并重新核对/建记录；
 * 任务未变化时整拍跳过机械提取（含脱敏与 sha256）和逐任务 SQL 查询。
 */
export function retrospectiveTaskSignature(task: Task): string {
  const evidence = task.evidence ?? []
  return JSON.stringify([
    task.id,
    task.code,
    task.status,
    task.attempts,
    task.maxAttempts,
    task.infraFailures ?? 0,
    task.recoveryAttempts ?? 0,
    task.blockedKind ?? null,
    task.blockedReason ?? null,
    task.startedAt ?? null,
    task.finishedAt ?? null,
    task.updatedAt,
    task.revision ?? 0,
    evidence.map((item) => [item.stage, item.attempt, item.verdict, item.exitCode]),
  ])
}

export interface RetrospectivePendingModel {
  readonly task: Task
  readonly recordId: number
  readonly mechanical: MechanicalLesson
}

export interface RetrospectivePassResult {
  readonly projectionDirty: boolean
  readonly pendingModels: ReadonlyArray<RetrospectivePendingModel>
}

/**
 * 每拍终态复盘规划（同步 DB 操作，模型摘要 fork 由调用方执行）：
 * - 未变化的已终结任务直接命中 cache，不再 extract + 逐任务 list（旧实现每拍 O(终态任务数) 次查询/脱敏/哈希）；
 * - 新任务/签名变化仍按既有逻辑查重、插入 skipped 或 candidate；
 * - 只把 modelStatus=pending 的记录交给调用方（保持每拍最多发起一条模型摘要的既有边界）。
 */
export function planRetrospectivePass(input: {
  readonly projectDirectory: string
  readonly tasks: ReadonlyArray<Task>
  readonly store: Pick<HarnessLessonStore, "list" | "insert">
  readonly cache: RetrospectiveCache
  readonly now?: number
}): RetrospectivePassResult {
  const pendingModels: RetrospectivePendingModel[] = []
  const terminalIds = new Set<string>()
  let projectionDirty = false
  for (const task of input.tasks) {
    if (
      task.status !== "done" &&
      task.status !== "blocked" &&
      task.status !== "cancelled" &&
      task.status !== "skipped"
    )
      continue
    terminalIds.add(task.id)
    const signature = retrospectiveTaskSignature(task)
    if (input.cache.get(task.id) === signature) continue
    const mechanical = extractMechanicalLesson(task)
    const existing = input.store.list({
      projectDirectory: input.projectDirectory,
      source: "task",
      taskCode: task.code,
      fingerprint: mechanical.fingerprint,
      limit: 1,
    })
    let record = existing[0]
    if (record !== undefined) {
      // 已有记录：只补跑上次未发出的 pending 模型摘要；skipped/failed/done/generation 中不重复调用。
      if (record.modelStatus !== "pending") {
        input.cache.set(task.id, signature)
        continue
      }
    } else {
      record = input.store.insert(
        lessonInsertInputFromMechanical({
          projectDirectory: input.projectDirectory,
          task,
          mechanical,
          at: input.now ?? Date.now(),
        }),
      )
      if (!mechanical.hasSignal) {
        input.cache.set(task.id, signature)
        continue
      }
    }
    projectionDirty = true
    if (record.modelStatus === "pending") pendingModels.push({ task, recordId: record.id, mechanical })
  }
  for (const id of input.cache.keys()) {
    if (!terminalIds.has(id)) input.cache.delete(id)
  }
  return { projectionDirty, pendingModels }
}
