#!/usr/bin/env bash
# 门禁：每个门禁必须有已验证的反向样本，且可重放的必须真跑一遍
# 判据来源：core-rules §四「门禁强度 MUST 由反向样本证明」+ CONTRACT.md「契约串抓不到 || true」
# 事实来源：契约串实测抓不到「被 || true 吞」与「提前 exit 0 但打印了串」两种失效
# ⚠ 重放通过 ≠ 基线干净（2026-10-01 实测）：若基线已被早前注入污染，快照固化毒态 →
#   注入变 no-op、重放自洽通过。跑本门禁前 MUST 先跑对应主门禁（如 check-assets）暴露毒态。
# ⚠ 本门禁会改写基线（快照-注入-还原），MUST NOT 与其他门禁/复扫 并行：
#   2026-10-01 两会话并发重放 → 还原竞态（mv 文件已存在），5 处注入泄漏出基线。
#   下方 flock 互斥只防本门禁自身并发；其他门禁与本门禁的并行由调用方保证（复扫只跑只读门禁）。
# 毒态恢复三步（通用，与症状无关；~/.ai 非 git 无回滚点时的唯一恢复路径）：
#   ① 判污：先跑对应主门禁（check-assets 等）+ grep 注入串清单（README no-such-gate、critic mode_wrong、
#      skills 断链、dev-loop-copy、skill/ 嵌套）；② 恢复：按当次事故处置复原各项 + 必要时 `setup.sh --repair`
#      重建 skills 接线 + 清 /tmp 残留；③ 验证：9 个只读门禁 rc=0 且本门禁单实例串行 rc=0。
# manual 样本：replay 不进重放循环，`verified` 超 30 天 MUST 由当轮评审重跑并更新该字段。
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"
# 互斥：第二个实例等待最多 30s，超时即失败退出（绝不并发还原）
LOCK="${TMPDIR:-/tmp}/check-adversarial.lock"
exec 200>"$LOCK" || { echo "  ✗ 无法创建锁 $LOCK"; exit 1; }
if ! flock -w 30 200; then echo "  ✗ 另一 check-adversarial 实例仍在运行（30s 超时）——并发重放会污染基线"; exit 1; fi
REG="$AI/gates/adversarial-samples.jsonl"
fail=0
echo "── 门禁反向样本 ──"

if [ ! -f "$REG" ]; then
  echo "  ✗ 缺 $REG（门禁强度无判据：登记了才知道验过什么）"; exit 1
fi

# 1) 覆盖：每个门禁 ≥1 条
python3 - "$REG" "$AI" <<'PY'
import sys,json,pathlib,collections
reg,AI=pathlib.Path(sys.argv[1]),pathlib.Path(sys.argv[2])
objs=[]
for i,l in enumerate(reg.read_text(encoding="utf-8").split("\n"),1):
    if not l.strip(): continue
    try: objs.append(json.loads(l))
    except Exception as e: print(f"  ✗ L{i} JSON 解析失败: {e}"); sys.exit(1)
gates={p.name for p in (AI/"gates").glob("check-*.sh")}
c=collections.Counter(o["gate"] for o in objs)
miss=sorted(gates-set(c))
if miss:
    # 覆盖判据接受两种证据：① 本文件登记的可重放样本；② 门禁**内置** `--self-test`。
    # 为何允许②：某些门禁的注入点跨出快照范围（如 check-anchor 要改项目层锚文件，
    # 重放后无法自动还原），硬塞登记样本会污染项目。内置自检同样是可证伪的反向样本
    # （含正控 + 反向用例），且随门禁代码一起演进。
    # 强度不打折：自检必须**真的退出 0**，否则仍判负。
    import subprocess
    remain, accepted = [], []
    for g in miss:
        gate_path = AI / "gates" / g
        try:
            src = gate_path.read_text(encoding="utf-8")
        except OSError:
            remain.append(g); continue
        if "--self-test" not in src:
            remain.append(g); continue
        try:
            r = subprocess.run(["bash", str(gate_path), "--self-test"],
                               capture_output=True, text=True, timeout=180)
        except subprocess.TimeoutExpired:
            remain.append(g); continue
        (accepted if r.returncode == 0 else remain).append(
            (g, r.stdout.count("  ✓")) if r.returncode == 0 else g)
    for g, n in accepted:
        print(f"  · {g} 无 jsonl 样本，改用内置自检（{n} 例通过）")
    miss = remain
if miss: print(f"  ✗ 以下门禁既无反向样本、也无通过的内置自检: {miss}"); sys.exit(1)
unknown=sorted(set(c)-gates)
if unknown: print(f"  ✗ 登记引用了不存在的门禁: {unknown}"); sys.exit(1)
print(f"  · {len(gates)} 个门禁全部有反向样本（共 {len(objs)} 条）")
PY
[ $? -ne 0 ] && fail=1

# 2) 必填字段
python3 - "$REG" <<'PY'
import sys,json,pathlib
reg=pathlib.Path(sys.argv[1]); req=["gate","sample","inject","expect_exit","replay","verified"]
errs=[]
for i,l in enumerate(reg.read_text(encoding="utf-8").split("\n"),1):
    if not l.strip(): continue
    o=json.loads(l); m=[k for k in req if k not in o]
    if m: errs.append(f"L{i} 缺字段 {m}")
    if o.get("replay") not in ("safe","manual"): errs.append(f"L{i} replay 只能是 safe|manual")
    if not isinstance(o.get("expect_exit"),int): errs.append(f"L{i} expect_exit 非整数")
