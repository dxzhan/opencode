---
name: unattended-loop
description: 无人值守工作循环（原生 workloop）：插件内确定性 tick、DAG 补货、worker 监控/续作/重派、SAFE 模式与可观测心跳，不靠模型自律维持主循环。Use when the user says 进入无人值守模式 / 继续工作循环 / 每5分钟推进 / 自动迭代，or asks what the loop should do next, how to replenish todos, or when to stop. Examples: "进入无人值守模式", "继续工作循环", "每5分钟推进", "待办空了怎么办", "什么时候停"
---

# 无人值守工作循环（Native Unattended Loop）

> 本 skill 是无人值守语义的唯一合同；原生实现位于 `packages/harness`（`HarnessPlugin` + `workloop/`），
> 旧 `python3 ~/.ai/scripts/loop-tick.py` 与旧 YAML 锚点只对未安装原生插件的旧项目保留，不再是本机主路径。
> 最高纪律：**能力固化优先于模型自律**。凡是能机械判定的约束，必须落在代码、hook、门禁与测试里，
> 不能只写在任务 brief / prompt 里。

- **文档产出**：via doc-freshness（本 skill 涉及的文档登记与核实一律走它）

## 0. 一句话

插件每 15s 做一拍确定性 tick（不调模型）：校验实例租约 → 监控/续作/重派 worker → 认领 DAG-ready 任务 →
用流水线证据结算 → 池空时原生补货。**待办空了是事故，不是休息；worker 卡住必须被发现，不能无限等待。**

## 1. 三层载体（单一源）

| 层 | 载体 | 装什么 | 缺了怎么办 |
|---|---|---|---|
| 合同 | 本 skill | tick、DAG、监控、停机、证据 | — |
| 参数 | 全局记忆 `.../harness/loop-project.toml`（优先），只读回退 `<项目>/.ai/loop-project.toml` | 检查命令、预算、focus、round_deadline、闸门 | `E_AUTONOMY_CONFIG`，MUST NOT 取默认值 |
| 状态 | `<global.data>/harness/harness.db`（`harness_state` + `harness_lease`） | 任务/DAG/证据、autonomy 状态、心跳、审批、通知、实例租约 | 自建库自动迁移；更高 schema 拒绝降级打开 |
| 可观测 | `harness.db` 心跳/任务字段 + `observe` / TUI | 只读投影；MUST NOT 把报告自动注入 LLM 上下文 | 外部只读门禁判 stale |

**参数锚点必填（严格键校验，未知键/重复键/缺项直接报错）**：
`schema_version`、`status`、`task_code_prefix`、`self_improve`、`focus_cycle`、
`focus_cooldown_ms`、`daily_task_limit`、`check_command`、`check_timeout_ms`、`check_interval_ms`、
`no_candidate_limit`、`round_deadline_ms`、`human_stop`；可选 `worker_agent`、`worker_model`。
`status` 仅 `draft|paused|active`；`human_stop` 不得删除默认 `destructive/push/contract/money/compliance`。

模板：`~/.ai/skills/unattended-loop/templates/loop-project.toml`（旧 `loop-project.md` 仅作 legacy 说明）。

## 2. 两层循环

```
外环（插件常驻 tick，15s 一拍；不调模型）
  R1 实例租约/fence → R2 监控每个 running worker → R3 认领一个 ready 节点 → 内环
  R3 不成立时：池空才跑补货（autonomy check / focus 自我迭代）
内环（worker 会话单切片，流水线证据管停机）
  R0 读锚 → R3 实施 → R4 验证 → R5 收尾；完成由 dev/test/doc 证据机械判定
```

## 3. tick（确定性优先）

1. **租约与重入 fencing**：`harness_lease` 用 SQLite `BEGIN IMMEDIATE` 原子获取/续期；owner=插件实例 UUID，
   epoch 每次接管递增。旧实例假死超过 TTL 后新实例接管；旧实例恢复后 `verify/renew/release` 全部失败，
   必须自停，不能覆盖新心跳或任务写入。清理退出时 release（软释放保留 epoch 轨迹）。
