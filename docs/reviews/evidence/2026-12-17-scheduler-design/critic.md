# 反对者（critic）评审发现 — Workloop 调度引擎设计

- 评审对象：`docs/design/workloop-scheduler-engine.md`（2026-12-17）
- 对照实现：`packages/harness/src/{plugin.ts,db.ts,workloop/{autonomy.ts,store.ts,loop-lease.ts,monitor.ts}}`、`packages/harness/src/approval.ts`
- 外部依据：`docs/reviews/evidence/2026-12-17-scheduler-design/research.md`（另标注来源处）
- 首轮评审，无已修复清单可跳过

---

## 1. 全局单调度引擎与现有「按 Location 实例化插件」拓扑自相矛盾，且跨项目派发没有承载路径

- **位置**：设计 §2「引擎拓扑」L26、§3.5.1 L157、§3.3「首版 SessionDriver」L140、§3.5.6 L165；实现 `plugin.ts` 文件头 L76、L369-378、L1593-1606。
- **问题**：
  1. 设计断言「每个 `harness.db` 只有一个全局单调度引擎（全局租约选举 + fencing），统一服务所有项目」，并让引擎通过 `ctx.session.create + prompt` 派发（§3.3 L140）。
  2. 但现有实现明确写：**「插件按 Location 实例化，多个目录共享同一个 harness.db（按目录 key 隔离），不要假设单项目全局单例」**（`plugin.ts` L76）。每个插件实例的 `ctx` 绑定自己的 `ctx.location.directory`，`session.create` 的 cwd/权限、`session.list({ directory })` 的模型解析、tool hook、approval 存储（`harness/approval/<directory>/...`）全部是**目录作用域**。
  3. 设计从未定义：赢得 `scheduler` 租约的那个插件实例（在某一个 Location 里）如何为**其它目录**的项目执行 `ctx.session.create`、如何解析那边需要的 agent/model、如何在回落时把“Job 状态迁移”的写入权限与别处插件的 `execute.before` hook 协调。也没有定义调度引擎的**生命周期**：持有租约的插件实例随该 Location 关闭而触发 finalizer（`loopLease.release()` + `harnessDb.close()`，`plugin.ts` L373-377），它一关，全局调度器就停摆或要等 TTL 由另一个 Location 重新选主，期间所有项目停摆。
  4. 升级期还有旧 per-project key `workloop:<directory>`（`loop-lease.ts` L20-22）与新 `scheduler` key 并存，旧版本/新版本插件同时运行时存在**双调度**窗口；设计只说“独立 scheduler key”，没有切换/排空旧 key 的协议。
  - **全局影响**：这不是实现细节，而是决定“调度器是进程内角色还是独立组件”的根问题。若按现设计直接实现，Phase 2 之后所有项目的正确性、模型解析、权限、关闭即停摆、双调度窗口都会返工；TUI/RPC、验收（WL-SCHED-E2E）也会建在错误拓扑上。
- **外部最佳实践**：
  - [GitHub] Stackbook《Designing a Distributed Job Scheduler》（研究摘要 L26）：单 leader 调度器 + 唯一 key 幂等入队；leader 只负责调度决策，执行与状态汇报解耦。
  - [GitHub] Temporal `worker-specific-task-queues`（研究摘要 L20）：task queue 与 worker 归属分离，worker 崩溃/离线时任务保留直到 timeout/retry，而不是由某个 tenant 进程替全体派发。
  - [GitHub] KubeNexus `SCHEDULER_COMPARISON.md`（研究摘要 L23）：Kueue 负责队列/配额/公平，放置与执行分离。
- **项目现状**：插件按 Location 建实例、按目录持有 `workloop:<dir>` 租约、在各自进程内做 15s tick（`plugin.ts` L1766-1771），`ctx.session` 是 Location 作用域。
- **差距分析**：设计把“全局单引擎”当成已经存在的全局单例，跳过了与宿主多 Location/多进程模型的适配层；也缺少 leader 生命周期与旧 key 切换协议。
- **建议修法（全局最优）**：把调度引擎拆成 **与 Location 无关的 leader 角色 + 各 Location 的 worker/执行适配器**：leader 只写 `jobs/tasks` 表并选举；每个 Location 注册自身 worker 能力并在本地 `execute.before`/approval 写库时走同一组事务化协议；leader 租约不随单个 Location 关闭而停机（独立 host runner 或至少定义“任一存活 Location 可接任 + 优雅交接”）；迁移时显式排空旧 `workloop:<dir>` 租约并加双版本互斥门禁。**（可能与 architect 重叠：拓扑选型）**

---

## 2. 「每阶段可部署可回滚」与 v3 迁移方案自相矛盾：v2 代码拒绝打开 v3 库，且「不双写」意味着回滚必丢 v3 期间的新任务

