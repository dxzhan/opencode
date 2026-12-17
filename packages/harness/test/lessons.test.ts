import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openHarnessDbAt } from "../src/db.js"
import {
  extractMechanicalLesson,
  globalLessonPath,
  lessonInsertInputFromMechanical,
  mergeTaskBriefWithLessons,
  promoteGlobalLessons,
  selectLessonsForTask,
  validateLessonSummary,
  writeLessonsProjection,
} from "../src/lessons.js"
import type { Task } from "../src/workloop/model.js"

const dirs: string[] = []
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

function task(patch: Partial<Task> = {}): Task {
  const now = 10_000
  return {
    id: "task_1",
    code: "T1",
    title: "Fix flaky pipeline",
    brief: "Repair the dev stage in pipeline",
    directory: "/project",
    status: "done",
    priority: 50,
    dependsOn: [],
    attempts: 1,
    maxAttempts: 2,
    createdAt: 1_000,
    updatedAt: now,
    startedAt: 2_000,
    finishedAt: now,
    evidence: [],
    ...patch,
  } as Task
}

describe("task retrospective lessons", () => {
  test("mechanical extraction skips clean first-try tasks and fingerprints repeated patterns", () => {
    const clean = extractMechanicalLesson(task())
    expect(clean.hasSignal).toBe(false)
    expect(clean.signals).toEqual([])

    const failed = task({
      code: "T2",
      status: "blocked",
      attempts: 2,
      blockedKind: "task",
      blockedReason: "dev exit 1",
      evidence: [
        {
          stage: "dev",
          attempt: 1,
          verdict: "fail",
          exitCode: 1,
          logPath: "/data/runs/T2/dev-attempt-1.log",
          logSha256: "a".repeat(64),
          at: 3_000,
        },
      ],
    })
    const mechanical = extractMechanicalLesson(failed)
    expect(mechanical.hasSignal).toBe(true)
    expect(mechanical.signals).toContain("terminal:blocked")
    expect(mechanical.signals).toContain("blocked_kind:task")
    expect(mechanical.signals).toContain("evidence_fail:dev:fail")
    expect(mechanical.tags).toContain("stage:dev")
    expect(mechanical.fingerprint).toHaveLength(16)

    const samePattern = extractMechanicalLesson(
      task({
        ...failed,
        code: "T3",
        evidence: [{ ...failed.evidence![0]!, logPath: "/data/runs/T3/dev-attempt-1.log" }],
      }),
    )
    expect(samePattern.fingerprint).toBe(mechanical.fingerprint)
  })

  test("validates model summaries with grounding and redaction, rejects invalid/unrelated output", () => {
    const mechanical = extractMechanicalLesson(
      task({
        status: "blocked",
        attempts: 2,
        blockedKind: "environment",
        blockedReason: "token=supersecret expired",
        evidence: [
          {
            stage: "test",
            attempt: 1,
            verdict: "fail",
            exitCode: 2,
            logPath: "/data/runs/T1/test-attempt-1.log",
            logSha256: "b".repeat(64),
            at: 3_000,
          },
        ],
      }),
    )
    const valid = validateLessonSummary(
      JSON.stringify({
        title: "环境凭据过期导致测试失败",
        summary: "第二次尝试仍因 environment blocked 失败，token=supersecret",
        guidance: "先检查环境凭据再重跑 test 阶段",
        tags: ["environment", "stage:test"],
      }),
      mechanical,
    )
    expect(valid.ok).toBe(true)
    if (valid.ok) {
      expect(valid.value.summary).not.toContain("supersecret")
      expect(valid.value.guidance).toContain("test")
    }
    expect(validateLessonSummary("not json", mechanical)).toEqual({ ok: false, error: "E_MODEL_JSON" })
    expect(
      validateLessonSummary(
        JSON.stringify({ title: "x", summary: "completely unrelated", guidance: "nothing", tags: ["other"] }),
        mechanical,
      ),
    ).toEqual({ ok: false, error: "E_MODEL_UNGROUNDED" })
    expect(
      validateLessonSummary(
        JSON.stringify({ title: "", summary: "x", guidance: "y", tags: ["environment"] }),
        mechanical,
      ),
    ).toEqual({ ok: false, error: "E_MODEL_TITLE" })
  })

  test("projects authoritative markdown, promotes global candidate only at threshold, and injects top lessons", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencode-lessons-"))
    dirs.push(root)
    const data = join(root, "data")
    const project = join(root, "project")
    const globalHome = join(root, "home", ".ai")
    await mkdir(project, { recursive: true })
    const db = openHarnessDbAt(data)
    try {
      expect(db.version).toBe(4)
      const failed = task({
        code: "T9",
        title: "Fix dev stage",
        brief: "Repair dev stage tests",
        status: "blocked",
        attempts: 2,
        blockedKind: "task",
        evidence: [
          {
            stage: "dev",
            attempt: 1,
            verdict: "fail",
            exitCode: 1,
            logPath: "/data/runs/T9/dev-attempt-1.log",
            logSha256: "c".repeat(64),
            at: 3_000,
          },
        ],
      })
      const mechanical = extractMechanicalLesson(failed)
      const inserted = db.lessons.insert(
        lessonInsertInputFromMechanical({ projectDirectory: project, task: failed, mechanical, at: 10_000 }),
      )
      expect(inserted).toMatchObject({ status: "candidate", modelStatus: "pending", taskCode: "T9" })
      // 幂等：同 project/source/task/fingerprint 不重复插入
      const duplicate = db.lessons.insert(
        lessonInsertInputFromMechanical({ projectDirectory: project, task: failed, mechanical, at: 11_000 }),
      )
      expect(duplicate.id).toBe(inserted.id)

      const updated = db.lessons.update(inserted.id, {
        status: "active",
        modelStatus: "done",
        structured: { title: "dev 阶段重试经验", summary: "dev 失败后修复", guidance: "先跑 dev 最小用例", tags: ["stage:dev", "retry"] },
        title: "dev 阶段重试经验",
        summaryText: "dev 失败后修复",
        guidance: "先跑 dev 最小用例",
        tags: ["stage:dev", "retry"],
        at: 12_000,
      })
      expect(updated).toMatchObject({ status: "active", modelStatus: "done", guidance: "先跑 dev 最小用例" })

      const records = db.lessons.list({ projectDirectory: project, source: "task" })
      const projection = await writeLessonsProjection({
        dataDirectory: data,
        projectDirectory: project,
        lessons: records,
        now: 13_000,
      })
      const markdown = await readFile(projection.path, "utf8")
      expect(projection.path).toContain(join("harness", "experience", "lessons.md"))
      expect(markdown).toContain("generated:")
      expect(markdown).toContain(`id: ${projection.id}`)
      expect(markdown).toContain(`hash: ${projection.hash}`)
      expect(markdown).toContain("DO NOT EDIT BY HAND")
      expect(markdown).toContain("dev 阶段重试经验")
      expect(markdown).toContain("先跑 dev 最小用例")

      // 未达阈值（3 条同指纹）不提升全局
      const noPromotion = await promoteGlobalLessons({ store: db.lessons, globalHome, now: 14_000 })
      expect(noPromotion.promoted).toEqual([])
      // 再插入两个其它项目的同指纹教训
      for (const code of ["T10", "T11"]) {
        const other = task({
          ...failed,
          code,
          directory: `/other/${code}`,
          evidence: [{ ...failed.evidence![0]!, logPath: `/data/runs/${code}/dev-attempt-1.log` }],
        })
        const otherMechanical = extractMechanicalLesson(other)
        expect(otherMechanical.fingerprint).toBe(mechanical.fingerprint)
        const row = db.lessons.insert(
          lessonInsertInputFromMechanical({
            projectDirectory: `/other/${code}`,
            task: other,
            mechanical: otherMechanical,
            at: 15_000,
          }),
        )
        db.lessons.update(row.id, { status: "active", modelStatus: "done", at: 15_000 })
      }
      const promoted = await promoteGlobalLessons({ store: db.lessons, globalHome, now: 16_000 })
      expect(promoted.promoted).toEqual([mechanical.fingerprint])
      const globalFile = await readFile(globalLessonPath(globalHome, mechanical.fingerprint), "utf8")
      expect(globalFile).toContain("DO NOT EDIT BY HAND")
      expect(globalFile).not.toContain("/other/")
      expect(db.lessons.list({ source: "global", fingerprint: mechanical.fingerprint })).toHaveLength(1)
      // 幂等
      expect((await promoteGlobalLessons({ store: db.lessons, globalHome, now: 17_000 })).promoted).toEqual([])

      // Top-K 注入：按 task brief/tags 选择并限制字符上限；markInjected 递增计数。
      const nextTask = task({ code: "T20", title: "Fix dev stage again", brief: "dev stage retry failed", dependsOn: ["T9"] })
      const selection = selectLessonsForTask({
        store: db.lessons,
        projectDirectory: project,
        task: nextTask,
        max: 2,
        maxChars: 500,
      })
      expect(selection.lessons.length).toBeGreaterThan(0)
      expect(selection.text).toContain("advisory")
      expect(selection.text).toContain("dev")
      expect(mergeTaskBriefWithLessons(nextTask.brief, selection.text)).toContain(nextTask.brief)
      const injected = db.lessons.markInjected(selection.ids, 18_000)
      expect(injected).toBe(selection.ids.length)
      expect(db.lessons.get(inserted.id)?.injectedCount).toBeGreaterThanOrEqual(1)
    } finally {
      db.close()
    }
  })
})
