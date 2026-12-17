#!/usr/bin/env bash
# 原生 workloop 心跳门禁（外部只读、无模型调用、不依赖旧解释器脚本）。
# 契约：check-native-workloop-heartbeat.sh｜无参数（可选 PROJECT_DIR 仅用于诊断）｜
#       0=通过 1=心跳缺失/过期 2=判据不可得；成功最后一行固定输出 check-native-workloop-heartbeat: OK。
# 判据：harness.db 中当前项目最近一次 tick heartbeat 的 at 距现在不超过上限。
# 只读：以 readonly 打开 harness.db，不创建 WAL/SHM、不加写锁、不修改任何记录。
# 环境变量：
#   HARNESS_DB                   harness.db 路径（默认 $XDG_DATA_HOME/opencode/harness/harness.db 或 ~/.local/share/opencode/...）
#   AI_PROJECT                   未传 PROJECT_DIR 时的项目目录
#   LOOP_HEARTBEAT_MAX_AGE_S     允许的最大心跳年龄秒数（默认 600，必须是正数）
set -uo pipefail

PROJECT_DIR=${1:-${AI_PROJECT:-}}
MAX_AGE_S=${LOOP_HEARTBEAT_MAX_AGE_S:-600}
if [ -n "${HARNESS_DB:-}" ]; then
  DB="$HARNESS_DB"
elif [ -n "${XDG_DATA_HOME:-}" ]; then
  DB="$XDG_DATA_HOME/opencode/harness/harness.db"
else
  DB="${HOME:-/root}/.local/share/opencode/harness/harness.db"
fi

if command -v bun >/dev/null 2>&1; then
  RUNTIME=bun
elif command -v node >/dev/null 2>&1; then
  RUNTIME=node
else
  echo "E_RUNTIME_MISSING: 缺 bun/node（判据不可得，不退回旧解释器）" >&2
  exit 2
fi
[ -f "$DB" ] || { echo "E_DB_MISSING: $DB 不存在（判据不可得）" >&2; exit 2; }

"$RUNTIME" - "$DB" "$PROJECT_DIR" "$MAX_AGE_S" <<'JS'
const fs = require("node:fs")
const path = require("node:path")
const isBun = typeof process.versions.bun === "string"
const sqlite = isBun ? require("bun:sqlite") : require("node:sqlite")
const Database = sqlite.DatabaseSync ?? sqlite.Database
const [dbPath, rawProject, maxAgeRaw] = process.argv.slice(2)

function resolveProject(raw) {
  if (typeof raw === "string" && raw.trim() !== "") return path.resolve(raw)
  let current = path.resolve(process.cwd())
  while (true) {
    if (
      fs.existsSync(path.join(current, ".ai", "STACKS.md")) ||
      fs.existsSync(path.join(current, ".ai", "loop-project.toml"))
    ) {
      return current
    }
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(process.cwd())
    current = parent
  }
}

const maxAgeS = Number(maxAgeRaw)
if (!Number.isFinite(maxAgeS) || maxAgeS <= 0) {
  console.error("E_CONFIG: LOOP_HEARTBEAT_MAX_AGE_S 必须是正数")
  process.exit(2)
}
const project = resolveProject(rawProject)

function evaluate(db) {
  const key = `harness/workloop/${encodeURIComponent(project)}/autonomy/heartbeat`
  const row = db.prepare("SELECT value FROM harness_state WHERE key = ?").get(key)
  if (!row) {
    console.error(`E_HEARTBEAT_MISSING: ${project} 尚无 tick heartbeat`)
    return 1
  }
  let heartbeat
  try {
    const outer = JSON.parse(row.value)
    heartbeat = typeof outer === "string" ? JSON.parse(outer) : outer
  } catch (error) {
    console.error(`E_HEARTBEAT_INVALID: heartbeat 不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`)
    return 2
  }
  if (
    heartbeat === null ||
    typeof heartbeat !== "object" ||
    typeof heartbeat.at !== "number" ||
    !Number.isFinite(heartbeat.at)
  ) {
    console.error("E_HEARTBEAT_INVALID: heartbeat 缺合法 at 时间戳")
    return 2
  }
  const now = Date.now()
  const ageMs = now - heartbeat.at
  if (ageMs > maxAgeS * 1000) {
    console.error(
      `E_HEARTBEAT_STALE: age=${Math.floor(ageMs / 1000)}s > ${maxAgeS}s (tick=${heartbeat.tick ?? "?"}, verdict=${heartbeat.verdict ?? "?"})`,
    )
    return 1
  }
  console.log(
    `workloop heartbeat ok: age=${Math.max(0, Math.floor(ageMs / 1000))}s tick=${heartbeat.tick ?? "?"} verdict=${heartbeat.verdict ?? "?"} phase=${heartbeat.phase ?? "-"} owner=${heartbeat.owner ?? "-"} epoch=${heartbeat.epoch ?? "-"}`,
  )
  console.log("check-native-workloop-heartbeat: OK")
  return 0
}

let db
let code = 2
try {
  db = new Database(dbPath, isBun ? { readonly: true } : { readOnly: true })
  code = evaluate(db)
} catch (error) {
  console.error(`E_HEARTBEAT_UNKNOWN: ${error instanceof Error ? error.message : String(error)}`)
  code = 2
} finally {
  try {
    db?.close()
  } catch {
    // 只读打开失败时无需再次报告关闭错误。
  }
}
process.exit(code)
JS
