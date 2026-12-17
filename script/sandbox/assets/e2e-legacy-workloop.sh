#!/usr/bin/env bash
# 容器内 workloop 端到端：用已构建的自建二进制 + consumer 项目插件 + mock 模型。
# 参数：<scenario> <consumer-root> <main-tarball> <platform-tarball> <bin-sha256>
#   先用仓库官方 pack.ts 打出的 npm 成品包（主包+平台包，postinstall）装进临时 prefix，
#   再用安装出的 bin/opencode 跑全链路；判据是库状态（todo/task_stage/evidence）。
set -uo pipefail

SCENARIO=${1:?scenario}
CONSUMER=${2:?consumer root}
TARBALL=${3:?main npm tarball}
PLATFORM_TARBALL=${4:?platform npm tarball}
EXPECT_BIN_SHA=${5:?bin sha256}
TS=$(date +%Y%m%d-%H%M%S)
RUN="/work/e2e/$TS"
ROOT="$RUN/project"
DB="$RUN/harness.db"
MARKER="$RUN/marker.json"
MOCK_PORT=${MOCK_PORT:-18090}

step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
ok() { printf '  \033[32m✔\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✘\033[0m %s\n' "$*" >&2; }
die() {
  bad "$*"
  printf '\n-- service.log 尾部 --\n' >&2
  tail -n 40 "$RUN/service.log" 2>/dev/null >&2 || true
  printf '\n-- 现场：%s --\n' "$RUN" >&2
  exit 1
}

# 查库：<sql 带 ? 占位> [args...]，输出 JSON
q() {
  local sql=$1
  shift
  node -e '
    const { DatabaseSync } = require("node:sqlite")
    const [file, sql, ...args] = process.argv.slice(1)
    const db = new DatabaseSync(file)
    try {
      process.stdout.write(JSON.stringify(db.prepare(sql).all(...args)))
    } catch (e) {
      process.stdout.write(JSON.stringify([{ error: e.message }]))
    } finally {
      db.close()
    }
  ' "$DB" "$sql" "$@"
}

status_of() {
  q "SELECT status, blocked_reason FROM todo WHERE code=?" "$1"
}

wait_status() { # <code> <want> <secs>
  local code=$1 want=$2 secs=$3 i cur
  for i in $(seq 1 "$secs"); do
    cur=$(status_of "$code")
    case "$cur" in *"\"status\":\"$want\""*) return 0 ;; esac
    sleep 1
  done
  die "$code 未在 ${secs}s 内变 $want（当前 $cur）"
}

case "$SCENARIO" in
  workloop) ;;
  *) die "未知 scenario：$SCENARIO（支持 workloop）" ;;
esac

[ -d "$CONSUMER" ] || die "缺 consumer 挂载：$CONSUMER"
[ -f "$TARBALL" ] || die "缺 npm 主包：$TARBALL（先 sandbox.sh pack）"
[ -f "$PLATFORM_TARBALL" ] || die "缺 npm 平台包：$PLATFORM_TARBALL（先 sandbox.sh pack）"

