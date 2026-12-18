#!/usr/bin/env bash
# 原生 workloop 端到端：用已构建并 npm 安装的自建二进制 + 隔离 HOME/XDG + mock 模型。
# 参数：<scenario> <consumer-root> <main-tarball> <platform-tarball> <bin-sha256>
#   scenario 支持 workloop / native / native-workloop；consumer-root 仅为兼容旧接口，原生场景不使用。
# 判据是独立 harness.db 中的任务/证据/自主状态/通知、mock 收到的机械 guard 拒绝结果，以及项目目录保持纯净。
# 运行态只写 $RUN（/work/e2e/native-*）；退出时停服务、清进程并删除现场（OC_E2E_KEEP=1 时保留供排查）。
set -uo pipefail

SCENARIO=${1:?scenario}
CONSUMER=${2:-}
TARBALL=${3:?main npm tarball}
PLATFORM_TARBALL=${4:?platform npm tarball}
EXPECT_BIN_SHA=${5:?bin sha256}
TS=$(date +%Y%m%d-%H%M%S)-$$
RUN="/work/e2e/native-$TS"
ROOT="$RUN/project"
HOME_DIR="$RUN/home"
DB="$RUN/xdg/data/opencode/harness/harness.db"
MOCK_PORT=${MOCK_PORT:-18090}
MOCK_PID=""
BIN=""

step() { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
ok() { printf '  \033[32m✔\033[0m %s\n' "$*"; }
bad() { printf '  \033[31m✘\033[0m %s\n' "$*" >&2; }
die() {
  bad "$*"
  printf '\n-- service.log 尾部 --\n' >&2
  tail -n 60 "$RUN/service.log" 2>/dev/null >&2 || true
  printf '\n-- mock.log 尾部 --\n' >&2
  tail -n 20 "$RUN/mock.log" 2>/dev/null >&2 || true
  if [ "${OC_E2E_KEEP:-0}" = "1" ]; then printf '\n-- 现场：%s --\n' "$RUN" >&2; fi
  exit 1
}

case "$SCENARIO" in
  workloop|native|native-workloop) ;;
  *) die "未知 scenario：$SCENARIO（原生场景支持 workloop/native/native-workloop）" ;;
esac

[ -f "$TARBALL" ] || die "缺 npm 主包：$TARBALL（先 sandbox.sh pack）"
[ -f "$PLATFORM_TARBALL" ] || die "缺 npm 平台包：$PLATFORM_TARBALL（先 sandbox.sh pack）"

# 不用 pkill/curl（node 官方 slim 无 procps/curl）：扫 /proc 按 cmdline 匹配并 SIGTERM。
# 只匹配沙箱路径前缀，不碰宿主。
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

cleanup() {
  local code=$?
  trap - EXIT INT TERM
  if [ -n "$MOCK_PID" ]; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi
  if [ -n "$BIN" ] && [ -x "$BIN" ] && [ -d "$ROOT" ]; then
    ( cd "$ROOT" && "$BIN" service stop ) >/dev/null 2>&1 || true
  fi
  kill_pattern "$RUN"
  kill_pattern '/opt/sandbox/mock-provider.mjs'
  if [ "${OC_E2E_KEEP:-0}" = "1" ]; then
    printf '\n-- 现场（保留）：%s --\n' "$RUN" >&2
  else
    rm -r -f "$RUN"
  fi
  exit "$code"
}
trap cleanup EXIT INT TERM

# 重入清理：停掉可能残留的沙箱内 mock 与其它 /work/e2e 服务，清掉上次中断留下的原生现场。
kill_pattern '/work/e2e/'
kill_pattern '/opt/sandbox/mock-provider.mjs'
sleep 0.5
mkdir -p /work/e2e
find /work/e2e -mindepth 1 -maxdepth 1 -type d -name 'native-*' -exec rm -r -f {} + 2>/dev/null || true

