# Senior-Dev 评审回执：workloop-scheduler-engine.md

- 2026-12-17；高级开发（可实施性守卫）；首轮（review-history 无已修复项）。
- 核对：harness 源码/workloop/test、plugin/session API、TUI workloop、`openspec` CLI v2.3.0（本仓 `root:null`）、openspec skills。
- 结论：主线基本一致，但 9 处须补决策再入 Phase 1；可与 architect/qa 重叠。

## 发现（按严重度）

**1. OpenSpec 原生 TS 适配重写官方 schema 契约必漂移** — §6.3.2 L267-277、SKILL.md:40-63,112-117。问题：设计硬编码 proposal/specs/design/tasks 与 `- [ ]`，但 CLI v2.3.0 为 schema 驱动，`status/instructions apply/validate --json` 已给 `schemaName/contextFiles/sourcePath+line/progress/blocked/all_done/lifecycle`，自写 `nextUncheckedTask/completeTask/archiveChange` 必与归档/行号漂移；`init --tools` 产物与 bridge skill（在仓库外 `~/.agents`）未定。`[已验证]` CLI JSON 契约（实测 `--help`+SKILL）；`[外部]` 消费机器接口而非重写解析器。现状：CLI 是 ELF 非 Python，设计理由不成立；本仓无 `openspec/`。修法：薄 TS adapter async `execFile` 调 CLI JSON（记版本、失败 `E_OPENSPEC_INVALID`），仅保留 checkpoint/锁/幂等；bridge skill 落 repo `.opencode/skills`。

**2. 迁移回滚与「拒绝降级打开」矛盾，旧 key 会被裁剪** — §7.2 L327-335、§13 L436；db.ts:31,266-270,608-611,1006-1036。问题：声称旧 KV key 留作回滚，但 v3 后旧二进制拒绝打开（`current>code`），旧 key 读不到；实际仅能恢复 premigrate 备份，迁移后新 Job/事件丢失且未声明 RPO/步骤；`pruneHarnessState` 会清掉过期终态 `harness/workloop/*/task/*`，与「保留旧 key」冲突；`migrate()` 缺 v1/v2→v3 步骤与幂等标记。`[外部]` SQLite 队列迁移需备份/恢复演练/幂等（research 9）。修法：写死版本矩阵、prune 跳过规则、回滚=停服务+恢复备份并注明丢失窗口；补 v1/v2→v3/损坏/重复执行测试。

**3. 全局单引擎 vs 插件按 Location 实例化；跨 Location 交付未定义** — §3.5 L170-184、§8.1 L362-371；plugin.ts:82-84,308,371,403,425、notify.ts:43、workloop.tsx:47。问题：插件每 Location 一实例共享 harness.db；租约（`loopLeaseKey(directory)`）、notify 前缀、push（需 sessionID）、RPC `changed` 均按 location。全局 leader 归属、非 leader 是否停 tick、跨项目通知/TUI 刷新、控制面路由均未定义；不补则 Phase 8/10 跨项目不可见或写错目录。`[外部]` 单 leader 持全局队列+项目投影分离（Stackbook/Kueue，research 20-25）；`[已验证]` `session.create` 支持 `location?`（client api.ts:158-167）。修法：leader=任持全局 scheduler lease 实例；通知按目标 project prefix 写入由目标 location 读取；控制面经 RPC/DB 投影；加双 Location 测试。

**4. 主会话 guard 可被 subagent 绕过；shell 判定不可机械** — §6.4 L294-299；plugin.ts:487-540,467-475、guard.ts:13。问题：guard 仅按 `task.sessionID===event.sessionID`，`guard.ts:13` 自认子会话不覆盖 → 主 agent 派生 subagent 写文件即绕过，「机械门禁」失效；「拒绝任何可能修改的 shell」无法静态判定（现闸门仅正则文本匹配；实测清理命令命中 delete_data，但 `python -c`/`git checkout`/`bun script` 不可判定），全禁 shell 又阻断主会话查 openspec 状态。`[外部]` deny-by-default+身份继承（durable-agents 审批闸门，research 6）；`[经验]` 需会话谱系。修法：策略表（拒绝工具/动作；shell 默认拒或只读子命令白名单）；沿 parentID 链解析并持久化 `dispatcher_root_session_id`；补子会话/shell 绕过反向测试。

