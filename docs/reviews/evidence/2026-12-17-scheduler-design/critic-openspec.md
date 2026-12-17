# 反对者（critic）增量评审 — OpenSpec 集成（§2 新增行、§6.3、§7 字段、§13 WL-SCHED-OPENSPEC）

- 评审对象：`docs/design/workloop-scheduler-engine.md` 的 §2 新增 OpenSpec 决策行（L44-51）、§6.3（L250-278）、§7.1 新增字段（L283-285）、§13 新增 `WL-SCHED-OPENSPEC`（L378、L381）
- 本轮不重复 `critic.md` 已报的 10 条核心调度发现
- 仓库事实：当前仓库**没有** `openspec/` 目录；本机已安装 `openspec` CLI 2.3.0；本仓 harness 已有 `~/.ai/harness/openspec-native.md` 原生工作流规则；`openspec validate --help` 有 `--strict/--json/--archived`，`openspec archive --help` 明示「CLI's deterministic spec merge is in maintenance mode… When working with an AI agent, use the archive skill」

---

## 1. 自动归档与仓库既有 OpenSpec-native 工作流冲突；原生复刻 validate/archive 制造第二套判据并漂移

- **位置**：设计 §2 L50「任务实施完成且 Verifier pass 后自动归档」、§6.3.1 L258「本仓启用 OpenSpec 根…作为一个正式 change 管理」、§6.3.2 L265 `validateChange` 与 L268 `archiveChange`（「同步主 specs + 移动到 archive，或由集成 OpenSpec CLI/原生实现提供等价原子流程」）、§13 L378。
- **问题**：
  1. **与既有闭环规则矛盾**：本仓 `~/.ai/harness/openspec-native.md` 规定「OpenSpec = 提案 → 裁决 → 实施 → 归档」「归档按 `closure.md`：§二 前置条件（含双视图同步）+ §六 自进化」「bootstrap/迁移：项目首个 change 归档前 MUST 创建两视图（`docs/requirements.md`、`docs/design.md`）或登记替代载体，否则归档前置失败」。设计把归档降级为「最后一项 Job succeeded 且 Verifier pass 后自动执行」，没有任何 human 评审/裁决、living 双视图同步、doc-freshness 登记、closure 自进化扫描的前置或 gate。结果是自动归档要么被仓库门禁拒绝（Job 卡在“做完了但归档失败”），要么绕过门禁破坏本仓自己的归档不变量。
  2. **第二套判据**：设计在 harness 内用 TypeScript 重新实现 `validateChange` / `archiveChange`（含 specs delta 合并到主 specs）。官方 `openspec` CLI 2.3.0 已存在且拥有 `validate --strict --json`；其 `archive --help` 明确说「CLI's deterministic spec merge is in maintenance mode… When working with an AI agent, use the archive skill」。设计一边说「不依赖 Python/脚本」「原生 TypeScript 模块」，一边说「或由集成 OpenSpec CLI/原生实现提供等价原子流程」——**是否允许调用 CLI 未定**，但无论哪种，自写合并器都会与 OpenSpec 上游语义产生版本漂移（delta 语法 `ADDED/MODIFIED/REMOVED Requirements`、Scenario 校验、spec 冲突处理），且 drift 只会在真实归档时暴露。
  3. **“本仓初始化 OpenSpec 根”与调度引擎同一 change 捆绑**：`openspec init` 会在仓根生成/覆盖工具指令与 skills（`--tools` 配置），与现有 `.opencode/skills`、`AGENTS.md`、`.ai/` 文档登记并存；设计未说明初始化范围、是否覆盖已有文件、与现有 `doc-registry.tsv`/living 双视图的关系，容易制造初始化的第二套真源。
  - **全局影响**：归档是 Task 的最后一个外部可见状态转换，牵连 `done`、`Task` 新 revision 禁止复用、主 specs 正确性、仓内门禁（closure/check-freshness）与整个 OpenSpec 生态一致性。第二套 validator/merger 一旦与官方 CLI 分叉，后续所有 change 的合法性判据都不可复现；自动归档跳过人审会把未经评审的规范合入主 specs，且与仓库既有 harness 规则直接冲突。
