# 评审历史（Review History）

## 2026-12-17 Workloop 调度引擎设计首轮评审

- **评审对象**：`docs/design/workloop-scheduler-engine.md`（评审后已修订为第二轮稿）
- **评审范围**：调度引擎内核设计（Task/Job/WorkerDriver/WorkerInstance/Verifier/Scheduler/存储迁移/审批/控制面/API/TUI/OpenSpec 集成/apply 路由/用户进度感知/思考档位）
- **重入检查**：仓库此前无 `docs/reviews/review-history.md`，本轮为首轮；对照最近提交 `06c59b1c68` 与现有 `packages/harness` 实现。
- **研究摘要**：`docs/reviews/evidence/2026-12-17-scheduler-design/research.md`
- **派发模式**：串行（用户确认）；5 个角色全部派发：critic（含 OpenSpec 增量）、architect-reviewer、product-manager、qa-reviewer、senior-dev；senior-dev 第 1 次超时后按检查点用同一 sessionID 续作成功。
- **各角色证据**（原文已落盘）：
  - `docs/reviews/evidence/2026-12-17-scheduler-design/critic.md`（10 条）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/critic-openspec.md`（6 条增量）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/architect-reviewer.md`（8 条）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/product-manager.md`（8 条 + 4 扩展项）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/qa-reviewer.md`（10 条）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/senior-dev.md`（9 条）
  - `docs/reviews/evidence/2026-12-17-scheduler-design/dispatch-log.md`

### 结论

5 位专家（含 critic 增量）一致结论：**需修订**（方向成立，但拓扑/单一真源/原子性/恢复/状态机/配置阈值/验收判据/guard/可观测存在原则性或不可判定缺口）。主持人对全部发现去重归并后按共识修订设计，修订内容见 `docs/design/workloop-scheduler-engine.md`（第二轮稿）。

### 去重裁决摘要（采纳/部分采纳/驳回）

| 主题（合并发现） | 来源 | 裁决 | 修订落点 |
|---|---|---|---|
| 全局单引擎 vs 按 Location 插件拓扑、跨项目派发/跨 Location 通知/leader 生命周期 | critic1/architect1/senior3 | **采纳**：拆为全局 Leader（仅 DB 状态/队列/配额/维护）+ 各 Location Dispatcher（本地 ctx 执行）；加双 Location 与升级互斥/租约 barrier 要求 | §3.1、§14 `WL-SCHED-CORE`/`UPGRADE` 前置、§12 |
| v3 迁移“可回滚”与高版本拒开/不双写/prune 旧 key 冲突 | critic2/architect7/senior2 | **采纳**：明确 v3 单向版本 + premigrate 备份恢复演练 + `v3→v2` 导出降级器与 v2 reader fixture 测试；旧 key 在 contract 前 prune 跳过；补旧状态映射表与迁移报告 | §8.2、§12.3 |
| 审批留 KV 与 Job/事件同事务、跨进程唤醒、hook 无法暂停会话 | critic3/architect6/qa F6/senior5 | **采纳（部分保留用户选择）**：审批/通知仍留 `harness_state`，但新增 `HarnessRepository` 同库单连接 `BEGIN IMMEDIATE` 组合事务覆盖 KV+表+lease+events+wakeups；审批过期单一钟用 approval.expiresAt；hook 事务后请求 interrupt；批准走 `resuming` 同会话 | §6.1-6.2、§8.1 |
| waiting_approval 释放 running 槽但无上限占用 Session（影子池） | critic4/architect5/qa F6 | **采纳**：分离 running 配额与 held_session 配额（全局/项目/Driver），超限显式 `failed(worker_held_quota_exceeded)` 不造影子会话；批准走 `resuming` 保留优先级；drain 明确 held 等待/失败语义 | §4.3、§5.1、§5.3、§6.2 |
| 事务外 dispatch 崩溃/孤儿会话导致双活 worker；缺 dispatch token/fencing 下游校验 | critic5/architect4/qa F3 | **采纳**：Job `dispatch_token/lease_epoch` 写入 session metadata；execute.before/审批/Verifier/写回全校验 fence；恢复先按 metadata 查/中断/确认旧 session；真实多进程 SIGKILL/SIGSTOP 反向测试 | §3.1、§4.2、§5.2、§12.2 |
| Task 派生状态枚举/优先级/revision 与 artifact_hash 歧义、skipped/活跃互斥缺约束 | critic6/architect5,8/senior6 | **采纳**：TaskViewState 封闭枚举+真值表（加入 paused/needs_input/cancelling/ready_to_archive/archive_failed）；控制标志与展示态分离；`spec_revision`/`progress_revision` 分离；`spec_hash_excluding_progress`；`active_lock_key/active_job_key` 部分唯一索引 | §4.1-4.2、§7.2、§8.1 |
| 同步 spawnSync Verifier 阻塞全局引擎/租约被误判假死 | critic7/architect4/qa F8/senior8 | **采纳**：将异步隔离 Verifier/子进程列为 CORE 硬前置，新增 `WL-SCHED-RUNTIME-ISOLATION` 阶段及长阻塞心跳/延迟注入测试 | §4.4、§12.2、§14 |
| 配置默认/缺失行为自相矛盾、参数阈值与判据“待定” | critic8/qa F1/senior7 | **采纳**：冻结完整参数表/上下界/老化公式/unknown 上限/摘要频率/防抖；bootstrap 首次缺失原子创建模板+已有严格校验不覆盖，坏配置显式失败；项目覆盖边界/旧锚点兼容测试 | §5.1、§12.1 |
| 主会话 guard 过宽无解锁/子会话绕过/shell 不可判定/重启失效/项目范围 | critic9/architect3/senior4/product1/qa F4 | **采纳**：deny-by-default 工具/参数策略，默认禁 shell；parentID 链继承并持久化 dispatcher_root；DB 重启恢复；`takeover`/pause 一键交还+清晰错误码/提示；项目作用域；反向样本 | §7.3、§9、§12.3 |
| scheduler 控制面权限/审批未定义 | critic9/架构/qa | **采纳**：给出 actor×操作权限矩阵（human/worker/leader/TUI），worker 禁止 promote/pause/全局控制/自批审批；控制面不简单加入 HARNESS_TOOLS 免检；拒绝写事件/反向测试 | §9.1、§12 |
| 事件保留自相矛盾/心跳写放大/验收判据不可机械 | critic10/qa F7,F8/architect | **采纳**：事件纯审计、按 days/count 纯裁剪、心跳/probe 不写事件；维护仅 leader 执行；§12 给出可执行命令/测试/反向样本/故障注入矩阵与风险追踪 | §5.1、§8.3、§12 |
| OpenSpec 官方 CLI/schema 是单一真源；原生重写 validate/archive 会漂移；本仓初始化捆绑越界 | critic-openspec1,5/architect2/product4/senior1 | **部分采纳（结合用户选择）**：原生 TS 保留流程/checkpoint/outbox/guard/锁/上下文；`validate/status/instructions/archive` 以锁定版本官方 CLI JSON 为唯一 oracle + 契约测试；不重写 spec merge；本仓 OpenSpec 初始化独立前置 change | §7.1、§14 `WL-SCHED-OPENSPEC-INIT` |
| tasks.md+DB 双源无冲突消解、跨介质不原子、行号漂移/无 CAS/归档崩溃 | critic-openspec2,6/qa F5 | **采纳**：DB checkpoint 为唯一真源，tasks.md 可重建投影；Verifier pass 同事务写 pending_write outbox；applier 用文本+hash 定位+pre_hash CAS，冲突 `E_OPENSPEC_STALE` 不覆盖；崩溃重放/对账测试；归档 journal 幂等步骤 | §7.2、§7.4、§12.3 |
| change 级互斥缺 DB 约束、Task done 聚合矛盾、spec/progress revision 混淆 | critic-openspec3/architect8 | **采纳**：changes 表+`active_lock_key` 部分唯一索引强制同 project+change 单活跃 Task/Job；Task done 需全部 item+outbox applied+Verifier pass+归档；spec/progress revision 分离 | §4.5、§7.2、§8.1 |
| planning Job/worker 路径边界不可机械执行、自动归档写项目目录例外未声明 | critic-openspec4,6/product | **采纳**：显式声明仅 openspec 受控路径例外+备份/CAS/锁；planning Job 默认禁 shell/仅 change 目录白名单；执行 worker 路径 guard；自动归档先闭包 gate，失败 `archive_failed` 不 done；测试反向越界 | §7.1、§7.4、§12.3 |
| 产品扩展：needs_input、待你处理聚合、apply scope/同会话续作、takeover | product2,3,7,8 扩展项1-4 | **采纳全部**并拆入阶段（APPROVAL/OPENSPEC-APPLY/CONTROL/OBSERVABILITY） | §6.3、§7.3、§9.2、§10、§14 |
| 自动归档需 verify/closure 确认 vs 用户要求完就归档 | product5/critic-openspec1 | **部分采纳（保留用户意图）**：机械闭包 gate 全通过自动归档；任一失败 `archive_failed` 待处理，不伪装完成 | §2、§7.4 |
| 术语/入口过载、默认入口与用户面词汇 | product6 | **采纳**：固定 change/step/Task 用户词汇，`scheduler status` 默认入口，控制动词语义/权限收敛 | §9.1 |
| 异步/同步/Driver/Verifier 边界与假通过与 unknown 策略 | qa F10/architect4 | **采纳**：FakeDriver 返回成功不算 succeeded；unknown 上限 2/failed；证据哈希/路径校验；pipeline 缺失/空/全 unknown 规则 | §4.4、§12.3 |
| 迁移映射/跳过报告/多进程/测试组合/门禁判据 | qa F8,F9/senior2,6 | **采纳**：映射表+报告 schema+fixture；状态×控制 pair 矩阵/属性测试/故障注入清单/每阶段命令与反向样本/风险→测试表 | §8.2、§12 |
| 测试“可回滚”/“可独立阶段”等承诺自相矛盾 | critic2/architect7/senior8 | **采纳**：修正阶段依赖（RUNTIME-ISOLATION 前置，OPENSPEC-INIT 独立）；回滚协议与导出器/备份 RPO 明示；feature flag 禁旧 tick 双跑 | §8.2、§14 |
| 无依据 ETA/百分比 | product不建议 | **采纳**：禁止伪造 ETA/百分比，只展示真实 x/y 与阶段/耗时 | §2、§10 |

- **驳回项**：
  - 无（所有角色发现均被采纳或部分采纳并给出缓解；用户已明确选择与评审建议冲突处，如审批保留 KV、自动归档在闭包通过后自动执行，均以“保留选择+补齐机械约束”裁决）。
- **未决/升级项**：无（已全部定值或转为独立前置 change/阶段任务）。

### 覆盖矩阵

#### 按层/领域覆盖

| 层级 | 已评审对象 | 状态 |
|---|---|---|
| 调度核心/状态机/配额/公平 | design §2-5、§12、§14 | ✅ 已评审并修订 |
| WorkerDriver/Session/调度执行 | design §2-4、§5.2、§12 | ✅ 已评审并修订 |
| Verifier/异步隔离 | design §4.4、§12、§14 | ✅ 已评审并修订 |
| 审批/needs_input/资源持有 | design §5.1、§6、§12 | ✅ 已评审并修订 |
| OpenSpec 集成/CLI 真源/断点/归档/apply | design §6.3、§6.4、§7、§12 | ✅ 已评审并修订 |
| 存储/迁移/回滚/事件 | design §8、§12 | ✅ 已评审并修订 |
| 主会话 guard/权限/控制面 | design §7.3、§9、§12 | ✅ 已评审并修订 |
| 用户可观测/TUI/通知/摘要 | design §8.1、§10、§12.4、§14 | ✅ 已评审并修订 |
| 配置/档位/合同/文档 | design §5.1、§5.4、§11、§14 | ✅ 已评审并修订 |
| 测试策略/验收/阶段门禁 | design §12、§14 | ✅ 已评审并修订 |

#### 按功能覆盖

| 功能模块 | 评审状态 | 备注 |
|---|---|---|
| Task/Job 生命周期与 DAG | ✅ | 状态机完整迁移表+投影真值表+唯一约束 |
| 全球/项目/Driver 配额与公平 | ✅ | running/held 分离、老化 capped、头阻塞跳过 |
| 审批/needs_input/安全 guard | ✅ | 事务/单钟/会话保留/held 上限/takeover |
| OpenSpec 生命周期与 apply 路由 | ✅ | 官方 CLI oracle、outbox/CAS、planning/auto archive gate |
| 可观测与用户体验 | ✅ | 分级通知、变化摘要、待你处理、SLO |
| 迁移与回滚运维 | ✅ | 映射表、备份/报告、导出器、prune 保护 |
| 思考档位策略 | ✅ | profiles/variant 解析/降级/审计 |
| 测试与门禁 | ✅ | 参数/矩阵/反向样本/故障注入/阶段命令 |

### 评审机制暴露的问题（教训提炼与进化）

| 发现 | 类型（门禁/判据/纪律） | 处置 | 落点 |
|---|---|---|---|
| 首稿把多个行为参数/验收写成“实现阶段定/待定”，导致不可判定与无法评审 | 判据缺失 | 在评审收敛前冻结参数表与 §12 验收/测试矩阵；禁止“待定”进入实施阶段 | `docs/design/workloop-scheduler-engine.md` §5.1/§12 |
| 首稿承诺“每阶段可回滚”但拒绝高版本打开且不双写，回滚承诺与机制不一致 | 判据不可用 | 修订为 v3 单向版本+导出降级器+备份恢复窗口明示；阶段门禁要求真回滚测试 | `docs/design/workloop-scheduler-engine.md` §8.2/§12.3 |
| 评审对象在 critic 评审期间加入新需求（OpenSpec/apply/可观测），需要增量评审避免覆盖遗漏 | 纪律缺失 | 记入 dispatch-log 并向同名角色追加增量评审；后续角色按更新设计评审；新增需求单独锁定评审范围 | `docs/reviews/evidence/2026-12-17-scheduler-design/dispatch-log.md` §OpenSpec/apply/obs 记录 |
| 现有测试只覆盖单进程/同连接租约，未覆盖真实并发/崩溃窗口，易给“原子认领”假通过 | 门禁缺失 | 在设计中把多进程 SIGKILL/SIGSTOP/CAS/outbox 故障注入列为强制反向样本与阶段门禁 | `docs/design/workloop-scheduler-engine.md` §12.2/§12.3 |
| OpenSpec 官方 CLI 契约/归档/双源只靠自写实现会漂移 | 判据不可用 | 统一官方 CLI JSON oracle + 契约 fixtures + 原生只做流程/锁/outbox；归档前闭包 gate | `docs/design/workloop-scheduler-engine.md` §7 |
| 主会话 guard 权限/子会话/控制面权限矩阵未在首稿定义，靠“如需要”留白 | 判据缺失 | 冻结 actor×操作权限矩阵、deny-by-default、子会话继承、takeover 解锁与反向测试 | `docs/design/workloop-scheduler-engine.md` §7.3/§9.1/§12 |
| 用户强诉求（进度感知/OpenSpec apply 不走主会话/思考档位）未在最初设计中成体系，需评审后多轮追问补齐 | 纪律缺失 | 后续设计评审前先把用户增量需求写成明确章节/决策表，评审角色按更新稿评审并可在必要时补发增量 | `docs/reviews/evidence/2026-12-17-scheduler-design/dispatch-log.md` |

### 剩余风险与下轮关注

- 设计已修订但尚未进行第二轮复评/实现；若进入实现前需确认：`WL-SCHED-OPENSPEC-INIT` 独立 change 的创建、官方 CLI 版本锁定策略、以及本仓 `.ai/gates/check-freshness.sh`/doc registry 登记结果。
- 主要实现风险：SQLite 单写者热点、Location Dispatcher 跨进程唤醒延迟、held_session 上限/清理、OpenSpec CLI 版本变化、旧版数据迁移/导出器、`spawnSync` 异步化工作量。

### 评审后用户增补需求（已并入设计，进入第二轮稿修订）

- 思考档位按工作类型选择：planning/review→high 优先；确定性 execution→low/minimal/none/default；debug→default；预校验模型 variants、偏好链降级并记录 requested/resolved（设计 §5.4，新增 `WL-SCHED-EFFORT`）。
- OpenSpec apply skill/命令必须经 `scheduler action=openspec_apply` 入队 workloop，主会话不直接实施；主会话 dispatcher 绑定 + deny-by-default guard + takeover（设计 §6.4/§7.3，新增 `WL-SCHED-OPENSPEC-APPLY`）。
- 用户可感知进度：TUI 面板+全局状态指示+通知/摘要+待你处理聚合，禁止后台黑盒；默认异步返回句柄+按需 status/wait，周期摘要变化才发，SLO/用户指标（设计 §8.1/§10，新增 `WL-SCHED-OBSERVABILITY`）。
- `~/.ai` 关键能力原生化 TS（旧脚本不参与主路径）、新部署无 `~/.ai` 自动初始化覆盖层、已有目录用 `.harness/manifest` 三向合并（缺失补齐/未改升级/用户改冲突保留询问）、tombstone、doctor 安全补齐、文件锁/备份/原子写、只读回退内嵌默认、`harness` 工具 `doctor/sync/status/resolve/restore`（设计 §10.5/§12.6，新增 `WL-SCHED-AI-INTERNALIZE`、`WL-SCHED-AI-SYNC`）。
- 最高纪律二：所有功能推进必须含存量影响矩阵、兼容/迁移/回滚/灰度/观测/停机窗口与测试；feature flag + 自动备份后迁移 + 旧路径只读回退；至少保留一个发布周期与显式废弃计划（设计 §10.6/§12.7）。
- 最高纪律三：自动处理优先、最小打扰；日常同步/迁移/清理/重试/恢复/标准降级自动处理不询问，仅 human 审批/needs_input/真实用户冲突/失败阻塞/健康事故等必要项进入 attention，无交互启动、通知去重、摘要被动可查、不静默失败（设计 §10.7/§12.8）。
- 最高纪律四：步步为营、有序稳健推进；每个 DAG 任务为可运行/可验证/可评价/可回滚的垂直切片，必须提供 deliverable/verify_commands/evaluation/rollback/存量影响矩阵与证据包，缺项不得标 done 或开始后继；过大任务拆成可运行子任务，禁止大爆炸/半成品/stub/死代码（设计 §10.8/§12.9/§14.1）。