- **位置**：设计 §2 L44「每阶段独立可测试、可部署、可回滚」、§7.2 L264「旧 key 只读保留一段时间供回滚/对照，不双写」、L265「迁移失败整体事务回滚并保留旧库」、§13 L345「迁移阶段必须保留可回滚备份与旧库只读回退说明」；实现 `db.ts` L31 `HARNESS_DB_SCHEMA_VERSION = 2`、L267-270、L607-611。
- **问题**：
  1. 当前 `openHarnessDb/migrate` 对高于代码支持的 `user_version` 直接抛错**拒绝打开**：`harness.db schema_version=${current} 高于代码支持的 ${HARNESS_DB_SCHEMA_VERSION}，拒绝降级打开`。因此升级到 v3 后，回滚到 v2 代码**根本打不开库**，不存在“旧库只读回退”。
  2. 唯一“可回滚”手段是恢复迁移前的 `harness-premigrate-v2-*.db` 备份；但 v3 运行期间新建/更新/完成的 Task、Job、证据、worker/事件全部只写新表（设计明确「不双写」「旧 key 只读」），恢复备份等于**丢掉迁移后所有工作成果**。这与 §7.2「旧任务证据不丢」、§13「可回滚」的承诺直接冲突，且设计未声明“回滚=数据丢失”这一接受条件。
  3. 迁移测试只覆盖“损坏回滚/幂等”，没有覆盖“v3 写入了 N 个新任务后回滚”的真实路径。
  - **全局影响**：迁移阶段是 Phase 1，后续 7 个阶段都建立在 v3 上。若回滚语义不成立，线上出问题要么只能前进热修、要么恢复备份丢任务；也会让 `WL-SCHED-SCHEMA` 的“可回滚测试”变成假通过门禁（测的是“迁移事务回滚”而非“版本回滚”）。
- **外部最佳实践**：
  - [文章] Martin Fowler, *ParallelChange（Expand/Contract）*（https://martinfowler.com/bliki/ParallelChange.html）：破坏性 schema 变更用 expand→migrate→contract 三阶段，旧代码在新 schema 下仍可读写，回滚不丢数据。
  - [GitHub] durable-agents / sqlite-jobq（研究摘要 L13、L14）：SQLite 队列升级方案均强调版本化迁移与可验证备份，但备份是灾难恢复，不等同于版本回滚。
- **项目现状**：v1→v2 迁移已建立“premigrate 校验备份 + 单事务迁移 + 拒绝降级打开”的机制。
- **差距分析**：设计把“灾难恢复备份”误当“版本回滚”，并遗漏 v2 读取器兼容/双写或导出回填路径；`user_version` 单向门与“回滚”承诺互斥。
- **建议修法（全局最优）**：二选一并写入验收：(a) 明确 v3 为**只进不退**，删除“可回滚”措辞，提供 `user_version` 降级工具 + v3→v2 导出器（把 v3 tasks/jobs 证据回写旧 key，再降 version），并把“回滚后新任务仍可被 v2 读取”写成可执行测试；或 (b) 迁移期采用 expand/contract（新表与旧 key 双读，v3 写入同时维护旧 key 镜像，contract 留到下一版）。**不要同时声称“不双写”和“可回滚”。**

---

## 3. 审批仍留在 `harness_state`、`jobId` 外挂，与「状态迁移与事件同事务 / 事件驱动立即唤醒」矛盾，且 tool hook 无法“暂停会话”

- **位置**：设计 §2 L40（审批/通知本轮保留 `harness_state`）、§3.2 L106-107、§5.2 L218-224、§3.5.2 L158「事件驱动立即唤醒」、§7.1 L254、§7.3 L272；实现 `plugin.ts` L487-541（`execute.before`）、`approval.ts` L114-277（按目录前缀 KV）。
- **问题**：
  1. 设计说所有状态迁移在同一短事务里 + 事件插入，审批写入 `harness_state`（KV，按目录 key），Job 状态写入新 `jobs` 表（另属一个 schema / 连接甚至另一个进程的插件实例）。**审批决定（user 在任意会话调用 `approval decide`）与 Job 的 `waiting_approval→queued/failed` 不可能在同一事务**；审批过期由各 Location 的 `expireApprovals()`（`plugin.ts` L447、L1527）各自扫描触发，Job 状态更新在调度器侧，存在跨存储双写与竞态（已批准后过期、过期后又批准、重复触发）。
  2. 「事件驱动立即唤醒」在现有架构下没有跨进程通道：插件实例 A 的 Effect 事件只能唤醒 A 自身；另一个 Location/进程里的 `approval decide` 写 KV 后，调度器（可能在别进程）只能靠 15s tick 对账。设计未指定跨进程唤醒机制（SQLite 无跨进程 notify 的现成接线）。
  3. §5.2 说「tool hook 命中人机审批类别时 Job 从 running 进入 waiting_approval」。但现有 hook 的行为是**返回 `ToolFailure` 阻断该次工具调用**，worker 会话本身仍会继续执行下一轮（`plugin.ts` L487-541）；设计没有定义谁去中断/暂停会话、如何保证“暂停”与“拦截工具”原子，也没有定义暂停后再有人批准时如何恢复原会话不被重复 prompt。hook 进程还可能不是持调度租约的进程，无法直接改 `jobs`。
  - **全局影响**：审批是双闸门中的第二闸门，也是 Job 状态机里唯一由“外部人类动作”驱动的边。不解决跨存储原子与跨进程唤醒，会出现：Job 卡在 waiting_approval 实际审批已决、过期任务继续跑、重复 prompt/重复恢复、approval 与 jobs 长期不一致；Phase 5（APPROVAL）会被迫返工 Phase 1 的表设计。
- **外部最佳实践**：
  - [GitHub] durable-agents（研究摘要 L13、L35）：approval gate 直接在 SQLite 内建模为 paused↔pending/running 的持久状态，审批等待不当作失败。
  - [文章] Transactional Outbox Pattern（https://microservices.io/patterns/data/transactional-outbox.html）：跨存储/跨进程的状态联动必须有同事务写出的 outbox 记录，由消费者幂等应用。
  - [GitHub] durable-workflow local-activities（研究摘要 L19）：外部信号/审批通过持久事件驱动状态机，冷恢复后重放，不依赖进程内事件。