**5. `waiting_approval` 挂起/恢复契约缺失** — §5.2 L233-239；plugin.ts:487-540,452-465、approval.ts:114-177。问题：现 hook 建/复用 approval（按 sessionID）后直接 `Effect.fail(ToolFailure)`，无挂起/Job 迁移，记录无 jobId。「哪一步置 waiting_approval、被拒工具调用后会话何态、approve 后谁在事务后重入 queued 并发送续作 prompt（防重复续作）、approval.expiresAt/Job 租约/`approval_wait_ttl_ms` 单一过期钟（现 expire 只通知）、jobId 旧解码兼容」全未定义，Phase 5 只能猜，易致审批已拒仍占租约。`[外部]` durable-agents 将 approval gate 映射 paused 并原子恢复（research 6）。修法：审批状态机写死迁移点（hook 同事务建 approval+jobID 并置 waiting_approval；decide/expire 调调度器迁移；approve→queued+续作，deny/expire→failed+interrupt+释放）；TTL 单源；补四类测试。

**6. 表结构草案自相矛盾、类型/唯一约束未定** — §3.1 L67-96、§7.1 L315-325、§6.4 L306-308、L177/L212；model.ts:16。问题：`tasks` 建 `(project_directory,state)` 索引暗示存 state，但 L36 说状态派生「避免双写漂移」；`id` 形态、priority 老化后类型、`spec_snapshot` 存 revisions 还是 jobs（L74/L246 两说）、`(openspec_change)` 索引缺 `project_directory`（L306 要求隔离）、「一活跃 Task/Job」仅文字无 partial unique index 定义；未沿用 epoch ms（model.ts:16）。`[外部]` claim+唯一/部分索引做幂等 fencing（research 1/2/8）。修法：Phase 1 冻结 DDL（TEXT id、INTEGER epoch ms、CHECK 枚举、partial unique index 含活跃态集合与 project_directory）；二选一写清派生 vs 存储；删真值字段「实现阶段定型」。

**7. 配置 TBD 无法严格校验；路径与 bootstrap 含混** — §4.1 L188-204、§4.2 L206-213；autonomy.ts:5,42-73,184,286-296、bootstrap.ts:53-87。问题：`aging_boost_per_step/aging_max_boost` 待定、`approval_wait_ttl_ms` 无默认、模板创建者未决、项目上下界「实现阶段定义」，与严格校验冲突；`loop-project.toml` 实际在 `<global.data>/files/memory/projects/<project>/harness/` 或回退 `<project>/.ai/`；旧 parser 拒绝未知键（autonomy.ts:184），加键会破坏既有配置；`ensureHarnessHome` 只建 `~/.ai`，不建 `<global.data>/harness/scheduler.toml`。`[经验]` 严格配置须先有全键/类型/默认/上下界表（仓库有先例）。修法：给完整 schema 表+绝对路径+首次创建者/不覆盖策略+旧锚点兼容/版本规则；补未知键/边界测试。

**8. 阶段独立可交付不成立；全局引擎上线与同步 pipeline 冲突** — §13 L424-436、§12 L412；pipeline.ts:11,16,148、plugin.ts:1411-1417、loop-lease.ts:22。问题：Phase 2 CORE 含 verifying/waiting_approval，但 Verifier=P4、Driver=P3、Approval=P5，未定 interim 行为/feature flag，P2/P3 无法独立部署；`runTaskStages` 用 `spawnSync`，全局单 leader 会阻塞全项目探测/心跳/租约续期（TTL 90s）被误判假死；设计只说「评估改异步」；新旧 tick 共存无互斥。`[外部]` 长任务必须异步+心跳、单 leader 不得同步阻塞（research 3；durable-workflow）。修法：异步 Verifier 列为 CORE 上线前置；加 v2 feature flag 开启即禁旧 tick；定 interim 行为/顺序；补双跑互斥测试。

**9. tasks.md 单项验收无判据；上下文裁剪与官方 apply 冲突** — §6.3.3 L281-284、§6.3.2 L276；SKILL.md:87-91、pipeline.ts:104。问题：Verifier pass 后勾选，但 pipeline 是项目级 dev/test/doc/assert，与自然语言任务项无映射也没有项级 acceptance/证据 → 项目检查通过即被当该项完成，复选框/归档可能虚假完成（违反不可伪装成功）；`buildWorkerContext` 裁剪又违背官方「读完所有 contextFiles 并核对 sourcePath/line」。`[外部]` 执行事实与工作流结果分离需显式验收契约（research 7）。修法：定义项级验证契约（每条带可执行验收或映射表，证据落 jobs 并校验行号/hash），否则勾选/归档加人工闸门；上下文用 CLI `contextFiles` 清单，裁剪留证。

## 总体结论
**需修订**：方向可行，但上述 9 处属「必须靠猜」或与仓库事实冲突，修订后再进 Phase 1。
