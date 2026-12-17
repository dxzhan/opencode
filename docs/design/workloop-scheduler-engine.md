# Workloop 调度引擎设计（Scheduler Engine Design）— 评审修订稿

- 状态：第二轮（已按 2026-12-17 多专家评审发现修订，待收敛复核）
- 日期：2026-12-17
- 范围：`packages/harness` 原生 workloop 调度内核（独立 `harness.db`，不新增官方数据库表/迁移）
- 最高纪律（一）：**能力固化优先于模型自律**。凡是能机械判定的约束，必须落到代码、事务、hook、门禁与测试，不依赖模型遵循 prompt。
- 最高纪律（二）：**存量影响评估与平滑演进优先**。所有功能推进必须先列出受影响存量对象（DB/KV/任务/审批/配置/API/TUI/插件/旧脚本/用户 `~/.ai`/OpenSpec change 等）、兼容/迁移/回滚/灰度/观测/停机窗口与验证测试；缺影响矩阵或兼容/回滚方案的设计/阶段不得进入实现或验收；升级必须 feature flag 控制、自动备份后迁移、旧路径只读可回退，至少保留一个发布周期并显式废弃计划；禁止静默破坏存量或覆盖用户数据。
- 最高纪律（三）：**自动处理优先、最小打扰**。除非确有必要（人机闸门审批、用户修改文件的升级冲突、needs_input/需人工决策、失败/阻塞/不可逆/资源耗尽/安全拒绝），用户应无感：同步补齐、未改默认自动升级、备份/清理/裁剪、迁移、重试/恢复/续作/重派、标准档位降级、读入内嵌默认回退、doctor 安全补齐等全部由应用自动完成并留审计/事件，不弹交互、不阻塞启动、不发无行动价值通知；禁止每拍刷屏/重复提醒/启动交互问答；用户主动查看时通过 TUI/`status`/`doctor` 可完整审计。
- 最高纪律（四）：**步步为营、有序稳健推进**。任务划分与实施必须按可独立交付的垂直切片推进：每一步只做当前 DAG 节点，完成并通过本步可运行交付、自动验证、客观评价、回滚/兼容测试后才进入下一步；每步必须交付可运行、可验证、可评价的内容，禁止大爆炸式多能力混合提交、半成品、占位 stub/死代码、只写表不跑通、只写接口无实现或以"下一步再接"为名留下不可运行状态。
- 最高纪律（五）：**workloop 自动推进、默认不询问**。调度器/worker 应持续自主推进：可逆且安全的歧义自主选择保守默认并记录 assumption/证据；可自动重试/续作/重派/降级/规划/归档/恢复/清理的全部自动完成；不得因普通不确定、等待确认或“要不要继续”停下来询问用户。仅真正的必要人工闸门（human_stop/审批、不可逆/无安全默认、用户改过文件冲突、用户专属信息缺失、循环级事故/安全拒绝）才进入等待/attention，且等待单个任务不得阻塞其它 ready 任务或调度引擎；notify/TUI 异步可见而非打断提问。

## 0. 评审修订摘要（本轮采纳的共识）

本轮采纳并写入本稿的评审共识：

1. **拓扑**：全局调度器不是“某个 Location 插件里的进程内全局单例”，而是 **全局 Leader（只做队列/配额/状态事务）+ 各 Location Dispatcher（用本地 `ctx.session` 执行派发/探测/取消）**；leader 失活可被任一存活 Location 接任；加载旧 `workloop:<dir>` 租约的过渡期必须有互斥/排空协议。
2. **单一真源**：OpenSpec `validate/status/instructions/archive` 以固定版本官方 CLI JSON 为唯一判据；原生 TS 模块只负责 checkpoint/锁/outbox/路径 guard/上下文投影与恢复，不重写 spec merge。
3. **事务边界**：调度、审批、事件、唤醒写入使用同一 `harness.db` 单连接 `BEGIN IMMEDIATE` repository；心跳/探测不写事件；跨进程唤醒用 `scheduler_wakeups`（DB 轮询），事件仅用于审计。
4. **执行安全**：Job 带单调 `dispatch_token/lease_token/epoch` 并写入 worker session metadata；`execute.before`、审批、Verifier 落库、session 写回全部校验 token/fence；崩溃/接管先按 metadata 查询并对账/终止旧 session，再允许新 Job 重派；明确 at-least-once + 幂等键。
5. **资源不变量**：分离 `running` 槽与 `held_session` 配额（全局/项目/Driver 各自上限）；`waiting_approval`/`needs_input` 计入 held_session 不占 running；批准后走 `resuming` 优先恢复原 session；`drain` 明确等待或失败持有会话。
6. **异步隔离**：`spawnSync` pipeline/Verifier 是全局单引擎上线硬前置；新增 `WL-SCHED-RUNTIME-ISOLATION`，Verifier/长阶段必须异步子进程/worker 隔离并带心跳续租，禁止阻塞调度事件循环。
7. **状态机闭合**：补全 Job 的 `dispatching→stalled`、`verifying` 崩溃/取消、`waiting_approval` 会话死亡/批准→`resuming` 等边；Task 展示态收敛到封闭枚举 + 真值表；`cancelling`/`needs_input`/`paused` 显式化；`spec_revision` 与 `progress_revision` 分离。
8. **迁移与回滚**：明确 v3 版本矩阵、旧 Task 状态映射表、迁移前 quiesce/lease barrier、迁移报告、旧 key 不被 prune 误删；提供 `v3→v2` 导出降级工具与备份恢复演练，禁止再声称“不双写+可无损回滚”而不实现导出器。
9. **主会话 guard 与权限**：deny-by-default 工具策略、子会话沿 parentID 链继承并持久化 dispatcher root、默认禁 shell、重启从 DB 恢复；新增 takeover/pause 一键交还；`scheduler` 控制面定义明确权限矩阵与反向样本。
10. **产品扩展全部采纳**：`needs_input` 问人通道、待你处理聚合视图、`openspec_apply` scope/同会话续作、主会话 takeover；通知分级去噪，周期摘要“仅在变化时发”，并定义可见性 SLA 与用户向指标。
11. **新需求并入**：显式维护 `需求/change → Task → Job → Worker` 全链路；主会话不直接干活；用户可感知进度/异常；**按工作类型的思考档位策略**（评审/设计/规划 high，确定性执行 low/minimal/none/default，调试 default）写入调度策略与 Job 契约。
12. **配置与验收冻结**：删除“待定/实现阶段定”；所有阈值、默认值、上下界、老化公式、unknown 上限、事件保留、摘要频率在本稿定值；§12 给出可执行判据、反向样本、故障注入与测试矩阵；Phase 0/迁移前先完成本仓 OpenSpec 初始化独立前置（不捆绑调度内核 change）。

## 1. 背景与问题

当前原生 workloop 已具备任务池、DAG、租约、心跳、worker 监控、自主补货与独立 `harness.db`，但仍偏“任务池 + tick 循环”：

- Task 规格与执行实例（attempts/session/lease/evidence）混在一起，重试/续作/重派历史不可完整回放。
- 无全局调度队列/配额/公平，插件按 Location 实例化而 `ctx.session` 是目录作用域。
- worker 硬编码 OpenCode Session，无 WorkerDriver/WorkerInstance 抽象；完成依赖同步 `runTaskStages`，无 Verifier 契约。
- KV 缺队列查询、事务认领、事件审计；主会话调用 OpenSpec apply 会直接由模型实施，不是 workloop。
- 缺用户可感知进度/异常通道与按工作类型的思考档位策略。

目标：把 workloop 内核升级为完整调度引擎：**Task 表达待办意图，Scheduler 生成并调度 Job，WorkerDriver/WorkerInstance 作为执行载体，Verifier 与官方 OpenSpec 判据负责验收，主会话只调度/汇报/决策，全链路可观测。**

## 2. 已确认决策与用户需求

| 主题 | 决策 |
|---|---|
| 调度对象 | 显式 `Task (1) → (N) Job`；每次派发/重试/重派/续作都是独立 Job（`parent_job_id` 关联，`attempt`/`dispatch_token` 唯一） |
| 引擎拓扑 | 每 `harness.db` 一个全局 Scheduler Leader（DB 租约选举）+ 各 Location Dispatcher；leader 做状态/队列/配额/事务，Location 用本地 `ctx` 执行 Driver |
| 并发与配额 | 全局、项目、Driver 三类 running 配额 + 三类 held_session 配额；项目默认串行，可配置并发 |
| Worker 抽象 | 可插拔 `WorkerDriver`；首版 `SessionDriver`；一个执行会话=一个 WorkerInstance，`capacity=1` |
| Worker 返回 | Driver 只返回执行事实（sessionRef/probe/结束原因/lastMessage/usage），不得直接声明 succeeded；Verifier 判成功 |
| Verifier | 可插拔 `Verifier` 接口；首版 `pipeline` Verifier（异步/隔离执行，兼容 pipeline.toml/assert） |
| 抢占 | 默认非抢占；高优按排序/配额等待；取消/暂停/失效走协作中断 + 硬超时兜底；头阻塞时继续尝试其它可调度候选 |
| 唤醒 | 状态迁移内写 `scheduler_wakeups`；同进程事件立即唤醒，跨进程轮询 ≤ `reconcile_interval_ms=15000` 且事件驱动 launcher 可 1s 短轮询 |
| 人机闸门 | 双闸门：Task 准入 + Job 执行中 `waiting_approval`；拒绝/过期/取消 → Job failed（`approval_denied|expired|cancelled`），Task 人工 retry 新 Job |
| 审批暂停 | 保留会话/现场、租约跟随 approval.expiresAt，释放 running 槽但占用 held_session 配额；批准后显式 `resuming` 恢复原会话（不重新竞争 queued） |
| needs_input | 新增 Job `needs_input` 状态：worker 保留现场提结构化问题/选项/证据；回答后同会话续作；超时/拒绝转 `blocked`/`failed`，不允许猜答 |
| Task 状态 | 控制标志（paused/cancel_requested/manual_blocked）是显式真源；展示态由封闭枚举真值表派生；`done` 需 Job/change 聚合与归档完成（或 ready_to_archive 按配置） |
| Task 修订 | `spec_revision`（规划工件/tasks 文本规格，不含勾选）+ `progress_revision`（勾选进度）分离；`artifact_hash` 规范化排除 checkbox 标记；queued Job 失效重建，running Job 按旧快照完成，完成后按最新 revision 评估不直接 done |
| 排序与公平 | ready Job 按有效优先级 `effective_priority = min(base + agingBoost, base>=90 ? base : 89)`；`agingBoost=min(aging_max_boost=15, floor(wait_ms/aging_ms=1800000)*aging_step=5)`；同分等待时间 + 项目轮转（权重默认 1）；门禁/安全类 base≥90 不被低优老化超越 |
| 存储 | 独立 `harness.db` v3 规范化调度表（tasks/task_dependencies/task_revisions/jobs/workers/changes/task_checkpoints/pending_writes/scheduler_events/scheduler_wakeups）；审批/通知保留 `harness_state` 但使用同一 DB 事务 repository 并增加 jobId 关联 |
| 迁移 | v3 一次性迁移旧 KV Task + 历史 Job 快照；premigrate 备份/校验、迁移前 drain/quiesce/lease barrier；提供 v3→v2 导出降级器与恢复演练；旧 key 在 contract 前不被 prune |
| 全局配置 | `<global.data>/harness/scheduler.toml`：首次缺失由 bootstrap 原子创建带来源注释的模板；已存在则严格校验不覆盖，读/解析错误显式失败；项目 `loop-project.toml` 可覆盖项目并发/权重/档位 profile（严格校验） |
| 控制面 | `scheduler` 工具：status/wait/queue/workers/events/pause/resume/drain/project pause/resume/job cancel/retry/promote/task pause/resume/cancel/retry/openspec_apply/status/archive/answer/takeover；权限矩阵见 §9 |
| OpenSpec 集成 | 可选绑定 `openspec/changes/<name>`；本仓另立前置 change 初始化 OpenSpec 根；Task 绑定 change，执行 Job=下一个未勾选 task 项；planning Job 在 change 缺失/不全时只产出规划工件 |
| OpenSpec 真源 | 原生 TS 模块负责流程/checkpoint/文件锁 CAS/outbox/guard/投影；`validate/status/instructions/archive` 委托锁定版本官方 `openspec` CLI JSON 并做契约测试，不重写 spec merge |
| OpenSpec 进度 | DB checkpoint/outbox 为执行进度唯一真源，`tasks.md` 为可重建投影；Verifier pass 后同事务写 pending_write + applied outbox，文件写前 hash CAS；冲突 `E_OPENSPEC_STALE` 不覆盖 |
| 自动归档 | 最后项 done 且 Verifier pass → `ready_to_archive`；自动跑机械闭包 gate（官方 OpenSpec validate、doc-freshness/closure、双视图等）；全通过自动归档并备份/事件，任一失败 → `archive_failed` 待处理；后续改动必须新建 Task/change |
| 主会话 apply 路由 | 用户调用 OpenSpec apply skill/命令 → 主 agent 调 `scheduler action=openspec_apply` 入队并即时返回真实句柄/状态（默认异步，可显式 wait）；主会话不直接改代码实施 |
| 主会话 guard | 绑定 `dispatcher_root_session_id`（含子会话 parentID 链）与 project_directory；Task 活跃期间主会话只允许只读与调度/审批工具，默认禁 shell/execute；`takeover`/`pause` 可一键交还写权限并保留现场；重启从 DB 恢复；拒绝返回 `E_MAIN_SESSION_ROUTED_TO_WORKLOOP` 含解锁提示 |
| 重复 apply | 按 `(project, change, spec_revision/artifact_hash_excluding_progress)` 幂等：活动/待执行 Task 复用句柄；spec_revision 变化取消未派发旧 Job 重新规划；已归档拒绝 `E_OPENSPEC_ARCHIVED`；同 project+change 同时最多一个活跃 Task（DB 部分唯一索引） |
| 思考档位 | 按 Job 类型经 `scheduler.toml effort_profiles` 选 worker 模型 variant（见 §5.4）：planning/review→high 优先；execution→low/minimal/none/default；debug→default/medium/high；不支持按偏好链降级并记录 requested/resolved，strict 可配失败；主会话 apply/评审角色提供建议默认档 |
| 进度感知 | 主会话异步入队+即时句柄+按需 `scheduler status/wait`；TUI `/workloop` 面板+全局状态指示；notify 分层（actionable 即时 attention / 变化才发合并摘要 / 全量事件审计）；活动期摘要默认 60s 且内容未变不重复发；不伪造百分比/ETA、不自动注入 LLM 上下文 |
| 实施节奏 | 分阶段 DAG 任务，每阶段独立测试/部署/回滚；先完成评审收敛与本仓 OpenSpec 初始化前置 |
| ~/.ai 内化边界 | 工作循环关键能力全部原生 TS 化（调度/autonomy/monitor/审批/通知/观测/review 编排/OpenSpec/verify-loop/ledger/event/card/handoff/closure/freshness/budget/refs/review-evolution/heartbeat 等）；agents/skills/rules 文本作为内置默认资产+~/.ai 覆盖层；~/.ai 缺失可运行 |
| 默认树初始化 | 新部署无 ~/.ai 时初始化“仍需文件承载的覆盖层”（rules/agents/skills/memory 模板/用户可编辑配置）；已原生化的旧脚本/旧契约不再默认下发；旧部署残留标 legacy 只读兼容、不删除 |
| ~/.ai 同步策略 | 清单基线三向合并：`~/.ai/.harness/manifest.json` 记默认基线/安装 hash/状态；缺失默认自动新增（additive）；本地未改过的默认自动升级；用户改过且默认变化→保留用户版+生成待确认项（不覆盖、不静默）；老部署无 manifest 安全接管：只补缺失、已有为本地基线；用户删除记录 tombstone 不自动复活，doctor 提示 restore |
| 同步交互/健康 | 冲突通过 notify/scheduler attention + `harness` 工具 `doctor/sync/status/resolve/restore` 询问与处理；doctor 检查缺失目录/hash/manifest/格式/失效引用/legacy 标记/权限并安全补齐；写入前备份+锁+原子 rename；只读/初始化失败使用内嵌默认资产继续运行并显式警告 `E_AI_INIT_READONLY` |

