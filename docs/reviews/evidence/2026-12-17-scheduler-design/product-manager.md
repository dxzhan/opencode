# 产品专家（product-manager）评审发现 — Workloop 调度引擎设计

- 评审对象：`docs/design/workloop-scheduler-engine.md`（2026-12-17）
- 必读对照：`docs/reviews/evidence/2026-12-17-scheduler-design/research.md`、`~/.agents/skills/openspec/SKILL.md`、`~/.agents/skills/openspec-apply-change/SKILL.md`、`~/.ai/harness/openspec-native.md`、`packages/harness/README.md`、`packages/harness/src/workloop/autonomy.ts`
- 重入检查：`docs/reviews/review-history.md` 为本轮首轮，无已修复清单可跳过
- 角色边界：本角色只评"该不该做、够不够、用户/主 agent/workloop 协作体验如何"，技术正确性问题由 critic/architect/senior-dev 覆盖；重叠处只做产品影响补充并标注

---

## 编号发现（按严重度排序）

### 1. 主会话机械 guard 过宽、无范围与解锁路径：用户唯一主会话在任意长的 Task 期间被降为只读

- **位置**：§2 L52-53、§6.4.2 L294-299、§6.4.5 L308-309、§8.1 L359-361、§13 WL-SCHED-OPENSPEC-APPLY L431。
- **问题 + 全局影响**：
  1. 用户调用一次 `openspec_apply` 后，**整个主会话**（用户通常只有这一个会话）在 Task 活跃期间被拒绝写文件/编辑/补丁和"任何可能修改工作区的 shell/execute"，直到 Task 终态（done/blocked/cancelled）。一个 10 项 change 串行执行可能数小时；一个被 `scheduler pause` 或长时间 `waiting_approval` 挂住的 Task 仍是"活跃"→ guard 不解除。用户连改一个笔误、回答一个无关问题、在新目录做事都受影响。
  2. 作用域是 `dispatcher_session_id` 而非 `(session, project_directory)`：同一主会话切换到别的项目仍被锁？设计未定义。
  3. "任何可能修改工作区的 shell" 没有可判定清单：`bun test`、`git status`、包管理器缓存写入、甚至 `openspec status` 是否被拒不可预知；误伤时用户只看到 `E_MAIN_SESSION_ROUTED_TO_WORKLOOP`，没有"我怎么恢复"的可见路径（只能猜去 `task cancel`）。
  4. 设计只做"锁"，不做"隔离"：主会话与会话 worker 共享同一工作区，才是需要锁的根因；README L94 已明确「并发切片隔离（git worktree / fileset 交集冲突）未迁移」，设计未评估先补隔离来替代粗粒度锁。
  - **全局影响**：这是"主会话不直接干活"决策能否被用户接受的关键。guard 是机械门禁（正确落点），但**范围/解锁/可见性**三缺口会让用户把 workloop 视为"一用就把我锁死"的黑盒，直接摧毁本设计的采纳率；也会迫使实现者为减少投诉临时放行例外，反而击穿不绕过原则。
- **外部最佳实践**：
  - [文档] GitHub Copilot coding agent（https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent）：后台 agent 在隔离环境/独立分支工作，不占用用户当前工作区，主线程继续可用；产出以 PR 交付供人工复核。
  - [经验判断，无外部验证] 后台代理默认应"占隔离工作区"而非"锁用户主会话"；必须锁时，锁应是显式、有范围、可一键交还的。
- **项目现状**：现有 worker guard（`workloop/guard.ts`）只拦 worker 自批审批与改受保护配置，无主会话只读锁；无 worktree 隔离。
- **差距分析**：设计把"防绕过"直接实现为"主会话只读"，跳过了范围界定（项目/路径/工具类别）、解锁动作（takeover/pause 是否释放）、UI 可见性（用户从哪知道被锁、为什么）。
- **建议修法（成本：中）**：guard 收敛为"仅限制绑定 `project_directory` 内的写操作 + 明确列出的修改性工具/shell 判定"，并把 `task pause`/显式 `takeover` 作为一键交还（暂停 workloop、释放写权限、保留现场），同时主会话顶部常驻一条可读状态（谁在写、如何交还）；若后续引入 worktree 隔离，则降级为软提示。

---

