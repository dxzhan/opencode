# QA 评审：Workloop 调度引擎设计

- 评审对象：`docs/design/workloop-scheduler-engine.md`（2026-12-17）
- 评审角色：QA（判据可判定性 / 验收可复验性 / 测试策略）
- 证据基线：设计文档全文、`docs/reviews/evidence/2026-12-17-scheduler-design/research.md`、OpenSpec SKILL 与 `openspec-apply-change` SKILL、`packages/harness/test/*`、`packages/harness/src/{db.ts,plugin.ts}` 与 `src/workloop/*`
- 说明：本文“现状”均按仓库实际核对；外部来源 star 数 `research.md` 未逐一核验，本报告不虚构 star 数，统一标注“star 未核验”。

## 结论：需修订（不可原样进入实施）

设计主干与行业最优实践高度对齐（单 leader + fencing、`BEGIN IMMEDIATE` 原子认领、Driver 只报事实/Verifier 判成功、审批一等状态、无抢占但避免头阻塞），但**验收判据与测试策略层面存在多处“不可判定/不可复验/仅单进程假通过”缺口**，且状态机与恢复路径有未定义分支。以下 10 条发现按严重度排序。

---

## F1（P0）阈值与验收判据大量“待定”，§10 无法判定通过或失败

- **位置**：§3.4（unknown 重试上限“需在实现阶段定义”）、§4.1（`aging_boost_per_step`/`aging_max_boost`/`approval_wait_ttl_ms`“待定”）、§8.1（“心跳 stale”“租约即将过期”无阈值）、§10（“配额/优先级/老化/项目轮转测试覆盖”“不永久挂起”）、§12.8（配置缺失行为待评审确认）
- **问题 + 全局影响**：
  - 违反“每个指标追问四件事”（事件定义/分子分母/数据源/自动测量）。如“不永久挂起”没有最长恢复时限；“心跳 stale”没有具体表达式（`now - heartbeat_at > ?`）；老化只有概念无公式和上限常量。实现者可各自取值，测试断言只能自说自话，验收条款无失败判据 = 不可复验。
  - “待定”集中落在全局单引擎最核心的安全阀（老化上限、审批 TTL、unknown 上限、配置缺失行为）；一旦实现阶段谁先写谁定，评审无法再拦住“老化压过安全门禁”或“unknown 无限重试”的既有风险（§12.4/§12.7）。
  - `scheduler.toml` 缺失是“报错”还是“bootstrap 建模板”在 §4.1/§12.8 自相矛盾（“首版可要求存在” vs “倾向 bootstrap 创建模板”），验收无法判定。