- **外部最佳实践**：
  - [本仓规则] `~/.ai/harness/openspec-native.md` L5-9（提案→裁决→实施→归档；归档前置含双视图同步）、L18-26（living 双视图与 bootstrap 前置）；本仓门禁 `check-freshness.sh`。
  - [官方工具] 本机 `openspec` CLI 2.3.0：`validate --strict --json` 为官方校验；`archive` help 明示 CLI 的确定性 spec merge 处于维护模式、建议 agent 走 archive skill。（**官方工作流优先，不自行复刻**）
  - [GitHub] KubeNexus / Kueue 职责分离（研究摘要 L23）：准入、执行与最终状态收口各有单一权威组件；状态收口不应绕过外部审批/规范校验。
- **项目现状**：无 `openspec/` 根；现有 workloop 的 `runTaskStages` Verifier 只跑 `pipeline.toml` 的 dev/test/doc。仓库文档门禁与 OpenSpec-native 规则由 `~/.ai` 体系管理，归档必须过 closure 前置。
- **差距分析**：设计把“Verifier pass + tasks 全勾”当作归档的充分条件，缺少上游 OpenSpec 闭环前置；同时未明确官方 CLI/版本与单一校验真源，原生模块职责边界过宽。
- **建议修法（全局最优）**：拆分职责——原生 TS 模块只负责**解析、上下文裁剪、只读视图、checkpoint/进度投影**；`validate` 与 `archive` 以**固定版本的官方 OpenSpec CLI（`--strict --json`，或明确锁定并做一致性 golden fixtures 的官方库）为唯一判据**，并加「原生实现与官方 CLI 同输入同结果」一致性测试。归档改为两阶段：`done_ready_to_archive`（Verifier pass、tasks 全勾）→ 经过该项目的 closure 前置（评审/裁决、living 双视图同步、doc-freshness registry）→ 人工或授权 gate 批准 → `archiveChange` 执行；自动归档仅在项目显式配置且前置全部机械通过时允许。本仓初始化 OpenSpec 根单列为独立前置 change，列出将被写入/覆盖的文件与门禁清单，不混在 `WL-SCHED-OPENSPEC` 里暗做。

---

## 2. 「tasks.md 勾选 + scheduler checkpoint 双源」没有冲突消解规则，且 DB 与文件系统之间不可能“原子更新”

- **位置**：设计 §2 L46「tasks.md 勾选进度 + scheduler checkpoint 双源；Verifier pass 后才由代码原子更新任务勾选」、§6.3.2 L267 `completeTask`（原子 rename、按行/索引、幂等）、§6.3.3 L274-276（tasks.md 是完成进度事实；失败/重入）。
- **问题**：
  1. **双源 = 漂移起点**：设计自己 §2 L36 / 历史核心原则都要求“单一真源避免双写漂移”，这里却同时把 `tasks.md` 勾选和 `jobs/checkpoints` 都称为事实。两者可能分叉：人类/其它工具按 OpenSpec 习惯手改 `tasks.md`、`git` 回退/切换分支、或 worker 绕过 guard 偷勾；checkpoint 也可能有 Verifier pass 记录但文件未写。设计没有规定冲突优先级、检测方式与修复流程（“tasks.md 被 worker 偷勾”只说了不会误完成，没说如何发现、报错、回滚）。
  2. **跨存储无法原子**：Verifier pass → 写 DB（Job succeeded/checkpoint）→ 更新 `tasks.md` 是 SQLite 事务 + 文件写入两个边界。任一崩溃窗口都会产生不一致：
     - DB 已 succeeded、文件未勾 → 重启后 `nextUncheckedTask` 返回同一项 → 重复执行已通过项；
     - 文件已勾、DB 未 commit → 该项永久无 Job/证据记录（“只因文件被勾就跳过”）。
     `completeTask` 的“原子 rename + 幂等（已是 `[x]` 不重复改）”只解决单文件写撕裂，不解决双边界崩溃。
  3. **基于行号/索引的快照会失效**：Job 快照存 `openspec_task_line/text` 与 `artifact_hash`，但 `completeTask` 只按 item 更新；人类在派发与完成之间往 `tasks.md` 插入/重排/删除项（OpenSpec 工作流允许编辑 tasks.md），行号漂移会勾错行，或 `artifact_hash` 永远不匹配导致所有完成都失败。`completeTask` 也没有写前 CAS（校验当前文件 hash 与派发快照一致），原子 rename 会**静默覆盖并发的人类修改**（lost update）。文件锁是“文件锁/临时文件+原子 rename”的模糊表述，未定义跨进程/Location 锁协议、锁持有者崩溃后的陈旧锁处理。
  - **全局影响**：断点续作是 OpenSpec 集成的核心卖点；双边界不一致会造成重复执行已完成项（浪费预算、可能重复副作用）或跳过未验证项（假完成）。文件并发覆盖会直接丢别人的任务列表/计划。此问题还会污染 Task done/归档判定（是否全部勾选）。