- **项目现状**：approval 是独立 KV 前缀、`expireApprovals` 每插件 tick 跑、`approval decide` 仅改 approval 记录，与 workloop 任务状态无事务关联。
- **差距分析**：设计保留了“审批暂不迁表”的决策，却新增了依赖 approval 生命周期的 Job 状态机；两者缺少共同事务边界与可靠唤醒通道。
- **建议修法（全局最优）**：把 approval 记录本轮就迁入 v3 同一 schema（或至少在 `scheduler_events`/`approval_decisions` 表做同事务 outbox）；`approval decide/expire` 与 Job 状态迁移在同一 `BEGIN IMMEDIATE` 事务内完成并由统一调度器幂等应用；tool hook 只负责“写 approval + 标记暂停 + 请求中断会话”，明确谁中断会话以及恢复协议；跨进程唤醒机制落到 DB 可轮询的 `scheduler_wakeups`/`available_at`，并写延迟 SLA 测试。不要以“后续再评估迁表”把核心正确性问题留到以后。

---

## 4. `waiting_approval` 释放并发槽但保留 Session：破坏配额不变量、无上限占用真实资源、恢复无保证

- **位置**：设计 §2 L35、§3.5.5 L164（配额含哪些状态本身还带问号）、§5.2 L220-223、§8 L277（drain 对 waiting_approval 的处理）、§12.4 L326（风险自承认）；实现 `session_driver_max_concurrency` 4、`capacity=1`（设计 L28、L133、L182）。
- **问题**：
  1. 设计同时声明：`WorkerInstance capacity=1`；`session_driver_max_concurrency=4`；`waiting_approval` **释放**全局/项目/Driver 并发槽；同时**保留会话现场并延长租约到审批 TTL**。那么一个项目可以同时产生任意多个 `waiting_approval` Job，每个都攥着一个真实 OpenCode Session（重内存、可能持有工具上下文/临时进程），而所有配额口径都看不见它们。§12.4 只承认“需明确”，没有给上限或淘汰策略；`approval_wait_ttl_ms` 只限制单个审批时长，不限制**并发挂起总数**。
  2. 这与 `WorkerInstance.state=busy`/`current_job_id` 与 `Driver` 配额的一致性冲突：释放 Driver 槽意味着调度器可以再派新 Job，但旧 WorkerInstance 仍占用容量 1，WorkerInstance 账本与 Driver 配额账本会分叉。
  3. 批准后 Job「重新进入 queued」而非直接恢复：它可能与新到高优 Job 竞争，且它保留的会话不会计入任何配额；若有权重/老化，恢复延迟不可预期（“保留原会话”的承诺落空）。同时 §8 drain 说「等待 running/dispatching/verifying 自然结束」但 waiting_approval「保留现场」，drain 的完成判据没有定义（是否要等审批？）。
  - **全局影响**：配额是调度引擎最核心的全局不变量（公平、防 noisy neighbor、资源上限）。这里存在一个“影子并发池”，会让 max_concurrent 测试（§10 L305-307）按设计口径通过、真实资源仍被击穿；也会影响项目公平与 TUI 配额投影的正确性。
- **外部最佳实践**：
  - [GitHub] Kueue 队列/配额/公平共享（研究摘要 L23）与 KubeNexus 比较：admission 配额在等待期间**持续占用**或其持有资源被显式记账，不会出现“等待中却从配额账本消失”的作业。
  - [GitHub] Agentic Patterns «Fair-Share Task Queues with Heartbeat Leases»（研究摘要 L25）：heartbeat lease + dead-letter 维持显式在途集合；等待/暂停状态须有独立 TTL 与上限。
  - 研究摘要 L57 已把“waiting_approval 是否释放槽位 + 会话上限与清理 TTL”列为争议点。
- **项目现状**：现有实现没有任何会话池/上限，running 任务由 tick 逐轮 probe；每个 task 一个 session，无“挂起会话”概念。
- **差距分析**：设计把“并发槽”和“会话资源”混为一谈，只约束前者不约束后者；WorkerInstance 持久化表也没有“held_by_approval”计数与上限。
- **建议修法（全局最优）**：明确三类独立记账：`running` 槽、`held_session`（审批挂起）上限（全局/项目/Driver 各一，单独配额）、`worker capacity`；`waiting_approval` 计入 `held_session` 限额而不计入 running 槽。审批批准应转为**优先恢复的原会话预留**（保留其配额或直接进入 `resuming` 而不重新排队竞争），drain 明确等待所有 `held_session` 结清或显式失败；超过上限时策略（拒绝转 fail / 回收最旧挂起会话）要有可执行测试。

---

## 5. at-least-once 重复执行与孤儿会话没有任何机制：事务外 dispatch 的崩溃窗口直接违反「同 Task 单活跃 Job」

