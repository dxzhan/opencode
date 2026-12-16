---
name: unattended-loop
description: 无人值守工作循环：每 5 分钟一拍，DAG 待办持续补货，按 BUG→优化→功能推进，单轮 45 分钟硬上限，空池即事故。Use when the user says 进入无人值守模式 / 继续工作循环 / 每5分钟推进 / 自动迭代，or asks what the loop should do next, how to replenish todos, or when to stop. Examples: "进入无人值守模式", "继续工作循环", "每5分钟推进", "待办空了怎么办", "什么时候停"
---

# 无人值守工作循环（Unattended Loop）

- **文档产出**：via doc-freshness

> 本 skill 是「无人值守」的唯一合同；项目参数在 `<项目>/.ai/loop-project.md`，进度锚仍是 `<项目>/.ai/memory/active-task.md`。
> 本 skill **不复制** `~/.ai/skills/dev-loop/SKILL.md`、`~/.ai/harness/topics/verify-loop.md`、`~/.ai/harness/closure.md`、`~/.ai/harness/handoff.md` 的流程；只补它们没覆盖的四件事：常驻 tick、DAG 补货、单轮硬上限、空池事故。

## 0. 一句话

外环每拍补货并选一个 DAG-ready 节点；内环按 verify-loop 做完一个切片；**待办空了是事故，不是休息**。

## 1. 适用 / 不适用

适用：用户说「进入无人值守模式 / 继续工作循环 / 每 5 分钟推进 / 自动迭代」，或要求常驻发现并推进 BUG、优化、功能。
不适用：一次性问答、只读分析、需要人全程裁决的探索。此时用 `~/.ai/skills/dev-loop/SKILL.md` 或直接执行。

## 2. 三层载体（单一源）

| 层 | 载体 | 装什么 | 缺了怎么办 |
|---|---|---|---|
| 合同 | 本 skill | tick、DAG、停机、证据 | — |
| 参数 | `<项目>/.ai/loop-project.md` | 命令、日志源、预算、闸门 | `E_ANCHOR_MISSING`，MUST NOT 取默认值 |
| 状态 | `harness.db` | todo / todo_edge / sched_run / evidence / event_log / plugin_heartbeat | 先初始化，MUST NOT 退回双写 |
| 进度 | `<项目>/.ai/memory/active-task.md` | D2/D3 锚 | 按 `~/.ai/harness/handoff.md` 处理 |
| 人读视图 | 项目待改进台账 | 只读投影 | 由脚本生成，MUST NOT 手改后再当事实源 |

## 3. 两层循环

```
外环（常驻，不因“没活”停）
  R1 补货 → R2 选一个 ready 节点 → 内环
内环（单切片，verify-loop 管停机）
  R0 读锚 → R3 判级 → R4 实施 → R5 验证 → R6 收尾 → 回外环
```

## 4. 一拍 tick（确定性优先）

1. clock-in：读锚；`status` 不是 `active` ⇒ 拒跑；写 `plugin_heartbeat`。
2. 扫来源：`event_log` 游标 + 锚点声明的日志 + 门禁/覆盖率/指标。**规则先筛**，只有新类型或价值判断才调模型。
3. 有发现 ⇒ 在同一事务建 `todo` 节点 + `depends_on` 边 + 证据指纹；重复指纹不建。
4. DAG 完整性：环 / 孤儿边 / 重复节点 ⇒ `E_DAG_INVALID`，本拍不入队；前置失败或取消 ⇒ 后继标 `skipped: upstream_failed:<code>`，不阻塞其它分支。
5. `ready` = 前置全 `done` 且未命中人机闸门。
6. 选一个：默认 BUG > 优化 > 功能；连续 5 轮都是 BUG 且功能/优化 ready ⇒ 强制选后者。
7. 有 ready ⇒ 入队一条（单项目串行），由执行器认领；无 ready ⇒ 进入补货轮（允许调模型），补货仍为 0 ⇒ `E_NO_CANDIDATES`（见第 5、8 节）。