- **外部最佳实践**：[agentic-patterns.com Fair-Share Task Queues with Heartbeat Leases](https://www.agentic-patterns.com/patterns/fair-share-task-queues-with-heartbeat-leases)（加权 DRR + heartbeat lease，参数显式化）；[system-design-skills task-scheduling deep-dive](https://github.com/proyecto26/system-design-skills/blob/main/skills/task-scheduling/references/deep-dive.md)（aging 有界、TTL 大于 p99 时长、心跳 stale 可观测）；[Stackbook: Designing a Distributed Job Scheduler](https://www.stackbook.io/architectures/designing-distributed-job-scheduler)（oldest-due 告警需阈值）。以上均为研究摘要收录来源，star 未核验。
- **项目现状**：`pipeline.toml` 已有“严格校验未知键/重复键/范围”的实现与测试（`test/workloop.test.ts:386-441`），可直接复用到 `scheduler.toml`；但调度参数一个都未定值。
- **差距**：已有严格校验范式，但缺少“参数定值 + 判据可观测出口（DB 行/事件/通知/退出码）”的验收表。
- **建议修法**：在文档中补齐“参数定值表（默认值+上下界+负样本）”与“§10 验收判据表（Given/When/Then + 数据来源表/字段 + 自动断言路径 + 失败判据）”；每个“待定”必须删掉或写成具体数值；`scheduler.toml` 缺失行为二选一并写死。

---

## F2（P0）Job 状态机存在未定义/不可达恢复分支，崩溃恢复无法覆盖验证

- **位置**：§3.2 状态机 vs §3.5(7)、§5.2、§10、§12.5
- **问题 + 全局影响**：
  - `dispatching` 只有 `→running / →failed / →cancelled`，**没有 `→stalled`**，但 §10 声称“running/dispatching 在租约/对账后恢复为 stalled/resuming/failed/retry”；图与验收自相矛盾。
  - `verifying` 只有 pass/fail，**没有崩溃/租约过期/取消分支**，§10 也未提 `verifying` 的恢复。崩溃在 verifying 期间会永久停留或依赖未定义行为。
  - `waiting_approval` 批准后进 `queued`（“恢复原会话”），但 §3.5(3) 又把 `queued` 当全新可认领候选，且“同 Task 单活跃 Job”约束没有说明 `queued` 携带 `session_ref` 时如何区分“新派发”与“续作已存在会话”；若丢失上下文会重复建会话或漏恢复。批准→`resuming`? 图中也无此边。
  - `waiting_approval` 期间 WorkerInstance/Session 死亡（§12.4 明确存在该风险）无迁移边；租约到期后按什么处理未定义。
  - 这些是“不可达分支/未定义分支”的教科书形态：要么测试永远写不出来，要么只测得到正常路径（假通过）。
- **外部最佳实践**：[durable-agents](https://github.com/AleBrito124356/durable-agents)（approval gate 映射为 paused↔pending/running，attempt 不把审批等待计为失败；visibility timeout 回收崩溃）；[durable-workflow/workflow local-activities](https://github.com/durable-workflow/workflow/blob/main/docs/architecture/local-activities.md)（lease 过期后冷恢复并写 Replay/Timeout 事件）；[Temporal worker-specific-task-queues](https://github.com/temporalio/samples-go/blob/main/worker-specific-task-queues/README.md)（worker 崩溃任务保留到超时/重试）。star 未核验。
- **项目现状**：现有 `monitor.ts`/`monitor.test.ts` 只覆盖任务级 `stalled/resuming` 探测决策；`loop-lease` 覆盖租约接管，但没有 Job 全状态迁移表，也无恢复矩阵测试。
- **差距**：缺少“状态 × 触发事件”完整迁移矩阵与每态超时/恢复边；`dispatching`/`verifying`/`waiting_approval` 的崩溃语义空白。
- **建议修法**：补全 Job 迁移表（含每态崩溃/租约过期/取消/审批过期边与目标态），并增加“每个非终态至少一条超时恢复边”的完备性单测；明确 `waiting_approval` 批准后是走 `resuming` 而非裸 `queued`，且 `queued` 不允许携带可复用会话。

---

## F3（P0）原子认领与 fencing 的“反向样本”只在单进程同连接下证明，无法排除真实重复执行

- **位置**：§3.5(1)(6)、§7.1 事务与原子性、§10 第 1 条“并发 claim 测试同一 Job 只有一个 owner”、§12.5
- **问题 + 全局影响**：
  - 现仓库租约测试（`test/loop-lease.test.ts`）在**一个 bun 进程、一个 `openHarnessDbAt` 连接**内创建两个 controller 验证 epoch；没有真正并发进程竞争同一 SQLite 写锁。单连接无法证明 `BEGIN IMMEDIATE` + `busy_timeout(5000)` 下的跨进程认领唯一性、写锁竞争或 `SQLITE_BUSY` 退避行为。
  - 设计没有定义“fence 失败”的可观测契约：被 fencing 掉的旧实例写状态/写事件时必须返回什么错误码/拒绝何时生效（应在写回与事件插入前），验收没有失败判据就无法自动断言“旧实例写被拒”。
  - 若认领与事件/租约写不在同一事务或事件失败被吞，会出现“状态迁移成功但无审计”或“旧 leader 覆盖新状态”；风险 §12.1/§12.5 只说“需测试”，无具体测试项。
  - 全局影响：at-least-once 下重复派发会导致同一项目并发两个 Session 写同一工作区，属于最高代价故障，当前测试策略给的是虚假信心。
- **外部最佳实践**：[anantdwiv12/workqueue](https://github.com/anantdwiv12/workqueue)（每次 claim 在 `BEGIN IMMEDIATE` 内完成回收过期租约+选候选+attempts+++新 lease token）；[AWS Builder Center fault-tolerant scheduler](https://builder.aws.com/content/3MMVN8Vk2QHtwwA5jN9JSmxtaLD/designing-a-fault-tolerant-distributed-job-scheduling-platform-architecture-execution-guarantees-and-intelligent-workload-management)（lease 过期不保证旧 worker 已停，需 fencing token 或下游幂等）；[Stackbook](https://www.stackbook.io/architectures/designing-distributed-job-scheduler)（at-least-once + 幂等 handler）。star 未核验。
- **项目现状**：`src/db.ts` 已启用 WAL + `busy_timeout=5000` + `BEGIN IMMEDIATE`；`loop-lease.test.ts` 证明 epoch 接管逻辑正确（单进程）；`workloop.test.ts` 的 claim 测试为顺序调用。无多进程/SIGKILL 测试。
- **差距**：缺“双进程并发认领 N 次恰好 1 个 owner”“进程 A 持租约被 SIGKILL → 进程 B 接管 → 冻结的 A 恢复后写回被拒（错误码 + 无状态变化 + 无事件）”“SQLite 写锁竞争不丢迁移”三类反向样本。
- **建议修法**：增加子进程故障注入测试（真实 spawn + SIGKILL/暂停 + 独立连接），并在设计中定义 fence 拒绝错误码与断言点（拒绝旧 epoch 的 job update、event insert、lease renew/release）。

---

## F4（P0）主会话 guard“任何可能修改工作区的 shell/execute”不可操作化，且缺子会话/OpenSpec CLI 绕过反向样本

- **位置**：§6.4(2)、§6.3.2 并发/安全、§5.2 worker guard、§3.1（paused/manual_blocked）、§6.4(5)
- **问题 + 全局影响**：
  - “任何**可能**修改工作区的 shell/execute 调用”不是可机械判定的定义（命令文本无法静态判定任意写副作用），实现者只能猜规则，测试无法给出穷尽判据；这直接违背文档最高纪律“能机械判定的约束必须落到代码/事务/门禁与测试”。
  - 未被禁止的路径至少包括：worker 通过 shell 执行 `sed -i openspec/changes/<name>/tasks.md`、`openspec` CLI（apply/archive/update）、`git checkout/reset`、写 `.ai/` 配置；主会话通过 `subagent` 派生新 session（新 sessionID 不匹配 `dispatcher_session_id`）或通过 bash 管道写文件。现有 `guard.test.ts` 只测 `approval`/`memory`/`edit` 的 5 个用例，**无 shell/execute/subagent/OpenSpec 文件负样本**。
  - guard 绑定 `dispatcher_session_id` 存 DB，但未定义插件重启后 guard 是否从 DB 恢复（不能依赖内存态）；若只存内存，重启即绕过。
  - 活跃状态集合自相矛盾：§6.4(2) 列 `queued/planning/dispatching/running/waiting_approval/verifying`，但 §5.2/§3.1 的 `manual_blocked`/`paused` 与 §6.4(5) “cancelled/blocked 也解除”冲突；边界状态未定义会导致测试期望不一致。
  - 全局影响：guard 是“防主 agent 绕过调度器”的唯一机械闸门，不可判定 + 无绕过样本 = 只在纸面生效。
- **外部最佳实践**：[durable-agents](https://github.com/AleBrito124356/durable-agents)（权限/审批作为持久化状态而非提示词约定）；能力白名单/默认拒绝（deny-by-default tool policy）是 agent runtime 通行做法（来源为工程经验判断，research.md 未收录 guard 专门样本，建议补调研）。star 未核验。
- **项目现状**：`src/plugin.ts:487` 已接 `execute.before` hook 调 `guardWorkloopToolCall`；`src/workloop/guard.ts` 目前只做具体工具名/路径匹配；`test/guard.test.ts` 无 shell/execute 用例。
- **差距**：没有“工具 × 参数”允许/拒绝判定表，没有子会话继承规则，没有 OpenSpec 工件的 shell 写保护，没有重启后 guard 持续性测试。
- **建议修法**：把 guard 规则改为 deny-by-default 的“工具+参数”判定表（可现状枚举：写类工具一律拒；shell/execute 按命令白名单+受保护路径拒绝；subagent 继承 dispatcher 绑定），并加反向测试集：shell 改 tasks.md / openspec CLI / git 写操作 / subagent / 插件重启后仍拒绝，同时统一活跃状态集合。

---

## F5（P1）OpenSpec 断点续作“双源”无冲突消解与崩溃窗口定义，自动归档失败路径不可验

- **位置**：§6.3.3 双源与执行流程、§6.3.2 `completeTask`/`archiveChange`、§2“归档前做校验与备份/回滚记录”、§12.10
- **问题 + 全局影响**：
  - `tasks.md` 勾选（文件系统）与 `jobs/checkpoints`（SQLite）分属两个存储，不可能同一事务；文档只说“双源”，未定义崩溃窗口后的**对账规则**（哪边为准、如何发现漂移、如何告警）。具体窗口：① 已写 `[x]` 但 Job 状态/事件未落库；② Verifier pass 已落库但 checkbox 未写；③ archive 中途（specs 已同步、change 目录未移动）。
  - 结果可能是：重启后 `nextUncheckedTask` 跳过未验证项并继续，造成“被偷勾即误完成”的变体；或验证记录悬空、重复执行同项；archive 半成品目录无法被幂等识别。
  - `archiveChange` 的“备份/回滚记录”无数据来源、无失败注入测试；`completeTask` 幂等只定义了“已是 [x] 不改”，未定义“文本行号漂移/重复项”的行为。
  - 全局影响：OpenSpec 集成是本次设计的核心卖点，断点续作正确性依赖这些窗口，当前设计无法判定是否安全。
- **外部最佳实践**：[durable-agents](https://github.com/AleBrito124356/durable-agents)（事件/状态恢复与幂等）；[durable-workflow/workflow local-activities](https://github.com/durable-workflow/workflow/blob/main/docs/architecture/local-activities.md)（history 重放与 visibility/Replay 事件）；`openspec-apply-change` SKILL 本体要求勾选前确认 `sourcePath/line` 仍匹配任务描述（说明行位校验是必要条件）。star 未核验。
- **项目现状**：OpenSpec 原生适配模块尚不存在（只有设计）；OpenCode 侧无 tasks.md 写逻辑；现有 DAG/store 测试不涉及文件与 DB 双写窗口。
- **差距**：缺“崩溃窗口 × 预期不变量 × 对账后状态”表；缺故障注入点定义（写 checkbox 前后、写 job 状态前后、archive 每步前后）。
- **建议修法**：定义单一收敛规则（例如 Job 的 `openspec_task_line + text hash + pending_verdict` 为待办检查点，启动时对账：checkbox 领先 DB 时不得直接跳过，标记异常并重验；DB 领先 checkbox 时幂等补勾；archive 用状态行标记阶段并支持重入），并用注入式双写故障测试锁定。

---

## F6（P1）审批闸门跨存储/跨进程原子性与 TTL 未定义，旧审批兼容与并发竞争无测试

- **位置**：§5.2、§7.1（审批/通知保留 `harness_state`）、§2“审批失败”行、§12.4、§6.4（worker guard）
- **问题 + 全局影响**：
  - 审批记录留在 `harness_state`，Job 状态进新表；文档未声明“创建 approval + Job→waiting_approval + 写事件”是否在同一事务，也未定义谁写（worker 进程 tool hook 写审批 vs 调度器进程写 Job 状态）的先后与补偿。并发下可能出现：审批已批但 Job 仍是 running；Job 已 cancelled 但审批仍可被 approve；或重复 approve 产生两条迁移。
  - `approval_wait_ttl_ms` 无默认值（F1），过期检测依赖 periodic reconcile（`reconcile_interval_ms=15000`）→ 过期实际延迟上界未定义，无法断言 `approval_expired` 发生时间。
  - `waiting_approval` 释放槽位但保留 Session/租约：文档未给会话保留上限或 TTL 清理规则（§12.4 自认风险），“大量待审批会话占用资源”没有可测阈值；批准后“不重复创建新会话”也没有可断言计数（session create 次数 / session_ref 相等）。
  - 旧审批记录没有 `jobId`（§7.1“兼容旧解码”）：未定义解码后如何关联/展示，缺迁移兼容测试；worker 自批防护已有但缺“worker 经 shell/其它工具调审批”的负样本。
- **外部最佳实践**：[durable-agents](https://github.com/AleBrito124356/durable-agents)（approval gate 作为持久状态，attempt 不把审批等待计失败）；[Temporal worker-specific-task-queues](https://github.com/temporalio/samples-go/blob/main/worker-specific-task-queues/README.md)（升级/超时语义显式）；[Kueue/KubeNexus 对比](https://github.com/kube-nexus/kubenexus-scheduler/blob/main/docs/SCHEDULER_COMPARISON.md)（admission/配额职责分离）。star 未核验。
- **项目现状**：`src/approval.ts` 与 `test/approval.test.ts` 覆盖现有 approval 存取；`src/workloop/guard.ts` 阻止 worker 自批（`test/guard.test.ts`）；尚无 jobId 关联、跨进程竞争、TTL 过期测试。
- **差距**：缺审批↔Job 状态的事务/顺序契约、竞态用例（approve vs cancel vs expire 两两并发）、`approval_wait_ttl_ms` 定值、会话/租约上限与清理断言。
- **建议修法**：明确审批单事务边界或两阶段补偿（Job 存 `approval_id` + 状态以 Job 为准），固定 TTL 与过期扫描延迟上界，并补“并发 decide/expire/cancel 恰好一个终态”“批准复用同一 session_ref 且 session 创建计数=1”“旧无 jobId 记录解码不崩”测试。

---

## F7（P1）周期摘要/通知“60s”“即时”缺操作化定义，可观测反例无阈值且缺“不注入 LLM”负向断言

- **位置**：§8.1（周期摘要频率、异常显式展示、TUI 与反用例）、§10（只读投影）、§12.10
- **问题 + 全局影响**：
  - “有活跃 Job 时默认每 60s 发一次”没有定义事件计数口径：N 个活跃 Task 是 1 条引擎级摘要还是每个 Task 各 1 条？“摘要去重/限频”的去重键与合并窗口未定义；停发条件（“空闲/暂停/无活跃 Job”）的判定时点与宽限未定义 → 测试无法断言“59.9s 不发、60.0s 恰好一条”或“空闲后下一周期不发”。
  - “状态变化即时通知”中“即时”无延迟上界（是事件事务内同步写 notify 还是等 reconcile tick？），无法测量；push 失败时状态应为“未送达/尽力”，文档未定义状态字段，易伪造成功。
  - “心跳 stale”“租约即将过期”“探测超时”等反例没有阈值来源（同 F1），反用例只是场景清单，非可失败判据。
  - 缺少“摘要/通知绝不自动注入 Session 上下文”的正向可验证断言（现有设计只写“不得”，没有测试手段；需能断言 session prompt/上下文里不存在 digest 字段）。
  - 全局影响：“禁止后台黑盒”是本设计的头号产品承诺，但当前全部为文案，没有一个指标能在 CI 里被自动化测量。
- **外部最佳实践**：[Stackbook](https://www.stackbook.io/architectures/designing-distributed-job-scheduler)（oldest-due/滞留告警阈值显式）；[system-design-skills deep-dive](https://github.com/proyecto26/system-design-skills/blob/main/skills/task-scheduling/references/deep-dive.md)（heartbeat stale age 可观测）；[durable-workflow local-activities](https://github.com/durable-workflow/workflow/blob/main/docs/architecture/local-activities.md)（Replay/Timeout 事件即观测源）。star 未核验。摘要限频/去重属工程经验判断，需补调研。
- **项目现状**：`src/observe.ts`、`src/notify.ts` 有基础投影/通知与测试（`observe.test.ts`、`notify.test.ts`）；`autonomy.ts` 心跳可持久化（`heartbeat.test.ts`）；但无周期摘要生成器、无限频去重、无注入断言。
- **差距**：缺摘要口径（每条摘要对应事件定义）、字段数据来源映射（每个数字写哪张表/哪次查询）、时钟注入测试、送达状态与不注入断言。
- **建议修法**：在 §8.1 增加“字段→数据源→断言”表与摘要口径定义（引擎级一条/周期、去重键、停发条件），所有阈值配置化并写时钟注入测试：活跃 60s 恰好 1 条、空闲 0 条、异常必现于摘要/通知、上下文注入=0、push 失败不标成功。

---

## F8（P1）缺测试组合裁剪矩阵与阶段门禁可复验判据，状态/控制/配额组合呈指数增长

- **位置**：§13（各阶段 + E2E 第 11 阶段）、§10、§12.1/§12.7
- **问题 + 全局影响**：
  - 组合维度：13 个 Job 态 × 控制动作（scheduler pause/resume/drain、project pause、job cancel/retry/promote、task pause/resume/cancel/retry）× 配额维度（全局/项目/Driver/无）× Driver（fake/session）× OpenSpec 类型（功能/重构/契约/BUG/运维）× 故障注入点。文档没有任何裁剪矩阵，要么测试爆炸，要么随机挑几条导致大量交叉路径永远不测（尤其“暂停/审批在途 + 重新派发 + 配额释放”）。
  - §13 每阶段“流水线 dev/test/doc 证据全 pass 才算完成”没有说明：测试命令（仓内是 `bun test`，见 `packages/harness/package.json`）、必须包含哪些反向样本、覆盖率或迁移样本清单、是否允许 flaky/重试。没有失败判据的“证据全 pass”可被空跑满足。
  - E2E 第 11 阶段列了十余个场景在同一句里，没有给出 mock provider 如何模拟慢/卡/崩溃、隔离 HOME 如何注入时钟、如何断言“崩溃重入”等关键测试设施设计；这决定 E2E 能否真正测到而非只走通。
  - §12 风险仅列“需测试”，未映射到具体测试或验收判据（风险→测试无追踪）。
- **外部最佳实践**：行业通行做法是状态迁移全覆盖 + 反向样本 + 风险驱动的成对组合（pairwise）与属性测试；研究摘要中 [cronoq](https://github.com/synaptiai/cronoq)（优先级/aging/DAG/租约/死信显式测试面）、[sqlite-jobq](https://github.com/Flash-ware/sqlite-jobq)（重试/延迟/优先级矩阵）可作参考；[Kubernetes Preemption](https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption)（不可调度高优先级跳过、头阻塞用例）。star 未核验。裁剪矩阵为工程经验判断。
- **项目现状**：`test/workloop.test.ts`/`autonomy.test.ts` 用单文件 `describe/test` 覆盖现有行为，测试命令为 `bun test`；无调度引擎测试矩阵，亦无故障注入设施。
- **差距**：缺“状态×控制/故障/配额”裁剪矩阵、缺风险→测试追踪表、缺阶段门禁的最低断言（至少 1 条反向样本 + 指定命令 + 指定 fixture）。
- **建议修法**：在文档新增“测试策略附录”：①状态迁移全矩阵单测（每格正/负样本）；②控制×状态成对矩阵；③属性型排序公平与老化测试（注入时钟+固定种子）；④故障注入点清单；⑤阶段门禁 checklist（命令、必含负样本、证据字段）；§12 每条风险必须指向具体测试编号。

---

## F9（P2）迁移验收缺可复验细节：状态映射、跳过报告、打断幂等、备份验证未定义

- **位置**：§7.2、§12.3、§10 第 5 条
- **问题 + 全局影响**：
  - “有 evidence/session/完成态的旧 Task 生成历史 Job 快照”是模糊条件：旧 Task 有 `attempts>0` 但无 evidence、有 session 但无终态、`blocked/skipped` 的映射未定义；没有“旧字段→新表字段”映射表，无法验证“证据不丢”。
  - “跳过非法 JSON 并显式报告”没有定义报告出口（事件行？启动警告？退出码？迁移统计表？）；若只是跳过而不阻断/告警，验收无法区分“迁移成功”与“部分丢数据成功”。
  - 迁移被中断（进程在迁移事务/备份中崩溃）后的幂等恢复未列测试；现有 `db.test.ts:84` 只覆盖 v1 就地升级，无 v2→v3 迁移 fixture、无“迁移统计数=预期”断言、无备份可还原的演练断言（现有备份/损坏恢复测试在 `db.test.ts:124-258`，是通用 DB 维护，不是 v2→v3 迁移专项）。
- **外部最佳实践**：[durable-agents](https://github.com/AleBrito124356/durable-agents)（状态/事件与幂等入队）；[Stackbook](https://www.stackbook.io/architectures/designing-distributed-job-scheduler)（唯一 key 幂等入队）。迁移具体映射规则属工程经验判断。
- **项目现状**：`db.ts` 已有 premigrate 备份、quick_check、回滚与备份轮转；`db.test.ts` 有 v1 升级与损坏恢复测试。`workloop/model.ts` 为现有 Task 字段来源。
- **差距**：无旧状态→新状态映射表与 fixture 矩阵；无“跳过项清单 + 计数”可断言出口；无迁移中断重入测试。
- **建议修法**：补映射表 + 每态 fixture + 迁移报告 schema（迁移数/跳过键列表/错误计数，存事件或日志行并断言）；测试覆盖 v1→v3、v2→v3、损坏/中断重入、备份还原对照证据数。

---

## F10（P2）Verifier `unknown` 与“Driver 不能决定成功”缺边界值/负样本，存在假通过路径

- **位置**：§3.4（unknown 策略、`pass` 才 succeeded）、§2“Worker 返回契约”、§3.2 终态语义、§3.3 Driver 契约
- **问题 + 全局影响**：
  - “Driver 返回不能直接令 Job succeeded”是核心断言，但验收里没有一条由 fake driver 返回 `{ok:true, detail:"done"}` 的负样本测试证明 Job 停在 verifying 且最终由 Verifier 裁定；`unknown` 上限未定值（F1），未定义 unknown 是否计入 attempt/是否可能无限循环；没有“unknown 绝不映射为 succeeded / 在投影里显示为完成”的反例。
  - 未定义 pipeline 缺失/空阶段/全部断言 indeterminate 时的 verdict（pass? unknown? 拒绝派发?）；现有 `assert.ts`/`pipeline.ts` 有 indeterminate→unknown 概念，但需在调度器层验证。证据 sha256 被篡改时 Verifier 是否复验、证据路径越权（指向项目外）如何处理，未定义。
  - 全局影响：若实现者把 unknown 当 fail（可接受）或当 pass（致命），或 Driver 的“结束”事件被当作完成，整个“可插拔 Verifier”的信任根就塌了；没有反向样本就无法在评审/CI 中阻挡。
- **外部最佳实践**：[Temporal worker-specific-task-queues](https://github.com/temporalio/samples-go/blob/main/worker-specific-task-queues/README.md)（worker 只报告执行事实/任务保留，结果裁定独立）；[durable-agents](https://github.com/AleBrito124356/durable-agents)（attempt/状态与结果分离）；[Kueue/KubeNexus](https://github.com/kube-nexus/kubenexus-scheduler/blob/main/docs/SCHEDULER_COMPARISON.md)（执行/准入/配额职责分离）。star 未核验。
- **项目现状**：`pipeline.ts` 已有 stage 失败/unknown 语义（见 `workloop.test.ts:720` 失败阶段阻断与证据提交），`assert.ts` 有 verdict 概念；但无调度器级 fake driver + 不调用 Verifier 的负样本。
- **差距**：缺 Verifier 边界矩阵（缺失 pipeline/空阶段/unknown/证据哈希不符/未知 verdict 枚举）与“无 Verifier pass 不得 succeeded”的强制测试。
- **建议修法**：固定 unknown 重试上限与终态映射（failed reason=verifier_unknown），增加 fake driver 成功声明 + Verifier fail/unknown + 证据篡改的负样本测试，并在状态机层加断言“succeeded 迁移必须携带 verifier verdict=pass 与 evidence sha256”。

---

## 总体结论

**需修订**。设计方向正确，但需在进入 Phase 1 前完成以下修订：补齐所有阈值/验收判据定值（F1）、补全状态机恢复边（F2）、把并发/fencing/guard/迁移/审批/断点续作的验收改写成带失败判据与反向样本的可复验用例（F3–F6、F9–F10）、为摘要可观测定量口径与阈值（F7）、补测试裁剪矩阵与阶段门禁判据（F8）。未修订前，§10 验收条款无法机械判定，且单进程测试会给并发/崩溃安全性带来假通过风险。