- **位置**：设计 §3.5.6 L165（事务内写 `dispatching`、绑定 Worker、事务外做耗时 dispatch）、§3.2 L110（stalled/耗尽 → 新 Job 重派）、§3.5.3 L162 / §6.2 L240（同一 Task 同时只允许一个活跃 Job）、§3.3 L135（旧实例被 fence 后不得写状态）；Job 字段 L88-94 无幂等键/派发回执字段；实现 `plugin.ts` L1601-1606（session metadata 只有 `source, taskID`）。
- **问题**：
  1. 事务提交 `dispatching` + 绑定 WorkerInstance 后，在事务外调用 `driver.dispatch`（`ctx.session.create + prompt`）。若进程在**事务提交后、dispatch 返回前**崩溃：Job 停在 dispatching，Worker 已绑定但 session 未必创建；恢复逻辑会把它判 stalled→重派新 Job。
  2. 若崩溃发生在 session **已创建、prompt 已发送**但 `session_ref` 未写回时（或旧实例假死被 fence 后仍在运行的会话继续执行），恢复会再建一个新 session 执行同一 Task。两个 worker 同时改同一项目目录，违反设计明写的「每个 Task 同时一个活跃 Job」，且会产生重复副作用（改文件、远端代码推送等闸门外的本地操作）。
  3. 设计只引用了“旧实例被 fence 后不得写状态”（保护 DB 写），**没有下游侧防护**：没有 dispatch 幂等键（如 `job_id+attempt` 写入 session metadata），没有恢复前按 metadata 查已有会话并中止/复用，没有 verifier/证据提交时校验 job fencing token 之外的执行唯一性。Job 字段列表也没有 `dispatch_token`、`prompt_sent_at`、`idempotency_key`。
  4. 同样，Verifier 在 `verifying` 阶段是耗时操作（pipeline spawnSync），若期间被 fence/接管，结果落库只校验“当前 lease”——但另一实例可能已产生新 Job 的结果，缺少 attempt/token 关联会导致旧 verifier 结果覆盖。
  - **全局影响**：这是调度引擎从“单进程 tick + 每项目租约”升级为“全局派发 + 崩溃恢复”时最致命的语义变化。不解决会在 Phase 2 的“原子认领无重复”测试（只测 claim 唯一）下**假通过**——claim 唯一不等于执行唯一；也会破坏 DAG/任务副作用幂等，并让“恢复不永久挂起”与“不重复副作用”互相打架。
- **外部最佳实践**：
  - [文章/GitHub] AWS Builder Center《Designing a fault-tolerant distributed job scheduling platform》（研究摘要 L24）：lease ownership/expiry **不保证旧 worker 已停止**，必须有 fencing token 或下游幂等。
  - [GitHub] system-design-skills task-scheduling deep-dive（研究摘要 L11、L31）：at-least-once 是现实保证，需要幂等副作用 + 单调 fencing token；长任务靠 heartbeat 续租，而非无限延长。
  - [GitHub] Temporal samples-go worker-specific-task-queues / durable-workflow local-activities（研究摘要 L19-20）：attempt 是显式重试单元，timeout/heartbeat/visibility 回收与执行事实分离。
  - 研究摘要 L31 第 2 条与 L37-39：状态表真源 + 所有关键写回校验 token。
- **项目现状**：现有 worker 认领靠 `workloop:<dir>` 租约 + task `leaseExpiresAt`，`session` metadata 只记 `taskID`；恢复靠重派新 session，未查询/清理旧 session；`loop-lease.ts` 已明确“不替代任务级 lease，不保证 exactly-once”。
- **差距分析**：设计采用了 at-least-once 的恢复路径（stalled→重派），却未采用它的必配组件（幂等键、孤儿执行探测/终止、attempt token、恢复前对账 session）；“每 Task 单活跃 Job”只是 DB 约束，不是执行约束。
- **建议修法（全局最优）**：派发前在事务内生成 `dispatch_token = jobId:attempt` 并写入 Job；`SessionDriver.dispatch` 创建会话时必须把 `jobId/attempt/dispatch_token` 写进 session metadata，prompt 前置检查同 Task 是否已有该 token 的会话；恢复/stalled 对账时先按 metadata 查旧会话：存在则复用（若仍活跃）或先中断并确认终态再派新 Job，禁止直接新建第二个并行会话；所有执行侧写回（session_ref、evidence、完成事件）与 Verifier 落库必须校验 `dispatch_token`/lease epoch 双重 fence；补“崩溃后旧会话仍在跑”的注入测试。

---

## 6. Task 派生状态规则与状态枚举自相矛盾，且新旧 revision 的核心投影规则留白

- **位置**：设计 §3.1 L63-82（枚举 + 优先级规则）、§5.1 L213（`needs_approval`）、§6.1 L233（旧 revision 完成后的规则“需在投影规则中定义”）、§12.6 L328（再次列为未决）、§8 L283（cancelled 终态不可覆盖）。
- **问题**：
  1. **枚举缺失自相矛盾**：状态列表只有 `open/ready/running/waiting_approval/blocked/skipped/done/cancelled`，但 §3.1 规则 3 要求展示 `paused`（“在控制面区分 paused”），§5.1 要求展示 `needs_approval`（“展示 `needs_approval`/等待审批”）。`paused`、`needs_approval` 既不在枚举里，也没有与 `blocked`/`waiting_approval` 的优先级关系，导致投影、RPC/TUI schema、测试用例无唯一真源。
  2. **规则 1「cancelled 终态不可被 Job 覆盖」与规则 2「存在活跃 Job → 按状态展示」冲突**：§6.1 L234 要求取消 Task 时对 running Job 做“协作中断+超时”，在超时窗口内 Task 已被标 cancelled、Job 仍在 running，规则 1 让展示直接消失（操作者看不到仍在运行的执行），规则 2 又要求显示 running。同时 §8 job cancel 有超时兜底，也需要一个 `cancelling` 状态表达未收口，否则“已是终态但实际还在跑”。
  3. **revision 投影留白**：§2 L37 已把“running Job 继续按旧快照完成”定为已确认决策，但完成后“旧 succeeded 是否把新 revision 标 done、是否自动生成新 Job、是否需人工确认”在 L233 与 L328 两处都写成待定。一个已确认决策表里承诺“Task 展示状态由 Jobs+DAG 派生，避免双写漂移”，却把唯一决定 done 条件的算法留到实现阶段，无法写状态投影单测（L74 自己要求“实现时写入状态投影单测”）。
  4. `skipped` 在 §3.1 被列为派生展示态，但 §6.2「上游失败机械传播 `skipped`」在现有实现（`store.ts` L79-106）是**写入 Task 持久化字段**；设计没说明新模型里传播是物化写表还是纯派生，影响迁移与 `task_dependencies` 查询。
  - **全局影响**：Task 状态被控制面、DAG 准入、TUI、API、DAG 下游判定共同消费；枚举与优先级有歧义会让 RPC schema、`tasks`/`jobs` 一致性检查、E2E 断言各自为政，正是设计想避免的“双写漂移”。Revision 留白会导致旧成功覆盖新规格，或新 revision 永远无人执行（DAG 后继被旧 done 放行/卡死）。