### 2. OpenSpec worker 没有"问人/设计缺陷"的升级通道，真实 apply skill 的 Pause 语义在自动执行中被丢弃

- **位置**：§6.3.3 L279-284、§6.4.3 L300-302、§3.2 L111-129（Job 状态机）、§5（双闸门只覆盖审批类）。
- **问题 + 全局影响**：
  1. 真实 `openspec-apply-change` 明确的暂停条件：任务不清晰→问用户；实施发现设计问题→建议改工件；需要超出 spec/tasks 的范围→停下来确认（Step 6 L122-127、Guardrails L189-197）。设计把 apply 路由给无人值守 worker 后，**这些分支没有对应状态/通道**：worker 只能①猜着做（违反 OpenSpec 与项目"不猜"纪律）、②触发 Verifier 失败并消耗重试、③停在 `blocked`，用户只看到失败原因而非"它在等什么问题"。
  2. Job 状态机只有 `waiting_approval` 是唯一的人机交互态（且只由工具审批闸门触发）；Tasks.md 项不清晰、工件需修订、范围超界都不在闸门集合里。
  3. 规划阶段（planning Job）补齐工件后无用户确认环节就直接进入执行，用户对"spec 被 worker 改写成什么样"无感知。
  - **全局影响**：这是"把交互式工作流自动化"的核心用户价值缺口：用户交出的不是只有"干活"，还有 OpenSpec 契约里的"拿不准就问"。缺通道会让失败率上升、错误实现被合入后再返工，并且让"主 agent 只做调度/审批"的协作模型只剩一个审批维度。与 critic 第 3 条（审批原子性）不重复：那条是机制原子性，本条是**缺少一类人机交互态**。
- **外部最佳实践**：
  - [GitHub] durable-agents（研究摘要 L13、L35）：approval gate / paused↔pending 作为 SQLite 内持久一等状态，等待人类不当作失败。
  - [GitHub] durable-workflow local-activities（研究摘要 L19）：外部信号通过持久事件驱动状态机、冷恢复可重放，等待与恢复不依赖进程内事件。
  - [项目参考] `openspec-apply-change` Step 6/7 + Output On Pause 模板：明确要求"pause and ask"并给选项。
- **项目现状**：现有 workloop 只有 `blocked`（重试耗尽）与审批闸门；worker 自述不采信；没有结构化"问题/待决"载荷。
- **差距分析**：设计移植了 OpenSpec 的"每项一 Job + 勾选真源 + 自动归档"机制，却只保留了 OpenSpec 工作流中"自动完成"的那半，丢掉了"停下来问人"的那半。
- **建议修法（成本：中）**：新增作业级 `needs_input` 终态/暂停态（保留会话与 checkpoint，带结构化 question + 建议选项 + attempt 证据），进 notify/TUI「待你处理」，主会话用 `scheduler action=answer` 写回答并恢复原会话续作；超时/无回答按策略转 `blocked`；worker prompt 与 Verifier 机械禁止猜答。并明确 planning 产物变更需一次轻量确认或至少通知可见。

---

### 3. 进度感知=全量推送 + 每 60s 摘要：告警疲劳，反而制造新的黑盒

- **位置**：§2 L56-58、§8.1 L362-367、§10 L391。
- **问题 + 全局影响**：
  1. 状态变化"即时通知"覆盖 queued/dispatching/running/verifying/waiting_approval/stalled/resuming/succeeded/failed/cancelled + 规划/勾选/归档 + 重试/重派 + 暂停/恢复——一个 10 项 change 轻松产生上百条通知；加上 60s 摘要持续数小时，用户会直接关掉/忽略通知，真正需要人处理的（审批、失败、停滞）被淹没。
  2. 摘要"有活跃 Job 就每 60s 发"没有"仅变化时发"与频次/静默期控制；长 pipeline 阶段内 60s 摘要内容几乎相同，属于纯噪音。
  3. 缺少"**待你处理**"聚合（待审批含到期倒计时、blocked/failed 待决策、guard 拒绝、归档失败），用户必须自己在事件流/面板里找。
  4. 只在"推送"层做无黑盒，没有用户侧可判定的可见性 SLA（状态变化到可见 ≤ ?s、心跳 stale 到告警 ≤ ?s）。
  - **全局影响**：设计把"禁止后台黑盒"理解为"多发通知"，但通知有效性是用户价值成立的前提。噪音化 = 等价于无感知；且全量 push 与"不自动注入 LLM 上下文"叠加后，用户只在通知被忽略时失去唯一感知通道。