2. **心跳**：每拍写 `harness/workloop/<encoded-project>/autonomy/heartbeat`：`at/tick/ready/状态计数/verdict/owner/epoch/phase`。
   长 check 期间由 `onCheckProgress` 周期性续租并刷新心跳（`phase=autonomy_check`）；
   外部只读门禁 `~/.ai/gates/check-native-workloop-heartbeat.sh` 只判新鲜度，不调模型。
   心跳过期即判假死；可配合最小 automation/模型巡检触发恢复，但模型只做异常巡检，不做主循环。
3. **worker 监控（每个派出的 worker 都必须被监控，不允许一直等返回）**：
   - 每拍对 running 任务探测 `session.context`，单次探测硬超时 10s；中断/续作 prompt 硬超时 5s。
   - 探测 idle ⇒ 立即跑流水线证据结算；active ⇒ 刷新 `lastProbeAt/heartbeatAt`。
   - 探测失败 ⇒ 累加 `probeFailures`、标 `workerPhase=stalled`、记 `stalledSince` 并通知。
   - 租约过期 / 探测失败达阈值 / 会话不可用 ⇒ 进入恢复：
     * 会话仍可用且 `recoveryAttempts < maxResumes`（默认 1）⇒ **同会话续作**：中断旧执行 + 发续作 prompt，换新租约；
     * 续作失败/次数耗尽/会话 unavailable ⇒ **重新派出**：中断旧会话，`failTask` 走有界重试/新 session；
       attempts/maxAttempts 耗尽才 `blocked` 并通知；`recoveryAttempts` 跨重派保留作审计累计。
   - 可观测字段：`workerPhase(lastProbeAt/stalledSince/probeFailures/recoveryAttempts/lastRecoveryAction/lastRecoveryAt)`
     写入任务并投影到 `observe` / TUI；状态变化写 `workloop.worker_stalled|resumed|redispatched|recovered` 通知。
4. **DAG**：`dependsOn` 必须存在且无环；前置 `blocked/cancelled/skipped` 时后继机械标 `skipped`
   （`blockedReason=upstream_failed:<code>`，可手动 `retry`），不阻塞其他分支；新建依赖失败节点的任务入池即 skipped。
5. **认领**：只有租约持有者、所有前置 `done`、未到 `nextAutoAt`、且非 running 阻塞时才可认领；
   默认优先级数值越大越先，自动门禁修复 `WL-GATE-*` 优先级 95、自我迭代 `WL-SELF-*` 75。
6. **结算**：只认 `pipeline.toml` 阶段 assert/exit 证据，不采信 worker 自述；任一阶段失败按
   stage `max_attempts`/`backoff_s` 与任务 `maxAttempts` 有界退避重试，耗尽才 blocked。

## 4. 补货（发现即补，不等水位）

用户任务（非 `workloop:*` origin）永远优先于自动任务；只在池中无 `pending/running` 且 `status=active` 时补货：
- 先跑 `check_command`（超时杀进程组返回 124）：失败按 `✗/❌` 或 `name: FAIL` 解析为 `WL-GATE-*-<N>` 修复任务，
  同 `origin/fingerprint` 未完成去重，完成后复发沿用递增序号。
- check 通过且 `self_improve=true` 时按 `focus_cycle` 轮转生成 `WL-SELF-*-<N>`（least count/oldest，受 focus_cooldown 与 daily_task_limit 约束）；
  `<N>` 为项目级单调递增序号（任务总数与历史最大数字后缀的较大值 + 1），新任务编号后缀始终带数字，从编号即可看出累计任务数。