mkdir -p "$ROOT/.ai/superagent" "$HOME_DIR" \
  "$RUN/xdg/config" "$RUN/xdg/data" "$RUN/xdg/state" "$RUN/xdg/cache" "$RUN/tmp/opencode" "$RUN/npm-cache" "$RUN/state"

# 隔离 HOME/XDG/TMP：harness.db、opencode 库、全局记忆与临时文件都落在本次现场内。
export HOME="$HOME_DIR"
export XDG_CONFIG_HOME="$RUN/xdg/config"
export XDG_DATA_HOME="$RUN/xdg/data"
export XDG_STATE_HOME="$RUN/xdg/state"
export XDG_CACHE_HOME="$RUN/xdg/cache"
export TMPDIR="$RUN/tmp"
export NPM_CONFIG_CACHE="$RUN/npm-cache"
export NPM_CONFIG_UPDATE_NOTIFIER=false
export DO_NOT_TRACK=1
export MOCK_PORT
export MOCK_LOG="$RUN/mock.jsonl"
unset OPENCODE_CONFIG_DIR OPENCODE_TEST_HOME OPENCODE_HARNESS_HOME
PROVIDER_ENV_NAME=$(printf '%s_%s' MOCK_API KEY)
export "${PROVIDER_ENV_NAME}=dummy"

step "从官方规范 npm 成品包安装（含 postinstall；离线本地 tarball）"
npm --prefix "$RUN/npm-prefix" install -g \
  --offline --no-audit --no-fund --loglevel=error "$PLATFORM_TARBALL" "$TARBALL" >"$RUN/npm-install.log" 2>&1 \
  || { tail -20 "$RUN/npm-install.log" >&2; die "npm 安装成品包失败（含 postinstall）"; }
BIN="$RUN/npm-prefix/bin/opencode"
[ -x "$BIN" ] || die "npm 安装后缺 $BIN"
INSTALLED_BIN="$RUN/npm-prefix/lib/node_modules/@opencode/cli/bin/opencode.exe"
[ -f "$INSTALLED_BIN" ] || die "postinstall 后缺 $INSTALLED_BIN"
GOT_SHA=$(sha256sum "$INSTALLED_BIN" | cut -d' ' -f1)
[ "$GOT_SHA" = "$EXPECT_BIN_SHA" ] || die "安装后二进制 sha 不符：$GOT_SHA != $EXPECT_BIN_SHA"
"$BIN" --version >/dev/null 2>&1 || die "安装后的 opencode 无法运行：$BIN"
ok "npm 安装成功（postinstall 已把平台二进制链到主包）：$("$BIN" --version)"

step "写入原生 workloop fixture（pipeline / loop-project / mock model）"
cat > "$ROOT/.ai/superagent/pipeline.toml" <<'TOML'
schema_version = 1
project_coupled_patterns = ["npm"]

[stage.dev]
order_no = 1
timeout_ms = 60000
silence_timeout_ms = 30000
cmd = ["sh", "-c", "echo dev-ok"]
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
cat > "$ROOT/.ai/loop-project.toml" <<'TOML'
schema_version = 1
status = "active"
task_code_prefix = "WL"
self_improve = true
focus_cycle = ["correctness"]
focus_cooldown_ms = 0
daily_task_limit = 1
check_command = "true"
check_timeout_ms = 10000
check_interval_ms = 600000
no_candidate_limit = 1
round_deadline_ms = 600000
worker_model = "mock/mock-1"
human_stop = ["destructive", "push", "contract", "money", "compliance"]
TOML
node -e '
  const fs = require("fs")
  const [file, providerEnv, port] = process.argv.slice(1)
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: "mock/mock-1",
    providers: {
      mock: {
        name: "Mock",
        package: "@opencode/ai/providers/openai-compatible",
        env: [providerEnv],
        settings: { baseURL: `http://127.0.0.1:${port}/v1` },
        models: { "mock-1": { name: "mock-1", type: "chat" } },
      },
    },
  }
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8")
' "$ROOT/opencode.json" "$PROVIDER_ENV_NAME" "$MOCK_PORT" || die "写 opencode.json 失败"
( cd "$ROOT" && git init -q && git -c user.email=sandbox@local -c user.name=sandbox add -A >/dev/null \
  && git -c user.email=sandbox@local -c user.name=sandbox commit -qm fixture ) || die "fixture git 失败"