- **外部最佳实践**：
  - [书籍/文档] Google SRE Book, *Monitoring Distributed Systems*（https://sre.google/sre-book/monitoring-distributed-systems/）：告警必须可行动（actionable），每条 page 都应要求人类采取动作；不可行动的告警应降级为日志/仪表盘。
  - [GitHub] durable-agents / durable-workflow（研究摘要 L13、L19）：等待人类/外部信号是显式 pending 状态，UI 以"待处理"而非事件流呈现。
- **项目现状**：现有 notify feed 已只对少数事件自动写（审批请求/超期/决定、任务 done/blocked），并有"轮询每拍生成过期通知"；没有摘要概念与分级。
- **差距分析**：设计把事件审计（全量、给机器/排障）与用户通知（少而精、给行动）混在同一层，且没有 actionable 聚合面。
- **建议修法（成本：小到中）**：定义三层：① **即时 attention**（仅需人：审批待批/将过期、needs_input、blocked/failed、guard 拒绝、归档失败、心跳停滞、引擎 paused）；② **变化才发的合并摘要**（状态未变不重发，上限频率可配，标注"上次同期进展"）；③ 全量事件只留在 TUI/`scheduler events` 供排障；新增「待你处理」聚合视图（见扩展项 E1）。

---

### 4. OpenSpec 集成范围越界且与真实 OpenSpec CLI 契约不一致：先重写上游、再把本仓初始化捆绑进调度引擎

- **位置**：§2 L44、§6.3.2 L267-277、§6.3.1 L261-265、§13 WL-SCHED-OPENSPEC / WL-SCHED-OPENSPEC-APPLY L429-431。
- **问题 + 全局影响**：
  1. 真实 OpenSpec（`openspec` SKILL/apply skill）存在 **stores（`--store <id>`）、多种 schema（`schemaName` 如 spec-driven 以外）、`instructions apply --json` 提供的 `contextFiles`/`progress`/`lifecycle`/`operationGuidance`、工件位置由 `planningHome/changeRoot` 决定** 等契约。设计的 `parseChange(root, name)` 固定读取 `proposal.md / specs delta / design.md / tasks.md`、`nextUncheckedTask` 解析 `tasks.md`、类型只按 change 类型校验——对使用 store、非默认 schema 或 tasks 文件不在默认路径的合法 change 会直接 `E_OPENSPEC_INVALID` 拒绝。
  2. 在 harness 内原生重写 parse/validate/artifacts/archive/sync specs（"不调用 Python/旧脚本"）与现有 OpenSpec CLI 形成双实现；CLI 演进必然漂移，且 `archiveChange` 要"同步主 specs + 移动 archive"是本身上有破坏性的语义（见发现 5）。
  3. 把"本仓库初始化 OpenSpec 根并把调度引擎设计纳入 change 管理"塞进调度引擎范围：这是两件事（引擎升级 vs 仓库流程切换），混合导致无法各自独立交付/回滚，也让用户以为"用 workloop 必须先接受 OpenSpec 流程"。
  - **全局影响**：OpenSpec 是本设计最大的一块新增面（2 个 phase + 原生适配模块），若从错误的契约假设起步，Phase 6/8 会返工，且直接影响用户：合法的 change 被拒、把精力耗在兼容层而不是调度内核价值。与 critic 第 8 条（参数留白）不同，这是**范围与上游契约**问题。
- **外部最佳实践**：
  - [项目参考] OpenSpec `openspec-apply-change` 的 Step 2/3（`status --change --json`、`instructions apply --change --json`）与 `contextFiles`/`stores` 契约：上游已经提供结构化进度与上下文入口，应作为单一真源。
  - [GitHub] KubeNexus `SCHEDULER_COMPARISON.md`（研究摘要 L23、L36）：调度职责与领域逻辑/放置分离，各自单一真源。
