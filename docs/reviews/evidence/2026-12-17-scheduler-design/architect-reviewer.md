# 架构师评审:Workloop 调度引擎

对象:docs/design/workloop-scheduler-engine.md(D).核对:harness 代码,openspec 2.3.0,apply skill,review-history. R=同目录 research.md.分级:[已验证]/[外部].可能重叠:critic/senior-dev/qa/product-manager.

1. 全局单引擎 × 按 Location 插件拓扑矛盾
- 位置:D§2:26/§3.3:150/§3.5:166-180/§7.1:316;plugin.ts:369-371,1593-1621,loop-lease.ts:20-22
- 问题/影响:插件按 Location 实例化且 ctx.session 目录作用域;A 项目插件选主后无路径服务 B 项目 worker;租约现为项目级 workloop:<dir>.跨项目调度失效或绕 Location 直写→双派发.
- 外部:[外部] Temporal worker-specific-task-queues,Kueue admission/placement 分离(R:20-23);[已验证] core LocationServiceMap.get(core/src/automation.ts:305,398).
- 现状:每插件自开 harness.db+项目 lease+本目录 session API.
- 差距:缺全局决策者与 Location 宿主边界.
- 修法:全局引擎只管租约/队列/配额/状态事务;派发由目标 Location dispatcher 认领(或经 LocationServiceMap 取服务);独立全局 lease key.

2. 原生 TS OpenSpec 适配器与官方 CLI/schema 双真源
- 位置:D§2:47-51/§6.3.2:263-273/§6.3.3:278;openspec-apply-change/SKILL.md,check-checklist-execution.sh:5
- 问题/影响:D 自写 parse/validate/archive 并硬编码 proposal/specs/design/tasks;[已验证] 官方 2.3.0 由 status/instructions apply --json 给 schemaName,planningHome,missingArtifacts,sourcePath/line,lifecycle,支持多 schema/--store;门禁证实 openspec archive --yes 未勾选也归档.三方真源漂移.
- 外部:[已验证] 官方 CLI JSON 契约;[外部] durable-agents 单 DB 事务真源(R:13,37).
- 现状:仓库无 openspec/,harness 无适配代码.
- 差距:缺 CLI 驱动 schema,契约测试,多 schema/store.
- 修法:解析/校验/进度/归档委托 CLI JSON;harness 只做绑定/幂等/事务/guard;原生解析须按 CLI schema 并加契约测试.

3. 主会话 guard 不闭合:子会话旁路 + 状态漏项 + shell 不可判定
- 位置:D§6.4:290-295,303-305;guard.ts:11-12,75-116,plugin.ts:487-504
- 问题/影响:现 guard 仅匹配 running && sessionID===event.sessionID(plugin.ts:490-492);仅记 dispatcher_session_id,未定义 parentID 子会话继承,主 agent spawn 的 subagent 可自由改代码;解锁态漏 stalled/resuming;"可能修改工作区的 shell" 不可机械判定.
- 外部:[外部] durable-agents 审批/暂停一等状态与唯一 owner(R:13,35);[已验证] harness 反向样本纪律.
- 现状:guard.ts:11 自述子会话不在匹配内;无 dispatcher 绑定.
- 差距:会话 ID 精确匹配+黑名单,非闭合权限代数.
- 修法:沿 parentID 链覆盖后代;活跃状态集合单源生成判据;绑定期间默认拒 shell,仅放行结构化只读白名单.

4. 执行保证未闭合:旧 worker 未 fence + 同步 Verifier 卡死单引擎
- 位置:D§3.2:127/§3.3:138/§3.4:160/§3.5:168,176-177/§7.1:318-321/§12.2:389;D:98-105 无 token/epoch;plugin.ts:1525-1591,pipeline.ts:16,148
- 问题/影响:①dispatching 提交后事务外建 session+prompt;崩溃/租约过期重派后双活 worker,旧 session 不再命中 guard,仍可改代码/git/审批→重复修改/推送/归档;未声明至少一次与幂等键.②runTaskStages 用 spawnSync 阻塞事件循环,Phase 2 全局引擎跑它期间无法续租(TTL 90s),探测/派发/审批过期,被别 Location 接管重派.
- 外部:[外部] R:31(lease 过期不保证旧 worker 停止,需 fencing token/下游幂等),R:32(心跳续租),R:19;[已验证] 现 fence 仅覆盖 settle/failTask(plugin.ts:1349,1426),pipeline.ts:148.
- 现状:仅 Task 级 workerPhase;tick 内 settle 同步跑流水线,仅 autonomy check 有 pulse.
- 差距:缺「调度器写 fence→worker 工具 fence」闭环与事件循环禁同步约束.
- 修法:每 Job 落单调 lease_token 并写入 worker metadata,execute.before/审批校验 token,失配拒变更并中断旧 session,副作用带 job_id+attempt 幂等键;Verifier/check 异步隔离并带续租脉冲;Phase 2 反向测试.