## 3. 拓扑与组件职责

### 3.1 全局 Leader + Location Dispatcher（解决现有插件按 Location 实例化冲突）

现有插件按 Location 实例化且 `ctx.session`、model 解析、approval、tool hook 均目录作用域；不能由某个 Location 的进程代替其它 Location 调 `ctx.session`。因此拆成两个角色：

- **Scheduler Leader（全局）**：
  - 通过 `harness_lease` 的独立 key（如 `scheduler:leader`）选举，owner=实例 UUID，epoch 单调，TTL/心跳续租（`lease_ttl_ms=60000`，每 `reconcile_interval_ms=15000` 续租；过期任一 Location 可接管）。
  - 只做 DB 事务：维护队列/ready、配额/held_session、Task/Job/Worker/Change 状态迁移、Verifier 调度、事件/唤醒、维护（备份/裁剪/VACUUM 仅 leader 执行）。
  - 不调用任何 Location 作用域 `ctx.session`；跨项目交互只通过 `harness.db`。
  - 所有写操作/状态迁移前校验 leader lease fence；旧 leader 假死恢复后 `verify/renew` 失败、写回被拒（`E_SCHEDULER_FENCED`）。
- **Location Dispatcher（每 Location 一个）**：
  - 不依赖自己是否为 leader；轮询/唤醒 DB 中目标 `project_directory` 属于自己的 `dispatch_requests` / Job（`dispatching`/`resuming`/`cancelling`/`verifying` 需要本地执行的请求）。
  - 使用本地 `ctx.session` 调 SessionDriver/RPC：创建/探测/续作/取消 worker，执行本地模型解析、tool hook、approval 状态衔接；结果通过带 `dispatch_token + lease_epoch` 校验的 DB 事务写回。
  - 若 Location 关闭：其项目 Job 留在 DB，另一 Location 无法替它调 session；leader 检测 `dispatcher_heartbeat` 过期后把相关 Job 标 `stalled → failed(worker_location_lost)` 并允许重新派发到新 Location/项目打开时接管。注册 `dispatcher_heartbeats(project_directory, location_id, last_heartbeat_at)`。
- **worker session 执行**：SessionDriver 只在目标 Location Dispatcher 内执行；每 Job 独立 session metadata 带 `job_id/attempt/dispatch_token/lease_epoch/task_id/change`。
- **跨 Location 可观测/通知**：事件/Job/摘要写全局表；各 Location 读自己项目投影并通过本地 RPC/TUI 展示；notify feed 仍按项目目录 key，leader 写目标项目 key，目标 Location 的 tick/订阅读取并 push；跨项目控制经 scheduler 工具/leader DB，不直接调用别 Location ctx。
- **过渡期互斥**：v3 启用前检测旧 `workloop:<dir>` 租约/旧版本 tick；迁移前要求旧服务停止或设置 `legacy_dispatch_block=true` 并在旧 plugin 不运行期间完成部署；新增 `WL-SCHED-UPGRADE-BARRIER` 测试确保新旧 tick 不会同时认领同一 Task；旧 `loop-lease` key 在迁移后不再使用并写入迁移事件。

### 3.2 组件列表

1. `HarnessScheduler`：Leader 调度循环 + 对账 + 事务 repository + 策略/配额 + 状态机。
2. `LocationDispatcher`：每 Location 的 DB 轮询执行器（负责调用 Driver/Verifier 子进程/本地 hook 衔接）。
3. `WorkerDriver`：`SessionDriver` 首版 + fake driver 测试；可选后续外部 driver。
4. `Verifier`：`pipeline` 首版（异步子进程执行 `runTaskStages`）；后续可插拔。
5. `OpenSpecAdapter`：原生 TS 流程 + 官方 CLI JSON oracle（见 §7）。
6. `AuthzGuard`：主会话/worker 权限矩阵与路径/工具 guard（`execute.before` + DB 持久化绑定/会话谱系）。
7. `Observability`：只读投影、通知分级、周期摘要、TUI/RPC/工具视图。

## 4. 对象模型与状态机

### 4.1 Task（待办意图）

字段（DDL 级细节在 Phase 1 冻结；ID 统一 TEXT，时间统一 epoch 毫秒，枚举 CHECK）：

- `id`、`project_directory`、`code`（`(project_directory, code)` unique）
- `title`、`brief`、`spec_revision`（整数，单调）、`progress_revision`（整数）
- `priority`（0..100 整数）、`origin`、`candidate`（JSON 四要素）
- `task_type`：`feature|refactor|contract|bug|ops|unknown`（默认 `unknown`；官方 OpenSpec 分类映射：SPEC_CHANGE→feature、PUBLIC_CONTRACT_CHANGE→contract、ARCH_CHANGE→refactor、BUSINESS_FACT_CHANGE→feature、NONE→bug/ops、UNKNOWN→unknown；缺失/不明确按最严 planning）
- `openspec_change`（可选，项目内 change 名）、`openspec_mode`（`auto|required|optional`）
- 控制标志：`control_state`（`active|paused|cancel_requested|manual_blocked`）与 `control_reason`
- `dispatcher_root_session_id`（OpenSpec apply 或人工绑定）、`active_lock_key`（仅活跃 Task 写入 `project_directory||'|'||change`，否则 NULL，供唯一索引强制同 change 单活跃 Task）
- `spec_snapshot_json`（当前 revision 的规格快照/哈希）、`created_at`、`updated_at`

**Task 展示态封闭枚举**（`TaskViewState`）：
`open | ready | running | waiting_approval | needs_input | paused | blocked | skipped | cancelling | done | cancelled | ready_to_archive | archive_failed`（`archived` 通过 change_state/子状态表达，Task 可显示 `done` + change archived）。

**投影真值表（按优先级自上而下，首条命中）**：

| 条件 | 展示态 |
|---|---|
| control_state=`cancel_requested` 且有活跃 Job（非终态） | `cancelling` |
| control_state=`cancel_requested` 且无活跃 Job | `cancelled` |
| change_state=`archive_failed` | `archive_failed` |
| 存在 waiting_approval Job | `waiting_approval` |
| 存在 needs_input Job | `needs_input` |
| control_state=`paused` | `paused` |
| 存在 running/dispatching/stalled/resuming/verifying/planning Job | `running` |
| control_state=`manual_blocked` | `blocked` |
| 上游 blocked/cancelled/skipped（物化 `skipped` 标记与 depend 关系） | `skipped` |
| change 全部 item done/progress 已应用且归档完成 | `done` |
| change 全部 item done 且待归档/执行闭包 gate | `ready_to_archive` |
| 存在可调度 queued Job（或 change 绑定待执行）且依赖满足 | `ready` |
| 其余（无活跃 Job、依赖未满足/退避中/待规划） | `open` |

- 控制操作改变 control_state 写事件；Job/change 迁移更新投影；`done` 必须同时满足：change 无未完成项、tasks.md outbox applied、Verifier pass、归档成功（若 auto_archive=false 则 `ready_to_archive` 后才允许人工归档后 done；归档失败 `archive_failed`）。
- 上游失败传播：`skipped` 物化到 `tasks.skipped_reason` 与 `task_dependencies` 仍保留，物化在 blocking 事务内递归更新，支持 retry（上游恢复后可重试）。

### 4.2 Job（调度作业）

字段：

- `id`、`task_id`、`project_directory`、`attempt`（Task 内单调）、`parent_job_id`
- `job_kind`：`planning | execution | review | debug`（决定验证/思考档位/权限）
- `mode`：`change | task`（无 OpenSpec change 的既有任务走 `task` 模式，整 Task 一个 Job，语义兼容旧 brief+pipeline）
- `state`、`spec_revision`、`spec_snapshot_json`、`spec_hash_excluding_progress`、`progress_revision_at_enqueue`
- `openspec_change`、`openspec_item_id/text/hash/line`（execution 模式）
- `priority_base`、`priority_effective`、`available_at`、`enqueued_at`、`dispatched_at`、`started_at`、`finished_at`
- `dispatch_token`（`${job_id}:${attempt}` 或等价值，唯一）、`lease_owner`、`lease_epoch`、`lease_expires_at`、`heartbeat_at`
- `worker_id`、`session_ref`、`worker_phase`、`probe_failures`、`recovery_attempts`、`stalled_since`
- `worker_model_ref`（含实际 variant）、`requested_effort`、`resolved_effort`、`effort_resolution_reason`
- `verifier_name`、`verdict`（pass/fail/unknown）、`evidence_json`、`error_code`、`error_reason`
- `active_job_key`（仅活跃执行 Job 为 task/change 唯一键，终态 NULL）
- `created_at`、`updated_at`

**Job 完整状态机（含恢复边）**：