- **外部最佳实践**：
  - [GitHub] durable-agents（研究摘要 L13、L35）：approval/paused 作为显式一等状态在状态机内定义，不靠临时展示值。
  - [GitHub] durable-workflow local-activities / Temporal（研究摘要 L19-20）：状态机迁移显式、可重放，终态迁移前有确定的中间状态（终止中/超时），不把“已终态”与“仍在执行”混在一起。
  - [文档] Kubernetes Deletion/Finalizers（https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/）：对象删除先进入 Terminating、等 finalizer 完成后才消失，避免 UI/观察者看到“已删但仍在运行”。
- **项目现状**：现有 `TaskStatus` 包含 pending/done/blocked/cancelled/skipped/running 等，上游失败直接写 `skipped` + `blockedReason`；没有 revision 概念。
- **差距分析**：新设计引入了“派生状态 + 控制标志”两套真源，却没有把状态优先级、终止中间态和 revision 判定收敛为可判定的完整迁移表。
- **建议修法（全局最优）**：先补一张 **Task 状态投影真值表**（每行：控制标志 × 活跃 Job 阶段 × DAG/最新 Job 结果 × revision 匹配 → 展示状态），补齐 `paused`/`needs_approval`/`cancelling` 枚举或明确映射到既有枚举（不两套并存）；引入 `cancelling` 中间态，cancelled 仅在 Job 终态后达成；把 revision 规则定死（例如：旧 revision succeeded 只标 `stale_done`/触发自动新 Job 或显式 `needs_decision`，绝不直接 done）；明确 `skipped` 是否物化及其与 `dependsOn` 的关系，并为整张表写表驱动单测。

---

## 7. 阶段错位：同步 `spawnSync` Verifier 会把全局单调度引擎的事件循环一起阻塞，却把修复推迟到 Phase 4/3

- **位置**：设计 §12.2 L324（风险自承“需要评估在 Phase 3/Verifier 改为异步子进程或隔离执行”）、§13 L336-341（Phase 2 是全局单引擎 CORE，Phase 4 才是 Verifier）、§7.1 L254（事务内禁止长耗时）；实现 `plugin.ts` L73、L1409-1418（`runTaskStages` 同步执行）、`pipeline.ts` spawnSync。
- **问题**：
  1. 设计已承认 `runTaskStages` 是 spawnSync，会阻塞事件循环；但分阶段把“异步化/隔离”放在 Phase 3/Verifier（Phase 4）。这意味着 **Phase 2 的全局单调度引擎一旦接入现有 pipeline 完成判定，就会在 Verifier 执行期间整个事件循环停转**。
  2. 全局单引擎靠 15s tick 对账 + 心跳续租（`reconcile_interval_ms=15000`、租约 TTL 量级现有 90s / `round_deadline_ms` 45m），一次长 pipeline（dev/test/doc 多阶段）可轻易超过租约 TTL；期间无法续租、无法处理其它项目的取消/审批/心跳，租约到期后另一 Location 插件接管，原实例从阻塞返回后已被 fence，它在阻塞期间启动/完成的工作与接管实例的恢复动作产生双写/重复执行（与第 5 条叠加）。
  3. 即使本地 lease 延长到 45m，也把“全局所有项目”绑在一个长同步调用后面：高优先级任务、取消、TUI 查询、审批全部卡住。这正是研究摘要 L49 单列的风险点。
  - **全局影响**：节点（按阶段拆 DAG 任务）排序错误：Phase 2 声称“崩溃恢复与并发/反向测试”可独立完成，但真实环境把 Phase 4 的同步 verifier 接上就退化；且这是**全局**调度器（不是单项目 tick），影响面从单项目扩大为所有项目。需要在 CORE 之前或之内把执行/验证与调度事件循环隔离。
- **外部最佳实践**：
  - [GitHub] mcp-job-queue（研究摘要 L16）：子进程隔离执行，防止 handler 拖死主进程。
  - [GitHub] SammyRyuga/sqlite-workqueue（研究摘要 L18）：短事务 claim，handler 在事务外执行；SQLite 只适合本机，调度循环必须短。
  - [GitHub] durable-workflow local-activities（研究摘要 L19）：activity 心跳/超时/冷恢复，长执行与调度状态机分离。
