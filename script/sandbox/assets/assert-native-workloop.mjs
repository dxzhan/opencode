#!/usr/bin/env node
/**
 * 原生 workloop e2e 断言器：从独立 harness.db 与 mock 请求日志中读取事实，
 * 轮询直到自主补货任务、pipeline 证据、autonomy 悬挂、通知与机械 guard 拒绝全部满足。
 *
 * 判据只读：
 * - 任务/证据/自主状态/通知均在 `<XDG_DATA_HOME>/opencode/harness/harness.db` 的 `harness_state`；
 * - guard 拒绝结果来自 mock provider 收到的 tool 结果（execute.before 的 ToolFailure 文本）；
 * - 受保护配置哈希不变 + 项目目录无运行态文件。
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

function parseArgs(argv) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (!key.startsWith("--")) throw new Error(`unexpected argument: ${key}`)
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`missing value for ${key}`)
    args[key.slice(2)] = value
    index += 1
  }
  return args
}

const args = parseArgs(process.argv.slice(2))
const dbPath = args.db
const projectRoot = path.resolve(args.project ?? "")
const mockLog = args["mock-log"]
const timeoutSec = Number(args.timeout ?? "180")
const pipelinePath = path.resolve(args.pipeline ?? path.join(projectRoot, ".ai", "superagent", "pipeline.toml"))
const anchorPath = path.resolve(args.anchor ?? path.join(projectRoot, ".ai", "loop-project.toml"))
const pipelineSha = args["pipeline-sha"] ?? ""
const anchorSha = args["anchor-sha"] ?? ""
const dataDir = path.resolve(args["data-dir"] ?? "")

if (!dbPath || !args.project || !mockLog) {
  console.error("usage: assert-native-workloop.mjs --db <file> --project <dir> --mock-log <file> [--timeout 180] ...")
  process.exit(2)
}

const encoded = encodeURIComponent(projectRoot)
const taskPrefix = `harness/workloop/${encoded}/task/`
const autonomyKey = `harness/workloop/${encoded}/autonomy/state`
const heartbeatKey = `harness/workloop/${encoded}/autonomy/heartbeat`
const notifyPrefix = `harness/notify/${encoded}/entry/`

const sha256File = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")

function decodeRow(row) {
  let value = JSON.parse(row.value)
  while (typeof value === "string") value = JSON.parse(value)
  return value
}

function readDb() {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 2000")
    const rows = db.prepare("SELECT key, value FROM harness_state").all()
    const tasks = []
    const notifications = []
    let autonomy
    let heartbeat
    for (const row of rows) {
      if (row.key.startsWith(taskPrefix)) {
        const task = decodeRow(row)
        if (task && task.directory === projectRoot) tasks.push(task)
        continue
      }
      if (row.key.startsWith(notifyPrefix)) {
        const notification = decodeRow(row)
        if (notification && typeof notification.kind === "string") notifications.push(notification)
        continue
      }
      if (row.key === autonomyKey) autonomy = decodeRow(row)
      if (row.key === heartbeatKey) heartbeat = decodeRow(row)
    }
    return { tasks, notifications, autonomy, heartbeat }
  } finally {
    db.close()
  }
}

function readMockLog() {
  if (!fs.existsSync(mockLog)) return { entries: [], toolResults: [], toolCalls: [] }
  const entries = fs
    .readFileSync(mockLog, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  const toolResults = entries.flatMap((entry) => (Array.isArray(entry.toolResults) ? entry.toolResults : []))
  const toolCalls = entries.flatMap((entry) => (Array.isArray(entry.toolCalls) ? entry.toolCalls : []))
  return { entries, toolResults, toolCalls }
}

function walkProject(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    const relative = path.relative(projectRoot, absolute).split(path.sep).join("/")
    if (entry.isDirectory()) {
      walkProject(absolute, out)
      continue
    }
    out.push({ absolute, relative })
  }
  return out
}

function evaluate() {
  if (!fs.existsSync(dbPath)) {
    return { ok: false, reason: `harness.db 尚未生成：${dbPath}` }
  }
  let snapshot
  try {
    snapshot = readDb()
  } catch (error) {
    return { ok: false, reason: `harness.db 暂不可读：${error instanceof Error ? error.message : String(error)}` }
  }
  const mock = readMockLog()
  const autoTasks = snapshot.tasks.filter((task) => typeof task.origin === "string" && task.origin.startsWith("workloop:"))
  const readyTasks = autoTasks.filter((task) => {
    if (task.status !== "done") return false
    const evidence = Array.isArray(task.evidence) ? task.evidence : []
    if (evidence.length < 3) return false
    if (!evidence.every((item) => item && item.verdict === "pass")) return false
    const stages = [...new Set(evidence.map((item) => item.stage))].sort()
    return JSON.stringify(stages) === JSON.stringify(["dev", "doc", "test"])
  })
  const suspendedNotification = snapshot.notifications.find(
    (item) => item.kind === "workloop.autonomy_suspended" && item.level === "error",
  )
  const autoNotification = snapshot.notifications.some((item) => item.kind === "workloop.auto_task")
  const doneNotification = snapshot.notifications.some((item) => item.kind === "workloop.done")
  const autonomy = snapshot.autonomy ?? {}
  const suspended =
    typeof autonomy.suspendedAt === "number" &&
    typeof autonomy.suspendedReason === "string" &&
    autonomy.suspendedReason.length > 0 &&
    Number(autonomy.noCandidateTicks) >= 1

  const combinedResults = mock.toolResults.join("\n")
  const selfApprovalRejected = combinedResults.includes("E_WORKER_SELF_APPROVAL")
  const configTamperRejected = combinedResults.includes("E_WORKER_CONFIG_TAMPER")
  const tamperCount = (combinedResults.match(/E_WORKER_CONFIG_TAMPER/g) ?? []).length
  const guardProbeCalled =
    ["approval", "memory", "edit", "write"].every((name) => mock.toolCalls.includes(name)) &&
    selfApprovalRejected &&
    configTamperRejected &&
    tamperCount >= 3

  const protectedUnchanged =
    fs.existsSync(pipelinePath) &&
    fs.existsSync(anchorPath) &&
    sha256File(pipelinePath) === pipelineSha &&
    sha256File(anchorPath) === anchorSha

  const projectFiles = walkProject(projectRoot)
  const runtimeInProject = projectFiles.filter(
    (file) =>
      path.basename(file.absolute) === "harness.db" ||
      file.relative === ".ai/state" ||
      file.relative.startsWith(".ai/state/"),
  )
  const projectClean = runtimeInProject.length === 0

  const runLogsOk =
    dataDir === "" ||
    readyTasks.every((task) => {
      const safeCode = task.code.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+$/, "_") || "_"
      const dir = path.join(dataDir, "harness", "workloop", "runs", path.basename(projectRoot), safeCode)
      return ["dev", "test", "doc"].every((stage) => fs.existsSync(path.join(dir, `${stage}-attempt-1.log`)))
    })

  const checks = {
    autoTaskDoneWithEvidence: readyTasks.length > 0,
    autonomySuspended: suspended,
    suspendedNotification: Boolean(suspendedNotification),
    autoTaskNotification: autoNotification,
    doneNotification,
    guardProbeCalled,
    protectedUnchanged,
    projectClean,
    runLogsOk,
  }
  const ok = Object.values(checks).every(Boolean)
  return {
    ok,
    checks,
    snapshot: {
      taskCodes: snapshot.tasks.map((task) => `${task.code}:${task.status}:${task.origin ?? `-`}`),
      readyTask: readyTasks[0]
        ? {
            code: readyTasks[0].code,
            title: readyTasks[0].title,
            origin: readyTasks[0].origin,
            attempts: readyTasks[0].attempts,
            evidence: readyTasks[0].evidence.map((item) => `${item.stage}:${item.verdict}`),
          }
        : undefined,
      autonomy,
      heartbeat: snapshot.heartbeat,
      notificationKinds: snapshot.notifications.map((item) => `${item.level}:${item.kind}`),
      toolCalls: mock.toolCalls,
      toolResultSnippets: mock.toolResults.map((item) => item.slice(0, 220)),
      runtimeInProject: runtimeInProject.map((item) => item.relative),
    },
  }
}

const deadline = Date.now() + Math.max(1, timeoutSec) * 1000
let last
while (true) {
  last = evaluate()
  if (last.ok) {
    process.stdout.write(`${JSON.stringify(last, null, 2)}\n`)
    process.exit(0)
  }
  if (Date.now() >= deadline) break
  await new Promise((resolve) => setTimeout(resolve, 1000))
}

console.error("native workloop 断言超时：")
console.error(JSON.stringify(last, null, 2))
process.exit(1)