```
queued --dispatch claim(事务)--> dispatching
dispatching --driver accept--> running
dispatching --dispatch_failed--> failed
dispatching --lease/reconcile timeout--> stalled
running --probe idle / execution end--> verifying
running --approval gate--> waiting_approval
running --worker question--> needs_input
running --probe fail / lease expiry--> stalled
stalled --resume attempt--> resuming
resuming --resume accepted--> running
resuming --resume failed/timeout--> failed (new Job redispatch)
waiting_approval --approved--> resuming (same worker/session; priority preserved)
waiting_approval --denied/expired/cancelled--> failed/cancelled
waiting_approval --session lost/lease expire--> stalled -> failed(worker_lost) / 新 Job
needs_input --answered--> resuming (same session)
needs_input --timeout/rejected/cancelled--> blocked/failed
verifying --verifier pass--> succeeded
verifying --verifier fail--> failed (可重试新 Job)
verifying --verifier unknown--> failed(verifier_unknown) 或按上限重试（≤2 attempts）
verifying --crash/lease expire/cancel--> failed/cancelled 或 stalled 后重试（不得永久停留）
任意非终态 --cancel--> cancelling(若 Driver 控制需等待) --> cancelled
```

- 所有非终态至少有一条超时/崩溃恢复边（状态机单测完备性检查断言）；`queued` 不携带可复用 `session_ref`（恢复原会话只走 `resuming`）。
- `dispatching`/`verifying` 均由 leader 对账/租约超时恢复；`verifying` 结果落库前校验 `dispatch_token + lease_epoch`。
- 终态：`succeeded`（必须 Verifier verdict=pass + evidence sha256）、`failed`、`cancelled`。

### 4.3 WorkerInstance

- `id`、`driver`（`session` 等）、`instance_key`（sessionID/外部 id）、`project_directory`、`state`（`idle|busy|held|quarantined|dead`）、`capacity=1`
- `current_job_id`、`session_ref`、`capabilities_json`、`last_heartbeat_at`、`created_at`、`updated_at`
- `held_by_job_id`（waiting_approval/needs_input 占用 held 配额期间）、`held_since`
- 容量与 held 配额分账：`busy`（running 槽）与 `held`（held_session 槽）分开记账；审批/问人期间仍占真实 session，但受 `held_session_*` 上限约束。
- 失联/崩溃实例：Dispatcher/leader 通过 session metadata 对账，标记 quarantined/dead，重派前必须先中断/确认旧 session 终态。

### 4.4 Verifier

- `Verifier` 接口：`name`、`verify(context) -> {verdict: pass|fail|unknown, evidence, reason, detail}`；异步/子进程执行，输入为 Job 快照、Task/OpenSpec 上下文、证据目录。
- 首版 `pipeline` Verifier 复用现有 pipeline.toml/assert/runTaskStages 语义，但执行改为**异步隔离子进程**（`WL-SCHED-RUNTIME-ISOLATION`），带进度心跳续租；调度事件循环不得被 spawnSync 阻塞。
- `pass` 才可 succeeded；`fail` 按重试策略新建 Job；`unknown` 绝不映射为 pass/succeeded，`verifier_unknown_max_attempts=2`（计入 Job attempt，耗尽 failed `verifier_unknown`）；证据路径/哈希需重算校验，越界路径拒绝（`E_VERIFIER_EVIDENCE`）。
- pipeline 缺失/空阶段/全部断言 indeterminate 的 verdict 规则：无有效阶段或全部 unknown → `unknown`；不得假通过。

### 4.5 Change（OpenSpec 一等聚合，按 `(project_directory, name)` 隔离）

- `id`、`project_directory`、`name`、`state`：`draft|planning|ready|executing|ready_to_archive|archiving|archived|archive_failed`
- `spec_revision`（规划工件/任务文本规格，不含 checkbox）、`progress_revision`、`artifact_hash_excluding_progress`、`current_task_id`、`active_lock_key`（唯一约束保证同时最多一个活跃 planning/execution Task/Job）
- `archive_journal_json`（每步 idempotent 进度）、`backup_path`、`archived_at`、`last_error`
- Change 状态由 DB 管理，路径 `openspec/changes/<name>` 由原生适配模块/官方 CLI 操作并做路径/写锁保护。

## 5. 调度策略、配置与思考档位

### 5.1 冻结参数表（默认值/上下界）

| 参数 | 默认 | 合法范围/说明 |
|---|---|---|
| `schema_version` | 1 | 必须为 1 |
| `global_max_concurrent_jobs` | 4 | 1..32 |
| `default_project_concurrency` | 1 | 1..16 |
| `session_driver_max_concurrency` | 4 | 1..32 |
| `held_session_max_global` | 4 | 0..32；waiting_approval+needs_input 总数上限 |
| `held_session_max_project` | 1 | 0..16；单项目挂起会话上限 |
| `held_session_max_driver` | 4 | 0..32 |
| `aging_ms` | 1800000 | ≥1000 |
| `aging_step` | 5 | 0..20 |
| `aging_max_boost` | 15 | 0..30 |
| `reconcile_interval_ms` | 15000 | 1000..600000 |
| `progress_digest_interval_ms` | 60000 | 10000..3600000 |
| `notification_coalesce_ms` | 5000 | 0..60000 |
| `verifier_unknown_max_attempts` | 2 | 1..10 |
| `scheduler_lease_ttl_ms` | 60000 | 15000..600000 |
| `dispatcher_heartbeat_ttl_ms` | 120000 | ≥2×reconcile |
| `events_keep_days` | 30 | 1..365 |
| `events_keep_count` | 50000 | 1000..1000000 |
| `heartbeat_stale_ms` | 180000 | 指标/告警阈值；须 ≥ 3×reconcile_interval_ms 且可配 |
| `auto_archive` | true | 仅在所有机械闭包 gate 通过时自动归档；否则 `archive_failed` |
| `strict_effort` | false | 请求档位无可用时是否失败 |
| `effort_profiles` | 见 §5.4 | 非空 variant 偏好链 |
| `sandbox_shell_for_bound_session` | deny | 主会话绑定期间 shell/execute 默认拒绝 |

- **老化公式（精确）**：`effective_priority = base >= 90 ? base : min(base + min(aging_max_boost, floor(wait_ms / aging_ms) * aging_step), 89)`；`wait_ms = now - enqueued_at`；同有效优先级按等待更久优先，再按项目轮转/权重。
- **配置文件**：`<global.data>/harness/scheduler.toml`；bootstrap 仅在文件不存在时原子写入带 `# generated_by=bootstrap` 的默认模板（写完做严格解析校验）；文件已存在则严格校验未知键/重复键/类型/范围，任何错误显式失败（`E_SCHEDULER_CONFIG`），不覆盖、不静默用内存默认值。项目 `loop-project.toml` 可覆盖 `project_concurrency`（1..global_limit）、`project_weight`（1..10）、`effort_profiles`；旧锚点升级 schema_version/新键规则需在 Phase 1 明确并测试（旧配置缺新键时报迁移错误而不是静默接受）。
- **事件与心跳写放大控制**：心跳/探测/probe 更新只更新 `jobs.heartbeat_at/worker_phase`，**不写 scheduler_events**；事件只在状态迁移、调度/跳过决策、配额拒绝、fence/guard 拒绝、归档步骤、控制操作、重试/重派/审批/需求输入时写；同事务写入 `scheduler_events` + `scheduler_wakeups`。
- **维护归属**：备份/清理/裁剪/VACUUM 仅由 Scheduler Leader 通过 leader 租约串行执行；裁剪 `scheduler_events` 仅按 `(keep_days, keep_count)`，不依赖活跃状态（恢复只依赖状态表；旧 key 在迁移 contract 后被单独迁移/清理）。

### 5.2 队列、配额、头阻塞

- ready：Job `state=queued` 且 `available_at<=now`、Task control=active、DAG 依赖全部 done、Task 准入 gate 通过、Task/Change 无其它活跃 Job、spec_revision 匹配当前 Task、effort/worker 可解析（或按策略降级后可用）。
- 选择：按 `effective_priority desc, wait_ms desc, project_rr_score`；若最高候选因项目/Driver/held 配额或模型/能力不可用而无法派发：记录跳过原因（同事务事件/cooldown 避免每拍刷屏），继续尝试下一个可满足候选，避免头阻塞。
- 配额检查使用 DB 事务内 COUNT（running 槽不计 waiting_approval/needs_input；held 槽只计 held 状态）；所有 active 集合由单一常量源 `ACTIVE_JOB_STATES`/派生 SQL 定义，禁止多份列表。
- 派发事务：`BEGIN IMMEDIATE` 内选候选 → 写 Job `dispatching`、`dispatch_token`、`worker_id`、`lease_*`、WorkerInstance `busy`、事件 + wakeup → 提交后由目标 Location Dispatcher 执行耗时 driver 调用；Driver 返回/失败写回前再次校验 `dispatch_token + lease_epoch`，失败重试/标记 failed。
- 崩溃对账：对 `dispatching/running` 的旧 session 先按 metadata（job_id/attempt/dispatch_token）查/中断/确认终态，再重派新 Job；禁止并行双活 worker；at-least-once 语义与幂等键（`job_id:attempt`）写入 sidde-effect/证据。

### 5.3 控制面语义

- `scheduler pause`：停止新派发（含 resuming/重试），running/dispatching/verifying/held 监控与审批继续；queued 保留。
- `scheduler drain`：停止新派发，等待 running/dispatching/verifying 自然结束/超时，并等待 waiting_approval/needs_input 结束或按显式策略失败（held TTL 到期）；完成后进入 paused，发通知。
- `resume` 恢复派发+对账；`project pause/resume` 仅影响该项目派发。
- `job cancel`：queued→cancelled；非终态→cancelling→协作中断+硬超时→cancelled（失败保留 failed 原因）；`job retry` 仅终态 failed/cancelled 生成新 Job；`job promote` 仅 queued；`task` 控制在权限矩阵约束下级联。
- 控制操作全部写事件（actor/verb/reason/结果）；被拒操作写拒绝事件并返回明确错误码。

### 5.4 思考档位策略（按工作类型）

- **Job 类型到 profile**（`effort_profiles`）：
  - `planning` / `review`：默认偏好链 `["high", "xhigh", "medium", "default"]`（优先 `high`；模型无 high 时按链降级；`default` 表示不传 variant）。
  - `execution`（OpenSpec 设计已定稿的确定性实施）：默认 `["low", "minimal", "none", "default"]`（优先 low；支持关闭/minimal 的模型可降档，最后回退模型默认）。
  - `debug`（BUG/门禁失败/未知排查）：默认 `["default", "medium", "high"]`。
  - 任务/Job 可显式 `requested_effort` 覆盖 profile；`loop-project.toml`/`scheduler.toml` 可覆盖 profiles；`strict_effort=true` 且无可用档位 → 拒绝派发/失败 `E_EFFORT_UNAVAILABLE`。
- **解析与落盘**：模型来自 `Model.Info`（含 `variants`）；解析步骤：请求 profile 偏好链 → 仅选择模型 `variants` 中存在的 variant ID（`default`/缺失视为不传 variant）→ 写入 Job `worker_model_ref`（`provider/model#variant`）、`requested_effort`、`resolved_effort`、`effort_resolution_reason`；新建/恢复 session 用该 snapshot；失败重派新 Job 重新解析（模型/版本可能变化）。不静默把不支持档位当成功，事件/摘要/状态显示 requested vs resolved。
- **模型继承防呆（存量兼容）**：未显式指定 `model` 时继承最近非 workloop 会话；若其模型是 `opencode/*-free` 且宿主可用模型中存在 `opencode-go/<去-free>` 对应模型（工作区 Go 已开通时 free 模型会返回 `FreeLimitGoActiveError`），自动升级到对应 Go 模型并仅保留受支持的 variant；若最近会话全是 free 且 Go 可用则回退首个可用 Go 文本模型；无可用模型信息时保持旧语义。显式 `task.model` 永远优先。
- **主会话/评审角色**：主 agent 不直接实施；OpenSpec planning/review 阶段默认建议 high 档（评审角色配置/skill 提示+可在 OpenSpec apply 前由主会话保持 high）；应用时主会话只调度/查询，不消耗实施思考。主会话不强行修改用户当前会话模型，但提供策略建议与记录。

## 6. 审批、needs_input 与资源配额

### 6.1 统一事务 repository 与唤醒