- **项目现状**：`runTaskStages` 在插件 tick 内同步调用（`plugin.ts` L1417），注释明确“长阶段会阻塞本插件事件循环”；当前按项目租约，阻塞只影响本项目，尚无全局单引擎。
- **差距分析**：设计把阻塞问题降级为“Phase 3/4 评估”，但全局单引擎使它从局部性能问题升级为正确性/租约问题；分阶段计划没有把隔离作为 CORE 的前置条件。
- **建议修法（全局最优）**：把“Verifier/阶段执行必须离线异步/子进程隔离、不得在调度器进程事件循环内同步执行”列为 **WL-SCHED-CORE（Phase 2）的硬前置**（至少先把 `runTaskStages` 改成异步子进程并加 heartbeat；最好调度器只做状态与队列，Verifier 作为独立 worker 类型通过 WorkerDriver 接口执行）；验证判据加入“长任务期间 tick/lease 续期/其它项目取消延迟不退化”的注入测试。

---

## 8. 设计里仍有大量决定行为的参数“待定/实现阶段定”，配置默认还存在“缺失报错 vs 自动生成模板”的自相矛盾

- **位置**：设计 §4.1 L175（strict 校验“缺必填或非法值报错，不静默猜默认值”，同句又问“首次缺失可由初始化生成模板？”并倾向 bootstrap 创建默认模板）、L184（`aging_boost_per_step`/`aging_max_boost`“待定公式需在实现阶段固定”）、§4.2 L198（“实现阶段定义上下界”）、§3.4 L150（unknown 重试上限“实现阶段定义”）、§3.5.3 L162（“除非配置允许同一 task 并发？首版不允许”——已确认决策章节里留问号）、§3.5.5 L164（配额含哪些状态带问号）、L197（`max_concurrent_jobs_per_task`“首版固定或可选”）、§12.8 L330（又是同一问题）。
- **问题**：
  1. **自相矛盾**：§4.1 开头坚持“缺必填/非法值报错，不静默猜默认值”，紧接着允许“bootstrap 在缺失时创建带默认值的模板”。对用户而言两者都表现为“文件不存在→系统给出默认值”，差别只是有无写文件与来源记录；设计没有规定谁判定“首次缺失”、模板创建与严格校验的先后、模板生成失败/只读文件系统下的行为，也没有判定这种“默认值来自模板创建”是否算静默默认。同样 §4.2 说项目参数可覆盖且默认取全局值，与“缺必填报错”口径不一致。
  2. **判据先于结论不成立**：老化公式、unknown 重试上限、配额状态集合、审批 TTL、项目/Driver 上下界都是**行为判据**而非 schema 细节，却被留到“实现阶段”。而 §10 L304-309 要求“实现阶段写自动化断言”，§13 Phase 2 CORE 又依赖 Phase 1 的设计与测试；没有固定公式和上限，Phase 2 的优先级/老化/公平测试无法写出可复验的期望值，只能由实现者边写边定，后续评审也失去判据。
  3. §3.5（已确认职责）仍夹带多个问号（并发是否允许、配额状态集合），说明“已确认设计决策”表与正文并不完全一致，实现者会各自选解释。
  - **全局影响**：老化提权直接影响安全/门禁优先级（研究摘要 L57 已列为争议），unknown 上限影响是否会无限重试消耗预算；这些参数在 Phase 1 冻结前会让 SCHEMA 迁移的默认值、TUI 显示、公平性测试全部返工。对于小团队，先做 schema 再回来改调度策略会造成二次迁移（如果默认值/列语义变化）。
- **外部最佳实践**：
  - [GitHub] system-design-skills task-scheduling deep-dive（研究摘要 L33）：aging 提权需有上限、不能压倒安全/门禁优先级；公式与上限属于调度设计核心。
  - [文档/经验] 配置系统惯例（Kubernetes API defaulting+validation、TOML schema）：默认值必须在单一位置显式声明并可追踪，校验与默认分离，不允许“有时报错、有时造模板”。（此条为**经验判断，无外部验证**；研究摘要未覆盖配置默认策略。）
  - 研究摘要 §争议点 L54-58：aging 公式、审批释放槽位等应在评审时定，不应推给实现阶段。
- **项目现状**：`autonomy.ts` 的 `parseAutonomyConfig` 严格校验必填键/未知键/重复键/越界并报错；`loop-project.toml` 已有 `round_deadline_ms` 等必填键，没有“bootstrap 创建项目锚点”的行为（只有 `~/.ai` 缺失时才物化默认模板，且不覆盖已有文件，见 `plugin.ts` L310-316）。
- **差距分析**：设计把“全局模板初始化”和“严格不猜默认”两种策略混在一句里；且把多个必须在设计期冻结的调度策略参数留给实现阶段，与 `loop-project.toml` 的严格校验传统不一致。
- **建议修法（全局最优）**：在评审阶段冻结以下值并写入设计正文与测试向量：aging 公式/步长/上限与优先级 band（确保门禁修复不被覆盖）、`unknown` 重试上限与终态、`approval_wait_ttl_ms` 默认与上下界、quota 计入的状态集合、`max_concurrent_jobs_per_task` 固定为 1（删除“可选”问号）；配置初始化明确二选一：**要么**首次缺失报错并由用户/安装流程显式生成模板（模板带 `# source=default-template`），**要么**全局配置允许由 bootstrap 以原子创建方式生成且写明文来源与校验失败不覆盖；两者不要在文档中各留一半。项目锚点 `loop-project.toml` 新增调度键须给“缺失→继承全局”的可判定规则，而不是混入必填校验。

---

## 9. 新增 `scheduler` 控制面的授权与 guard 未定义（“如需要”不可判定），worker 可能自暂停/自提权或跳过审批门禁