- **候选准入四要素**机械强制：`candidate = {evidence, acceptance, impact, fingerprint}`；`origin` 以 `workloop:` 开头时缺任一直接 `E_WORKLOOP_INPUT` 拒绝。
- **SAFE 模式与停机**：连续无候选达到 `no_candidate_limit - 1`（至少 1）进入 SAFE 模式并 warning 通知（暂停自我迭代，只保留门禁修复）；
  达到 `no_candidate_limit` 自动挂起并 error 通知，等待用户新需求；新增/重试用户任务会自动唤醒并在用户任务完成后继续补货。
  配置指纹变化或 `workloop action=autonomy reset=true` 清除 SAFE/挂起；`draft/paused` 不检查不建任务。
  每日自动上限由项目锚点 `daily_task_limit` 配置（项目裁决），达到上限只是 `rate_limited` 等待窗口，窗口滚动后自动继续，不会永久挂起。
- **重入恢复**：服务重启后 running 任务按 `monitorOwner` 变化触发同会话断点续作；续作看门狗发现无进度（idle 旧指纹或 60s 无进展）及时干预/有界重派。

## 5. 单轮硬上限

`round_deadline_ms`（默认语义 45m）写入任务 `leaseExpiresAt`；worker 监控按该租约判断超时并先续作再重派。
内环完整停机仍按 `~/.ai/harness/topics/verify-loop.md`；本 skill 不重写评审/收尾/交接合同。

## 6. 人机闸门（封闭集）+ 机械 guard

- 默认集合：`destructive / push / contract / money / compliance`；项目 MAY 增加，MUST NOT 删除默认项。
- 工具执行前 `execute.before` 物理拦截敏感操作并建 pending 审批（默认 deny，到期自动 denied）；
- workloop worker 会话额外受机械 guard：禁止 `approval action=decide` 自批、禁止改写 `pipeline.toml/loop-project.toml`；
- brief 里的规则只是辅助提示，不是安全边界；关键约束必须由 hook/guard/pipeline 证据/测试证明。

## 7. 观测与外部门禁

- `observe snapshot/report`、`workloop action=autonomy/status`、TUI `/workloop` 都只读 `harness.db`。
- 外部只读门禁：`bash ~/.ai/gates/check-native-workloop-heartbeat.sh <项目目录>`，
  环境变量 `HARNESS_DB`（可选）与 `LOOP_HEARTBEAT_MAX_AGE_S`（默认 600）。退出码：0 新鲜 / 1 缺失或过期 / 2 判据不可得。
- 每拍心跳与 worker 状态变化入通知 feed；报告不自动注入会话上下文。

## 8. 与其他契约分工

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

## 9. 已知失效形态（审计清单）

- **prompt 模式 automation**：每 5 分钟一次模型回合，靠模型自律维持循环——生产主循环 MUST NOT 用 prompt automation；它只可做外部异常巡检。
- **进程/插件同生共死**：tick 在插件进程内，服务挂掉心跳必 stale；用外部只读心跳门禁 + 最小巡检兜底。
- **重入假死**：旧实例卡在租约/锁/长操作时不能阻止新实例接管；依赖 harness_lease epoch fencing + 外部 stale 判据 + worker 监控续作/重派。
- **无限等待 worker**：所有 worker 探测/控制调用必须有硬超时；只等待返回等于没有监控。
- **threshold 事后改**：门禁与候选四要素/人机闸门必须代码级拒绝，不能只靠“本次遵守”。

## 10. 接入清单

1. 在全局项目记忆目录写 `harness/loop-project.toml`（可复制 `templates/loop-project.toml`），先 `status = "draft"` 补齐必填项。
2. 写全局项目记忆 `harness/superagent/pipeline.toml`（阶段 `.ai` 兼容只读回退）。
3. 用 `workloop action=autonomy` 检查锚点路径/状态/心跳；用 `workloop action=status` 看池。
4. 外部挂只读心跳门禁；如需最小 automation，只让它检查门禁并在 stale 时触发恢复，不承担增量开发主循环。
5. 确认后改 `status = "active"`，由原生 tick 自动补货/认领；人工可用 `workloop add` 登记带验收判据的任务。
6. 文档变更按 doc-freshness 登记；旧 `loop-tick.py` 不再作为本机主路径。
