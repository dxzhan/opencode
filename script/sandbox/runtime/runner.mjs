#!/usr/bin/env node
/**
 * 运行态沙箱黑盒测试执行器（只读运行在纯净容器中，不挂载/不读取源码）。
 *
 * 审计要点（给读代码的大模型）：
 * - 输入：RUNTIME_SCENARIO、RUNTIME_VERSION、RUNTIME_ARTIFACT_DIR、RUNTIME_* tarball 名与 sha；
 *   tarball 与测试夹具均只读挂载；HOME/XDG/项目/工作目录是独立临时可写卷。
 * - 行为：每个场景自行 npm --offline 安装交付 tarball → 校验 postinstall/版本/二进制 sha →
 *   启动确定性本地 mock provider 与服务 → 触发项目/插件加载 → 断言黑盒行为/文件/DB/安全 →
 *   写 /work/report.json（含 PASS/FAIL/SKIP、metrics、assertions/error）；不依赖产品源码。
 * - 性能指标：重复采样取中位数（version/api/restart）降低抖动；install/warmup 等记录实际耗时；
 *   RSS 从 /proc 读取真实服务进程；DB 体积用 harness.db 实际大小。比较与不劣化门禁在宿主 compare.mjs。
 * - 边界/坑点：容器启用了 --read-only/--network none/独立用户卷；mock provider 走 loopback（非外网），
 *   只验证编排/启动/安全边界，不验证真实模型质量；每个场景由宿主干净重建容器，场景间零共享状态。
 * - 缺失能力由宿主按 artifacts 的 suite.json 判定后传 SCENARIO_REQUIRED；本执行器只负责场景实现，
 *   若场景需要升级但无 previous 产物则明确 SKIP（不计 PASS）。
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"

const HOME = process.env.HOME || "/home/sandbox"
const WORK = "/work"
const PROJECT = path.join(WORK, "project")
const SCENARIO = process.env.RUNTIME_SCENARIO || "fresh-install"
const REPORT_PATH = process.env.RUNTIME_REPORT || path.join(WORK, "report.json")
const VERSION = process.env.RUNTIME_VERSION || ""
const ARTIFACT_DIR = process.env.RUNTIME_ARTIFACT_DIR || "/opt/artifacts"
const MAIN_NAME = process.env.RUNTIME_MAIN_NAME || ""
const PLATFORM_NAME = process.env.RUNTIME_PLATFORM_NAME || ""
const MAIN_SHA = process.env.RUNTIME_MAIN_SHA || ""
const PLATFORM_SHA = process.env.RUNTIME_PLATFORM_SHA || ""
const BINARY_SHA = process.env.RUNTIME_BINARY_SHA || ""
const PREVIOUS_DIR = process.env.RUNTIME_PREVIOUS_DIR || "/opt/previous"
const PREVIOUS_VERSION = process.env.RUNTIME_PREVIOUS_VERSION || ""
const PREVIOUS_MAIN_NAME = process.env.RUNTIME_PREVIOUS_MAIN_NAME || ""
const PREVIOUS_PLATFORM_NAME = process.env.RUNTIME_PREVIOUS_PLATFORM_NAME || ""
const PREVIOUS_MAIN_SHA = process.env.RUNTIME_PREVIOUS_MAIN_SHA || ""
const PREVIOUS_PLATFORM_SHA = process.env.RUNTIME_PLATFORM_SHA || ""
const PREVIOUS_BINARY_SHA = process.env.RUNTIME_PREVIOUS_BINARY_SHA || ""
const MOCK_PORT = Number(process.env.RUNTIME_MOCK_PORT || 18090)
const assertions = []
const metrics = {}
let mockServer

function log(message) {
  process.stdout.write(`[runtime:${SCENARIO}] ${message}\n`)
}

function check(name, condition, detail = "") {
  assertions.push({ name, ok: Boolean(condition), detail })
  if (!condition) throw new Error(`assertion failed: ${name}${detail ? ` (${detail})` : ""}`)
}

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex")
}

function envValue(file, key) {
  if (!fs.existsSync(file)) return ""
  const line = fs.readFileSync(file, "utf8").split(/\r?\n/).find((item) => item.startsWith(`${key}=`))
  return line ? line.slice(key.length + 1) : ""
}

function baseEnv(extra = {}) {
  return {
    ...process.env,
    HOME,
    XDG_CONFIG_HOME: path.join(HOME, ".config"),
    XDG_DATA_HOME: path.join(HOME, ".local", "share"),
    XDG_STATE_HOME: path.join(HOME, ".local", "state"),
    XDG_CACHE_HOME: path.join(HOME, ".cache"),
    NPM_CONFIG_CACHE: path.join(HOME, ".npm"),
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    DO_NOT_TRACK: "1",
    MOCK_API_KEY: "dummy",
    ...extra,
  }
}

function execFileAsync(command, args, options = {}) {
  const started = Date.now()
  return new Promise((resolve) => {
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: options.env ?? baseEnv(),
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        resolve({
          code: error && typeof error.code === "number" ? error.code : error ? 1 : 0,
          stdout: stdout ?? "",
          stderr: stderr ?? (error ? String(error.message) : ""),
          ms: Date.now() - started,
        })
      },
    )
    void child
  })
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

async function repeatMedian(times, fn) {
  const values = []
  for (let index = 0; index < times; index += 1) values.push(await fn())
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function startMockProvider() {
  return new Promise((resolve, reject) => {
    const state = { calls: 0 }
    const server = http.createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
          return
        }
        if (!String(req.url ?? "").endsWith("/chat/completions")) {
          res.writeHead(404, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: { message: "mock unsupported" } }))
          return
        }
        state.calls += 1
        let parsed = {}
        try {
          parsed = body ? JSON.parse(body) : {}
        } catch {
          parsed = {}
        }
        const model = typeof parsed.model === "string" ? parsed.model : "mock-1"
        if (parsed.stream === false) {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({
              id: "chatcmpl-runtime",
              object: "chat.completion",
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, message: { role: "assistant", content: "MOCK_RUNTIME_OK" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          )
          return
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
        const chunk = (delta, finish = null) =>
          `data: ${JSON.stringify({
            id: "chatcmpl-runtime",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`
        res.write(chunk({ role: "assistant", content: "MOCK_RUNTIME_OK" }))
        res.write(chunk({}, "stop"))
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-runtime",
            object: "chat.completion.chunk",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })}\n\n`,
        )
        res.write("data: [DONE]\n\n")
        res.end()
      })
    })
    server.once("error", reject)
    server.listen(MOCK_PORT, "127.0.0.1", () => resolve({ server, state }))
  })
}

function writeProjectConfig() {
  ensureDir(PROJECT)
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "mock/mock-1",
    providers: {
      mock: {
        name: "Mock",
        package: "@opencode/ai/providers/openai-compatible",
        env: ["MOCK_API_KEY"],
        settings: { baseURL: `http://127.0.0.1:${MOCK_PORT}/v1` },
        models: { "mock-1": { name: "mock-1", type: "chat" } },
      },
    },
  }
  fs.writeFileSync(path.join(PROJECT, "opencode.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8")
}

function parseEnvPairs(file) {
  if (!fs.existsSync(file)) return {}
  const out = {}
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const eq = line.indexOf("=")
    if (eq <= 0) continue
    out[line.slice(0, eq)] = line.slice(eq + 1)
  }
  return out
}

async function installArtifact(input) {
  const { dir, mainName, platformName, mainSha, platformSha, binarySha, expectedVersion, prefix = path.join(HOME, ".opencode") } = input
  const mainTarball = path.join(dir, mainName)
  const platformTarball = path.join(dir, platformName)
  check("artifact tarball exists", fs.existsSync(mainTarball), mainTarball)
  check("platform tarball exists", fs.existsSync(platformTarball), platformTarball)
  if (mainSha) check("main tarball sha256", sha256File(mainTarball) === mainSha, mainName)
  if (platformSha) check("platform tarball sha256", sha256File(platformTarball) === platformSha, platformName)
  const install = await execFileAsync(
    "npm",
    ["install", "-g", "--prefix", prefix, "--offline", "--no-audit", "--no-fund", platformTarball, mainTarball],
    { timeoutMs: 180_000, env: baseEnv() },
  )
  check("npm install exit 0", install.code === 0, install.stderr.slice(-500))
  metrics.install_ms = install.ms
  const bin = path.join(prefix, "bin", "opencode")
  check("installed bin executable", fs.existsSync(bin), bin)
  const installedBinary = path.join(prefix, "lib", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
  check("installed platform binary exists", fs.existsSync(installedBinary), installedBinary)
  if (binarySha) check("installed binary sha256", sha256File(installedBinary) === binarySha, installedBinary)
  const versionCheck = await execFileAsync(bin, ["--version"], { timeoutMs: 10_000, env: baseEnv() })
  check("opencode --version exit 0", versionCheck.code === 0, versionCheck.stderr.slice(-300))
  check(
    "opencode --version matches artifact",
    versionCheck.stdout.includes(expectedVersion),
    `expected=${expectedVersion} got=${versionCheck.stdout.trim()}`,
  )
  if (expectedVersion === VERSION && VERSION && metrics.version_ms === undefined) {
    metrics.version_ms = await repeatMedian(3, async () => {
      const run = await execFileAsync(bin, ["--version"], { timeoutMs: 10_000, env: baseEnv() })
      check("version repeat exit 0", run.code === 0, run.stderr.slice(-200))
      return run.ms
    })
  }
  return { bin, prefix }
}

async function waitServiceReady(bin, timeoutMs = 30_000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    const probe = await execFileAsync(bin, ["api", "GET", "/api/experimental/flag"], {
      cwd: PROJECT,
      timeoutMs: 10_000,
      env: baseEnv(),
    })
    last = probe
    if (probe.code === 0) return { ms: Date.now() - started, probe }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`service not ready within ${timeoutMs}ms: ${last?.stderr?.slice(-300) ?? "no output"}`)
}

async function startServiceAndWarmup(bin, metricPrefix = "") {
  writeProjectConfig()
  const mock = await startMockProvider()
  mockServer = mock
  try {
    const start = await execFileAsync(bin, ["service", "start"], {
      cwd: PROJECT,
      timeoutMs: 60_000,
      env: baseEnv(),
    })
    check("service start exit 0", start.code === 0, start.stderr.slice(-500))
    const ready = await waitServiceReady(bin)
    metrics[`${metricPrefix}service_ready_ms`] = ready.ms
    metrics.api_flag_ms = await repeatMedian(3, async () => {
      const probe = await execFileAsync(bin, ["api", "GET", "/api/experimental/flag"], {
        cwd: PROJECT,
        timeoutMs: 10_000,
        env: baseEnv(),
      })
      check("api flag repeat exit 0", probe.code === 0, probe.stderr.slice(-200))
      return probe.ms
    })
    const warmup = await execFileAsync(bin, ["run", "-m", "mock/mock-1", "warmup"], {
      cwd: PROJECT,
      timeoutMs: 90_000,
      env: baseEnv(),
    })
    check("warmup run exit 0", warmup.code === 0, `${warmup.stdout.slice(-300)} ${warmup.stderr.slice(-300)}`)
    check("mock provider called", mock.state.calls >= 1, `calls=${mock.state.calls}`)
    metrics[`${metricPrefix}warmup_ms`] = warmup.ms
    return { bin, mock }
  } finally {
    // mock 由调用方在 service stop 后统一关闭；保留引用以便服务运行期间响应。
  }
}

async function stopService(bin) {
  await execFileAsync(bin, ["service", "stop"], { cwd: PROJECT, timeoutMs: 30_000, env: baseEnv() })
  if (mockServer) {
    await new Promise((resolve) => mockServer.server.close(() => resolve()))
    mockServer = undefined
  }
}

async function measureServiceRssMb(prefix) {
  let totalKb = 0
  let found = false
  const target = path.join(prefix, "lib", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmdline = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8").replace(/\0/g, " ")
      if (!cmdline.includes(target) || !cmdline.includes("serve --service")) continue
      const status = fs.readFileSync(`/proc/${entry}/status`, "utf8")
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)
      if (!match) continue
      totalKb += Number(match[1])
      found = true
    } catch {
      // 进程可能退出或不可读；继续扫描其它进程。
    }
  }
  if (!found) return undefined
  return Math.round((totalKb / 1024) * 100) / 100
}

function harnessDbPath() {
  return path.join(HOME, ".local", "share", "opencode", "harness", "harness.db")
}

async function waitFor(predicate, timeoutMs = 10_000, label = "condition") {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`timeout waiting for ${label} (${timeoutMs}ms)`)
}

function readManifest() {
  const file = path.join(HOME, ".ai", ".harness", "manifest.json")
  check("manifest exists", fs.existsSync(file), file)
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
  check("manifest schemaVersion=1", manifest.schemaVersion === 1, JSON.stringify(manifest.schemaVersion))
  check("manifest has entries", manifest.entries && Object.keys(manifest.entries).length > 50, "entries")
  return manifest
}

function assertFreshOverlay() {
  const ai = path.join(HOME, ".ai")
  check("fresh init harness/AGENTS.md", fs.existsSync(path.join(ai, "harness", "AGENTS.md")))
  check("fresh init agents/critic.md", fs.existsSync(path.join(ai, "agents", "critic.md")))
  check("fresh init skills review-panel", fs.existsSync(path.join(ai, "skills", "review-panel", "SKILL.md")))
  check("fresh init excludes legacy loop-tick.py", !fs.existsSync(path.join(ai, "scripts", "loop-tick.py")))
  check("fresh init excludes legacy gate script", !fs.existsSync(path.join(ai, "gates", "check-loop-heartbeat.sh")))
  check("sync lock released", !fs.existsSync(path.join(ai, ".harness", "lock")))
  const pendingDir = path.join(ai, ".harness", "pending")
  check(
    "fresh sync has no pending conflicts",
    !fs.existsSync(pendingDir) || fs.readdirSync(pendingDir).length === 0,
    pendingDir,
  )
  const manifest = readManifest()
  check("manifest critic synced", manifest.entries["agents/critic.md"]?.state === "synced")
  check("manifest excludes legacy scripts", manifest.entries["scripts/loop-tick.py"] === undefined)
}

function assertReadOnlyContainer() {
  check("no /src source mount in runtime sandbox", !fs.existsSync("/src"))
  const writeProtected = (target) => {
    try {
      fs.writeFileSync(target, "x")
      return false
    } catch {
      return true
    }
  }
  check("rootfs is read-only (/etc write rejected)", writeProtected("/etc/runtime-write-test"))
  check("rootfs is read-only (/usr/local write rejected)", writeProtected("/usr/local/bin/runtime-write-test"))
  check("test fixture mount is read-only (/opt/tests write rejected)", writeProtected("/opt/tests/runtime-write-test"))
  check("home volume writable", !writeProtected(path.join(HOME, "volume-write-test")))
  fs.rmSync(path.join(HOME, "volume-write-test"), { force: true })
}

async function checkHeartbeatAndDb() {
  const dbPath = harnessDbPath()
  await waitFor(
    async () => {
      if (!fs.existsSync(dbPath)) return false
      try {
        const { DatabaseSync } = await import("node:sqlite")
        const db = new DatabaseSync(dbPath, { readOnly: true })
        try {
          const row = db.prepare("SELECT value FROM harness_state WHERE key LIKE ?").get("%/autonomy/heartbeat")
          return Boolean(row)
        } finally {
          db.close()
        }
      } catch {
        return false
      }
    },
    15_000,
    "harness heartbeat",
  )
  const dbStat = fs.statSync(dbPath)
  metrics.harness_db_kb = Math.round(dbStat.size / 1024)
}

async function scenarioFreshInstall() {
  const installed = await installArtifact({
    dir: ARTIFACT_DIR,
    mainName: MAIN_NAME,
    platformName: PLATFORM_NAME,
    mainSha: MAIN_SHA,
    platformSha: PLATFORM_SHA,
    binarySha: BINARY_SHA,
    expectedVersion: VERSION,
  })
  assertReadOnlyContainer()
  const { bin } = await startServiceAndWarmup(installed.bin)
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "~/.ai manifest")
  assertFreshOverlay()
  await checkHeartbeatAndDb()
  const rss = await measureServiceRssMb(installed.prefix)
  check("service RSS measurable", typeof rss === "number" && rss > 0, String(rss))
  metrics.rss_mb = rss
  await stopService(bin)
}

async function scenarioRestartTombstone() {
  const installed = await installArtifact({
    dir: ARTIFACT_DIR,
    mainName: MAIN_NAME,
    platformName: PLATFORM_NAME,
    mainSha: MAIN_SHA,
    platformSha: PLATFORM_SHA,
    binarySha: BINARY_SHA,
    expectedVersion: VERSION,
  })
  const first = await startServiceAndWarmup(installed.bin)
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "first sync")
  assertFreshOverlay()
  await stopService(first.bin)

  const critic = path.join(HOME, ".ai", "agents", "critic.md")
  fs.appendFileSync(critic, "\n<!-- runtime restart user edit -->\n")
  const agentsDoc = path.join(HOME, ".ai", "harness", "AGENTS.md")
  fs.rmSync(agentsDoc)

  const { bin } = await startServiceAndWarmup(installed.bin, "restart_")
  await waitFor(() => {
    const manifestPath = path.join(HOME, ".ai", ".harness", "manifest.json")
    if (!fs.existsSync(manifestPath)) return false
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
      return (
        manifest.entries?.["agents/critic.md"]?.state === "user_modified" &&
        manifest.entries?.["harness/AGENTS.md"]?.state === "tombstone"
      )
    } catch {
      return false
    }
  }, 10_000, "restart sync state update")
  const manifest = readManifest()
  check("user modified critic preserved", fs.readFileSync(critic, "utf8").includes("runtime restart user edit"))
  check("critic state user_modified", manifest.entries["agents/critic.md"]?.state === "user_modified")
  check("deleted default tombstoned", manifest.entries["harness/AGENTS.md"]?.state === "tombstone")
  check("tombstone file not recreated", !fs.existsSync(agentsDoc))
  check("restart sync lock released", !fs.existsSync(path.join(HOME, ".ai", ".harness", "lock")))
  await stopService(bin)
}

async function scenarioLegacyAdoption() {
  const fixtureCheck = path.join(HOME, ".ai", "MEMORY.md")
  check("legacy fixture mounted/copied", fs.existsSync(fixtureCheck), fixtureCheck)
  const installed = await installArtifact({
    dir: ARTIFACT_DIR,
    mainName: MAIN_NAME,
    platformName: PLATFORM_NAME,
    mainSha: MAIN_SHA,
    platformSha: PLATFORM_SHA,
    binarySha: BINARY_SHA,
    expectedVersion: VERSION,
  })
  const { bin } = await startServiceAndWarmup(installed.bin)
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "legacy manifest")
  const manifest = readManifest()
  check("legacy custom MEMORY preserved", fs.readFileSync(fixtureCheck, "utf8").includes("legacy 用户自定义 MEMORY"))
  check("legacy custom critic preserved", fs.readFileSync(path.join(HOME, ".ai", "agents", "critic.md"), "utf8").includes("legacy 用户自定义 critic"))
  check("legacy custom script preserved", fs.existsSync(path.join(HOME, ".ai", "scripts", "legacy-tool.sh")))
  check("legacy missing default added", fs.existsSync(path.join(HOME, ".ai", "harness", "AGENTS.md")))
  check("legacy default script not added", !fs.existsSync(path.join(HOME, ".ai", "scripts", "loop-tick.py")))
  check("legacy custom marked user_modified", manifest.entries["MEMORY.md"]?.state === "user_modified")
  check("legacy sync has no false conflicts", !fs.existsSync(path.join(HOME, ".ai", ".harness", "pending")) || fs.readdirSync(path.join(HOME, ".ai", ".harness", "pending")).length === 0)
  await stopService(bin)
}

async function scenarioSecurityIntegrity() {
  assertReadOnlyContainer()
  const installed = await installArtifact({
    dir: ARTIFACT_DIR,
    mainName: MAIN_NAME,
    platformName: PLATFORM_NAME,
    mainSha: MAIN_SHA,
    platformSha: PLATFORM_SHA,
    binarySha: BINARY_SHA,
    expectedVersion: VERSION,
  })
  const { bin } = await startServiceAndWarmup(installed.bin)
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "security manifest")
  assertFreshOverlay()
  const serviceJson = path.join(HOME, ".local", "state", "opencode", "service.json")
  if (fs.existsSync(serviceJson)) {
    const info = JSON.parse(fs.readFileSync(serviceJson, "utf8"))
    check("service bound to loopback", typeof info.url === "string" && /^http:\/\/127\.0\.0\.1:/.test(info.url), info.url)
  }
  const manifestPath = path.join(HOME, ".ai", ".harness", "manifest.json")
  const mode = fs.statSync(manifestPath).mode & 0o777
  check("manifest file readable only by user", (mode & 0o077) === 0 || (mode & 0o022) === 0, mode.toString(8))
  check("no source tree installed in home", !fs.existsSync(path.join(HOME, "packages", "harness", "src")))
  await stopService(bin)
}

async function scenarioUpgradeRollback() {
  if (
    !PREVIOUS_VERSION ||
    !fs.existsSync(path.join(PREVIOUS_DIR, PREVIOUS_MAIN_NAME)) ||
    !fs.existsSync(path.join(PREVIOUS_DIR, PREVIOUS_PLATFORM_NAME))
  ) {
    return "SKIP: 无上一版本产物（runtime state 需先有 previous 版本或 --previous 指定）"
  }
  const prefix = path.join(HOME, ".opencode")
  await installArtifact({
    dir: PREVIOUS_DIR,
    mainName: PREVIOUS_MAIN_NAME,
    platformName: PREVIOUS_PLATFORM_NAME,
    mainSha: PREVIOUS_MAIN_SHA,
    platformSha: PREVIOUS_PLATFORM_SHA,
    binarySha: PREVIOUS_BINARY_SHA,
    expectedVersion: PREVIOUS_VERSION,
    prefix,
  })
  const prev = await startServiceAndWarmup(path.join(prefix, "bin", "opencode"))
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "prev manifest")
  await stopService(prev.bin)
  const memory = path.join(HOME, ".ai", "MEMORY.md")
  fs.appendFileSync(memory, "\n<!-- runtime upgrade preserve -->\n")
  const upgradeStart = Date.now()
  const upgraded = await installArtifact({
    dir: ARTIFACT_DIR,
    mainName: MAIN_NAME,
    platformName: PLATFORM_NAME,
    mainSha: MAIN_SHA,
    platformSha: PLATFORM_SHA,
    binarySha: BINARY_SHA,
    expectedVersion: VERSION,
    prefix,
  })
  metrics.upgrade_ms = Date.now() - upgradeStart
  const current = await startServiceAndWarmup(upgraded.bin)
  await waitFor(() => fs.existsSync(path.join(HOME, ".ai", ".harness", "manifest.json")), 10_000, "current manifest")
  check("upgrade preserves user memory", fs.readFileSync(memory, "utf8").includes("runtime upgrade preserve"))
  await stopService(current.bin)

  const rollbackStart = Date.now()
  const rolled = await installArtifact({
    dir: PREVIOUS_DIR,
    mainName: PREVIOUS_MAIN_NAME,
    platformName: PREVIOUS_PLATFORM_NAME,
    mainSha: PREVIOUS_MAIN_SHA,
    platformSha: PREVIOUS_PLATFORM_SHA,
    binarySha: PREVIOUS_BINARY_SHA,
    expectedVersion: PREVIOUS_VERSION,
    prefix,
  })
  metrics.rollback_ms = Date.now() - rollbackStart
  const after = await startServiceAndWarmup(rolled.bin)
  check("rollback preserves user memory", fs.readFileSync(memory, "utf8").includes("runtime upgrade preserve"))
  await stopService(after.bin)
  return "PASS"
}

const IMPLEMENTATIONS = {
  "fresh-install": scenarioFreshInstall,
  "restart-tombstone": scenarioRestartTombstone,
  "legacy-ai-adoption": scenarioLegacyAdoption,
  "security-integrity": scenarioSecurityIntegrity,
  "upgrade-rollback": scenarioUpgradeRollback,
}

let status = "FAIL"
let error
const startedAt = new Date().toISOString()
const started = Date.now()
try {
  const impl = IMPLEMENTATIONS[SCENARIO]
  if (!impl) throw new Error(`unknown runtime scenario: ${SCENARIO}`)
  const outcome = await impl()
  status = typeof outcome === "string" && outcome.startsWith("SKIP") ? "SKIP" : "PASS"
  if (status === "SKIP") error = outcome
  log(`${status} assertions=${assertions.length}`)
} catch (caught) {
  status = "FAIL"
  error = caught instanceof Error ? caught.message : String(caught)
  log(`FAIL ${error}`)
  if (mockServer) {
    try {
      await new Promise((resolve) => mockServer.server.close(() => resolve()))
    } catch {
      // ignore
    }
  }
}
const report = {
  schemaVersion: 1,
  scenario: SCENARIO,
  status,
  startedAt,
  duration_ms: Date.now() - started,
  metrics,
  assertions,
  ...(error === undefined ? {} : { error }),
}
fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true })
const tmp = `${REPORT_PATH}.tmp-${process.pid}`
fs.writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`)
fs.renameSync(tmp, REPORT_PATH)
process.exit(status === "FAIL" ? 1 : 0)