- **位置**：设计 §8 L280-284（尤其 L284“所有控制操作校验 scheduler lease/权限/审批（如需要）”）、§9 L288-294（新 `scheduler` 工具含 pause/resume/drain、job promote/cancel/retry、task 控制）、§5.2 L225（“worker guard 继续物理拒绝 worker 自批审批/改受保护配置”）；实现 `plugin.ts` L466 `HARNESS_TOOLS`、L503 `if (HARNESS_TOOLS.has(event.tool)) return`、`workloop/guard.ts`。
- **问题**：
  1. 新工具 `scheduler` 拥有**全局控制权**（暂停引擎=停所有项目、提升优先级、取消任何 Job/Task、retry），设计对权限只写“校验 scheduler lease/权限/审批（如需要）”——“如需要”不是可判定约束：谁来定？哪些 action 需要审批？worker 会话能否调用？
  2. 现有 `execute.before` 对所有非 `HARNESS_TOOLS` 工具做文本审批匹配（`plugin.ts` L503-541）；一旦实现时把 `scheduler` 加入 `HARNESS_TOOLS`（常见做法，因为它是 harness 元工具，当前 `HARNESS_TOOLS` 就包含 workloop/approval 等），worker 调用 `scheduler pause`/`job promote` 将**完全绕过审批门禁**；而 `guardWorkloopToolCall` 只拦自批审批/改 `pipeline.toml`、`loop-project.toml`（§5.2 也只说“继续物理拒绝自批审批/改受保护配置”），没有拦控制面。
  3. 即使 hook 加了 guard，调度器是全局的：某项目的 worker 能否 pause 别的项目？能否把自身 Job 提到最高优先级？设计没有 actor/角色模型（human session vs worker session vs 调度器内部），也没有为控制操作定义权限矩阵与反向测试。
  - **全局影响**：权限若靠“如需要”留白，实现者会默认把 scheduler 当 harness 工具放行；一个 worker（可能被注入/被诱导）可以暂停全局调度、取消其它项目任务或自我提权，直接击穿“能力固化优先于模型自律”的最高纪律（L6）。同时 TUI/RPC 也只读投影（§9 L295），控制面若无统一鉴权会在工具与 TUI 两条路径产生两套权限。
- **外部最佳实践**：
  - [文档] Kubernetes RBAC（https://kubernetes.io/docs/reference/access-authn-authz/rbac/）：控制面每个 verb/resource 有显式 role 绑定，默认最小权限。
  - [GitHub] Kueue / KubeNexus（研究摘要 L23）：队列管理、配额控制与任务执行分离，控制面与 worker 不同角色。
  - **经验判断，无外部验证**：新工具加入 `HARNESS_TOOLS` 即跳过审批门禁是仓库内既有模式，需要机械 guard 兜底。
- **项目现状**：`guardWorkloopToolCall` 只覆盖自批审批与受保护配置；`HARNESS_TOOLS` 清单静态枚举并跳过审批检查；`approval` 工具本身在 `HARNESS_TOOLS` 中（靠 guard 拦 worker 自批）。
- **差距分析**：设计扩展了控制面动作集合，却没有同步扩展 actor/权限矩阵、guard 规则和反向样本测试。
- **建议修法（全局最优）**：在设计里给出**权限矩阵**（行：human session / worker session / scheduler leader / TUI；列：status/queue/events 与 pause/resume/drain/project pause/job cancel/retry/promote/task 控制）：worker 仅允许只读查询与自己 Job 的非提权操作（如 cancel self），全局 pause/drain/promote/跨项目操作必须 human session + 显式审批或独立 capability；`scheduler` 是否进 `HARNESS_TOOLS` 必须明确，并在 guard 中加机械规则 + `check-adversarial` 反向样本（worker 调 pause/promote 必须被拒并留审计事件）；控制操作失败显式报错（设计 L284 已有原则，但需列出错误码与被拒事件）。

---

## 10. `scheduler_events` 的「保留裁剪保护活跃引用」不可实现/自相矛盾，心跳同事务写事件放大单写者热点；§10 验收判据不可机械判定

- **位置**：设计 §3.5.9 L168、§7.1 L250/254、§7.3 L270-272（“事件仅审计” vs “裁剪不能删运行中/未决状态相关事件”）、§4.1 L185-187（保留天数+条数）、§12.1 L323、§12.10 L332；§10 L304-310 验收判据；§3.3 L127（heartbeat 刷新）、§3.5.7 L166。
- **问题**：
  1. **自相矛盾**：L271 说“状态存 State 表，事件仅审计”，同一段 L271 又要求“裁剪不能删运行中/未决状态相关事件（至少保留活跃 Job/Task 的事件引用或聚合）”。既然恢复不依赖事件，就不需要保护引用；若要保护活跃引用，则事件承担了状态相关职责，且 `scheduler_events` 没有 `active` 标记/外键聚合字段（L250 schema 只有 ts/task/job/worker/kind/...），“哪些事件与活跃状态相关”需要运行时 join `jobs/tasks` 判定，裁剪会留下时间线空洞，append-only 审计完整性也不成立。两种目标（可审计连续历史 vs 按状态保护）需要给出唯一口径。
  2. **写放大**：L254 要求所有状态迁移与事件写入同事务。若 heartbeat 刷新（L127 / 每次 probe / 每次存活性刷新）也算状态变化，就会在 15s 对账与多 worker 心跳下对 `scheduler_events` 高频 append；SQLite 单写者 + WAL（研究摘要 L38、L45）会把全局调度器的所有状态变更排在同一写锁上。设计只把它列为风险，没有设计决策（例如 heartbeat 不写事件、按批次聚合、事件表独立连接/异步落盘—但后者又违背同事务）。
  3. **判据不可判定**：§10 L304-310 的“指标/验收判据”全是自然语言（“并发 claim 测试同一 Job 只有一个 owner”“迁移幂等/回滚与备份校验测试”“配额/优先级/老化/项目轮转测试覆盖”），没有命令、退出码、阈值、反向样本；与最高纪律 L6“机械判定落到代码/门禁/测试”不符，实施时容易变成“跑通了 → 打勾”的假通过门禁。
  - **全局影响**：单写者热点会拖慢所有项目的认领/审批/取消（全局单引擎把所有项目集中在一个写者上）；事件保留的歧义会导致要么裁掉恢复/审计需要的事实、要么永远不裁导致库膨胀；验收判据不机械化会让 Phase 1-8 的“完成”判决仍靠模型自律，正是设计要反对的。
