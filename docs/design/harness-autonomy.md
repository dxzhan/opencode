# Harness 自主工作架构：围绕 Workloop 的 Superagent / RSI 设计（2026-12-18）

> **统一口径**：我们开发的整体系统名为 **Harness**；**Workloop** 是 Harness 的核心自主执行/调度引擎。
> Review/Team/Evaluation/Memory/Sync/UI 都是围绕 Workloop 的 Harness 子系统，不是并列产品。
> 目标：Harness 围绕 Workloop 实现**自主（autonomous）、可控（controllable）、可预期（predictable）** 的工作与演化。

## 1. 术语与职责单一化

| 术语 | 固定含义 | 不属于 |
|---|---|---|
| **Harness** | 整套开发代理底座：资产同步/内存与规则、workloop、review/team/evaluation、guard/审批/观测、TUI/Web | 单个 skill/agent/模型 |
| **Workloop** | Harness 核心执行引擎：任务/DAG 状态机、15s tick 调度、worker 会话、流水线证据结算、自动补货、监控/重入恢复、经验闭环 | 仅指某个 UI 页签或某个 agent |
| **Agent** | 在 Harness 中被调度的 LLM 角色（评审专家/worker/verifier/researcher/主会话） | Harness 本身 |
| **Team** | 围绕 Harness/Workloop 的角色编排模式（lead/researcher/reviewer/worker/verifier）；评审专家是其中 `reviewer` 实例 | 独立于 workloop 的另一套系统 |
| **Review Panel** | Harness 的评审子系统（6 专家 + 主持人共识单一源 + 文档保鲜） | 全部 Harness |
| **Evaluation** | Harness 的评估/校准子系统（rubric/去偏/元评估/基线） | 仅 LLM 打分 |
| **RSI** | Harness 有边界的递归自进化：对版本化资产（skills/agents/contracts/rules/tests/experience）提出 diff→独立验证→受控合入/回滚 | 无约束自改/改模型权重 |
| **Superagent 能力** | 围绕 Workloop 的连续、主动、持久、并发与事件驱动能力（见 §3） | 单个 ReAct loop |

命名/枚举/目录仍以 `~/.ai/shared/contract.md` 为唯一权威；本文件解释架构与演化，不另立枚举。

## 2. 目标模型：自主、可控、可预期

| 维度 | 必须成立的机制（尽量机械化） | 当前落点/缺口 |
|---|---|---|
| **自主** | 用户任务优先；池空自动补货；事件驱动（定时 tick/审批/告警/外部触发）；重启断点续作；无用户任务时自主评审/重构/性能/安全循环 | Workloop tick/补货/重入已机械化；事件源目前主要为本地定时/会话/审批，外部 Trigger（GitHub/CI/IM）未接；review/team 自动触发待入 pipeline |
| **可控** | 全局/项目 `enabled/paused/stopped` 最严格生效；审批/人机闸门；预算/配额/并发上限；自动修改范围白名单；失败熔断回滚；guard 禁止越权 | 开关/审批/预算/自动任务上限已有；RSI 自动可改文件范围、评审/团队机械状态机、token 预算强制执行待补 |
| **可预期** | 封闭状态/枚举、确定性状态机、固定规则 verdict、证据可复算、幂等/租约/fencing、通知去重、可观测心跳/事件/审计、可复现基线 | 任务状态机/评估枚举/评审输出校验已有；评审 worktree/团队流转仍主要靠 skill 流程，需代码化 |

**总原则（来自 core-rules §零）**：能机械判定的约束必须落成代码/事务/hook/门禁/测试；prompt 只做语义判断，不做唯一防线。

## 3. Superagent 理念如何映射到 Harness/Workloop

参考 DeepSeek《Super-agent 设计探索》（2026-10-31）的核心思想：**连续、高效、主动、持久**，以及 Router/Worker 双层、事件驱动、快慢路径、Thread/引用图、计算-状态-环境分离、Watchdog；并参考 Agno/业界 “ humano管理 outcome，系统管理 agent” 原则。