- **外部最佳实践**：
  - [GitHub] durable-workflow local-activities / Temporal（研究摘要 L19-20）：跨边界副作用用幂等 + 持久历史/重放对账，不假设两步原子；attempt 与 visibility timeout 显式记录。
  - [GitHub] durable-agents（研究摘要 L13）：SQLite 内状态机是恢复真源，外部动作可重放/对账。
  - [文档] Kubernetes 乐观并发（`metadata.resourceVersion`，CAS 更新）：外部文件/对象的并发修改用版本/哈希比较拒绝覆盖，而不是最后写入者获胜。
  - **经验判断，无外部验证**：DB 与文件系统之间不存跨介质事务；标准做法是把文件当投影，DB 记录“待写意图（outbox）”。
- **项目现状**：现有 workloop 完全在 `harness.db`（KV）内完成状态迁移，不写项目目录文件；`store.ts` 已承认无跨 key 事务但靠单租约+幂等兜底。没有文件 CAS/锁/待写意图记录。
- **差距分析**：设计把“双源”当强一致（“Verifier pass 后才由代码原子更新”），实际上既无单一权威优先级，也无跨介质对账协议，更无对并发编辑的 CAS。
- **建议修法（全局最优）**：确定 **DB checkpoint 为执行进度唯一真源**，`tasks.md` 是可重建投影：每次 Verifier pass 在**同一 DB 事务**写 `job=succeeded` + `pending_tasks_md_write`（含 change、item 文本锚点、期望 pre-hash、期望 post 内容/行 hash）；`completeTask` 作为一个可重入的 outbox applier 读取待写意图，先校验**当前文件 hash == 期望 pre-hash**（不符 → `E_OPENSPEC_STALE`，不覆盖，重新与人类编辑对账并写事件），再写临时文件+原子 rename，成功后将意图标 applied；崩溃恢复时重放未 applied 意图，`[x]` 已存在且文本锚点匹配则视为已应用。`nextUncheckedTask` 以 DB 已 applied 进度为准并在启动时校验一致性（文件与 DB 不一致时告警/重建投影，不默默跳过或重跑）；文件锁只是可选的互斥优化，不是正确性依据；定义并发编辑/分支切换的明确错误码与恢复步骤。

---

## 3. 「Task ↔ 1 change；Job = 下一个未勾选项」与现有 Task 状态机/DAG/revision 冲突，change 级互斥缺少持久化约束