- **外部最佳实践**：
  - [GitHub] durable-agents / maddoxk/backend-job-queue（研究摘要 L13、L17、L37）：状态表是恢复真源，事件用于审计/观测；事件不应替代状态表。
  - [GitHub] anantdwiv12/workqueue、SammyRyuga/sqlite-workqueue（研究摘要 L15、L18、L38）：SQLite WAL 单写者、短事务、不能当跨主机 broker；写锁竞争要靠短事务与减少高频写。
  - [GitHub] Flash-ware/sqlite-jobq（研究摘要 L14）：延迟任务/优先级/重试上限/死信是队列核心，可见性靠状态表与租约而非海量事件。
  - [文章] “无判据不结论”与本仓 `~/.ai/gates/check-adversarial.sh` 反向样本实践：验收必须以可执行门禁 + 故意违规反向样本证明（经验判断 + 本仓既有门禁模式）。
- **项目现状**：当前没有事件表，任务状态与证据全在 `harness_state` KV；`pruneHarnessState` 仅裁过期终态并保护被存活 DAG 依赖的 done 任务；维护阶段每插件每 6h 跑备份/清理/裁剪；心跳写 KV 但不写事件。
- **差距分析**：设计把事件同时当审计日志、状态恢复辅助和高频变更流，但没有定义写入分级（哪些变更写事件、心跳是否写）、保留语义（纯 TTL/count 还是状态感知）与可执行验收矩阵；也没有评估全局单引擎下维护任务该由谁执行（当前每 Location 插件都会跑维护，新设计未说明是否只由 leader 跑）。
- **建议修法（全局最优）**：明确 `scheduler_events` **仅审计**：保留策略只按 `(days, count)` 裁剪、不依赖活跃状态（恢复所需事实全部在 `tasks/jobs/workers/lease` 表；如需活跃历史，另设可裁剪的投影或 `jobs` 上 `last_event_seq` 指针）；心跳/探测刷新**不写事件**（只在 Job 行更新 `heartbeat_at`，事件只在状态转换/决策/跳过原因时写），并给事件写入设上限/聚合；维护（备份/裁剪/VACUUM）在全局引擎里只由 leader 串行执行；§10 每条验收改写成“可执行命令/测试名 + 期望退出码 + 故意违规的反向样本”（如并发 claim 注入双写必须只有一个 owner、裁剪后活跃 Job 仍可恢复、崩溃窗口注入后不得出现同 Task 双 session）。

---

## 总体结论

**结论：需修订（不可直接按现稿进入 Phase 1）。**

大框架方向成立：Task 1:N Job、Driver/Verifier 职责分离、显式状态机、单 leader + fencing、事件驱动+对账、审批一等状态、老化+项目公平，这些与研究摘要的行业实践一致（Stackbook、durable-agents、Temporal/durable-workflow、Kueue/K8s priority 等）。但**在原则落地层和路线图层存在不成立的断言**，主要集中在：

1. **拓扑与现有宿主模型冲突**（第 1 条）：全局单引擎被假设为进程内全局单例，与按 Location 实例化插件、目录作用域 `ctx`、租约生命周期矛盾，且没有跨项目派发路径；这是会改变整体架构的根问题。
2. **回滚/at-least-once/审批原子性三个核心正确性承诺不成立**（第 2、3、5 条）：v2 拒绝打开 v3 库使“可回滚”与“不双写”互斥；事务外 dispatch + 无幂等键会打破“每 Task 单活跃 Job”；审批留在 KV 却要求与 jobs 同事务/事件驱动，缺少跨存储事务与跨进程唤醒，tool hook 也不等于“暂停会话”。
3. **阶段错位与未决判据**（第 7、8 条）：同步 `spawnSync` Verifier 阻塞全局调度器被推迟到 Phase 4；老化公式、unknown 上限、配额状态集合、配置默认策略等行为判据留到实现阶段，导致 CORE 阶段无法写可复验测试。
4. **资源不变量与权限/门禁空白**（第 4、9、10 条）：`waiting_approval` 形成无配额记账的影子会话池；新控制面权限靠“如需要”；事件保留语义自相矛盾且验收判据不可机械判定。

建议在进入 WL-SCHED-SCHEMA 前先完成三项修订：① 冻结调度器拓扑（leader 与 Location/worker 的职责边界 + 旧租约切换）；② 给出 v3 迁移的真实回滚协议与 at-least-once/审批的同事务协议；③ 把阶段依赖改为“隔离异步 Verifier 与权限矩阵/配置判据先于 CORE”。其余（状态投影真值表、事件分级与可执行验收）随 Phase 1 设计一并定稿，不应推给实现阶段。
