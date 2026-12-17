# 研究摘要：Workloop 调度引擎设计评审

- 日期：2026-12-17
- 评审领域：任务调度引擎、持久化队列、租约/fencing、公平调度、DAG/审批工作流、SQLite 原子认领
- 研究方式：WebSearch 检索最近实践与 GitHub 项目/官方文档（来源链接为搜索结果提供；star 数未逐一核验，按来源类型与内容质量评分）

## GitHub / 开源项目与官方文档参考

| 来源 | 关键实践 | 质量评分 |
|---|---|---|
| [system-design-skills task-scheduling deep-dive](https://github.com/proyecto26/system-design-skills/blob/main/skills/task-scheduling/references/deep-dive.md) | pull leasing + visibility timeout；长任务 heartbeat 续租；fencing token 防旧 worker 提交；per-tenant fair share + 项目/租户并发上限；aging 提权；at-least-once 下的幂等副作用 | A |
| [synaptiai/cronoq](https://github.com/synaptiai/cronoq) | 优先级感知调度、aging、DAG、重试、租约/心跳、死信、SQLite/Postgres 持久化；attempt 不复用作为 fencing token | A |
| [durable-agents](https://github.com/AleBrito124356/durable-agents) | SQLite WAL + `BEGIN IMMEDIATE` + `UPDATE ... RETURNING` 原子 claim；approval gate 暂停/恢复状态；崩溃 visibility timeout 回收 | A |
| [Flash-ware/sqlite-jobq](https://github.com/Flash-ware/sqlite-jobq) | SQLite 单文件队列：原子 claim、心跳租约、指数退避+抖动、重试上限/死信、延迟任务与优先级 | B |
| [anantdwiv12/workqueue](https://github.com/anantdwiv12/workqueue) | 每次 claim 在 `BEGIN IMMEDIATE` 内一次完成：回收过期租约 + 选择候选 + attempts++ + 新 lease token；WAL + busy_timeout | B |
| [tommypj/mcp-job-queue](https://github.com/tommypj/mcp-job-queue) | node:sqlite 队列；服务端/worker 解耦；子进程隔离执行防 handler 拖死主进程 | B |
| [maddoxk/backend-job-queue](https://github.com/maddoxk/backend-job-queue) | claim_next 单事务选择最高优先级且可执行/租约过期任务；重试退避/延迟/优先级/DLQ/可观测 | B |
| [SammyRyuga/sqlite-workqueue](https://github.com/SammyRyuga/sqlite-workqueue) | 短事务 claim，handler 在事务外执行；明确 SQLite WAL 仅适合本机本地文件，不是跨主机 broker | B |
| [durable-workflow/workflow local-activities](https://github.com/durable-workflow/workflow/blob/main/docs/architecture/local-activities.md) | activity retry/timeout/heartbeat/visibility/history；lease 过期后冷恢复并记录 Replay/Timeout 事件 | A |
| [Temporal samples-go worker-specific-task-queues](https://github.com/temporalio/samples-go/blob/main/worker-specific-task-queues/README.md) | task queue/worker 专属队列；worker 崩溃后任务保留直到超时/重试；schedule-to-close 与 heartbeat timeout 组合 | A |
| [Kubernetes Pod Priority and Preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption) | 队列按 priority 排序；`preemptionPolicy: Never` 可让高优先级只排队不抢占；不可调度高优先级时应继续尝试其它可调度任务避免头阻塞 | A |
| [Apache YuniKorn Preemption](https://yunikorn.apache.org/docs/design/preemption) | 层级/队列优先级与抢占设计；优先级数值与抢占策略分离 | A |
| [KubeNexus scheduler comparison](https://github.com/kube-nexus/kubenexus-scheduler/blob/main/docs/SCHEDULER_COMPARISON.md) | Kueue=队列/配额/公平共享，KubeNexus/YuniKorn=放置/拓扑；职责分离 | B |
| [AWS Builder Center: fault-tolerant scheduler platform](https://builder.aws.com/content/3MMVN8Vk2QHtwwA5jN9JSmxtaLD/designing-a-fault-tolerant-distributed-job-scheduling-platform-architecture-execution-guarantees-and-intelligent-workload-management) | lease ownership/expiry 不保证旧 worker 已停止，需 fencing token 或下游幂等 | B |
| [Agentic Patterns: Fair-Share Task Queues with Heartbeat Leases](https://www.agentic-patterns.com/patterns/fair-share-task-queues-with-heartbeat-leases) | weighted deficit-round-robin + heartbeat lease + dead-letter retry 的 agent 队列模式 | B |
| [Stackbook: Designing a Distributed Job Scheduler](https://www.stackbook.io/architectures/designing-distributed-job-scheduler) | at-least-once + 幂等 handler；指数退避+抖动；dead-letter + oldest-due alert；单 leader 调度器 + 唯一 key 幂等入队；polling+事件驱动权衡 | B |

## 关键发现

1. **认领必须原子**：`BEGIN IMMEDIATE` 内完成“过期租约回收 + 选候选 + 更新 running/owner/lease token + (状态事件)”，否则并发/多 worker 会重复认领；选中的 Job 与状态迁移在同一短事务，长耗时执行必须在事务外。来源：durable-agents、workqueue、sqlite-jobq、maddoxk/backend-job-queue。
2. **at-least-once 是现实保证，不是 exactly-once**：租约过期/慢 worker 可能重复执行；需要单调 fencing token/attempt/epoch 与下游幂等，所有关键写回校验 token。来源：system-design-skills deep-dive、AWS Builder、Stackbook。
3. **长任务靠心跳续租，不靠无限拉长租约**：TTL 应大于 p99 时长；时长方差大用 heartbeat；心跳/租约状态需要可观测（last heartbeat、stale age）。来源：system-design-skills、sqs/stacks issue、durable-workflow。
4. **公平调度 = 优先级 + aging + 每项目/租户并发上限/轮转**：防 noisy neighbor 与低优先级饥饿；aging 提权需有上限，不能压倒安全/门禁优先级。来源：system-design-skills、Agentic Patterns、Kueue/YuniKorn。
5. **非抢占同样需要避免头阻塞**：高优先级 Job 因资源/配额不可满足时，调度器应继续尝试其它可调度候选（记录跳过原因）；`preemptionPolicy: Never` 的高优先级只排队不抢占。来源：Kubernetes priority/preemption 文档。
6. **审批/暂停语义应是一等状态**：SQLite durable-agents 将 approval gate 映射为 paused↔pending/running，attempt 不把审批等待算失败；需定义释放/保留槽位与恢复现场，避免假失败或阻塞队列。来源：durable-agents。
7. **调度器/执行器/验证器职责分离**：Kueue 的 admission/queue/quota 与调度放置分离；Temporal/durable-workflow 把 worker 执行事实与 workflow 结果/重试/历史分开；支持“driver 只回报事实、verifier 判成功”的设计。
8. **事件/状态分离**：状态表是恢复真源，事件日志用于审计/回放/观测；事件写入与状态迁移同事务，事件不能替代状态表作为恢复依据。来源：durable-agents、maddoxk/backend-job-queue。
9. **SQLite 边界**：WAL 并发读写但单写者、事务短小；不能放在网络文件系统/当多主机 broker；需要 busy_timeout 与定期清理/backup。来源：anantdwiv12/workqueue、SammyRyuga/sqlite-workqueue、sqlite-jobq。
10. **单 leader 调度器**：单 leader 选举 + lease/fencing 简化调度决策与配额一致性；重入时靠 lease 到期+fencing 接管，旧 leader 不得写状态。来源：Stackbook、system-design-skills。

## 对当前党组设计的直接对照

- 已采纳：Task 1:N Job、全局单引擎租约、规范化表 + `BEGIN IMMEDIATE`、WorkerDriver/WorkerInstance、Verifier、事件驱动+对账、aging+项目轮转、审批 `waiting_approval`、非抢占+协作取消、append-only 事件、迁移备份/幂等。
- **需评审重点核对的风险**：
  - `scheduler_events` 与高频心跳同事务是否导致写锁竞争；是否需要分批/异步/裁剪；
  - 全局单引擎在现有插件多 Location 实例化下如何确保只一个活跃引擎（lease key/TTL/重入与旧实例 fence）；
  - 审批等待 `waiting_approval` 释放槽位但保留会话时，租约/会话生命周期与批准后恢复原会话的原子性；
  - Task revision 与旧 running Job 完成后的派生状态规则（避免旧成功覆盖新 revision）；
  - `runTaskStages` 现有 spawnSync 阻塞事件循环对全局调度器监控/心跳的影响；
  - 老化提权公式与项目轮转的头阻塞跳过规则需可测试、可配置且不压倒安全/门禁优先级；
  - 现有 `loop-project.toml` 必填键新增 `round_deadline_ms` 与调度参数的可选/必填迁移兼容。

## 争议点

- **事件存储**：append-only + 裁剪（可审计）vs 只存当前 Job 状态（简单）。选择事件日志但必须明确事件不是恢复唯一真源。
- **单引擎 vs 每项目引擎**：单引擎统一配额/公平但写热点集中；项目引擎简单但全局公平难。已选全局单引擎 + 单写者 SQLite；需评审热点缓解。
- **waiting_approval 是否释放槽位**：释放提高并发但保留会话资源；需明确租约/会话上限与清理 TTL。
- **老化提权**：保证公平但可能让低优任务超过安全门禁，需设置上限与优先级 band。