- **位置**：设计 §3.1 L81（`done`：最近 Job succeeded 且无新 revision 未执行）、§6.1 L239-241（revision/取消）、§2 L45（Task 绑定一个 change；Job = 下一未勾选项）、§6.3.1 L255「同一 change 在任意时刻只允许一个活跃执行 Job（由调度器保证）」、§7.1 L283-285（`tasks.openspec_change` 只有普通索引，`jobs.openspec_change` 有索引但无唯一约束）。
- **问题**：
  1. **done 判定矛盾**：`Task` 派生状态规则仍写「最近 succeeded Job 且 revision 匹配 → done」，但 §6.3 下 Task 由 N 个 item Job 构成：第 1 项 succeeded、第 2 项仍 queued 时“最近 Job succeeded”即把 Task 标 done；反过来最后一项 succeeded 与归档之间也需要状态。Task done、Job item succeeded、change archived 三者关系没有纳入状态投影，与核心发现第 6 条叠加会更乱。
  2. **change 级互斥无机械保证**：约束“同一 change 任意时刻只允许一个活跃执行 Job”只写“由调度器保证”，但 `tasks` 与 `jobs` 的索引都不是唯一/条件唯一，设计也没有 change 租约/锁表。两个 Task 可以绑定同一 `(project_directory, change)`（不同 code）、或一个 planning Job 与 execution Job 并存，调度器一旦按多项目/多入口恢复或发生既有 fence 假死，就会出现同一 change 两个活跃 Job，互相改同一 `tasks.md`/业务文件。多项目同名 change 也需按 project 隔离，现有索引 `(openspec_change)` 未含 project。
  3. **revision 语义未适配 change 工件**：§6.1 说 Task 规格修改递增 revision；但 OpenSpec 集成后真正决定执行内容的是 `tasks.md`/规划工件文件（可能在 Task 外被修改），`revision` 不含 `artifact_hash` 变化。running Job 按旧 `artifact_hash` 完成，若 change 规划已被修订（新 task 插入/需求变化），完成时可能把旧 builder 的修改合入已变更的规格，且 nextUncheckedTask 按新文件跳到不同项；“规划变更走 revision/重新校验规划工件流程”缺少判定入口（文件系统变了谁触发 revision？）。
  - **全局影响**：Task 是 DAG 节点与公平调度单位，其 done/活跃 Job 语义变化会影响所有后继任务、配额与财务统计；change 互斥失效会造成并发写同一任务列表/文件系统冲突（与第 2 条叠加）。没有持久化 change 锁，调度器重启/多 Location 场景下“由调度器保证”是模型自律而非机械约束，直接违背最高纪律 L6。
- **外部最佳实践**：
  - [GitHub] Kueue/KubeNexus（研究摘要 L23）：配额与资源准入由集群级持久对象/队列保证，不靠调度器内存约定。
  - [GitHub] Temporal workflow/activity 模型（研究摘要 L20）：change 是一级工作流聚合，task item 是 activity/step，workflow 状态唯一、步骤结果按 attempt 记录，done 由 workflow 聚合判定。
  - [文档] Kubernetes finalizers / optimistic concurrency：资源唯一性与状态转换由 API 服务持久化约束保证。
  - **经验判断，无外部验证**：用唯一索引/部分唯一索引表达“同一 change 至多一个活跃 Job”是 SQLite 上最便宜可靠的机械判据。
- **项目现状**：现有 Task 1:1 执行（每 Task 一个 session/attempts），`done` 是持久 status；DAG 后继只认 `done`；无 change 概念。
- **差距分析**：设计把“change 是一组任务项的执行单元”叠加到仍按“单 Job 成功即 done”建模的 Task 上，没有更新 Task/Job 状态聚合与 revision 触发源，也没有把互斥写成 DB 约束。
- **建议修法（全局最优）**：把 change 建模为一等工作单元（或明确 `Task = 1 change` 时更新 Task 状态投影）：新增 `changes(project_directory, name, state, active_lease/owner, artifact_hash, revision)`；`jobs` 以 `(project_directory, openspec_change)` 关联，并用部分唯一索引/租约表保证“同一 change 同时至多一个活跃 execution/planning Job”；Task `done` 重新定义为“change 全部 item 有 pass 证据 + tasks.md 投影已应用 + 归档完成（或显式待归档状态）”；`artifact_hash` 任一变化触发与 revision 等价的失效/重规划规则（running 旧 hash 完成后检查新 hash，不标 done，转 `needs_replan`），所有引用按 `(project_directory, change)` 隔离。

---

## 4. planning Job 的“只写 change 目录 / 不写业务代码”与 worker 只读 `tasks.md` 缺可机械执行的路径边界