PIPELINE_SHA=$(sha256sum "$ROOT/.ai/superagent/pipeline.toml" | cut -d' ' -f1)
ANCHOR_SHA=$(sha256sum "$ROOT/.ai/loop-project.toml" | cut -d' ' -f1)
ok "fixture ready（保护配置哈希已记录）"

step "起 mock provider（带 worker guard 违规工具调用探针）"
MOCK_PORT="$MOCK_PORT" MOCK_LOG="$MOCK_LOG" node /opt/sandbox/mock-provider.mjs >"$RUN/mock.log" 2>&1 &
MOCK_PID=$!
MOCK_URL="http://127.0.0.1:$MOCK_PORT/healthz"
healthz() {
  node -e 'require("http").get(process.argv[1], (r) => { process.exit(r.statusCode === 200 ? 0 : 1) }).on("error", () => process.exit(1))' "$MOCK_URL" >/dev/null 2>&1
}
for _ in $(seq 1 20); do healthz && break; sleep 0.2; done
healthz || die "mock provider 未就绪"
ok "mock provider :$MOCK_PORT"

step "起服务（已构建二进制，隔离 HOME/XDG）"
( cd "$ROOT" && "$BIN" service start ) >"$RUN/service.log" 2>&1 || die "service start 失败"
for _ in $(seq 1 60); do
  ( cd "$ROOT" && "$BIN" api GET /api/experimental/flag >/dev/null 2>&1 ) && break
  sleep 1
done
( cd "$ROOT" && "$BIN" api GET /api/experimental/flag >/dev/null 2>&1 ) || die "服务未就绪（60s）"
ok "service ready"

step "触发项目加载（原生 harness 插件按目录懒加载）"
( cd "$ROOT" && timeout 120 "$BIN" run -m mock/mock-1 "warmup" ) >>"$RUN/service.log" 2>&1 \
  || die "warmup 会话失败（见 service.log）"
ok "warmup 会话完成"

step "等待原生链路：自主补货 → worker 完成 → 三相证据通过 → rate_limited 等待窗口 + 通知 + guard 拒绝"
node /opt/sandbox/assert-native-workloop.mjs \
  --db "$DB" \
  --project "$ROOT" \
  --mock-log "$MOCK_LOG" \
  --pipeline "$ROOT/.ai/superagent/pipeline.toml" \
  --anchor "$ROOT/.ai/loop-project.toml" \
  --pipeline-sha "$PIPELINE_SHA" \
  --anchor-sha "$ANCHOR_SHA" \
  --data-dir "$XDG_DATA_HOME/opencode" \
  --timeout 180 >"$RUN/assert.json" \
  || { [ -s "$RUN/assert.json" ] && cat "$RUN/assert.json" >&2; die "原生 workloop 断言失败"; }
node -e '
  const fs = require("fs")
  const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  console.log(`  ready task: ${report.snapshot.readyTask.code} (${report.snapshot.readyTask.evidence.join(",")})`)
  console.log(`  autonomy: suspendedAt=${report.snapshot.autonomy.suspendedAt ?? "none"} verdict=${report.snapshot.heartbeat?.verdict}`)
  console.log(`  notifications: ${report.snapshot.notificationKinds.join(", ")}`)
  console.log(`  guard tool calls: ${report.snapshot.toolCalls.join(",")}`)
' "$RUN/assert.json" || die "读取断言输出失败"
ok "自主补货任务 done + dev/test/doc 全 pass + autonomy rate_limited 等待窗口 + 通知 + guard 拒绝"

printf '\n\033[32m== PASS ==\033[0m 原生 workloop e2e 通过（现场将自清理）\n'