- **项目现状**：仓库当前无 `openspec/` 根；`packages/harness` 已具备严格 TOML/JSON 原生实现能力，但没有任何 OpenSpec 适配层。
- **差距分析**：设计把"OpenSpec 集成"假定为固定四文件布局 + 自研 CLI 等价物，未声明支持的子集/不支持的显式降级路径，也未将集成拆成独立 change。
- **建议修法（成本：中，净减范围）**：调度引擎 MVP 不绑定 OpenSpec；OpenSpec 集成单独 change，优先以 `openspec` CLI 的 JSON 输出（`status`/`instructions apply`）为真源做薄适配（或明确声明仅支持 spec-driven + 默认根，并对 store/其它 schema 给出可行动错误与降级到主会话手动 apply）；本仓 OpenSpec 初始化另立变更。

---

### 5. 自动归档未经用户确认：越过 OpenSpec 的 verify→archive 人工关卡，且同步主 specs 难回滚

- **位置**：§2 L50、§6.3.2 `archiveChange` L275、§6.3.3 L282。
- **问题 + 全局影响**：
  1. 真实 OpenSpec 流程是 apply → **verify（可选）** → archive，且 archive 会更新主 `openspec/specs/`、把 change 移入 `archive/`；项目 `openspec-native.md` 与 closure 还要求归档前双视图同步。设计规定"最后一项执行 Job 成功且 Verifier pass 后**自动**归档"——这里 Verifier 只校验任务项/流水线证据，不代表用户看过结果、不代表 spec 合并正确；用户可能还想追加 tasks、修 design、或先 verify。
  2. 归档后 design 又规定"后续改动必须新建 change，不复用"，等于把"想小改一下"的路径切断，且移动/改主 specs 是**破坏性且难回滚**的动作；设计只提到"备份/回滚记录"，没有用户可理解的确认点。
  - **全局影响**：这是"自动化越过用户控制点"的典型；一旦自动归档错误（tasks 勾选被误判、spec 合并内容错），影响的是项目长期事实源（主 specs），修复成本高。也 Directly 与"用户是否接受主 agent 不直接干活"的心理模型相关：用户可以接受不见代码，但不能接受"连归档都不让我看"。
- **外部最佳实践**：
  - [项目参考] OpenSpec SKILL.md L21-22、apply skill L134（"report completion and suggest review or verification… then ask to archive"）：归档是显式独立步骤。
  - [文档] GitHub Copilot coding agent（同发现 1）：后台代理产出经人工 review 后才合入，不自动合并到主干。
- **项目现状**：现无 `openspec/` 根与适配层，无既有归档行为。
- **差距分析**：设计把"任务项全部勾完"等同于"change 可归档"，省略了人类验证与显式归档确认两个关卡。
- **建议修法（成本：小）**：Task 完成先把 change 置为 `ready_to_archive`（终态可在控制面区分）并发通知/摘要；默认要求用户确认（已有 `scheduler action=openspec_archive`）才归档并展示 diff/备份信息；仅项目配置显式 `auto_archive = true` 时自动执行，并保留事件与备份。

---

### 6. 术语与入口过载：两个"task"、三套工具入口、一长串控制动词，用户/主 agent 容易选错

- **位置**：§3.1/§3.2、§6.3.1 L261-262、§8 L345-353、§8.1 L357-361、§9 L376-383、§6.4.1 L291。
- **问题 + 全局影响**：
  1. **同名冲突**：workloop `Task`（持久待办）与 OpenSpec `tasks.md` 中的 task 项（Job 的执行范围）都叫 task；返回体里同时出现 `task_id/task_code` 与 `openspec_task_line/openspec_task_text`，TUI/摘要写"Task/Job/当前 Job 项"。用户说"取消这个任务"时，主 agent 要在 `task cancel`（整 change）与 `job cancel`（当前一项）间猜。
  2. **入口三套**：`workloop`（add/list/status）、`scheduler`（status/queue/events/控制/openspec_apply/status/archive）、TUI `/workloop`。用户要进度该问哪个？主 agent 该在何时用哪个？没有定义默认入口。
  3. **控制动词爆炸**：engine pause/resume/drain、project pause/resume、job cancel/retry/promote、task pause/resume/cancel/retry、openspec_archive……没有"意图 → 动词"映射（"停掉这个 change 的所有事"、"暂停全部"、"重试这一步"），也没有全局操作确认/预览；`scheduler pause` 一按全项目停摆，极易误触。
  - **全局影响**：产品可用性依赖心智模型简单。术语重叠会在汇报、TUI、工具调用三层造成歧义与误操作（尤其把整 change cancel 当单项 cancel）；入口分散提高主 agent 的提示词依赖，与"机械判定"原则冲突。