- **位置**：设计 §2 L48-49（worker guard 禁止改 `tasks.md`/change 工件进度；planning Job 只产出工件不写业务代码）、§6.3.1 L257、§6.3.2 L270（worker 会话不能直接编辑 tasks.md/归档目录/主 specs；planning Job 只能写 change 工件目录，仍受路径/审批边界约束）、§13 L378。
- **问题**：
  1. 现有 worker guard（`workloop/guard.ts` + `plugin.ts` `execute.before`）是按**工具名/文本正则/少量受保护文件名**拦截的，不是路径沙箱；worker 通过 bash/shell 工具执行任意命令、通过编辑/补丁工具写任意路径时，guard 无法可靠判定“目标路径是否在 `openspec/changes/<name>/` 内”，更拦不住脚本内间接写入（重定向、`git` 操作、子进程、生成器）。设计把“只允许读写 change 目录”“禁止改主 specs/归档目录”写成 guard 行为，却没有定义**逐写路径的机械判据**（允许路径集合、解析符号链接/相对路径/`..`、shell 不可静态判定时怎么办）。
  2. planning Job 的必要操作本身模糊：OpenSpec 规划通常要读主 specs/现有代码来决定新 capability delta，可能还要改 `openspec/specs/` 吗？设计说 planning 只写 `openspec/changes/<name>/`，但又要求它“产出/补齐 proposal、specs delta、design、tasks”，specs delta 位于 change 目录下的 `specs/<capability>/spec.md`（可放），可接受；但“不写业务代码”同样没有机械判据，只能靠事后 diff/Verifier；若 planning Job 越界改了 `src/`，Verifier 可能只看 change 工件齐全就通过。
  3. 权限/责任主体冲突：worker guard 当前只保护审批自批与 `pipeline.toml`/`loop-project.toml`（核心发现第 9 条已述权限总问题）；本处新增保护 `tasks.md`/归档目录/主 specs，却没有说明这些保护如何与“Scheduler 独占写 tasks.md”联调（Scheduler 自己在哪个进程/用哪个路径写？若写在项目目录，是否也过同一 guard/权限层？跨 Location 同项目文件锁？）。
  - **全局影响**：如果边界不可机械执行，planning Job 或执行 worker 可以改主 specs、改其它 change、改代码或直接勾 `tasks.md`；双源与归档正确性全部失守，且这是 worker 可能被 prompt 注入突破的安全边界。若边界过严无法落地（如 bash 不可判定），实现会退化为“靠 prompt 提醒”，违反最高纪律 L6。此外“不写项目目录”的既有 harness 定位也被打破（设计 §10 与 `db.ts` 文件头均强调不写项目目录），需要在设计中显式更新这条全局约束的例外与审计。
- **外部最佳实践**：
  - [文档] Kubernetes Pod Security / `readOnlyRootFilesystem` + 显式可写卷：路径级访问由运行时强制，而不是应用自觉；工具层只做提示不构成安全边界。
  - [GitHub] OpenSpec 官方工作流（本机 `openspec` CLI 与 archive skill）：工件校验/归档通过受控 CLI/技能执行，不鼓励任意脚本直接改 `openspec/specs/`；**经验判断，无外部验证**：对 agent 的写边界需落在可判定的路径 allowlist + 违规拒绝测试。
  - [本仓] `~/.ai/gates/check-adversarial.sh` 反向样本：任何“能拦住”的声明必须有故意违规输入被拒的测试。