每拍 MUST 写一行状态（时间、ready 数、在跑轮次、最后事件、结论）。有在跑轮次或已入队时，额外空闲拍 **MUST NOT** 调模型；池空不是空闲，按补货轮处理。

**机械实现**：`python3 ~/.ai/scripts/loop-tick.py`（P2 已交付，无模型调用）。退出码即判据：`0` 池非空 / `1` 空池事故 / `2` 判据不可得 / `3` 未激活。
补货只扫**机械来源**（`event_log` 的 error 行、项目 `commands.check` 的失败项）；台账未切分条目只计数、不硬造节点。自带 `LOOP_*` 事件不回灌成候选（否则「空池事故」会被下一拍当待办，自我循环）。

## 5. 补货（发现即补，不等水位）

| 来源 | 典型产出 | 判定方式 |
|---|---|---|
| 运行观测 | BUG、死信、审批积压、失败重跑 | `event_log` 增量 + 日志 |
| 代码图谱 / 测试 | 死代码、重复实现、覆盖缺口 | 图谱查询 + 覆盖率 |
| 性能台账 | 优化项、热点 | 已有指标 + 探针 |
| 规格 / 路线图 | 未实现需求、里程碑 | living 规格对账 |
| 评审 / 产品专家 | 功能扩展项 | dev-loop 的 6 条质量判据 |

**候选准入四要素**（缺一不入池）：证据指针、可机械判定的完成判据、影响面/收益估计、去重指纹。
**边**：生成者 MUST 在同一事务声明 `depends_on`；不确定就写空数组并说明理由，MUST NOT 猜边。
**去重**：`(project_id, code)` + 证据指纹（日志行 / 文件:行 / event id）。
**补货 0 产出**：记 `E_NO_CANDIDATES`，列已扫来源与证据，升级给人；MUST NOT 硬凑或静默。

## 6. 一轮执行（R0–R6）

| 步 | 动作 | 判据 |
|---|---|---|
| R0 | 读锚、现算进度、取候选 | 锚与 DAG 一致 |
| R1 | 写 before/阈值/回退点（仅优化类） | 写入后才允许看结果 |
| R2 | 判级：DIRECT / REVIEW；功能类必须有 proposal | `~/.ai/harness/review-policy.md` |
| R3 | 实施 | 受影响集先绿 |
| R4 | 全量测试 + 反向样本 | 0 failed；三值 `met/not_met/inconclusive` |
| R5 | 文档保鲜、图谱刷新、台账投影、锚、commit | 门禁 0；原子提交 |
| R6 | 观测本轮副作用，发现即补货 | 新节点带证据 |

**45 分钟硬上限**：到点先写锚与证据，再走三路：可续跑 / 需升级 / 判失败。MUST NOT 静默拖到下一拍。
**证据束**（写 `harness.db`）：round_id、todo code、命令+退出码+输出哈希、before/after（优化类）、阈值、commit sha、门禁退出码、跳过原因。
**无量化正向 ⇒ 回退**：优化类没有可复现的正向数据就回退，并记否证结论；MUST NOT 只报口头单点。

## 7. 人机闸门（封闭集）

- 默认集合：`destructive` / `push` / `contract` / `money` / `compliance`。
- 项目锚点 MAY 增加，MUST NOT 删除默认项。
- 命中 **候选级** 闸门 ⇒ 只跳过该候选，继续找其它 ready；MUST NOT 停掉整个循环。
- 命中 **循环级** 闸门（凭据失效、基础设施不可用、连续事故）⇒ 停循环并报告。

## 8. 停机与失败（与 verify-loop 分工）

- 外环 **不因“没活”停**；空池是 `E_NO_CANDIDATES` 事故，先走补货轮。
- 外环只在这几种情况停：用户明确停止、循环级闸门、心跳连续 6 拍（30 分钟）缺失 ⇒ `BLOCKED`。
- 连续 2 次空池事故 ⇒ 进入 SAFE 模式（只修 BUG/已批准提案）+ 升级；连续 3 次 ⇒ 暂停 tick 等人工，MUST NOT 静默空转。
- 内环停机按 `~/.ai/harness/topics/verify-loop.md` §三：判据全绿 + 反向搜索无新增，或达到显式上限。
- 不设日总预算（项目裁决）；护栏是单轮 45 分钟、同因连续 3 次换方法、人机闸门。

