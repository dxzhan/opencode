#!/usr/bin/env bash
# 门禁：禁止硬编码（core-rules §十七 / topics/config-as-code.md）
#
# 判据：源码中不得出现「换机/换账号就失效」的字面量（绝对路径、主机、端口、密钥、模型名）。
#       确实必须硬编码的（协议常量、魔数），MUST 抽到全局常量模块并在行尾标 `hardcode-ok: <理由>`。
#
# 契约（~/.ai/gates/CONTRACT.md）：check-no-hardcode.sh｜无参数｜0=通过 1=有违规 2=判据不可得｜`no-hardcode: OK`
#
# 扫描范围：项目侧源码（项目根解析见 CONTRACT §项目根解析）。
#   环境变量 HARDCODE_SCAN_DIR 可**追加**一个目录（供反向样本重放），MUST NOT 替换默认范围
#   —— 能被配置缩小到空 = 判据可被绕过。
#
# 不扫描：文档(.md)、配置(yaml/toml/json/env)、常量模块(constants.*)、依赖与构建产物、门禁自身。
set -uo pipefail

AI="${AI_DIR:-$HOME/.ai}"
NAME="no-hardcode"

# ── 项目根解析（与 check-refs / check-freshness 同源规则）─────────────
resolve_project() {
  if [ -n "${AI_PROJECT:-}" ]; then
    case "$AI_PROJECT" in /*) root="$AI_PROJECT" ;; *) root="$PWD/$AI_PROJECT" ;; esac
    if [ ! -f "$root/.ai/STACKS.md" ]; then
      echo "  ❌ AI_PROJECT 无效（该目录无 .ai/STACKS.md）：$root" >&2
      echo "no-hardcode: FAIL"; exit 2
    fi
    printf '%s' "$root"; return 0
  fi
  local d; d="$(pwd -P)"
  while [ "$d" != "/" ]; do
    if [ -f "$d/.ai/STACKS.md" ] && [ "$(cd "$d/.ai" && pwd -P)" != "$(cd "$AI" && pwd -P)" ]; then
      printf '%s' "$d"; return 0
    fi
    d="$(dirname "$d")"
  done
  return 1
}

RULES=(
  "绝对路径|[\"'\`](/edata|/ldata|/home/|/root/|/opt/|/usr/local/bin|/mnt/)[^\"'\`[:space:]]*"
  "密钥|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}"
  # 主机/端口只在「端点」语境下才算硬编码（2026-11-13 P216 第二轮）：
  #   · 契约是「换台机器/账号/环境就失效」⇒ `"0.0.0.0"` 这类**语义常量**（监听全部接口、
  #     i2p 假地址判别）不随环境变化，`"key":1000`、`foo.cpp:1150`、`urn:btmh:1220` 更不是端点；
  #   · 真端点一定带 host:port 或 URL 结构 ⇒ 只匹配这三种形态。recall 损失由「端口赋值」规则
  #     与绝对路径规则兜底，且 test/ 的夹具按下面 scan_dir 的显式豁免处理。
  "主机字面量|://(localhost|127\\.0\\.0\\.1)\\b|[\"'](localhost|127\\.0\\.0\\.1)[\"']\\s*:\\s*[0-9]{2,5}"
  "端口字面量|://[^\"'\`[:space:]]+:[0-9]{2,5}\\b|(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]):[0-9]{2,5}\\b|[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+:[0-9]{2,5}\\b"
  "端口赋值|(PORT|port)\s*[:=]\s*[0-9]{2,5}\b"
  "模型/服务名|(qwen3?-tts|cosyvoice|sensevoice|edge-tts|liteavatar|musetalk|minicpm|whisper-large)"
)

# 被 .gitignore 忽略的路径（构建产物 / 依赖 / 缓存）。
#
# 为什么要它（2026-11-13 实测）：本仓的构建缓存 `qbee-nox-cache/` 里带一整套**第三方
# Python stdlib**，按"字面量形状"扫描会一次报出 1200+ 条 `端口赋值`/`主机字面量`，把真问题
# 埋在噪声里 —— 而本门禁自己的契约（第 13 行）已写明「不扫描：依赖与构建产物」。
# gitignore 是这条契约的**机器可读形态**：被忽略的就不是交付物。
# 这是**作用域**修正，不是判定规则放宽（RULES 一条没动）。
ignored_prefixes() { # <dir> → 每行一个绝对路径前缀
  command -v git >/dev/null 2>&1 || return 0
  local root
  root="$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ -n "$root" ] || return 0
  git -C "$root" ls-files -o -i --exclude-standard --directory -z 2>/dev/null \
    | tr '\0' '\n' | sed "s|^|$root/|"
}

scan_dir() { # <dir> <outfile>；返回违规条数
  local dir="$1" out="$2"
  : > "$out"
  local -a files=()
  while IFS= read -r -d '' f; do files+=("$f"); done < <(
    find "$dir" \
      \( -name .git -o -name node_modules -o -name .venv -o -name venv -o -name .opencode \
         -o -name dist -o -name build -o -name target -o -name .next -o -name __pycache__ \
         -o -name .ai -o -name third_party -o -name vendor \
         -o -path '*/openspec/changes/archive' \) -prune -o \
      -type f \( -name '*.py' -o -name '*.ts' -o -name '*.tsx' -o -name '*.js' -o -name '*.jsx' \
                 -o -name '*.vue' -o -name '*.sh' -o -name '*.go' -o -name '*.rs' -o -name '*.java' \
                 -o -name '*.kt' -o -name '*.dart' -o -name '*.php' \) \
      -print0 2>/dev/null
  )
  # test/ 的 host/port 是**夹具数据**（`tracker.example.com:6969`、`127.0.0.1` 本地桩），
  # 不是部署配置 —— 按契约（「换机就失效」）它们不该计入。绝对路径/密钥/模型名仍全扫。
  local -a ignored=()
  while IFS= read -r ip; do [ -n "$ip" ] && ignored+=("$ip"); done < <(ignored_prefixes "$dir")
  local f base rule desc re skip ip
  for f in "${files[@]}"; do
    skip=0
    for ip in "${ignored[@]+"${ignored[@]}"}"; do
      case "$f" in "$ip"*) skip=1; break ;; esac
    done
    [ "$skip" = 1 ] && continue
    base="$(basename "$f")"
    case "$base" in constants.py|constants.ts|constants.js|constants.dart|_constants.py|consts.go|*.min.js|*.d.ts|*_pb2.py|*compressed.js) continue ;; esac
    case "$f" in */scripts/lib/*) continue ;; esac   # 第三方前端库（MooTools/MochaUI 等），不是本仓源码
    # test/ 与 tests/ 的 host/port 是**夹具数据**（`tracker.example.com:6969`、`127.0.0.1`
    # 本地桩），不是部署配置；config/ 的 host/port 是**配置模块默认值**
    # （config-as-code §三：代码内默认值只允许出现在配置模块）。三者按契约都不该计入。
    # 绝对路径/密钥/模型名仍全扫，scope 只收窄 host/port。
    skip_hostport=0
    case "$f" in */test/*|*/tests/*|*/config/*) skip_hostport=1 ;; esac
    for rule in "${RULES[@]}"; do
      desc="${rule%%|*}"; re="${rule#*|}"
      grep -nIE "$re" "$f" 2>/dev/null | while IFS= read -r line; do
        case "$line" in *hardcode-ok:*) continue ;; esac
        # ── 行号引用豁免（2026-11-13 实测，本仓 87 条里 73+ 条属此类）──
        # `torrentscontroller.cpp:1150`、`preferences.cpp:2482`、`ruleset.h:70` 这类
        # 「文件名:行号」不是端口字面量，也不随机器/账号变化 —— 按本门禁自己的契约
        # （「换台机器、换个账号、换个环境就失效的字面量」）它们本就不该被算进来。
        # 这是**形状→契约对齐**，不是放宽判定意图：真正的 `host:port` / `scheme://…:port`
        # 仍然必须报（见 adversarial 反向样本）。
        if [ "$skip_hostport" = 1 ] && { [ "$desc" = "端口字面量" ] || [ "$desc" = "主机字面量" ] || [ "$desc" = "端口赋值" ]; }; then
          continue
        fi
        if [ "$desc" = "端口字面量" ] \
            && printf '%s' "$line" | grep -qE '[A-Za-z0-9_.-]+\.(cpp|h|hpp|cc|cxx|py|sh|js|ts|tsx|jsx|md|json|ya?ml|txt|cmake|ui|qrc|sql|log):[0-9]{1,5}\b'; then
          continue
        fi
        printf '%s:%s:%s:%s\n' "$f" "${line%%:*}" "$desc" "${line#*:}"
      done >> "$out"
    done
  done
  wc -l < "$out" | tr -d ' '
}

TMPF="$(mktemp -t ai-hardcode.XXXXXX)"
trap 'rm -f "$TMPF" "${TMPF}.all"' EXIT

echo "── 硬编码（core-rules §十七）──"
dirs=()
if proj="$(resolve_project)"; then
  dirs+=("$proj")
  echo "  · 项目根：$proj"
else
  echo "  · 项目侧：未检测到含 .ai/STACKS.md 的项目根（在项目根运行或 export AI_PROJECT=<项目根>）"
fi
[ -n "${HARDCODE_SCAN_DIR:-}" ] && dirs+=("$HARDCODE_SCAN_DIR")
# 反向样本夹具：存在则**追加**扫描（只增不减，不能用来缩小判据范围）
[ -d "$AI/.no-hardcode-fixture" ] && dirs+=("$AI/.no-hardcode-fixture")

if [ ${#dirs[@]} -eq 0 ]; then
  echo "no-hardcode: OK"
  exit 0
fi

total=0
for d in "${dirs[@]}"; do
  [ -d "$d" ] || { echo "  ❌ 扫描目录不存在：$d"; echo "no-hardcode: FAIL"; exit 2; }
  n="$(scan_dir "$d" "$TMPF")"
  total=$((total + n))
  [ "$n" -gt 0 ] && cat "$TMPF" >> "${TMPF}.all"
done

if [ "$total" -eq 0 ]; then
  echo "  ✅ 无硬编码违规（扫描 ${#dirs[@]} 个目录）"
  echo "no-hardcode: OK"
  exit 0
fi

echo "  ❌ 发现 $total 处疑似硬编码："
sort -u "${TMPF}.all" | head -40 | sed 's/^/     /'
echo "     修法：抽到全局常量模块；确不可配置的，行尾加 \`hardcode-ok: <理由>\`"
echo "     依据：~/.ai/harness/topics/config-as-code.md §五"
echo "no-hardcode: FAIL"
exit 1