- `HarnessRepository` 基于 `harness.db` 单连接提供 `BEGIN IMMEDIATE` 组合事务，覆盖规范化表 + `harness_state`（KV approvals/notify）+ `harness_lease`；禁止在 StorageDomain 自动提交外对多 key 状态承诺原子。
- 任何状态迁移、approval 记录创建/决策/过期、Job 等待/恢复、事件、wakeup 写在同一事务；事务外只做不可回滚的 RPC/Driver 调用，失败通过补偿/重试/对账处理。
- 跨进程唤醒：写 `scheduler_wakeups(id, project_directory, target, created_at, consumed_at)`；Location Dispatcher 以 1s 短轮询 wakeup 或周期 `reconcile_interval_ms` 对账；事件驱动延迟 SLA：状态提交后 ≤ `reconcile_interval_ms` 被目标进程处理，同进程立即唤醒。
- 审批过期单一钟：审批记录 `expiresAt` 由现有 policy TTL 决定；Job `waiting_approval` 租约/过期跟随同一 `approval.expiresAt`，`expire` 扫描由 leader/事务原子处理；过期与 approve 竞争由唯一状态迁移约束恰好一个终态（`approval_decided` 校验 current.status=pending）。

### 6.2 双闸门状态迁移

- Task 准入命中 human_stop/风险：Task 创建即 `manual_blocked`/queued 过滤，写事件与通知；候选级不阻塞其它 Job。
- worker 执行中 tool hook 命中闸门：
  1. 同一事务创建/复用 approval（记录 `jobId/taskCode/sessionID`）+ 将 Job `running→waiting_approval`（记录 approval_id、保留 session_ref、leaseExpiresAt=approval.expiresAt、WorkerInstance state=held、释放 running 占 held 配额）+ 写事件/wakeup。首版 held 配额超限规则固定为：工具调用被拒并使 Job 进入 `failed(worker_held_quota_exceeded)`，同时写 approval 关联记录与 attention 通知；不创建无配额记账的影子挂起会话（后续如要排队等配额需另立 change 与测试）。
  2. 事务提交后 Location Dispatcher 对 worker session 执行 `interrupt`（硬超时），确认会话暂停（超时记 `stalled` 并走恢复）；工具调用返回 `ToolFailure` 带 approvalId/解锁提示。
  3. 批准：同事务 approval approved + Job `waiting_approval→resuming`（保留 session_ref、优先级不重新排队竞争）+ wakeup；Dispatcher 在本地执行 resume prompt（幂等 token，检查 Job 仍为 resuming 且 token 匹配，防重复 prompt）；拒绝/过期/取消：同事务 Job `failed`/`cancelled` + WorkerInstance释放/interrupt + 事件/通知。
- 旧 approval 记录无 jobId：解码兼容返回，迁移/状态显示为 legacy；worker guard 继续禁止自批与受保护路径。

### 6.3 needs_input（仅在必要闸门问人；默认自动推进）

- **自动推进优先**：普通不确定/设计细节/可逆选择不得停下来问用户；workloop/Worker/OpenSpec planning 必须先采用安全、保守、可回滚的默认方案并在 Job `assumptions`/evidence 中记录理由与影响，继续实施；Verifier 失败则自动重试/规划修订；只有以下情况才允许进入 `needs_input`：命中不可自动决定的用户专属偏好/不可逆契约/缺少必须由用户提供的凭据或信息/无安全默认且可能造成破坏性后果/规划与既有规格根本冲突无法安全推断。
- `needs_input` 状态（与 waiting_approval 同级）：Payload 结构化 `{question, options?, safe_default?, context_refs, evidence, blocking_reason}`；worker 只能通过受控工具提交（需权限矩阵允许自己的 Job），提交后不能继续改代码（guard 对 needs_input 写入工具限制）；**其他 ready Task/项目继续调度，不得因一个 holding 任务暂停整个循环**。
- 资源与审批一致：保留会话现场、释放 running 槽、占 held_session 配额、租约/回答 TTL（默认 `needs_input_ttl_ms=3600000`）；用户主会话/主 agent 通过 `scheduler action=answer` 回答后 Job `needs_input→resuming` 同会话续作（token 幂等，防重复回答/重复 prompt）；超时/拒绝→`blocked`/`failed` 并通知；无答案时不得继续勾选 tasks/伪装推进。对可逆歧义要求记录 assumptions 并自动完成，不允许把 needs_input 当逃避默认路径。
- 规划 Job 产出需要变更/不清晰时同样优先在 change 工件记录 assumption 并自动校验；只有根本冲突/缺失用户信息才 needs_input，变更摘要异步通知不阻塞。

## 6.6 项目隔离不变量与长期 blocked/僵死自愈监控（实现落地补充）

### 6.6.1 项目隔离不变量（硬约束）

- 所有项目作用域数据/工具/查询必须经显式 `project_directory` 绑定的 scoped repository/store：root key 前缀 `harness/workloop/<encodeURIComponent(project_directory)>/...`，并对读取记录做 `payload.directory === scope.directory` 二次校验；不一致记录一律不返回/拒绝并审计，不能靠调用方自觉过滤。
- 禁止工具、TUI/RPC、observe、报告、脚本以“全库 raw scan”结果作为当前项目视图；全局调度 leader/维护只能使用全局元数据/配额/索引扫描做服务级操作，不得把别项目任务内容投影进当前项目 UI/工具/通知；跨项目负向测试（同 storage 两项目、伪造跨目录 key、同名 code）为强制门禁。
- 当前 `harness.db` 虽为全局单库，但项目数据逻辑严格分区；任何新表/索引必须包含 `project_directory` 并做组合唯一/查询约束（见 §8.1）。所有项目状态报告/评审记录必须按当前项目 scope 输出，禁止全库 raw dump 误报他项目任务。

### 6.6.2 失败归因与 blocked 自愈（解决长期 blocked，不只报告）

- 失败分类 `FailureKind`：`task`（内容/验证失败，消耗 attempts/maxAttempts）与 `environment`（模型路由/凭据/配额/网络/服务不可用）与 `worker`/`approval` 分离。
- 环境失败不消耗任务内容 attempts 预算（归还本次 claim），使用独立 `infraFailures` + 指数退避（默认 15s→30s→…封顶 30m，有 `retryAfterMs` 时取较大值）；达到上限后写 `blockedKind=environment` + `blockedRetryAt`（5m 起指数退避封顶 6h），发 warning 通知说明会自动重试，不进入永久死信。
- Blocked monitor（每 tick）：扫描 blocked 任务；legacy 无 `blockedKind` 的阻塞若归因环境（如 `OpenCode Go is active` / model/provider/credential 错误）自动转 environment、归还 attempts 并立即重排；到期 environment blocked 自动 requeue 探测重试，直到环境恢复任务完成或产生新的明确失败证据；manual retry 重置 infra/blocked 字段。task/worker/approval blocked 保留结构化原因，供人工/后续恢复；目标确保任务最终完成而非停在报告。
- 僵死探针：worker `active` 不代表有进展；探针计算 `progressKey`（消息数/末条类型/序列化长度，不存正文）+ `lastProgressAt`；同指纹超过 `progressStallMs`（默认 15m 且不超过 roundDeadline/3）判 `stalled`，进入续作/重派状态机，不允许一直“active”假活；新指纹刷新进度时间。测试覆盖进度不变判僵死、进度变化保持 active、环境失败不耗尽内容 attempts、blocked monitor 退避有界（`test/isolation.test.ts`、`test/blocked-monitor.test.ts`）。

## 7. OpenSpec 集成（单一真源 + 断点续作 + apply 路由）

### 7.1 单一真源与初始化

- 官方 `openspec` CLI（锁定版本 2.3.0 或项目声明版本）是 `validate/status/instructions apply/archive` 的权威判据；原生 TS 模块通过异步 `execFile` 调用 CLI JSON 并记录版本/退出码/输出哈希，失败/不可用 fail-closed（`E_OPENSPEC_CLI_MISSING|E_OPENSPEC_INVALID`），不自行重写 schema/validate/spec merge。
- 原生 TS `OpenSpecAdapter` 职责：定位 `planningHome/changeRoot`（支持 CLI 返回的 store/schema 路径）、解析 CLI JSON 进度/contextFiles/lifecycle、维护 DB change/checkpoint/outbox/文件锁 CAS/路径 guard/上下文裁剪（保留完整 contextFiles 引用与 sourcePath/line 校验证据）、调用 CLI validate/archive 并记录 journal；契约测试固定 CLI 输出 fixtures（含多 schema/store 样本，不支持时给出可行动错误/降级手动 apply）。
- 本仓 OpenSpec 初始化是**独立前置 change**（`WL-SCHED-OPENSPEC-INIT`），先列出将创建/覆盖文件与门禁清单（`openspec init --tools` 与 `.opencode/skills`/`AGENTS.md`/doc registry/双视图关系），不捆绑在调度内核 change 内；仓库 OpenSpec 根创建后再以独立 change 管理调度设计/实施。
- 路径边界：Scheduler/适配模块对项目目录的写入是既有“不写项目目录”不变量的**显式受限例外**：仅 `openspec/changes/<name>/**` 受控文件与归档过程；每次写入前备份/记录 old/new hash 与事件，scheduler 自身也走同一文件锁/CAS；执行 worker 在隔离工作区/路径 guard 下实施业务代码（见 §7.4）。

### 7.2 Task/Change/Job 与 checkpoint/outbox

- **粒度**：Task 绑定 1 个 change；执行 Job = `nextUncheckedTask`（item 级）；同一 `(project, change)` 同时最多一个活跃 Task/Job（DB `active_lock_key` 部分唯一索引强制；planning 与 execution 也互斥同一 change）。无 change 的 `bug/ops` Task 使用 `mode=task` 整 Task 一个 Job（旧 brief+pipeline 语义），不得调用 nextUncheckedTask。
- **双 revision/单真源**：
  - DB 是执行进度唯一真源：`task_checkpoints(change, item_id/text_hash, state, job_id, evidence, applied)`；`tasks.md` 是可重建投影。
  - `spec_revision` 由规划工件（proposal/specs delta/design + tasks 文本规范化排除 checkbox 标记）变化触发；`progress_revision` 由 checkbox/applied 状态变化触发。Job 幂等键使用 `spec_revision + spec_hash_excluding_progress`，避免勾选进度变化误触发 replan/取消。
  - Verifier pass 与 Job `verifying→succeeded` + 写 `pending_writes(outbox)` 同事务；outbox applier 在文件操作锁内按 item 文本+hash 定位（不依赖行号），先校验当前文件 `pre_hash`（不符 `E_OPENSPEC_STALE`，不覆盖并按文本锚点重对账/告警）；写 temp + 原子 rename + 双写 journal；崩溃恢复重放未 applied outbox（已存在 `[x]` 且文本匹配视为已应用）；DB 领先文件补写，文件领先 DB 标异常重验，不直接跳过未验证项。
- **Job 续作/重入**：每次执行 Job 取当前 DB checkpoint 的下一未完成 item；失败/重入保持 item 未完成，重试同 item（新 Job，`parent_job_id`）；contextFiles 使用官方 CLI 结果并保留 sourcePath/line 校验，裁剪必须留证（不能在未读关键 context 下猜）。
- **项级验收**：pipeline Verifier 是项目级检查，不能替代单个 tasks 项验收；每个 item 必须有可机械判定的验收契约（来自 OpenSpec item 的可执行断言/pipeline 映射/文件证据），无法自动验证时 item 完成后进入 `needs_input`/人工确认，不得仅凭项目检查 pass 自动勾选/归档。

### 7.3 planning Job、apply 路由与主会话隔离

- **主会话入口**：OpenSpec apply skill/命令调用 `scheduler action=openspec_apply`：
  - 参数：`project_directory`、`change`、`scope: next|first_n|all`（默认 all）、`n?`、`wait?: boolean`（默认 false）、`wait_timeout_ms?`；返回 `{task_id, task_code, change, mode, reused, jobs:[{id,state,item?}], handle}`；默认异步立即返回真实状态；`wait=true` 等待终态/超时返回真实状态/证据摘要，不伪造完成。
  - 幂等：按 `(project, change, spec_revision/hash_excluding_progress)` 复用活跃/待执行 Task；spec 变化取消未派发旧 Job 并新建/重新规划；已归档拒绝；并发 apply 由 DB 事务串行化返回同一句柄。
  - 缺失/不全/规划变更：创建/复用 `planning` Job（job_kind=planning，请求 high effort），只允许操作 `openspec/changes/<name>/` 规划工件；CLI validate 通过后才转为 execution；planning 只能写受控变更路径，路径 guard/命令白名单机械强制。
  - 同会话续作选项：`scope=next/first_n/all`；连续成功项可配置同 WorkerInstance/Session 续作（`execution_session_reuse=true` 时成功项后复用 session，但失败/审批/needs_input/verifier fail 强制新 Job/session 或按状态恢复）。