| Superagent 概念 | 在 Harness 中的映射 | 机械化落点 |
|---|---|---|
| Router 层（连续、对外协调、不干具体活） | 主会话/lead/主持人；统一接收用户需求、裁决共识、对外汇报 | Workloop 产物投影 + RPC/TUI/Web；lead 为唯一集成者 |
| Worker 层（隔离上下文并发执行） | Workloop worker sessions（每任务独立 session，项目串行/可配置并发） | 已有 SessionDriver/Task/Job/lease/monitor；评审专家=只读独立 worktree |
| 事件驱动 + 快慢路径 | 15s tick 快路径（确定性状态机/过滤）+ LLM 慢路径（worker/评审/研究）；审批/通知/失败事件触发 | tick/补货/blocked monitor/lessons 已有；外部 Trigger 适配器待建 |
| Thread/Ticket 引用图 + 上下文预算 | Workloop Task DAG + session/evidence 指针 + lesson 注入 Top-K + 团队切片/brief | 已有任务 DAG/证据/教训；需统一 context spill/预算强制 |
| 计算-状态-环境分离 | 状态在 harness.db；计算在 worker session/子进程；环境为独立 worktree/sandbox | DB/lease/worktree helper 已有；隔离运行时资源/端口约束需自动校验 |
| Watchdog（独立监控，发现无实质进展） | Workloop monitor/reentry 看门狗 + verifier 独立证伪 + 心跳门禁 | monitor/reentry/续作看门狗已代码化并有测试 |
| 异步全双工/不阻塞交互 | TUI/Web 实时会话；workloop 调度不阻塞主会话；审批异步 | 已有实时时间线/RPC；团队/评审异步队列待代码化 |
| 投机执行/主动观察 | 自动补货、评审前研究、失败后新任务；不打扰用户（静默/通知分级） | 自动补货/教训已有；需预算/静默策略与事件源 |

**结论**：不是把 Harness 做成一个大 prompt，而是 **确定性 Engine（Workloop + guard/状态/预算）+ 语义角色（专家/worker）** 分层。

## 4. RSI：Harness 自进化闭环（有边界的递归）

参考最近研究（检索于 2026-12-18，均为 `[外部]` 未本机复现）：
- *What Improves, Who Drives It: A Roadmap Towards Reliable Recursive Self-Improvement*（arXiv 2611.37168 / Awesome-RSI）：两轴分类（改进对象 / 反馈驱动），七阶段含 harness evolution、feedback automation；强调演化目标与反馈信号必须可靠，否则能力退化/误差累积。
- *Trustworthy Recursive Self-Improvement in the Era of Large Models*（arXiv 2610.35193）：Improvement Validity / Constraint Preservation / Effective Oversight；S1–S4（诊断→提案→评估→更新）+ 对改进机制本身的递归（RI）；要求独立与纵向评估、保护验证器/评估器不被被优化者控制。
- *Recursive Self-Improvement in AI: From Bounded Self-Refinement to Autonomous Research Loops*（arXiv 2607.07663）：验证层级（形式验证>确定性测试>独立 rubric>自评）；连续自评易自确认/坍塌；区分 bounded self-refinement 与 open-ended RSI。
- *EMERGENT RISKS IN SELF-EVOLVING LLM AGENTS*（ICLR 2026）：memory/tool/workflow 自演化会出现 misevolution（安全对齐退化、工具漏洞复用、reward hacking）。
- *Evolutionary Safety of Recursive Self-Improving AI*（arXiv 2609.31186）：跨更新/世代的 safety 保持、traceability 与 recovery。
- *SelfImprove-Bench*（arXiv 2611.02797）：增益需在未见任务/难度上泛化评估，避免只拟合训练场景。
- *Harness²*（Google 2026，见 Locsic 对照分析）：模型冻结，改进发生在 harness 文件本身（diff 可审查/回滚），以对比证据 + 经验库 + 守卫函数约束。
- 业界 SuperAgent（oryx-labs）：“controlled, kept and paid for well”；隔离、中央凭据、审计、重要决策回人；control before trust。