- **外部最佳实践**：
  - [文档] Nielsen Norman Group, *10 Usability Heuristics* #2 Match between system and the real world / #3 User control and freedom（https://www.nngroup.com/articles/ten-usability-heuristics/）：用用户语言、一概念一词，并提供明显的取消/确认路径。
  - [项目参考] OpenSpec 术语固定为 change / artifacts / tasks / archive；应把它映射为唯一用户词汇。
- **项目现状**：现有 `workloop` 一个工具 + TUI `/workloop`；术语为 task/pending/running/done/blocked/skipped；无 Job 概念。
- **差距分析**：设计新增 Job/Worker/phase/checkpoint 后未定义**用户面语言**与**默认入口**，只给了工程对象与全量动作。
- **建议修法（成本：小）**：在设计里固定用户面词表（如 change = OpenSpec change、**步骤 step N/M** = tasks.md 项、工单/任务 code 指 workloop Task、Job 仅内部/排障），规定 `scheduler status` 为默认单一入口（项目视图含 change 进度/队列/待你处理/引擎态），控制面提供意图级别名（stop change / retry step / pause all with preview）并标注唯一权威动词。

---

### 7. 每个 tasks.md 勾选项 = 一个新 Session 的 Job：粒度选择缺失，等待与成本对用户不友好

- **位置**：§3.3 L154（每个 Job 独立 Session、不共享会话）、§6.3.1 L262（一项一 Job）、§6.3.3 L282、§6.4.1 L292（apply 总是整 change）。
- **问题 + 全局影响**：
  1. 用户 `openspec_apply` 只能整 change 入队，没有"只做下一项/做前 N 项"选项；一个 10-15 项的 change 变成 10-15 个串行 Job。
  2. 每个 Job 都新建独立 Session（WorkerInstance capacity=1）并跑完整 `pipeline`（dev/test/doc），以及 `buildWorkerContext` 裁剪后重建上下文——项与项之间没有会话/上下文连续性，token、时延与失败面放大；对用户表现为"一个 30 分钟能做完的 change 跑了一下午"，且摘要里只能看到"步骤 3/10 的 phase=test"，看不到该项内部的真实进展。
  3. 用户无法表达"先做一项给我看效果再继续"这种最自然的审批式使用方式（与 OpenSpec 的迭代感相悖）。
  - **全局影响**：影响用户对"调度引擎是否比我自己/主 agent 做更快"的采纳判断；也是成本直接来源。注意这不否定"一项一 Job 便于验证/断点"的合理性，问题是缺少粒度选项与会话续作策略。
- **外部最佳实践**：
  - [GitHub] durable-workflow local-activities（研究摘要 L19）：activity 作为显式重试/超时单元，但同一工作流上下文由工作流历史承载，不要求每一步重建运行环境。
  - [GitHub] Temporal samples-go worker-specific-task-queues（研究摘要 L20）：重试/超时以任务为单位，worker 复用是调度策略而非强制新建。
  - [经验判断，无外部验证] 自动交付默认应提供"小步可停"的粒度控制，避免用户失去中途观察/叫停的节奏。
- **项目现状**：现有 workloop 一个 Task 一个 Session，`maxAttempts` 有界重试；无逐项拆 Job 与跨项会话复用概念。
- **差距分析**：设计把"一项一 Job"提升为唯一粒度，没有 `scope` 参数、批处理上限或已成功连续项的同会话续作策略。
- **建议修法（成本：中）**：`openspec_apply` 增加 `scope: next | first_n | all` 与 `n`；同一 change 连续成功的项可在同一 WorkerInstance/Session 内续作（配置可控，失败/审批/验证失败时强制新会话）；摘要以"步骤 x/M + 当前项内最近事件"呈现。

---

### 8. 缺少面向用户的成功判据与可见性 SLA："禁止黑盒"目前不可机械判定