- **主会话 guard（防绕过）**：
  - 绑定 `dispatcher_root_session_id` + `project_directory`；子会话沿 parentID 链继承 root（DB 持久化，插件重启恢复）。
  - 活跃 Task 集合由单一常量 `ACTIVE_TASK_STATES`/active_lock 决定（含 queued/planning/dispatching/running/stalled/resuming/waiting_approval/needs_input/verifying/cancelling）；期间主会话工具策略 deny-by-default：只允许只读查询工具（read/glob/grep/list）、调度/查询/审批/通知/observe 工具与 `scheduler` 只读/answer/takeover/cancel 受限动作；写文件/编辑/补丁、shell/execute 全部拒绝（含 `python -c`/`git checkout`/管道/子进程/OpenSpec CLI 修改），返回 `E_MAIN_SESSION_ROUTED_TO_WORKLOOP` 并附解锁动作（`scheduler action=takeover task=<code>` 或 `task pause/cancel`）与当前占用摘要；拒绝写事件。
  - `takeover`：暂停绑定 Task（保留现场/checkpoint）、释放主会话 guard、通知；`resume` 重新绑定并恢复 guard；严格权限矩阵见 §9。
  - 主 agent 仅做入队、查询/汇报、审批/回答、takeover；不直接改代码、不自己执行实施阶段。

### 7.4 自动归档与 closure 前置

- 全部 item 验收通过 + Verifier pass → Task/Change `ready_to_archive`；自动归档前机械执行闭包 gate 列表：官方 OpenSpec `validate --strict --json`、`openspec` archive 前置/官方归档流程（或固定版本 CLI/归档 skill 所需步骤）、项目 closure 检查（doc-freshness registry、living 双视图同步检查、相关门禁脚本退出码 0）；每步写 archive journal/事件。
- 全部通过且 `auto_archive=true`（默认）→ `archiving`（DB 锁 + 文件锁，备份旧 specs/change、每步幂等可重放）→ 成功移动 archive/同步主 specs → `archived` + Task `done` + 通知；任一步失败/工具缺失/前置未满足 → `archive_failed`（保留备份/journal，通知待处理，不伪装 done；可 `scheduler action=openspec_archive` 重试/人工接管）。
- 自动归档仅限受控 OpenSpec 路径，需工作区/分支策略检查（脏工作区/非允许分支按配置拒绝或产出 pending diff，不静默覆盖）；后续改动必须新建 change/Task。

## 8. 存储、迁移与事件

### 8.1 规范化 schema（DDL 在 Phase 1 冻结并测试）

表（全部 `harness.db`，TEXT id、INTEGER epoch ms、CHECK 枚举、必要索引/部分唯一索引）：

- `tasks`（含 control_state、spec_revision、progress_revision、openspec_change、active_lock_key 唯一索引 WHERE active_lock_key IS NOT NULL）
- `task_dependencies`（task_id, depends_on_task_id，唯一约束 + 环检测事务）
- `task_revisions`（task_id, revision, spec_snapshot_json, hash_excluding_progress, created_at）
- `jobs`（全生命周期字段、job_kind/mode、state CHECK、dispatch_token/lease_epoch、openspec item 字段、worker model/effort 字段、active_job_key 部分唯一索引 WHERE 活跃/active_job_key IS NOT NULL、索引 (state, available_at, priority_effective)、(project_directory,state)、(task_id,created_at)、(worker_id,state)、(openspec_change,state)）
- `workers`（WorkerInstance 字段，held/running 状态，索引 driver/state、project/state）
- `changes`（project_directory+name unique，state、spec_revision、progress_revision、artifact_hash_excluding_progress、archive_journal_json、active_lock_key）
- `task_checkpoints`、`pending_writes`（outbox：change/item/text_hash/pre_hash/post_hash/state/applied_at）
- `scheduler_events`（append-only：ts、project_directory、task_id、job_id、worker_id、kind、actor、reason、payload_json；索引 ts/project/task/job）
- `scheduler_wakeups`（target/project/created_at/consumed_at，短轮询消费）
- `harness_lease`（复用，新增 `scheduler:leader:*`、worker/job dispatch 等 key）
- 审批/通知：保留 `harness_state` KV，但所有调度相关读写通过 `HarnessRepository` 单事务；approval 解码兼容新增 `jobId` 可选字段；通知按项目前缀。
- 索引/约束通过部分唯一索引保证：同 `(project,change)` 活跃 Task 唯一、同 Task 活跃 Job 唯一、同 change 单活跃 Job/planning 互斥；active 集合来自单一常量源 SQL。

### 8.2 迁移 v2→v3 与回滚

- 迁移前 barrier：停止旧 tick（服务停或 global flag）、等待 running/lease 排空（或显式强制停并记录），获取迁移锁；记录 legacy lease 状态；预迁移 `VACUUM INTO` 备份 + quick_check + 迁移报告。
- 映射表（旧 Task status/字段 → 新表）：
  - pending→tasks(control=active)+queued legacy Job 或 task mode Job（按可用/依赖）；running→tasks + `stalled` Job（保留 session_ref/lease evidence 供恢复）；done→tasks(done)+历史 Job(succeeded)（evidence/session 快照）；blocked→tasks(manual_blocked)+历史 Job(failed)；cancelled→tasks(cancel_requested/cancelled)+历史 Job(cancelled)；skipped→tasks skipped 物化+历史 Job(failed reason upstream)；attempts/evidence/maxAttempts/model/origin/candidate 映射到 task_revisions/jobs。
  - attempts>0 无 evidence、有 session 无终态等边界按表映射并写迁移报告；非法 JSON/记录跳过并输出 `migration_report`（表/日志/事件含 skipped key+错误计数），不以“部分成功”伪装全量成功。
- 迁移在单事务 + 幂等标记（legacy key 前缀/migration_id）；中断重入测试；v1→v3、v2→v3 fixture、损坏/备份恢复、跳过报告断言。
- **回滚真实协议**：v3 是单向版本，v2 代码拒绝打开 v3；提供 `v3→v2` 导出降级工具（停写入→导出当前 tasks/jobs 状态/证据回写 v2-compatible harness_state keys→降 `user_version=2`→保留 v3 备份；明确不可导出字段：events/workers/checkpoints 等），并用测试验证 v2 reader fixture 可读取导出的任务；或灾难恢复用 premigrate 备份（声明丢失窗口：迁移后新数据）。旧 key 在 v3 prune 中显式跳过，直到 contract 版本清理。
- 旧 `pruneHarnessState` 增加 legacy key 保护/版本判断测试。

### 8.3 事件与保留

- 状态表是恢复唯一真源；`scheduler_events` 仅 append-only 审计，不参与恢复；按 `(keep_days, keep_count)` 纯裁剪，不按活跃状态保护（无时间线空洞保护承诺）；心跳/probe 不写事件；事件写入与状态迁移同事务，失败整体回滚。
- 维护（备份/清理/裁剪/VACUUM）仅 leader 串行执行；写锁竞争需 benchmark/测试（多进程读写 busy_timeout）并记录指标；事件保留与 DB 备份恢复兼容。

## 9. 控制面、权限与 API

### 9.1 权限矩阵（actor × 操作）

| 操作 | Human 主会话 | Worker 会话 | Scheduler Leader | TUI |
|---|---|---|---|---|
| status/queue/workers/events/openspec_status | allow | allow（只读） | allow | read-only |
| openspec_apply | allow（绑 dispatcher guard） | deny | internal | deny（只读面板） |
| scheduler pause/resume/drain | allow（需确认/审批） | deny | internal | deny 或显式人工控件 |
| project pause/resume | allow | deny | internal | 可选显式人工 |
| job cancel/retry/promote | allow | 仅 cancel/answer 自己 Job；promote/retry deny | 仅内部策略 | 只读/显式人工 |
| task pause/resume/cancel/retry | allow | deny（仅 needs_input/answer 自己） | 内部 | 只读 |
| takeover / answer / approval decide | allow（answer/takeover 绑定会话/用户）；approval decide 不可 worker 自批 | deny（worker 不可 decide/takeover） | 内部校验 | 只读或显式人工 |
| openspec_archive | allow（人工/策略） | deny | auto archive gate 内部 | 只读 |

- `scheduler` 工具明确权限检查（actor 由平台 session/来源判定，DB 持久化绑定），不是简单加入 `HARNESS_TOOLS` 绕审批；worker guard 增加拒绝 worker 调用控制面（除自身 needs_input/answer/cancel self 允许项）、机械反向测试与事件审计。
- 控制动词定义唯一权威别名：`scheduler status` 默认单一入口（项目视图聚合 change 进度/队列/待你处理/引擎态）；用户面词汇固定：**change**（OpenSpec change）、**step N/M**（tasks.md 项）、**任务/Task**（workloop Task code）、**Job**仅内部/排障；控制操作写事件并返回明确错误码。

### 9.2 `scheduler` 工具动作

- 只读：`status`（真实进度摘要+JSON）、`wait`（显式等待终态/超时返回真实状态）、`queue`、`workers`、`events`、`openspec_status`、`todo`/`attention`（待你处理聚合）
- 控制：`pause/resume/drain`、`project pause/resume`、`job cancel/retry/promote`、`task pause/resume/cancel/retry`、`takeover`、`answer`、`approval_decide`（受限/审批）、`openspec_archive`
- apply：`openspec_apply`（见 §7.3）
- `workloop` 保留 Task/Job 查询、人工 add/retry/cancel（兼容旧动作，权限同矩阵）；TUI `/workloop` 扩展队列/worker/配额/change 进度/待你处理/事件尾部与全局状态指示。

## 10. 可观测性与用户进度感知（禁止后台黑盒）

- **主会话交付**：主 agent 调用 `openspec_apply`/`workloop add` 返回真实句柄与摘要（含 change/step/当前状态/查看方式），默认异步；`scheduler status/wait` 查询返回真实字段；不直接实施代码、不伪造完成。
- **三层通知模型**：
  1. **Actionable attention（即时）**：only 需人动作 — approval 待批/即将过期、`needs_input`、blocked/failed（含重试耗尽/approval denied/expired）、`archive_failed`、guard 拒绝/权限拒绝、heartbeat stale/租约过期、scheduler paused/drain complete；同步写 notify + 尽力 push + 待你处理聚合；去重/合并窗口 `notification_coalesce_ms=5000`，不得每拍重复。
  2. **变化摘要（coalesced）**：有活跃 Job 时默认每 `progress_digest_interval_ms=60000` 检查；仅当自上次摘要以来状态/阶段/进度/重试/队列位置发生实质变化才发一条（引擎/项目级一条，hash 去重）；空闲/paused/无活跃 Job 停发；异常（stale/审批/blocked）走 attention 即时；不自动注入 LLM 上下文。
  3. **全量审计**：`scheduler_events` + TUI events 供排障/审计，不作为用户推送噪音源。
- **摘要字段（真实来源）**：引擎状态（normal/paused/draining/leader epoch）、active/queued/held/waiting_approval/needs_input/blocked/failed 计数、change `x/y` 已应用项、当前 Job item/phase/attempt/retries/elapsed/queue 位置、最近事件、heartbeat age/lease remaining、requested/resolved effort；不输出无依据百分比/ETA。
- **TUI**：`/workloop` 面板（引擎/队列/待你处理/任务/changes/workers/phase/重试/心跳/配额/事件尾部/按需 pause/takeover 提示）；全局状态栏/提示区轻量指示（`active N`、`waiting approval N`、`needs input N`、`blocked/failed N`、引擎 paused）；异常 warning 样式；默认只读投影，不自动注入模型上下文。当前原生实现已落地：面板与侧边栏/prompt 状态栏展示 autonomy 有效状态/configError/心跳新鲜度/blockedKind/自动重试 ETA/未读通知/待审批；显式用户动作经 RPC `control`/`ack`/`decideApproval`（`t` retry、`x` cancel 先确认、`p` pause/resume autonomy、`a` ack all、`y/d` approve/deny、enter 打开 worker 会话），不自动修改项目锚点文件；`changed` 事件+周期轮询共享 `WorkloopFeed`；新通知基线后增量 toast、不重放历史、不每拍刷屏。
- **待你处理聚合**：统一投影列出 approval（含剩余 TTL）、needs_input、blocked/failed、archive_failed、guard/permission 拒绝、stale/heartbeat 异常；每项带 taskCode/change/step/原因/建议动作；支持从主会话 `scheduler attention` 查询与对应 answer/decide/retry/takeover。
- **可见性 SLA/指标**（可测）：
  - 状态迁移提交→DB 投影/query 可见 ≤5s（同进程事件立即）；跨进程处理 ≤reconcile_interval_ms(15s)；
  - actionable 异常在产生事务后 ≤1 个 reconcile 周期进入 notify/待你处理；push 失败保留 feed 且标记 push 状态（不伪装送达）；
  - 摘要：活动且状态有变化时每 60s ±5s 至多 1 条；状态未变时 0 条；空闲 0 条；不注入上下文（session context 不含 digest 断言）；
  - 指标基线：每活跃小时通知条数（去重后）、每 change 人工介入次数、guard 拒绝/误伤数、apply→首次可见进度延迟、stale/可观测事故数；记录到测试/观测报告。