### 4.1 Harness RSI 闭环（建议落地形态）

```
S1 诊断（确定性信号为主）
  ← 失败/重试/阻塞/评审误报漏报/评估未达标/成本超预算/用户纠正/回归
        ↓ 结构化写 harness.db（事件+教训+评估台账），非散文
S2 提案（workloop 自动补货生成任务/变更候选 diff）
  ← 仅允许在白名单资产面（skills/agents/contracts 文档草稿、specialties、tests、经验库、默认资产）
  ← 受保护面（core-rules、safety/approval guard、验证器/评估基线、workloop 核心不变量）需人裁决
        ↓ 每个候选必须带：证据/预期收益/验收判据/回滚/影响面/成本预算
S3 评估（独立验证 + 多专家评审，不自我打分）
  ← 硬门禁（typecheck/test/e2e/安全对抗样本）+ 独立 verifier（尽量不同模型）+ 离线基线对比
  ← **Harness 自进化/重大变动/架构变动 MUST 多专家评审**（`review-policy.md` T7）：
     架构/核心/安全/评估器/契约/基线 = full_panel（6 专家 + verifier + lead + 人裁决）；
     其他自进化 = multi_expert（≥3 独立专家 + lead + verifier）；被优化者不得自批或跳过评审
  ← 固定规则 verdict（PASS/FAIL/UNKNOWN）：无正向证据、未覆盖、超预算、安全回归、评审未过 => 拒绝
        ↓
S4 更新（受控合入）
  ← 默认在独立 worktree/branch 形成 diff；feature flag/灰度/备份可回滚
  ← 自动合入仅限**多专家评审 PASS + 硬门禁全绿 + 独立 verifier 通过**的低风险非核心资产白名单；
     核心/架构/安全/契约/评估器变动一律交用户集中裁决，MUST NOT 自动合入
        ↓
S5 元评估与登记（对改进机制本身）
  ← 注入坏样本/已知回归/注入攻击确认评审与评估仍能抓到（防假通过）
  ← 记录采纳/驳回/误报/成本/稳定性；达阈值才上浮规则/agent/specialty
  ← 评估器/verifier/预算/契约变更必须单独评审，不能被被优化者直接改
```

**“自主、可控、可预期”的边界**：
- 自主：低风险诊断→提案→验证→在 worktree 准备 diff 可由 workloop 自主循环完成；
- 可控：触及安全/契约/评估器/核心状态机/外部发布的操作必须审批或人裁决（集中到一次问用户）；
- 可预期：每次演化是可 diff、可验证、可回滚的资产变更；模型权重保持不变；有版本/基线/预算/停止开关；不能无限递归自我修改评估标准。

## 5. 机械化现状审计与补齐优先级

### 已机械化（代码/事务/测试，不靠 LLM 自律）
- Workloop 任务/DAG/状态机/claim/lease/fencing/monitor/reentry/自动补货/经验闭环（`packages/harness`，199 tests）。
- Guard/审批/开关/工具权限；Harness DB 事务/备份/自愈；默认资产 hash 同步/manifest/pending/rollback。
- 评审输出契约机械校验（`review-contract.ts`：角色/枚举/证据状态/severity/固定规则 verdict，非法即 failed）。
- 角色差异/摘要漂移/角色可加载性的门禁脚本与测试资产。

