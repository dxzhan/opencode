# loop-project.md — 旧版无人值守项目参数（legacy）

> **原生 workloop 已改用 `templates/loop-project.toml`；本文件仅保留给旧 Python `loop-tick.py` / 旧 SuperAgent 项目兼容。**
> 原生插件不会读取本 YAML 锚点，只在 `<global.data>/files/memory/projects/<project>/harness/loop-project.toml`
> 或只读 `<项目>/.ai/loop-project.toml` 查找 TOML 锚点。

> 复制到 `<项目>/.ai/loop-project.md`。**本文件只放参数，不放进度**；进度在
> `<项目>/.ai/memory/active-task.md`。缺任一必填项 ⇒ `E_ANCHOR_MISSING`，MUST NOT 取默认值。
> 合同见 `~/.ai/skills/unattended-loop/SKILL.md`。

```yaml
schema_version: 1
status: draft                 # draft=拒跑；active=可 tick

project_slug: <slug>
root: <项目绝对路径>

executor:
  kind: superagent-driver     # superagent-driver | cli
  worker: <worker 名>          # 未接入写 none，并在 blockers 说明

ledger:
  backend: harness.db
  view: <项目>/.ai/agents/pending-improvements.md   # 只读投影，不是写源

task_code_prefix: <前缀>

tick:
  interval: 5m
  round_deadline: 45m
  automation_id: none         # 建好 automation 后填 aut_...
  feature_quota_every: 5      # 每 N 轮保底 1 轮功能/优化
  max_same_cause_failures: 3
  heartbeat_misses: 6         # 连续 N 拍无 LOOP_TICK ⇒ BLOCKED（门禁 check-loop-heartbeat 只认这个值，不取默认）

commands:
  check: <快检命令>
  test_fast: <受影响集命令>
  test_full: <全量命令>
  doc_gate: bash ~/.ai/gates/check-freshness.sh
  index_refresh: none         # 无图谱索引写 none，MUST NOT 省略
  smoke: none                 # 无冒烟写 none，并在 blockers 说明

log_sources:
  - name: event_log
    kind: db
    query: harness.db:event_log
  - name: <守护进程日志>
    kind: file
    path: <绝对路径>
  - name: <应用日志>
    kind: file
    path: <绝对路径>

gates:
  human_stop: [destructive, push, contract, money, compliance]

activation_blockers: []       # 未接入的能力逐条列出；空数组才允许 status: active
```