## 10.5 `~/.ai` 内化、初始化与升级同步

### 10.5.1 内化与覆盖层

- **原生 TS 内核**：所有 workloop 运行时关键能力不得调用旧 `~/.ai/scripts/*.py|*.sh`；在 `packages/harness` 以 TS 模块实现并有单测：调度/autonomy/worker monitor/lease/heartbeat/approval/notify/observe/review 编排/记忆/文档查询/gates 相关（verify-loop/handoff/closure/ledger/event/card/long-run/freshness/budget/refs/review-evolution/mechanization/loop-heartbeat 等）。旧脚本仅作为旧项目/用户文件只读兼容，不再被原生主路径调用。
- **内嵌默认资产**：rules/agents/skills/templates/playbooks 等文本资产打包进 `default-bundle`；普通注册/查询优先读 `~/.ai` 覆盖层，缺失/不可读时回退内嵌默认（只读），以便无 `~/.ai` 部署也能运行且不依赖旧脚本。
- **新部署初始化**：`~/.ai` 不存在时插件启动（或 `harness sync/doctor`）自动创建仍需要的覆盖层目录/文件与 manifest；已被原生化且新部署不再需要的旧脚本/旧契约**不默认物化**，避免双真源；若文件系统只读/创建失败，记录 `E_AI_INIT_READONLY` 警告并继续使用内嵌默认，不阻塞内核。
- **已有 ~/.ai**：作为用户覆盖层与个人记忆；现有合法自定义内容保留；旧版本残留的 legacy 脚本不自动删除、标 legacy 只读提示。

### 10.5.2 三向合并与冲突/删除语义

- **状态目录**：`~/.ai/.harness/manifest.json`（schema_version、bundle_version=发布包版本、entries：path→{kind, default_hash, installed_hash, base_hash?, state: synced|auto_updated|user_modified|tombstone|pending_conflict, mode, updated_at}）、`~/.ai/.harness/pending/*.json`（冲突 diff/旧默认/新默认/用户 hash）、`~/.ai/.harness/backups/<stamp>/`、`~/.ai/.harness/lock`（owner/pid/expires_at，跨进程互斥；TTL 过期可回收）、`.harness/stale-temp cleanup`。
- **安全接管（无 manifest 的老部署）**：首次扫描已有文件：内容==当前默认则记 synced；不同则保留为用户版并记 user_modified baseline（不覆盖、不误报冲突）；缺失默认文件自动补齐；生成初始 manifest/报告；不删除任何已有文件。
- **有 manifest 的升级**：
  1. 新默认路径且本地缺失、非 tombstone → 自动新增（默认增强）并记 synced/auto_added，写事件/摘要；
  2. 本地 hash == manifest.installed_hash（未被用户改过）且新默认 hash 变化 → 先备份再原子更新并更新 manifest；
  3. 用户修改过（本地 hash != installed_hash）且新默认变化 → 保留用户文件，生成 `pending_conflict` + diff 文件 + 通知/待你处理，不自动覆盖；用户经 `harness action=resolve decision=accept-default|keep-user|apply-diff`（绑定 human 权限/worker 拒绝）处理，前后备份/事件；
  4. 用户修改过但默认未变 → 保留不动；
  5. 本地文件不存在且 manifest 曾安装默认 → 记录 `tombstone`（用户有意删除），后续同步不自动复活；`harness action=restore path` 可显式恢复，doctor 提示可恢复项；
  6. 新版本不再包含某默认文件（contract/废弃）→ 不自动删除用户已有文件，只标 legacy/deprecated 并在报告中提示；fresh init 不下发。
- **事务/回滚/并发**：所有写操作在 `.harness/lock` 文件锁下：计算计划 → 备份受影响文件（保留策略默认 10 份/30 天，自清理过期）→ temp 文件写入+rename → 原子更新 manifest/pending → 释放；失败回滚已改文件并保留原 manifest/备份；重复启动幂等（无变化不写盘）。多 Location/多进程同时启动由文件锁串行，后到者重读 manifest 并做幂等无操作；崩溃遗留锁按 TTL/内容回收。
- **doctor 健康检查/安全补齐**：manifest JSON/版本/hash 一致性、缺失目录、损坏 JSON/YAML frontmatter、失效引用、遗留 legacy/pending 状态、权限/只读；sync 可安全修复缺失目录/manifest 重建/清理过期 backups/temp/lock，不自动改用户正文；不可判定/冲突项保留并报告 `E_AI_*`（含 `E_AI_INIT_READONLY|E_AI_CONFLICT|E_AI_MANIFEST_CORRUPT|E_AI_LOCK_TIMEOUT` 等封闭错误码）。

### 10.5.3 用户入口

- 新增 `harness` 工具（及 CLI/命令等价）：`status`（版本/manifest/pending/tombstone/只读状态/摘要）、`doctor`（只读检查+计划+report）、`sync`（`dry_run` 可选；执行安全新增/未改默认更新/备份/manifest；返回 added/updated/conflicts/pending 清单）、`resolve`（逐项接受默认/保留用户/应用 diff，human 权限）、`restore`（恢复 tombstone 默认项）。
- 自动同步结果通过 notify 摘要/attention 呈现（新增默认/升级数量、冲突待处理、只读警告）；绝不静默改用户文件；`harness` 工具权限矩阵：worker 仅可 `status/doctor` 只读，`sync/resolve/restore` 仅 human/主会话（可按审批策略）。

## 10.6 存量影响与平滑演进（最高纪律二的执行规范）

- **每个 change/阶段必填「存量影响矩阵」**（评审前/实现前必须存在，缺项评审拒绝、阶段门禁失败）：
  1. 受影响存量对象：`harness.db`（schema/KV/任务/审批/通知/lease/心跳）、旧 `~/.ai` 文件/脚本/配置、旧插件与旧 tick、既有会话/worker、OpenSpec changes/specs、API/RPC/TUI 投影、环境变量/配置文件、运行中任务与证据；
  2. 兼容策略：读取兼容（旧数据/旧字段/旧解码/旧配置版本）、写入策略（扩展-收缩/双读/只读兼容/不双写）、默认值变更与影响；
  3. 迁移步骤：停机/排空（drain/quiesce）、备份校验、幂等迁移、迁移报告、失败回滚/降级/导出器、旧版本能否打开及数据丢失窗口；
  4. 灰度/上线：feature flag（release 默认关/本地开发可开，按仓库 flag 规则）、新旧引擎互斥、双跑禁止或如何防止、回滚开关；
  5. 观测与告警：迁移/兼容失败错误码、pending/legacy 状态、用户感知通知与 doctor 检查；
  6. 验证测试：旧数据/旧配置/旧 API/TUI fixture、迁移中断/重入、回滚演练、双跑互斥、兼容窗口到期清理测试。
- **兼容与废弃窗口**：旧任务/旧 KV/旧 `~/.ai` 脚本/旧 API 字段/旧 TUI 投影至少保留一个 minor 发布周期只读/兼容；在 README/合同/changelog 写显式废弃计划与迁移出口（导出器/命令/错误提示）；到期后以独立 change 清理并保留导出器，不得在同一次改动静默删除/覆盖。
- **默认上线方式**：新调度引擎/OpenSpec/同步等大改动均由 feature flag 控制（仓库 flag 规则：release 默认关闭、本地 dev 可开；opt-in 除外）；启用流程先 drain/quiesce + premigrate 校验备份 + 自动迁移/报告，旧路径只读保留可回退；任何阶段失败保持旧路径可用或显式阻断，不部分切换。
- **变更评审门禁**：设计/OpenSpec proposal 必须有上述矩阵章节；实现阶段验收必须含旧 fixture/迁移/回滚/双跑/flag 测试；没有影响矩阵/兼容方案/回滚测试的阶段不得标 done。

## 10.7 自动处理优先与最小打扰（最高纪律三的执行规范）

- **默认自动处理（不询问用户）**：
  - `~/.ai`：新部署初始化、缺失默认文件补齐、本地未改默认自动升级、manifest 重建、过期备份/temp/lock 清理、doctor 安全补齐、只读失败回退内嵌默认+状态标记；
  - 调度：标准优先级/老化降级、配额正常等待、失败退避重试、worker 探活/续作/重派、lease 接管、恢复对账、归档闭包 gate 通过后的自动归档、标准 effort 档位降级、观测投影/摘要生成；
  - 迁移/备份/清理/裁剪：备份校验、自动幂等迁移、回滚准备、VACUUM、事件保留裁剪；失败时保持旧路径可用并记录状态，不弹窗打断。
- **仅必要才打扰用户（attention 封闭集）**：
  1. 人机闸门审批（`approval` 待批/将过期/被拒/过期）；
  2. `needs_input`（worker 结构化问题/规划需确认/项级无法自动验收）；
  3. 用户修改过的 `~/.ai` 文件与新默认发生真实冲突（保留用户版，生成 pending diff，由用户决定是否接受默认/保留/应用 diff；不阻塞启动）；
  4. `blocked/failed` 重试耗尽、`approval_denied`、`archive_failed`、guard/permission 拒绝、held 配额超限等需人工决策；
  5. 引擎显式 paused/drain 完成、心跳 stale/租约异常等需要介入的健康事故；
  6. 用户显式发起的 `wait` 超时/验收结果需要确认。
- **不打扰的边界**：
  - 无交互启动（服务/插件/TUI 启动不 prompt）；`harness sync` 先自动执行安全计划，只有冲突/失败生成 pending/attention，不在启动时要求回答；
  - 同因提醒去重（相同 key/状态未变不重复发；`notification_coalesce_ms=5000` 合并；冷却/已确认不刷）；所有日常成功/进度只进 TUI/notify feed/事件（被动可查），默认不推送打断；
  - 60s 进度摘要在活动且内容变化时只写 TUI/notify feed 的普通条目（不占 attention、不默认强推）；push 仅用于 attention 类（若用户显式开启进度 push 才推送摘要）；
  - 用户无感知时数据仍完整：TUI 状态指示/`scheduler status`/`harness status/doctor` 可随时查看真实状态、pending 冲突、迁移报告、备份与事件；不把“无打扰”做成“黑盒/静默失败”。
- **验收**：模拟日常同步/迁移/重试/清理/正常恢复/标准 effort 降级全程 0 用户 prompt、0 attention 通知、启动不阻塞；只有注入 approval/needs_input/真实冲突/失败耗尽/健康事故才产生 attention；相同异常重复 tick 通知数不增长；所有自动动作有事件/报告可审计；失败或只读降级绝不静默吞错（写入 warning/error 状态与 doctor 可见）。

## 10.8 步步为营的切片与交付规范（最高纪律四的执行规范）

- **最小交付单元 = 一个可独立验收的 DAG 任务切片**：
  - 一个任务只解决一个可命名能力/迁移，过大必须拆成多个子任务（依赖列表显式声明），每个子任务自身满足本节全部出口条件；禁止一个任务里混入多个未完成能力。
  - 主流程只按 DAG ready 顺序推进（默认项目串行）；当前任务未通过出口门禁不得开始后继；并行仅允许独立且各自可运行验证的分支。
  - 实施前写清执行四元组：`deliverable`（交付物/用户可见行为）、`verify_commands`（可执行命令+期望退出码）、`evaluation`（客观评价指标/对比/证据）、`rollback`（feature flag 关/备份/回滚命令/旧路径兼容）；缺少任一项不得开始/标 done。
- **每一步都必须可运行**：
  - 不得停留在 schema-only/interface-only/stub：每个切片要落地到真实可运行入口（插件工具/CLI/`harness doctor`/调度循环/迁移命令/测试 harness），feature flag 关闭时旧行为不变且可运行；开启时新行为可运行（至少 `doctor`/smoke/test 可触发并产出真实结果）。
  - 需要用到的接口与 fake driver/contract test 在同一 slice 内完成，不把未接线代码留到后续；暂未暴露给用户的能力至少有内部可运行测试入口和可观测状态，不伪装成生产可用。