### 仍是 prompt/流程约束（需优先代码化）
1. **Team/Worktree 编排**：workloop worker 与 `review start/run` 已接入任务级 branch+worktree / readonly-detached + `harness_worktree` 唯一真源 + ownership/并发写 guard；`review-worktree.sh` 仍作为仓库内 round-dir helper。待补齐：端口/缓存/fixture 自动隔离契约与团队编排器统一入口。
2. **Token/预算强制**：token-budget 是模板，未按角色读入/产出/call 硬截断；review tool 无调用成本记录/上限熔断。
3. **Doc Freshness / 评审留痕**：技能要求登记，但无 tool/hook 强制在关闭前检查 `check-freshness.sh`；evidence round/registry 联动未自动校验。
4. **Gates 发布**：`AI_LEGACY_DEFAULT_PREFIXES` 仍排除 `gates/`；新部署无 shell gates，需把核心门禁迁为内置 TS 或选择物化最小门禁集。
5. **RSI 闭环**：诊断/提案已有 workloop 任务基础，但资产变更白名单、独立评估门禁、自动合入/审批分级、元评估/adversarial 集、版本回滚均未形成代码化闭环。
6. **外部事件 Trigger**：仅有本地 tick/会话/审批；GitHub/CI/IM 事件源与 Fast/Slow 路由未接。

### 下一步切片（建议顺序，均需保持 0% 性能劣化与默认零后台负担）
1. **WL-TEAM-MECH**：团队编排器 + 评审 worktree 强制（自动 create/cleanup、只读权限、ownership 冲突拒绝、结果 schema 落库）。
2. **WL-REVIEW-BUDGET**：token/call/输出预算计量与熔断；按风险路由并记录跳过/覆盖；成本台账。
3. **WL-DOC-GATE**：把 doc-freshness/review-evolution 等核心门禁内置 TS 或最小化物化，并接入 workloop pipeline 结算前检查。
4. **WL-RSI-LOOP**：结构化诊断台账→资产候选任务→独立 verifier/评估基线→人工集中裁决/自动白名单合入→回滚/元评估。
5. **WL-TRIGGER**：事件驱动 Trigger 适配（本地/CI/审批/仓库事件），Fast 规则过滤 + Slow 语义路由，静默/通知分级。

## 6. 已裁决（用户集中裁决，2026-12-18）

| 决策点 | 用户裁决 | 落地约束 |
|---|---|---|
| RSI 自动可改范围 | **低风险自动 + 核心人批** | `skills`/`specialties`/文档草稿/测试类低风险资产在**多专家评审 PASS（multi_expert）+ 硬门禁 + 独立 verifier** 通过后才可自动合入/生成候选；**workloop 核心/guard/审批/评估器/基线/core-rules/架构变动必须 full_panel 多专家评审 + 人裁决**，不得由被优化者自批；任何 Harness 自进化/重大/架构变动不可跳过评审/豁免 |
| 团队评审入口 | **按风险分级触发 + 自进化/重大/架构强制多专家** | 常规小改按风险触发（命中 T1–T7/`REVIEW` 或触碰安全/契约/核心自动召集）；**Harness 自进化、重大变动、架构变动 MUST 多专家评审**（T7，不可 DIRECT/豁免；架构/核心/安全/评估器 `full_panel` 全 6 专家+独立 verifier+人裁决，其余自进化 `multi_expert` ≥3 专家+lead+verifier）；`DIRECT` 仅跑确定性门禁并记录理由/覆盖缺口 |
| 外部事件 Trigger | **先本地自循环** | 先完善 workloop tick/审批/失败/评估/本地事件与引用图/看板；外部 GitHub/CI/IM 适配器后续独立切片，保持离线与隐私默认 |
| 默认并发与成本 | **项目串行 + 预算内并行** | 单项目任务默认串行；评审/独立 worker 在预算、风险、隔离 worktree 允许时并行；超预算熔断并如实报告未覆盖 |
| 自进化节奏 | **自动循环 + 周期人审** | 无用户任务时 workloop 自动补货诊断→提案→独立验证候选；每日/阈值汇总集中人裁决；受停止开关/预算/安全边界控制 |

上述裁决是设计约束；任何实现切片不得静默放宽（如扩大自动合入范围、绕过人批、改变串行默认）需重新裁决并登记。