- **位置**：§2 L58（可观测原则）、§8.1 L372（反用例）、§10 L392-398（验收判据全是技术不变量）、§13 WL-SCHED-OBSERVABILITY/E2E L433-434。
- **问题 + 全局影响**：
  1. §10 的验收全部是引擎正确性（原子认领、恢复、配额、审批、迁移、事件），没有一条能检验"用户是否真的知道进度与异常"；
  2. 反用例（长时间无进度、重试耗尽、审批挂起、归档失败）只写成自然语言，没有"多久内必须出现在哪个通道"的时限与可测断言；
  3. 没有衡量**长期使用价值**的指标：如每 change 需人工介入次数（审批/needs_input/blocked）、通知噪音量（每活跃小时推送条数）、主会话 guard 误伤次数、apply 到首次可见进度耗时、可见性事故数（活跃 Job 无可见更新）。
  - **全局影响**：本设计的核心用户价值是"交给 workloop 后不再黑盒"和"协作分工可接受"。没有可判定判据时，Phase 10/11 会以"TUI 做了、通知发了"当完成，无法证明价值，也无法在后续迭代中收紧阈值（正是 `criteria-evolution` 要求的 M 表形态）。
- **外部最佳实践**：
  - [书籍/文档] Google SRE Book, *Monitoring Distributed Systems*（https://sre.google/sre-book/monitoring-distributed-systems/）：可观测性以可度量的信号（延迟/流量/错误/饱和度）与明确 SLO 表达，告警目标是可行动。
  - [项目参考] `~/.ai/harness/criteria-evolution.md` 的 M 表形态与 `check-adversarial` 反向样本实践：判据要可机械判定并有反向样本。
- **项目现状**：`observe` 已给出只读投影与证据缺口；TUI `/workloop` 有状态/证据展示；但无可见性 SLA 与用户向指标。
- **差距分析**：可观测被设计成"有面板 + 有通知"，没有被定义成"在时限内、在指定通道、对指定异常可验证地显式出现"。
- **建议修法（成本：小）**：在 §10 增加"用户体验验收"一节：明确可见性 SLA（如状态变化 ≤5s 进 notify/投影；心跳 stale 超阈值 ≤1 个对账周期告警；归档失败即时 error）；把反用例写成故障注入 E2E 断言（stalled/approval/guard 拒绝/归档失败必须出现在 notify + TUI + 摘要三处或指定通道）；设指标基线（每活跃小时通知上限、人工介入次数、guard 误伤次数）并在 WL-SCHED-E2E 验收。

---

## 需求扩展项（驱动下一轮）

| # | 扩展项 | 用户价值（谁/什么场景） | 完成判据 | 规模 | 判据自检 |
|---|---|---|---|---|---|
| 1 | **「待你处理」聚合视图**（`/workloop` + `scheduler status` 统一段） | 使用 workloop 的所有项目用户：不必盯事件流/摘要，一眼看到待审批（含剩余 TTL 倒计时）、`needs_input`、blocked/failed 及建议动作，并可在本处一键处理 | ① 投影包含待审批/needs_input/blocked/failed/归档失败/guard 拒绝六类并带 taskCode、原因、剩余时间；② 从该视图执行审批/回答/retry/cancel 后状态迁移并写 scheduler_event；③ E2E 注入每类对象，均在该视图与 notify 同时出现，断言无遗漏；④ 只读投影，不自动注入 LLM 上下文 | 3 tasks | 1✅ 2✅ 3✅ 4✅ 5✅（独立 harness.db 只读投影，不改官方库） 6✅ |
| 2 | **执行中升级通道 `needs_input`**（worker 停下来问，不猜） | 用户与主 agent：OpenSpec 实施中遇到 tasks 不清晰、设计缺陷、范围超界时，worker 保留现场提结构化问题，用户回答后原会话续作；避免错误实现与无意义重试 | ① 状态机含 `needs_input`（保留 session/checkpoint，记录 question/选项/evidence）；② 主会话/用户经 `scheduler action=answer`（或 workloop）提交回答后同会话恢复，无重复建会话；③ 超时或显式拒绝按策略转 `blocked`，不伪装完成；④ 反向测试：worker 无答案时不得继续修改代码/勾选 tasks.md；⑤ 接入「待你处理」与 notify | 4 tasks | 1✅ 2✅ 3✅ 4✅ 5✅ 6✅ |
| 3 | **`openspec_apply` 范围与续作选项**（`scope: next/first_n/all` + 连续成功项可选同会话续作） | 想小步验证效果的用户/主 agent：先跑下一项看结果再决定是否继续整 change；启用续作后减少逐项重建 Session 的成本与等待 | ① 参数校验与幂等：`scope=next` 只生成对应项 Job，重复 apply 返回既有句柄；② 连续成功后同 change 下一项可在原 Session 续作（策略可配置，失败/审批/验证失败强制新会话）；③ 测试覆盖 scope 各值、续作与强制新会话两种路径、`x/M` 进度一致；④ 响应/摘要显示总项数与本次范围 | 3 tasks | 1✅ 2✅ 3✅ 4✅ 5✅ 6✅ |
| 4 | **主会话接管与只读提示**（`takeover` + 常驻可见状态） | 用户被迫让出主会话写权限时：能清楚知道"当前为何只读、哪个 change/步骤在占用"，并能一键交还写权限（暂停 Task、保留现场），事后续跑 | ① 主会话 guard 命中时返回可读状态/提示（change、步骤、查看与交还方法），工具拒绝文案含解锁动作；② `scheduler action=takeover` 暂停绑定 Task、释放主会话写权限、保持 workloop 现场与 checkpoint；③ resume 后 guard 重新生效；④ E2E 断言 takeover 前后写工具可用/被拒与事件记录；⑤ 只作用于绑定 `project_directory` 与绑定会话 | 3 tasks | 1✅ 2✅ 3✅ 4✅ 5✅ 6✅ |