- **每一步都必须可验证**：
  - 阶段门禁命令（如 `cd packages/harness && bun test && bun run typecheck:tsc`，以及该 slice 新增的 doctor/smoke/迁移测试）全部退出码 0；
  - 同时包含反向样本（故意违规/损坏/并发/故障注入必须被拒或显式失败）、旧数据/旧行为回归、feature flag 关/开两条路径、rollback/migration 测试；
  - 不用"跑通了/模型自述完成"替代证据；流水线 `dev/test/doc` 证据、命令输出、日志路径与实际断言必须可复现。
- **每一步都必须可评价**：
  - 实施前定义可量化/可复现的评价判据（功能断言、性能/延迟/内存前后对比、迁移计数、通知/打扰计数、可观测 SLA、用户可见行为变化等），完成后产出评价结果（测试输出/benchmark/doctor report/指标基线），不达标回退或不进下一步；
  - 每个 slice 更新文档/changelog/废弃窗口（doc-freshness 登记门禁），并记录本步存量影响/兼容/迁移/回滚/灰度/遗留风险（最高纪律二）；新增后续事项登记为独立 pending/task，不藏在主路径。
- **每步发布与回退**：每步可独立提交/部署/回滚（feature flag 默认遵循仓库规则关闭 release，本地/测试可开）；部署前校验备份/迁移/旧路径只读兼容；回滚命令/测试在同一 slice 交付并演练通过；不允许"只能前进不能退回"的步骤。
- **交付证据包**：每个任务完成时产出可审计证据（命令+退出码+日志/报告路径+指标+diff摘要+flag/回滚验证+存量影响矩阵），存入 workloop evidence/评审记录；缺证据即视为未完成，不得进入下一 DAG 节点。

## 10.9 沙箱开发态/运行态分离（交付验证要求）

- **开发态沙箱**：保留现有 `/work` 源码挂载/热缓存用于编码、构建、单测、pack；可读写源码与缓存，允许快速迭代。
- **运行态沙箱**：保持纯净隔离：只安装已打好的交付成品包（npm tarball + postinstall），不带源码 bind mount、不带开发快照/未发布文件/自定义缓存；使用隔离 HOME/XDG/数据库/服务端口；从空用户目录或模拟的存量用户状态（无 `~/.ai`、旧 manifest/旧脚本、自定义冲突、旧 DB/task、旧配置）启动，模拟真实用户部署与升级/回滚。
- **交付验证矩阵**：每个交付版本必须在运行态沙箱验证：全新安装初始化、存量升级/三向合并/冲突/tombstone/只读、迁移/回滚/导出、调度/worker/审批/OpenSpec/档位/可观测（含周期摘要/SLA）、性能基线（启动耗时、调度调度延迟、吞吐、内存/SQLite 体积/事件量、通知噪音）、安全反向样本（guard/fence/权限/路径/子会话/命令注入/秘密脱敏）、资源清理/备份恢复；结果产出可复现报告与退出码，未通过不得 deploy/交付。
- **边界**：运行态沙箱不得写宿主真实用户目录/服务/数据库；测试结束自清理；mock provider 仅验证编排不验证模型质量，需另列真实模型抽检项。

## 11. 非目标与剩余风险

- 不做多主机分布式 SQLite/网络文件系统队列；首版单机本地 `harness.db`（与独立库定位一致）。
- 不在调度事件循环内执行同步长任务/Verifier；RUNTIME-ISOLATION 必须先行。
- 不做运行中抢占；非抢占有明确头阻塞跳过规则。
- 不把审批/通知迁出 `harness_state`（通过同 DB 单事务 repository 解决原子性；后续统一迁表另评估）。
- 不做 OpenSpec 全量重写；官方 CLI 为校验/归档真源，原生只做流程/状态/锁/投影。
- 不提供无依据 ETA/百分比；不接受“后台跑着但用户无感知”。
- 剩余风险：SQLite 单写者热点（需短事务/事件限流/benchmark）、OpenSpec CLI 版本/compat 变更（锁定版本+契约 fixtures）、旧版本升级/回滚数据丢失窗口（导出器+测试缓解）、executor 串行/公平度调参（测试向量+配置可调）。

## 12. 验收判据与测试策略（可机械执行）

### 12.1 参数/配置验收（Phase 1）

- 测试命令（包内）：`cd packages/harness && bun test && bun run typecheck:tsc`；core：`cd packages/core && bun run typecheck:tsc`；沙箱/全量按仓库现有脚本。
- 必须覆盖：`scheduler.toml` 全键默认/类型/上下界/重复键/未知键；首次缺失原子创建模板且已有不覆盖；损坏/只读失败显式错误；项目覆盖边界；`loop-project.toml` schema_version 兼容迁移；老化公式边界（wait=0/aging_ms-1/aging_ms/多步/cap/≥90 band）固定时钟向量。
- 状态机迁移矩阵测试：每个 Job 状态 × 合法/非法触发（含 dispatching/verifying/waiting_approval/needs_input 崩溃、租约过期、取消、审批过期、session 丢失、Driver 失败、Verifier unknown/fail/pass）断言目标态+事件+无条件非法迁移拒绝；状态机无死状态/每个非终态有超时恢复边。
- Task 投影真值表表驱动测试：control_state × active Job states × DAG/skip × change/archive/revision 组合全部断言唯一展示态。

### 12.2 并发/崩溃/at-least-once 反向样本

- 真实多进程（spawn 子进程独立 SQLite 连接）并发认领 N 次恰好 1 owner、SQLITE_BUSY 退避不丢迁移；SIGKILL/暂停旧进程→租约过期接管→旧进程恢复写回被拒（`E_SCHEDULER_FENCED`/`E_JOB_FENCED`，状态/事件无变化）；旧 worker session 未确认终止前不得新建第二个执行 session；驱动/审批/Verifier 并发竞争恰好一个终态。
- 孤儿会话注入测试：dispatch 事务提交后/创建 session 后/prompt 后崩溃窗口；恢复按 metadata 查询/中断/续作，无并行双活；重复 prompt/resume 幂等 token 断言。
- 配额/held 测试：running+held 计数公式、waiting_approval/needs_input 释放 running 占 held、超限行为、drain 等待/失败路径、公平老化/项目轮转/头阻塞跳过。
- 故障注入点：claim 前/后，dispatch 前/后，session 创建前/后，prompt 前/后，verifier 前后，tasks.md outbox 前/后，archive 每步，DB 备份/损坏恢复；每点断言恢复后不重复成功/不丢证据/不假完成。

### 12.3 审批/权威/OpenSpec/Guard

- 审批：approve/deny/expire/cancel 两两并发恰好一个终态；批准后同 session_ref 恢复且 session create 计数=1；旧无 jobId 记录解码兼容；TTL 单一来源与过期延迟上界（≤1 reconcile）测试。
- Verifier：FakeDriver 返回 `{ok:true,detail:"done"}` 不产生 succeeded；Verifier fail/unknown（上限 2）不 succeeded；证据 sha256 篡改/越界路径拒绝；pipeline 缺失/空阶段/全 unknown 规则断言。
- OpenSpec：官方 CLI JSON fixtures（含版本/多 schema/store 不支持显式错误）；validate/archive 委托与命令失败 fail-closed；tasks.md checkpoint/outbox 崩溃窗口（DB 先写/文件先写/并发编辑/行号漂移/重复项/CAS 失败）恢复断言；自动归档闭包 gate 失败→archive_failed 不 done；scope next/first_n/all + 同会话续作/强制新会话路径；change 互斥唯一索引并发 apply 幂等。
- 主会话 guard 反向样本：写工具/编辑/补丁/shell（python -c、重定向、git checkout、openspec CLI 修改）/subagent 子会话/插件重启后均被拒并返回解锁提示与事件；takeover 后写可用、resume 后再次被拒；只读工具/调度查询/审批仍可用。
- 迁移：v1→v3、v2→v3 fixture 全状态映射、非法记录跳过报告计数、中断幂等重入、premigrate 备份恢复/v3→v2 导出器测试（v2 reader fixture 可读取）、旧 key prune 保护。

### 12.4 用户可观测/体验验收（SLO）

- 故障注入：长任务/停滞/heartbeat stale/重试耗尽/审批挂起/needs_input/guard 拒绝/archive_failed/引擎 paused 必须在规定时限内出现在 notify/TUI/待你处理（SLA 见 §10）；断言 session context 无 digest 注入；push 失败不标成功；摘要时钟注入测试（59.9s/60s、无变化 0 条、空闲 0 条）。
- 指标基线：每活跃小时通知上限（去重后默认 ≤ 状态变化数 + 10，具体阈值写入测试可调）；apply→首次可见进度 ≤2s（同进程）/≤reconcile 周期（跨进程）；guard 误伤样本（允许工具全部放行）为 0；E2E mock provider 覆盖慢/卡/崩溃/审批/回答/恢复 + 双 Location 跨项目派发/通知/TUI 投影。

### 12.6 `~/.ai` 内化/同步验收

- 新部署无 `~/.ai`：初始化仅物化覆盖层（不含旧脚本），manifest/目录/文件 hash 正确；`~/.ai` 不存在且目录只读：进程继续运行、使用内嵌默认、输出 `E_AI_INIT_READONLY` 警告/通知，不崩溃。
- 老部署无 manifest：已有相同默认记 synced、不同文件保持用户版且不误报冲突、缺失默认补齐；重复启动 0 写入（幂等）。
- 有 manifest 升级：缺失自动补；未改默认自动更新（备份可回滚）；用户修改+默认变化保留用户并生成 pending_conflict/diff/通知且不覆盖；resolve 三选项状态/manifest 正确；tombstone 不复活，restore 恢复；废弃默认不自动删用户文件且 fresh init 不下发。
- 并发/故障：两个子进程并发 sync 恰好一个执行、其余幂等无破坏；写 temp 中崩溃/中断后重启恢复并清理过期 temp；损坏 manifest 可检测/备份重建；备份保留/清理策略断言。
- doctor 报告覆盖缺失目录/坏 JSON/YAML/失效引用/legacy/pending/权限并给出封闭错误码；安全补齐不改用户正文。
- 内化约束：workloop 原生路径不执行 `~/.ai/scripts/loop-tick.py`、`verify-loop.sh` 等旧脚本（通过调用拦截/静态扫描断言），旧脚本仅只读兼容。

### 12.7 存量影响与平滑演进验收（最高纪律二）

- 每个阶段/change 交付物包含「存量影响矩阵」并经过检查（缺矩阵/兼容/滚动/回滚/测试任一项 → 门禁失败）；字段包括受影响对象、兼容策略、迁移/回滚、flag 灰度、观测、旧 fixture 测试。
- 必测：旧 schema/KV/配置解压兼容、旧任务/审批/通知/TUI/API 读路径、旧 `~/.ai` 缺失/改过/老部署；迁移中断重入与备份回滚；导出器降级后旧 reader 可读；新旧 tick/引擎双跑互斥；feature flag 关闭路径、开启迁移、失败自动阻断/回退；兼容窗口/废弃提示与到期清理独立 change 记录。
- 文档：changelog/README/合同写明废弃窗口与迁移命令；界面/通知显示 legacy/pending/迁移报告，不静默；无数据静默丢失。

### 12.8 最小打扰/自动处理验收

- 日常场景（新/老 `~/.ai` 同步、未改默认升级、迁移/备份/清理、失败退避重试、worker 续作/重派、恢复对账、标准 effort 降级、tick 心跳）全程：0 交互 prompt、0 attention 通知、启动不阻塞、无重复提醒；事件/状态/TUI 可审计。
- 仅封闭 attention 集触发打扰；同一事件多拍重复 tick 不重复通知（去重窗口/状态不变不重发）；进度摘要默认只写被动 feed/TUI，除非用户显式开启 push。
- 失败/不可判定/只读/冲突不静默：生成明确状态/错误码/doctor 报告/pending；不覆盖用户文件；降级仍运行但可查。

### 12.9 步步为营交付门禁验收