# 自清理：只留最近 KEEP 次运行现场（默认 5），避免 /work 累积撑爆 tmpfs。
KEEP=${OC_SANDBOX_KEEP:-3}
mkdir -p /work/e2e
mapfile -t OLD < <(ls -1dt /work/e2e/*/ 2>/dev/null | tail -n +$((KEEP + 1)))
if [ ${#OLD[@]} -gt 0 ]; then
  printf '  · 清理旧现场 %d 个（保留最近 %d）\n' "${#OLD[@]}" "$KEEP"
  rm -rf "${OLD[@]}"
fi

mkdir -p "$RUN"/{state,xdg/config,xdg/data,xdg/state,xdg/cache}
export HOME=/home/sandbox
export XDG_CONFIG_HOME="$RUN/xdg/config"
export XDG_DATA_HOME="$RUN/xdg/data"
export XDG_STATE_HOME="$RUN/xdg/state"
export XDG_CACHE_HOME="$RUN/xdg/cache"
export HARNESS_DB="$DB"
export SUPERAGENT_HOME="$RUN/state"
export SUPERAGENT_PLUGIN_MARKER="$MARKER"
export MOCK_API_KEY=dummy
export MOCK_LOG="$RUN/mock.jsonl"
# npm 缓存放在本次现场内：隔离、不污染沙箱 HOME，也不复用可能残缺的共享缓存；
# 旧现场按 KEEP 自清理时缓存一起回收。
export NPM_CONFIG_CACHE="$RUN/npm-cache"

# 不用 pkill/curl（node 官方 slim 无 procps/curl）：扫 /proc 按 cmdline 匹配并 SIGTERM。
# 只匹配本沙箱路径前缀，不碰宿主。
kill_pattern() {
  node -e '
    const fs = require("fs")
    const pat = process.argv[1]
    const me = process.pid
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue
      const pid = Number(d)
      if (pid === me) continue
      let cmd = ""
      try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim() } catch { continue }
      if (!cmd.includes(pat)) continue
      try { process.kill(pid, "SIGTERM") } catch {}
    }
  ' "$1" 2>/dev/null || true
}

# 容器内单例：服务端口固定（49375），残留进程会让本次起服务失败。
kill_pattern '/src/packages/cli/dist-local/'
kill_pattern '/work/e2e/'
kill_pattern '/opt/sandbox/mock-provider.mjs'
sleep 0.5
trap '( cd "$ROOT" && "$BIN" service stop ) >/dev/null 2>&1; kill_pattern "/work/e2e/"; kill_pattern "/opt/sandbox/mock-provider.mjs"' EXIT

step "从官方规范 npm 成品包安装（含 postinstall；离线本地 tarball）"
NPM_CONFIG_UPDATE_NOTIFIER=false npm install -g --prefix "$RUN/npm-prefix" \
  --offline --no-audit --no-fund --loglevel=error "$PLATFORM_TARBALL" "$TARBALL" >"$RUN/npm-install.log" 2>&1 \
  || { tail -20 "$RUN/npm-install.log" >&2; die "npm install 成品包失败（含 postinstall）"; }
BIN="$RUN/npm-prefix/bin/opencode"
[ -x "$BIN" ] || die "npm 安装后缺 $BIN"
INSTALLED_BIN="$RUN/npm-prefix/lib/node_modules/@opencode/cli/bin/opencode.exe"
[ -f "$INSTALLED_BIN" ] || die "postinstall 后缺 $INSTALLED_BIN"
GOT_SHA=$(sha256sum "$INSTALLED_BIN" | cut -d' ' -f1)
[ "$GOT_SHA" = "$EXPECT_BIN_SHA" ] || die "安装后二进制 sha 不符：$GOT_SHA != $EXPECT_BIN_SHA"
"$BIN" --version >/dev/null 2>&1 || die "安装后的 opencode 无法运行：$BIN"
ok "npm 安装成功（postinstall 已把平台二进制链到主包）：$("$BIN" --version)"

step "校验本地包拒绝用官方包自替换（应提示合并官方源码后重新部署）"
SELF_OUT=$(timeout 45 "$BIN" upgrade 2.5.1 --method npm 2>&1 || true)
case "$SELF_OUT" in
  *"合并官方源码"*"重新打包"*) ok "本地构建自替换被拒绝，并给出合并/重打包指引" ;;
  *) die "本地包未拦截官方自替换（输出：$SELF_OUT）" ;;
esac

step "复制 consumer 的 .opencode / .ai 到 $ROOT（插件 dist 在副本内现编译）"
mkdir -p "$ROOT"
tar -C "$CONSUMER" \
  --exclude='.opencode/plugins/superagent/node_modules' \
  --exclude='.ai/state' \
  -cf - .opencode .ai 2>/dev/null | tar -C "$ROOT" -xf - || die "复制 consumer 失败"
ln -sfn "$CONSUMER/.opencode/plugins/superagent/node_modules" "$ROOT/.opencode/plugins/superagent/node_modules"
ok "copied"

step "编译插件（只写副本，不动 consumer）"
( cd "$ROOT/.opencode/plugins/superagent" && ./node_modules/.bin/tsc -p . ) || die "插件 tsc 失败"
ok "tsc"

step "写入最小锚点 / 三段流水线 / mock 模型配置"
mkdir -p "$ROOT/.ai/superagent" "$ROOT/.ai/state"
cat > "$ROOT/.ai/loop-project.md" <<YAML
# 沙箱锚点（e2e 专用，不是项目真实参数）
\`\`\`yaml
schema_version: 1
status: active
project_slug: e2e
root: $ROOT
task_code_prefix: E2E
tick:
  interval: 5m
  heartbeat_misses: 6
commands:
  check: "true"
ledger:
  view: .ai/ledger.md
activation_blockers: []
\`\`\`
YAML
cat > "$ROOT/.ai/superagent/pipeline.toml" <<'TOML'
schema_version = 1
project_coupled_patterns = ["npm"]

[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "if [ -f \"$PWD/.fail-dev\" ]; then echo boom; exit 1; fi; echo dev-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30

[stage.test]
order_no = 2
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo test-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30

[stage.doc]
order_no = 3
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo doc-ok"]
assert = ["exit == 0"]
n_min = 0
max_attempts = 2
backoff_s = 30
TOML
cat > "$ROOT/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "model": "mock/mock-1",
  "providers": {
    "mock": {
      "name": "Mock",
      "package": "@opencode/ai/providers/openai-compatible",
      "env": ["MOCK_API_KEY"],
      "settings": { "baseURL": "http://127.0.0.1:$MOCK_PORT/v1" },
      "models": { "mock-1": { "name": "mock-1", "type": "chat" } }
    }
  }
}
JSON
( cd "$ROOT" && git init -q && git -c user.email=sandbox@local -c user.name=sandbox add -A >/dev/null \
  && git -c user.email=sandbox@local -c user.name=sandbox commit -qm fixture ) || die "fixture git 失败"
ok "fixture ready"

# 库/待办走插件自带 CLI（opencode 二进制没有这些子命令）。
SA=(node "$ROOT/.opencode/plugins/superagent/dist/cli.js")
step "初始化库、注册项目、放成功样本"
( cd "$ROOT" && "${SA[@]}" db init --project ) >/dev/null || die "db init 失败"
( cd "$ROOT" && "${SA[@]}" project register --slug=e2e --root="$ROOT" ) >/dev/null || die "project register 失败"
( cd "$ROOT" && "${SA[@]}" pipeline sync --project="$ROOT" ) >/dev/null || die "pipeline sync 失败"
( cd "$ROOT" && "${SA[@]}" todo add --code=E2E-OK --text="沙箱成功样本" --project="$ROOT" ) >/dev/null || die "todo add 失败"
ok "E2E-OK 已入池"

step "起 mock provider"
MOCK_PORT=$MOCK_PORT node /opt/sandbox/mock-provider.mjs >"$RUN/mock.log" 2>&1 &
MOCK_PID=$!
MOCK_URL="http://127.0.0.1:$MOCK_PORT/healthz"
healthz() {
  node -e 'require("http").get(process.argv[1], (r) => { process.exit(r.statusCode === 200 ? 0 : 1) }).on("error", () => process.exit(1))' "$MOCK_URL" >/dev/null 2>&1
}
for _ in $(seq 1 20); do healthz && break; sleep 0.2; done
healthz || die "mock provider 未就绪"
ok "mock provider :$MOCK_PORT"

step "起服务（自建二进制）"
( cd "$ROOT" && "$BIN" service start ) >"$RUN/service.log" 2>&1 || die "service start 失败"
for i in $(seq 1 60); do
  ( cd "$ROOT" && "$BIN" api GET /api/experimental/flag >/dev/null 2>&1 ) && break
  sleep 1
done
( cd "$ROOT" && "$BIN" api GET /api/experimental/flag >/dev/null 2>&1 ) || die "服务未就绪（60s）"
ok "service ready"

step "触发项目加载（插件按目录懒加载，无会话不会 setup）"
( cd "$ROOT" && timeout 120 "$BIN" run -m mock/mock-1 "warmup" ) >>"$RUN/service.log" 2>&1 \
  || die "warmup 会话失败（见 service.log）"
ok "warmup 会话完成"

step "等插件声明 workloop 能力"
for i in $(seq 1 60); do [ -f "$MARKER" ] && break; sleep 1; done
[ -f "$MARKER" ] || die "插件 marker 未生成：$MARKER"
node -e '
  const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))
  const v = j.workloop ?? j.capabilities?.workloop
  if (v !== "registered") { console.error(`workloop=${JSON.stringify(v)}`); process.exit(1) }
' "$MARKER" || die "插件未注册 workloop（marker=$(cat "$MARKER")）"
ok "workloop: registered"

step "成功样本：等 E2E-OK 结算"
wait_status E2E-OK done 240
ok "E2E-OK → done"

EV=$(q "SELECT s.stage, e.verdict FROM task_stage s JOIN evidence e ON e.stage_id=s.id JOIN todo t ON t.id=s.todo_id WHERE t.code=?" E2E-OK)
node -e '
  const rows = JSON.parse(process.argv[1])
  const stages = rows.map((r) => r.stage).sort()
  const want = ["dev", "doc", "test"]
  if (rows.some((r) => r.verdict !== "pass")) { console.error(JSON.stringify(rows)); process.exit(1) }
  if (JSON.stringify(stages) !== JSON.stringify(want)) { console.error(JSON.stringify(rows)); process.exit(1) }
' "$EV" || die "证据不全：$EV"
ok "evidence: dev/test/doc 全 pass"

CALLS=$(wc -l <"$MOCK_LOG" 2>/dev/null || echo 0)
[ "$CALLS" -ge 1 ] || die "模型一次都没被调用（mock.jsonl 为空）"
ok "模型调用 $CALLS 次（mock 记录）"

step "失败样本：stage 必失败 → blocked"
touch "$ROOT/.fail-dev"
( cd "$ROOT" && "${SA[@]}" todo add --code=E2E-FAIL --text="沙箱失败样本" --project="$ROOT" ) >/dev/null || die "todo add 失败"
wait_status E2E-FAIL blocked 240
REASON=$(status_of E2E-FAIL)
case "$REASON" in *'"blocked_reason":"dev:fail'*) ok "E2E-FAIL → blocked（$REASON）" ;; *) die "blocked 原因不符：$REASON" ;; esac

step "回归：成功样本仍是 done"
case "$(status_of E2E-OK)" in *'"status":"done"'*) ok "E2E-OK 仍为 done" ;; *) die "E2E-OK 状态被改写：$(status_of E2E-OK)" ;; esac

printf '\n\033[32m== PASS ==\033[0m 现场：%s\n' "$RUN"