## 本轮不建议做的事（≥1 条）

| # | 考虑过的事 | 不做的理由 |
|---|---|---|
| 1 | 每条状态迁移都 push 通知、活跃期无条件每 60s 发摘要 | 告警疲劳使唯一感知通道失效，等于把"禁止黑盒"做成"用户静音"；应改为分级 + 变化才发 + 「待你处理」聚合（见发现 3） |
| 2 | 保留"小改动允许主会话直接实施/放行 guard"的例外 | 与"能力固化 / 防绕过"的核心决策冲突，例外规则无法机械判定；小改动走普通对话或先 `takeover` 即可 |
| 3 | 在调度引擎 MVP 内原生重写 OpenSpec CLI 全量能力（stores/多 schema/lifecycle/sync specs）并把本仓 OpenSpec 初始化捆绑进来 | 越出 MVP 边界且与上游双实现必然漂移；OpenSpec 集成应拆成独立 change 并以上游 JSON 契约为真源（见发现 4） |
| 4 | 为进度条提供百分比或完成时间 ETA | 设计 §2 L58/§8.1 L372 已明确禁止伪造；无依据的估算比没有更糟，只用真实 `x/M`、阶段、耗时、最近事件 |

## 收尾一问的答案

> 具体项：本轮不止修缺口，补了 4 条让协作闭环完整的扩展项——「待你处理」聚合视图（解决人找不到事）、`needs_input` 升级通道（解决 worker 无处问人）、apply 范围/续作选项（解决用户无法小步控制）、主会话 takeover（解决只读锁的退出路径）。它们共同把"主 agent 调度 + user 决策 + workloop 执行"的三角补成可操作、可验证的体验，而不是只修正确性。

## 总体结论

**结论：需修订（需产品侧修订后再进入实施；不驳回，方向成立）。**

Task 1:N Job、双闸门、OpenSpec change 绑定、进度可见性与主会话不直接实施的方向与用户价值一致，且"能力固化优先于模型自律"落点正确。但产品面有 5 项必须在 Phase 1 前修订：

1. **主会话 guard 范围与退出路径**（发现 1 + 扩展项 4）：否则"apply 一次就锁死主会话"不可接受；
2. **worker 的人机升级通道缺失**（发现 2 + 扩展项 2）：OpenSpec 的"拿不准就问"在自动执行中无落点；
3. **通知模型会告警疲劳、缺「待你处理」聚合**（发现 3 + 扩展项 1）；
4. **OpenSpec 集成越界且契约与真实 CLI 不一致**（发现 4、5）：应拆 change、上游为真源、自动归档默认需确认；
5. **用户面术语/入口/控制面需收敛**（发现 6）并有可机械判定的可见性验收（发现 8）；粒度选择与粒度选择（发现 7 + 扩展项 3）作为下一轮需求。

其余技术正确性问题以 critic/architect/senior-dev/qa 发现为准，本报告不重复。