- **项目现状**：无 OpenSpec 路径保护；`guard.ts` 只做少量精确匹配；工作目录即项目目录，worker 会话可读写项目文件；harness 当前“不写项目目录”，但 workloop 设计已把 `tasks.md` 等文件写回项目。
- **差距分析**：设计只有“guard 增加保护”的结果声明，没有可执行判据（路径解析/允许清单/工具覆盖/不可判定时的 fail-closed 策略），也没有把新增的“写项目目录”例外纳入全局不变量与审计。
- **建议修法（全局最优）**：在设计中定义**机械路径边界**：SessionDriver/WorkerDriver 层（而非仅 prompt）给 worker 传入受限的 workspace 视图或以“项目目录只读 + change 目录（或 worktree 分支）可写”运行；`execute.before` 对已知写工具解析并规范化路径（拒绝越界、符号链接、`..`），对 shell/未知工具按 allowlist 命令或默认 fail-closed（planning Job 尤其默认禁 shell 写操作），拒绝时返回结构化错误码并写 `scheduler_events`；Scheduler 写 `tasks.md`/归档也走同一路径校验与文件锁，并在设计中显式声明“harness 不写项目目录”这一旧不变量的例外范围（仅 `openspec/changes/<name>/` 受控文件 + 备份/恢复记录）。补反向样本：worker 尝试改 `src/`、主 specs、`tasks.md`、归档目录均必须被拒且有审计。

---

## 5. 「按 change 类型严格校验」自造一套与 OpenSpec 官方 schema 不一致的规则；BUG/运维“可选”缺少无 change 模式的 Job 语义

- **位置**：设计 §2 L47（按 change 类型严格校验）、L51（功能/重构/契约类要求 proposal + specs delta + design + tasks 齐全；BUG/运维可选，格式错误 `E_OPENSPEC_INVALID` 拒绝派发）、§6.3.1 L255-256（类型判定基于 Task 元数据/配置标签；同一 change 任意时刻只允许一个活跃执行 Job）、§6.3.2 L265 `validateChange`、§7.1 L283 `task_type`。
- **问题**：
  1. **规则与 OpenSpec 语义不一致/无依据**：官方 OpenSpec change 工件并不要求每个 change 都有 `design.md`（通常简单 change 可省略，复杂/跨模块才写），specs delta 也取决于是否改变 capability 规格；设计却规定“功能/重构/契约类要求 proposal + specs delta + design + tasks 齐全”。这会把合法的 OpenSpec change 判为 `E_OPENSPEC_INVALID`（调度器拒派），或反过来用自定义“类型”放行不符合官方 schema 的工件。`task_type` 的封闭集与现有 `Task.origin`（`human:*`/`workloop:check:*` 等）、OpenSpec 的 change 分类（`SPEC_CHANGE`/`PUBLIC_CONTRACT_CHANGE`/`ARCH_CHANGE`/`BUSINESS_FACT_CHANGE`/`NONE`/`UNKNOWN`，见 `openspec-native.md` §三）都不是同一套，没定义映射与冲突处理；也没有说明 `openspec validate --strict` 与自写 `validateChange` 谁说了算。
  2. **“可选”导致第二套执行模式没定义**：若 BUG/运维 Task 不绑定 change，则 `Job = tasks.md 下一个未勾选项` 不成立（没有 tasks.md）；这类 Task 是整 Task 一个 Job 还是怎样？Job 状态机、done 判定、Verifier、worker context、重试续作是否走旧路径？设计只写“可选”，没有给出“无 change 模式”的完整 Job 语义，会导致实现者二选一或对无 change Task 调用 `nextUncheckedTask` 崩溃/空转。
  3. **类型判定不自洽**：“类型判定基于 Task 元数据/配置标签，不靠模型口头声明”——但 `task_type` 由谁填、缺省是什么、填错如何发现？自动候选（`origin=workloop:*`）可能没有 type；若默认按 BUG 放行则可绕过 change 强制，若默认按功能则所有自动门禁修复被迫走 planning。缺少可机械验证的分类规则/反向样本。
  - **全局影响**：校验口径分叉会同时造成假拒绝（合法 change 不能调度）与假放行（不符官方 schema 的 change 进入执行/归档并污染主 specs）；无 change 模式缺口直接影响所有既有 workloop 任务（当前全部无 change）的迁移与调度——如果默认强制 OpenSpec，老任务/自动门禁修复会全部卡 planning，如果默认可选，功能类强制又失去意义。分类规则不做机械判据，就变成新的“靠模型/人工标签自律”。