- 每个 DAG 任务完成后必须提供：可运行入口演示/命令（flag 关/开各一次）、自动测试+反向样本+旧回归+回滚/迁移测试全部通过、客观评价结果（指标/报告）、文档/废弃计划更新、存量影响矩阵、feature flag/回滚演练记录。
- 缺少任一项（含 `verify_commands`/`evaluation`/`rollback`/`deliverable` 任一为空，或存在未接线 stub/placeholder/未运行分支）→ 该步不得标 done，后继任务不得开始；门禁由任务 brief/evidence schema 与流水线检查机械判定。
- 多能力任务若无法在一个小切片内同时满足可运行/可验证/可评价/可回滚 → 必须拆分为子任务并更新 DAG 依赖。

### 12.5 测试组合裁剪与阶段门禁

- 完整状态迁移矩阵 + 控制动作×活跃状态成对组合（pairwise 工具生成/固定 seed 矩阵）；排序/老化/公平属性测试（注入时钟+固定种子）；OpenSpec 变更类型/模式矩阵（change mode vs task mode、feature/refactor/contract/bug/ops/unknown）；Driver=fake（所有内核/恢复测试）与 SessionDriver（E2E 少量）分离。
- 每阶段完成判据：`bun test`（含新增反向样本，不能 0 新增断言通过）+ `typecheck:tsc` + 对应门禁/脚本退出码 0；迁移阶段必须含 v2→v3/中断/回滚测试；RUNTIME-ISOLATION 必须含“长同步阻塞期间调度心跳/他项目取消延迟”注入测试；每个阶段留日志/证据路径。
- 风险→测试追踪表：§11 每条风险映射到 §12.1-12.5 测试编号；E2E 前完成所有反向样本与故障注入。

## 13. 非目标

- 不做多主机分布式 SQLite/跨机 broker；不做运行中抢占；不做官方数据库 schema/migration 变更；不做 OpenSpec 解析/合并全量重写；不自动注入观测报告到 LLM 上下文；不返回无依据完成/ETA/百分比。

## 14. 分阶段 DAG 任务（修订）

前置独立 change：**WL-SCHED-OPENSPEC-INIT**（本仓初始化 OpenSpec 根，列出写入/覆盖文件/门禁/双视图关系后再执行，不捆绑调度内核）。

1. **WL-SCHED-AI-INTERNALIZE**：把工作循环关键 `~/.ai` 能力原生化 TS（verify-loop/handoff/closure/ledger/event/card/long-run/gates 相关等；旧 Python/shell 不参与主路径）、内嵌默认资产只读回退、新部署默认树不再物化旧脚本、兼容旧残留 legacy、测试调用拦截/静态断言。
2. **WL-SCHED-AI-SYNC**：`~/.ai/.harness` manifest/备份/锁/pending、新部署初始化、老部署安全接管、缺失自动补/未改自动升/用户改冲突保留询问、tombstone/restore、doctor 检查+安全补齐、只读失败回退内嵌默认+警告、`harness` 工具 doctor/sync/status/resolve/restore、多进程并发/崩溃恢复/幂等测试。
3. **WL-SCHED-SCHEMA**：`scheduler.toml` 默认模板/严格校验/参数表冻结、v3 规范化表与约束/部分唯一索引、HarnessRepository 单事务、v2→v3 映射/迁移/备份/跳过报告/v3→v2 导出器/旧 key prune 保护、迁移测试。
4. **WL-SCHED-RUNTIME-ISOLATION**：Verifier/pipeline 异步隔离子进程+心跳续租、调度事件循环无同步阻塞测试、长阶段注入验证（CORE 硬前置）。
5. **WL-SCHED-CORE**：全局 Leader 租约/选举/fencing、Location Dispatcher 协议/双 Location 测试、事件驱动 wakeup+周期对账、ready/队列、老化/项目轮转/头阻塞、全局/项目/Driver running+held 配额、原子派发/dispatch_token、完整 Job 状态机与恢复、Task 投影真值表、事件审计、崩溃/多进程/并发反向测试。
6. **WL-SCHED-DRIVER**：WorkerDriver 接口 + SessionDriver（实例登记、dispatch/probe/resume/cancel/heartbeat、metadata token、worker guard/验证）、fake driver 矩阵、session 对账/孤儿恢复测试。
7. **WL-SCHED-VERIFIER**：Verifier 接口 + pipeline 异步 Verifier、verdict/evidence/unknown 上限、证据哈希/路径校验、fake driver 不直接 succeeded 负样本测试。
8. **WL-SCHED-APPROVAL**：HarnessRepository 事务化审批+Job waiting_approval/批准→resuming/拒绝过期、held_session 配额/会话保留/清理、approval jobId 兼容、并发竞争/续作幂等测试；**needs_input** 状态/answer/超时/权限。
9. **WL-SCHED-OPENSPEC**：原生 TS 适配流程 + 官方 CLI JSON oracle/合同测试/版本锁定、change/checkpoint/outbox/CAS/文件锁、路径边界/显式不变量例外、planning Job/项级验收/自动归档闭包 gate/archive_failed/journal、OpenSpec 测试矩阵。
10. **WL-SCHED-OPENSPEC-APPLY**：`scheduler openspec_apply/status/archive/answer/takeover` 桥接、OpenSpec apply skill/命令改入队、默认异步+可选 wait、主会话 dispatcher 绑定/子会话继承/deny-by-default shell guard/DB 重启恢复、scope/同会话续作、幂等/已归档拒绝、反向样本。
11. **WL-SCHED-EFFORT**：effort_profiles 配置/schema、Job kind→profile 解析、Model.Info variants 校验/降级链/strict 失败、model#variant 落盘与重派重解析、主会话/评审建议默认档、requested/resolved 观测与测试。
12. **WL-SCHED-CONTROL**：权限矩阵/控制面工具动作、pause/resume/drain/project pause、job/task cancel/retry/promote、takeover/pause 解锁、术语/动词收敛、事件审计/并发测试。
13. **WL-SCHED-OBSERVABILITY**：scheduler status/wait 真实摘要、待你处理聚合、三级通知/去重合并、活动期变化才发 60s 摘要、TUI 面板扩展+全局状态指示、SLO/时钟注入/不注入上下文断言测试。
14. **WL-SCHED-API-TUI**：RPC/projection schema 演进、TUI workloop-data/视图、`scheduler`/`workloop`/`harness` 工具契约测试、默认资产/合同同步/文档登记。
15. **WL-SCHED-E2E**：隔离 HOME + mock provider 全链路（双 Location 跨项目、派发/验证/审批/needs_input/取消/崩溃重入/迁移/回滚导出/配额/公平性/OpenSpec apply/planning/checkpoint outbox/归档/档位/可观测 SLO/~/.ai 初始化与升级冲突/tombstone/只读回退），每阶段证据与反向样本汇总。

依赖：OPENSPEC-INIT 独立前置；AI-INTERNALIZE → AI-SYNC → SCHEMA → RUNTIME-ISOLATION → CORE → DRIVER/VERIFIER/APPROVAL（按 DAG 顺序）→ OPENSPEC → OPENSPEC-APPLY/EFFORT → CONTROL → OBSERVABILITY → API-TUI → E2E；**每个阶段即为一个可独立验收的垂直切片，过大的阶段必须再拆成多个可运行子任务**；每阶段独立提交/可部署/可回滚，feature flag 控制新引擎启用并禁止旧 tick 同时运行。

### 14.1 每步交付/验证/评价/回滚基线（实施时写进 workloop 任务 brief）

| 任务 | 可运行交付 | 必跑验证（门禁） | 评价判据 | 回退/开关 |
|---|---|---|---|---|
| AI-INTERNALIZE 子切片 | 原生 TS 模块/工具/fallback 运行入口；旧脚本不被调用 | 新模块单测+调用拦截/静态扫描+旧行为回归+对应全量 typecheck | 功能清单通过率 100%，旧脚本调用计数=0，核心路径无 `~/.ai` 仍可读默认 | 旧脚本/旧路径只读保留；flag 关回旧实现 |
| AI-SYNC 子切片 | `harness doctor/sync/status/resolve/restore` + manifest/backup 运行 | 新/老/只读部署+三向/冲突/tombstone/并发锁/崩溃恢复 fixture；幂等 0 写断言 | 自动安全变更 0 prompt/0 attention；冲突 0 覆盖；doctor 报告可复现 | 备份目录回滚+manifest 还原；sync 失败回退只读内嵌默认 |
| SCHEMA | v3 表/约束/repository/迁移与导出命令可运行 | v1/v2→v3 fixture、迁移中断重入、跳过报告、导出后 v2 reader、回滚/备份演练 | 迁移计数/证据零丢失断言；旧 key 不被误删；命令退出码 0 | `v3→v2` 导出器+premigrate 备份恢复；flag 关旧引擎 |
| RUNTIME-ISOLATION | 异步 pipeline Verifier 子进程入口+心跳脉冲 | 长阻塞注入：调度 tick/lease/取消延迟不退化；子进程超时/杀进程组测试 | tick/心跳延迟在阈值内；无 spawnSync 阻塞路径 | flag 关回同步旧 Verifier（测试环境）；失败杀进程组 |
| CORE | Leader/Dispatcher/队列/配额/状态机/事件可运行（fake driver） | 状态全矩阵、Task 真值表、多进程 claim/SIGKILL/fence/wakeup、老化/公平/配额/头阻塞 | 唯一 owner、恢复时限、队列排序向量、配额不变量断言 | flag 关旧 tick；leader lease 接管；状态表迁移备份回退 |
| DRIVER | SessionDriver 接口+实例登记/探测/续作/取消/metadata token | fake+真 session 冒烟、孤儿会话对账、fence 写拒、worker guard 反向样本 | fake/真实冒烟全绿，session 创建计数=1，旧 worker 写拒 | 旧 session 中断/隔离；driver 切换配置回退 |
| VERIFIER | 异步 pipeline Verifier/unknown/证据校验可运行 | fake driver 成功声明不 succeeded、fail/unknown 上限、哈希/路径篡改拒绝 | 成功只来自 Verifier pass；unknown 不假通过；证据校验 100% | flag 关旧结算；失败重排新 Job |
| APPROVAL | 审批/held 配额/waiting_approval→resuming/needs_input/answer 可运行 | 并发 decide/expire/cancel 恰好一终态、批准同会话计数、超限失败、旧审批兼容 | 审批延迟上界、held 配额不变量、session 复用断言 | 拒绝/过期 fail+interrupt；审批表 KV 旧读兼容 |
| OPENSPEC | 原生适配+CLI oracle/outbox/CAS/planning/归档 gate 可运行 | CLI fixtures/版本、validate/archive 失败、outbox 崩溃窗口/CAS/行号漂移、scope、闭包 gate | 无偷勾/无覆盖，契约测试通过，archive_failed 不 done | journal 重放/备份回滚；CLI 不可用 fail-closed；flag 关旧路径 |
| OPENSPEC-APPLY | `scheduler openspec_apply/status/archive` + skill 改入队运行 | 默认异步+wait、幂等复用、spec 变化重排、guard(写/shell/subagent/重启/takeover) 反向样本 | apply 返回真实句柄、主会话修改被拒计数、takeover 可用 | task cancel/takeover 解锁；旧手动 apply 流程兼容只读 |
| EFFORT | profiles + variant 解析工具/落盘/重派重解析运行 | Model.Info fixtures(有/无档位)、偏好链/strict、requested/resolved 观测 | 档位解析向量全匹配；不支持不伪装；解析结果可审计 | 回退 default/no variant；strict 改 false 热回退 |
| CONTROL | pause/resume/drain/project/job/task/takeover 工具动作运行 | 权限矩阵 actor 反向样本、并发控制/状态迁移、术语/事件审计 | 拒绝越权=100%、控制事件可查、pause/drain 语义断言 | flag 关回旧控制；job/task retry 新 Job 回退 |
| OBSERVABILITY | status/wait/attention/digest/TUI 投影+状态指示可运行 | 时钟注入摘要 59.9/60s、变化才发/空闲 0 条、SLO 故障注入、不注入上下文断言 | 0 prompt/仅 attention 集、通知去重上限、SLA 达标 | flag 关回旧面板/通知；只读投影不影响状态机 |
| API-TUI | RPC/tool/TUI 更新可运行 | 投影 schema/版本/旧客户端兼容/工具契约测试、TUI 视图测试 | 所有新视图/工具返回真实字段、旧字段兼容 | RPC schema 兼容只读回退；TUI 旧视图保留 |
| E2E | 隔离 HOME+mock provider 全链路可运行脚本 | 全部场景+反向样本+迁移/回滚/~/.ai/双 Location/SLO 断言 | 场景全 PASS、指标基线打卡、无黑盒/无假完成 | 独立环境执行+teardown 自清理；报告留档可重放 |