## 9. 观测（只读投影，不进 LLM 上下文）

- `obs` / TUI 只读 `harness.db`；MUST NOT 把报告注入会话上下文（含 `ctx.session.synthetic`）。
- 每拍一行状态；轮次结束或事故才写完整报告。
- 心跳表 `plugin_heartbeat` 是插件存活判据；循环自身存活判据是 `event_log` 的 `LOOP_TICK`，
  由门禁 `~/.ai/gates/check-loop-heartbeat.sh` 判定（active 项目超过 `tick.heartbeat_misses` 拍无拍点 ⇒ FAIL）。
- `/tmp` marker 只作诊断缓存。

## 10. 与其他契约的分工

| 问题 | 去哪 | 本 skill 不做什么 |
|---|---|---|
| 一轮怎么算做完 | `~/.ai/harness/topics/verify-loop.md` | 不重写四阶段与停机 |
| 评审怎么召集 | `~/.ai/skills/dev-loop/SKILL.md` + `review-panel` | 不重写角色与裁决 |
| 中断/恢复 | `~/.ai/harness/handoff.md` | 不另建进度锚 |
| 收尾四件套 | `~/.ai/harness/closure.md` | 不重复清单 |
| 台账迁移 | `~/.ai/skills/pending-improvements/SKILL.md` | 不另建台账格式 |
| 文档登记 | `~/.ai/skills/doc-freshness/SKILL.md` | 不绕过登记 |
| 提交边界 | `~/.ai/gates/check-commit-cadence.sh` | 不重写原子提交 |
| 测量与阈值 | `~/.ai/harness/criteria-evolution.md` | 不重写 M 表 |

## 11. 项目锚点必填

`schema_version` / `status` / `project_slug` / `root` / `executor` / `ledger` / `task_code_prefix` / `tick.interval` / `tick.round_deadline` / `tick.feature_quota_every` / `tick.max_same_cause_failures` / `tick.heartbeat_misses` / `commands.{check,test_fast,test_full,doc_gate}` / `log_sources` / `gates.human_stop`。
未知命令写 `none` 并注明原因，MUST NOT 留空或猜。缺任一必填 ⇒ `E_ANCHOR_MISSING`。

## 12. 已知失效形态

- **prompt 模式 automation**：每 5 分钟一次模型回合（2026-12-15 实测）。生产 MUST 用 shell 动作 + 确定性 tick。
- **automation 与 opencode 同生共死**：进程挂了定时器也不响；需外部心跳门禁兜底。
- **日志源缺失**：`E_LOG_SOURCE_MISSING`，MUST NOT 猜路径。
- **扁平待办**：会错位实施；DAG 是硬要求。
- **阈值事后改**：P2 门禁拒绝；MUST NOT 用“本次遵守了”辩解。

## 13. 接入清单

1. 复制 `~/.ai/skills/unattended-loop/templates/loop-project.md` 到 `<项目>/.ai/loop-project.md`。
2. 填参数，`status: draft`；缺项先补齐。`commands.check` MUST 自带解释器路径（裸 `python3` 缺依赖时会把环境问题误判成门禁红）。
3. 初始化 `harness.db`（单库）。
4. 跑 `python3 ~/.ai/scripts/loop-tick.py --self-test`（6 条样本）与 `--dry-run`，确认退出码语义。
5. 建 automation：`every 5 minutes` + **shell** 动作 `python3 ~/.ai/scripts/loop-tick.py`（无模型调用）。
6. 无异常后改 `status: active` 并清空 `activation_blockers`（两者不一致时脚本判 `E_ANCHOR_INCONSISTENT`）。
7. 按 doc-freshness 登记锚点与 skill。