- **外部最佳实践**：
  - [本仓规则] `~/.ai/harness/openspec-native.md` §三：变更分类是封闭集，`NONE`/`UNKNOWN` 有明确判据（`UNKNOWN` 按 `SPEC_CHANGE` 行动并标注）；分类是独立轴；不要另造无名分类。另 §一：分级权威 `review-policy.md`。
  - [官方工具] `openspec validate --strict --json` 是官方工件/schema 校验；`openspec init --help` 有 `--profile core/custom` 与语言/工具参数，说明 OpenSpec 本身已有 schema/profile 机制（本机 CLI 2.3.0）。官方 schema 应作为单一真源，不自行定义“四件套必填”。
  - [GitHub] Kueue 队列/准入分离（研究摘要 L23）：准入规则应由声明式、可验证的策略对象表达，不在调度器代码里硬编码另一套与规范不一致的类型判定。
- **项目现状**：现有 workloop Task 有 `origin`、`candidate` 四要素、`priority`/`maxAttempts`，无 `task_type`/change 字段；`pipeline.toml` 由 dev/test/doc 阶段判完成，与 OpenSpec 工件无关。
- **差距分析**：设计把一个自定义的“类型→文件清单”规则当成 OpenSpec 校验，没对齐官方 schema/校验器；同时没有为“不绑定 change”的既有路径定义完整执行语义，导致新旧两种 Task 在同一状态机里语义不闭合。
- **建议修法（全局最优）**：以**官方 OpenSpec schema/`openspec validate --strict`（锁定版本）+ 一致性测试**为唯一校验真源；删除自造的“功能/重构/契约必须四件套”硬清单，改为按官方 profile/change 类型声明的必填工件（若项目要更严，作为项目级 `loop-project.toml` 显式策略并带反向样本）。分类复用既有封闭集（`SPEC_CHANGE`/`PUBLIC_CONTRACT_CHANGE`/`ARCH_CHANGE`/`BUSINESS_FACT_CHANGE`/`NONE`/`UNKNOWN`）并给机械派生规则（基于 Task 标签与候选指纹，缺失即 `UNKNOWN` 按最严路径 planning）；明确定义两种 Job 模式：**change 模式**（item 级 Job，tasks.md 断点）与**非 change 模式**（整 Task Job，沿用现有 `brief`+pipeline Verifier），并在 `jobs.job_kind`/Task 字段与状态投影中区分，迁移时给旧 Task 显式 `mode=task`，不静默套用它。补齐分类错误/强制/可选的测试矩阵。

---

## 6. 自动归档的写文件副作用与失败/并发/分支语义未定义，且与「不写项目目录」既有不变量冲突