for e in errs: print(f"  ✗ {e}")
print(f"  · 字段校验{'失败' if errs else '通过'}")
sys.exit(1 if errs else 0)
PY
[ $? -ne 0 ] && fail=1

# 3) 可重放样本 MUST 真跑（登记 ≠ 有效）
REPLAYED=0; RPASS=0
while IFS= read -r line; do
  [ -z "$line" ] && continue
  is_safe=$(echo "$line" | python3 -c "import sys,json;print(json.load(sys.stdin).get('replay'))" 2>/dev/null)
  [ "$is_safe" = "safe" ] || continue
  g=$(echo "$line" | python3 -c "import sys,json;print(json.load(sys.stdin)['gate'])" 2>/dev/null)
  cmd=$(echo "$line" | python3 -c "import sys,json;print(json.load(sys.stdin)['inject'])" 2>/dev/null)
  exp=$(echo "$line" | python3 -c "import sys,json;print(json.load(sys.stdin)['expect_exit'])" 2>/dev/null)
  [ -f "$AI/gates/$g" ] || continue
  # ⚠ 绝不可 rm -rf 整个 $AI：2026-09-29 曾因此把 ~/.ai 移进 ~/.ai/.ai/
  # 改为：整体打包到 AI 之外，再逐项同步回去；且 cp 目标 MUST 用绝对路径
  BK=$(mktemp -d /tmp/ai-gate-XXXXXX)
  # 没有 trap 时：进程被 SIGKILL / 超时强杀 => 快照目录永久残留（W5）。
  # trap 覆盖正常退出与大多数异常退出；SIGKILL 由 ~/.ai/scripts/sweep-tmp.sh 兜底。
  trap 'rm -rf "${BK:-}"' EXIT
  # 快照范围 = \$AI + opencode 资产目录（agent/skill）—— 注入可能落在 $AI 之外，
  # 只快照 \$AI 会让 dev-loop-copy 这类注入【重放后残留】，污染其他门禁（实测：assets 假红）。
  CFG="${CFG_DIR:-$HOME/.config/opencode}"
  tar -C "$AI" -cf "$BK/snapshot.tar" . 2>/dev/null
  tar -C "$CFG" -cf "$BK/cfg.tar" skill agent skills 2>/dev/null || true
  ( cd "$AI" && eval "$cmd" ) >/dev/null 2>&1 </dev/null
  out=$(bash "$AI/gates/$g" 2>&1 </dev/null); rc=$?
  # 还原：先清 gates 以外的内容，再解包（绝不动 $AI 本身）
  ( cd "$AI" && find . -mindepth 1 -maxdepth 1 -exec rm -rf {} + ) 2>/dev/null
  tar -C "$AI" -xf "$BK/snapshot.tar" 2>/dev/null
  # cfg.tar 用临时目录还原（skills 是 symlink，直接解会覆盖链接本体）
  if [ -f "$BK/cfg.tar" ]; then
    tc="$BK/restore"; mkdir -p "$tc"
    tar -C "$tc" -xf "$BK/cfg.tar" 2>/dev/null
    for sub in skill agent skills; do
      [ -d "$tc/$sub" ] || continue
      rm -rf "$CFG/$sub" && mv "$tc/$sub" "$CFG/$sub"
    done
  fi
  # 清 /tmp 注入残留：快照不含 /tmp，样本 31/32 的 mv 目标会孤儿化（复跑必然再生，
  # 一次性手工删除不算修复 —— 2026-10-01 复扫 qa 发现 3）。还原 = 注入的完全逆操作。
  rm -rf "${TMPDIR:-/tmp}/agent_link_backup" "${TMPDIR:-/tmp}/skills_link_backup"
  rm -rf "$BK"
  REPLAYED=$((REPLAYED+1))
  if [ "$rc" = "$exp" ]; then RPASS=$((RPASS+1))
  else echo "  ✗ 重放不匹配: $g «$(echo "$line"|python3 -c "import sys,json;print(json.load(sys.stdin)['sample'])")» 期望 exit=$exp 实得=$rc"
       fail=1; fi
done < "$REG"
[ "$REPLAYED" -gt 0 ] && echo "  · 重放 $REPLAYED 条可重放样本，符合预期 $RPASS 条"

# 4) 危险模式扫描：门禁里不得有吞退出码的写法
danger=$(grep -nE '\|\|\s*true|set \+e' "$AI"/gates/check-*.sh 2>/dev/null \
         | grep -vE '^[^:]+:[0-9]+:\s*#' \
         | grep -vE '\|\|\s*true\s*\)?\s*$' \
         | grep -vE 'echo .*\|\|\s*true' \
         | grep -vE '^\s*grep ' || true)
if [ -n "$danger" ]; then
  echo "  ⚠ 门禁内出现吞退出码的写法（契约串抓不到这类失效，MUST 人工确认）:"
  echo "$danger" | sed 's/^/      /'
fi
[ "$danger" = "" ] && echo "  · 无吞退出码的危险写法"

[ "$fail" = 0 ] && echo "  ✅ 反向样本登记与重放均通过" || echo "  ❌ 反向样本门禁未通过"
[ "$fail" = 0 ] && echo "adversarial: OK"
exit $fail