5. 数据模型/状态机/配额不闭合;互斥约束未落 schema
- 位置:D§3.1:74-93/§3.2:107-127/§3.5:173-175/§6.4:303-305/§7.1:311-315;model.ts:58-97
- 问题/影响:①§3.1 状态派生避免双写,§7.1 却索引 (project_directory,state);②§6.2/§6.4 要求 DB 唯一「(project,change) 活跃 Task」「每 Task 单活跃 Job」,§7.1 仅普通索引且部分唯一索引建不了派生态;③活跃集/绑定集互漏 stalled/resuming,waiting_approval 活跃定义矛盾,paused 不在派生态,dispatching 崩溃去向/verifying 占配额/unknown 重试上限均「？」;④jobs 缺 token,task_revisions/checkpoints 表缺失.后果:并发 apply 建重复 Task/Job,配额与 guard 漂移.
- 外部:[外部] durable-agents/cronoq:attempt 作 fencing,唯一约束幂等入队(R:12-13,30);Kueue 配额独立(R:23).
- 现状:KV Task 六态(model.ts:21),无 Job/Worker/revision 表与约束.
- 差距:缺封闭迁移表,配额口径,DB 强制约束.
- 修法:落完整迁移表与配额集合(waiting_approval 另设上限);Task/Job 增 active_key/lease_token,部分唯一索引强制互斥;补 revision/checkpoint 表.

6. 跨存储事务不可实现:审批 KV,Job/事件表却承诺同事务
- 位置:D§2:40/§5.2:230-235/§7.1:317-321/§7.3:335-337;db.ts:716-740,852-923,approval.ts:143-145
- 问题/影响:storage.set 每 key 自动提交,无跨 key/表事务;runImmediateTransaction 只用于 lease.waiting_approval 同写 approval+job+event,崩溃可致不一致;§7.3 同事务要求无法执行.
- 外部:[外部] durable-agents BEGIN IMMEDIATE 原子 claim/审批态(R:13,30);R:37 状态表真源,事件同事务不替代.
- 现状:approval 走 StorageDomain 逐 key 写;同库无组合事务层.
- 差距:存储抽象边界泄漏,缺统一 repository 或迁表取舍.
- 修法:harness.db 提供单连接 BEGIN IMMEDIATE 事务 repository 覆盖 KV 与表,或 approval 迁入 v3 表;禁止无事务 API 上承诺原子.

7. 迁移/回滚与版本守卫矛盾;旧 running/pending 映射缺失
- 位置:D§7.2:323-331/§13:412;db.ts:267-271,608-612,613-630
- 问题/影响:D 称旧 key 只读保留供回滚,但 user_version>支持版 拒开(db.ts:267-271,608-612);v3 后旧代码打不开,只能恢复 premigrate 备份并丢新数据,未声明不可逆.旧 running(活跃 session/lease),pending+nextAutoAt,blocked 原因,attempts 如何映射 Job/checkpoint 未定义;多 Location 并发迁移无 quiesce.
- 外部:[外部] Expand/contract 迁移,durable-workflow 版本兼容(R:19,39);[已验证] 现有事务+备份(db.ts:272-305,613-631).
- 现状:v2 schema,自动备份后整体事务迁移,高版本拒开.
- 差距:误把保留旧 KV 当回滚;缺状态映射全表与停机协议.
- 修法:明确 v3 不可逆或提供 v3→v2 只读导出/降级;迁移前 drain/lease barrier,补旧六态→Task/Job 映射表与幂等标记.

8. revision 与 artifact_hash 歧义:勾选进度自触发 replan/取消
- 位置:D§2:37,54/§6.1:242-244/§6.4:288-301/§12.6:393
- 问题/影响:幂等键含 artifact_hash/revision,但 tasks.md 属工件且由调度器在 Verifier pass 后勾选.hash 含它→每完成一项就变→触发取消旧 queued Job 重新规划循环/误取消;不含→规划工件变更漏检.旧 revision running Job 成功如何与新 revision 合成待定义(§12.6);Task revision 与 artifact_hash 未对齐.
- 外部:[外部] Temporal/durable-workflow 版本化与历史重放分离(R:19,31);[已验证] OpenSpec 以 tasks.md 勾选为进度真源.
- 现状:Task 无 revision/hash;KV update 任意 patch,无快照表.
- 差距:缺规格版本/进度版本/执行快照分离及旧 Job 收敛规则.
- 修法:拆 spec_revision(排除勾选/checkpoint)与 progress_revision;旧 Job 成功仅记事实,按最新规格显式补派或要求人工;同事务完成 revision 变更+取消旧 queued Job+新 Job 入队.

## 结论

需修订.1/2/3/4/5/6 为原则层缺口,修订前不应实施.优先:Location 派发拓扑,OpenSpec 单一真源,Job lease_token 贯到工具层,单事务 repository,闭合状态与约束表.