- **位置**：设计 §2 L50（自动归档；后续改动必须新建 Task/change，不复用已归档 change）、§6.3.2 L267-268（completeTask/archiveChange 写 `tasks.md`、同步主 specs、移动目录、备份/回滚）、§6.3.1 L255/270（同一 change 单活跃、受控写入）、§10 L302「不写项目目录」；实现 `db.ts` L12 注释「不写项目目录」。
- **问题**：
  1. **全局不变量被打破且未声明例外**：设计 §10 仍写「不得…不写项目目录」，`db.ts` 也把“不写项目目录”作为 harness 定位；但 OpenSpec 集成要求 Scheduler/适配模块**直接写项目目录内文件**（`openspec/changes/<name>/tasks.md`、`openspec/changes/archive/...`、`openspec/specs/...` 主 specs）。设计没有把这一例外写进不变量更新/审计（谁写、何时写、写前备份哪、是否进 git 工作区、谁查看 dirty 状态），属于自相矛盾。
  2. **归档不是原子操作且失败态未建模**：`archiveChange` 包含“校验 + 合并 specs delta 到主 specs + 移动 change 到 archive + 更新索引 + 备份/回滚记录”，跨多个文件/目录；无法用单次原子 rename 完成。若最后一项 Job succeeded 后在归档中途失败（文件被占用、权限、磁盘满、决策冲突），Job/Task 应是什么状态？`done` 吗？重试会重复合并 delta（非幂等）还是可恢复？设计只写“自动执行归档…归档前做校验与备份/回滚记录”，没有 `archiving`/`archive_failed` 状态、幂等键、可重放事务日志或人为介入路径。
  3. **并发/分支边界**：
     - 归档移动 change 目录与“新 Task 绑定同一 change / 已有 Job 读 change”的竞态没有持久化锁（与第 3 条 change 锁叠加）；归档后“不可再被新 Job 绑定”靠文件系统路径存在性判定，存在 TOCTOU；
     - 自动归档会在当前工作区（可能是未提交/有其它 worker 改动/非默认分支）直接改 `openspec/specs/` 与移动文件，制造提交内容与代码状态脱节：Verifier pass 的是某个工作区快照，但归档发生在 git 提交/合并/PR 之前，若后续代码回退或 PR 被拒，主 specs 已被改写、change 已被归档，回滚只能手工恢复备份；设计未说明与 git 分支/PR/提交节奏的关系（本仓有 atomic-commit-cadence、PR 流程）。
     - 多 Location/多进程共享同一项目目录时（现有插件多实例），文件锁只在单机文件系统上，遇到崩溃/陈旧锁的行为未定义；归档和 `tasks.md` 写入可能被不同进程交错。
  - **全局影响**：自动归档是唯一会**永久改变仓库规范历史**的自动动作，一旦在错误分支/半失败/并发下执行，主 specs 被重复合并或错误合并，且旧 change 被移出可检索路径；同时“不写项目目录”不变量被悄悄破坏会让审计/门禁（doc-freshness、备份、只读假设）失效。对使用 git 工作流的用户，这可能是不可逆的仓库污染。
- **外部最佳实践**：
  - [本仓规则] `~/.ai/harness/openspec-native.md`：归档必须过 closure 前置（含双视图同步、自进化扫描）；本仓另有 `memory/feedback/atomic-commit-cadence.md`（一能力一批、提交前后动作）与 pull-request skill，说明规范变更应与提交/PR 节奏绑定，不是调度器后台动作。
  - [GitHub] durable-workflow local-activities / Temporal（研究摘要 L19-20）：多步外部副作用用持久 workflow 历史记录每步完成态，失败可重放且步骤幂等；不为多文件副作用假设原子性。
  - [GitHub] Kueue/KubeNexus 职责分离（研究摘要 L23）：状态收口由明确控制器/权限主体执行，带可观察状态与审计，而不是隐式副作用。
  - **经验判断，无外部验证**：跨目录/多文件文件系统操作应以“状态机 + 幂等步骤 + 备份/恢复记录 + 独占锁”实现，且必须在受控分支/提交边界执行。
- **项目现状**：现有 harness 不写项目目录；workloop 的 `runTaskStages` 只写 `<data>/harness/workloop/runs/` 运行日志；项目文件修改仅发生在 worker 会话内，由用户/提交流程收口；无归档能力。
- **差距分析**：设计把多文件归档与自动完成挂在 Job 状态机上，却没有 `archiving` 状态、幂等/重放、分支/提交边界、TOCTOU 锁与不变量更新；这与既有“不写项目目录”和 closure 规则双重冲突。
- **建议修法（全局最优）**：把归档做成显式可观测状态机的**独立步骤**：`done_ready_to_archive → archiving → archived / archive_failed`（失败保留已执行步骤日志与备份，可幂等重试或人工接管）；每步（validate → 备份 → delta 合并 → move → 索引）记录在 `scheduler_events` 与本地 journal，步骤幂等（合并前检查目标 spec 是否已含该 delta、move 前检查源/目标状态）；归档前用 `(project_directory, change)` 持久化租约 + 文件锁并做 archive 后标记，防止新 Task 绑定（DB 约束 + 路径双重校验）；把“写项目目录”从旧不变量中显式豁免并限定到 `openspec/` 受控路径，且归档要求工作区干净/在允许分支与提交边界（或先产出待应用变更由提交/PR 流程收口，而非默认后台 auto-archive）；测试覆盖归档半失败重试、并发绑定、脏工作区/非默认分支与人工恢复路径。
