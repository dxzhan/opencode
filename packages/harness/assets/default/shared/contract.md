# Harness / Workloop / 评审 / 团队 / 评估统一契约（名称、目录、枚举单一源）

> **系统口径（2026-12-18 统一）**：
> - **Harness**：我们在开发的整套系统（资产同步/规则/记忆 + Workloop 核心 + 评审/团队/评估 + guard/审批/观测/UI）。
> - **Workloop**：Harness 的核心自主执行/调度引擎（任务 DAG、tick 调度、worker、证据结算、自动补货、监控重入、经验闭环）。
> - **Agent/Team/Review Panel/Evaluation**：Harness 中被调度/围绕 Workloop 的角色与子系统；不得把 review/team 当作独立于 Harness 的另一套产品。
> - 设计总览见仓内 `docs/design/harness-autonomy.md`；本文件仍是术语/目录/枚举的唯一权威源。
>
> 本文件是术语、角色 ID、证据状态、结果枚举、严重度、目录与文件命名的**唯一权威定义**。
> 其他 agent/skill/team/评估文档只引用本文件，MUST NOT 各自发明近义名称或另一套枚举。
> 发现歧义时先改本文件，再同步引用方；不得在局部偷偷新增/改名枚举值。

## 1. 固定目录与文件命名

| 用途 | 固定路径（全局） | 项目覆盖/实例 |
|---|---|---|
| 通用强制规范原文 | `~/.ai/shared/reviewer-duty.md` | MUST NOT 覆盖 |
| 通用摘要（门禁校验） | `~/.ai/shared/reviewer-brief.md` | MUST NOT 覆盖 |
| 本统一契约 | `~/.ai/shared/contract.md` | MUST NOT 覆盖 |
| 评审 agent 定义 | `~/.ai/agents/<role-id>.md` | 项目 harness `agents/<role-id>.md` 可覆盖（旧 `.ai` 只读回退） |
| 技能 | `~/.ai/skills/<skill-id>/SKILL.md` | 项目 harness `skills/` 可覆盖 |
| 团队角色模板 | `~/.ai/team/roles/<team-role-id>.md` | — |
| 团队模板 | `~/.ai/team/templates/{ownership,worktree-brief,proof-bundle,token-budget}.md` | 项目可附加副本但引用本模板 |
| 隔离 worktree 脚本 | `~/.ai/team/scripts/review-worktree.sh` | — |
| 语言/框架/项目专项 | `~/.ai/specialties/{languages,frameworks}/<specialty-id>.md` | 项目官方记忆 `<global.data>/files/memory/projects/<project>/harness/specialties/<specialty-id>.md`（旧 `.ai/specialties/` 只读回退） |
| 评审证据轮目录 | `<项目>/docs/reviews/evidence/<round-id>/` | `worktrees/<role-id>/`、`<role-id>.md`、`dispatch-log.md` |
| 评审历史 | `<项目>/docs/reviews/review-history.md` | 与 `review-evolution.jsonl` 同目录 |

`<specialty-id>` 仅 `[a-z0-9][a-z0-9-]*`；`<role-id>` / `<team-role-id>` 仅 `[a-z0-9][a-z0-9-]*`。

## 2. 固定角色 ID

### 2.1 评审专家（OpenCode subagent，可调度，共 6 个）

`critic`、`architect-reviewer`、`product-manager`、`qa-reviewer`、`senior-dev`、`security-reviewer`

### 2.2 团队角色（team skill 内模板，不是 OpenCode agent 定义）

`lead`、`researcher`、`reviewer`、`worker`、`verifier`

- 每个评审专家在团队中映射为 `reviewer` 实例，worktree 角色名固定 `reviewer-<role-id>`。
- `worker` 实例名固定 `<specialty>-worker` 或 `T<n>-<specialty>-worker`（只用 `[a-z0-9-]`）。

## 3. 封闭枚举（所有输出与裁决 MUST 使用这些原值）

### 3.1 证据状态 EvidenceStatus（finding/claim 级别）

| 原值 | 定义 | 是否可作必修/通过依据 |
|---|---|---|
| `confirmed` | 本机复现/确定性工具/精确源码事实 | 是 |
| `strongly_supported` | 多条独立一致证据，未完全复现 | 可作高置信，须注明未复现部分 |
| `insufficient_evidence` | 仅线索/单一未验证来源 | **否**（只能待验证/UNKNOWN） |
| `rejected` | 已被证伪/不存在/已修复 | 否（不得再报） |

### 3.2 严重度 Severity（finding 级别）

`blocker` > `must_fix` > `should_fix` > `suggestion` > `info`

- `blocker`：导致发布/数据/安全不可接受，必须阻断；`must_fix`：本轮必修；
- 只有 `confirmed`（或规则明确允许的 `strongly_supported`）才能标 `blocker`/`must_fix`；
- 与既有中文对应：必修≈`must_fix`，阻断≈`blocker`，建议≈`should_fix`/`suggestion`，信息≈`info`。

### 3.3 判定结果 Verdict / Result（评估与门禁）

`PASS | FAIL | SKIP | UNKNOWN`（大写原值）

- `PASS`：判据全部满足且有证据；`FAIL`：确定不满足；`SKIP`：判据不适用且写明理由；
  `UNKNOWN`：判据不可得/未覆盖/证据不足（**不得当 PASS**）。
- 评审/变更分级另用既有 `review-policy` 字段：`change_decision ∈ {DIRECT, REVIEW, UNKNOWN}`，
  与 `Verdict` 不得混用。

### 3.4 外部来源证据等级 SourceLevel

`verified`（本机实证 `[已验证]`）| `single_sample`（`[单样本]`）| `external`（`[外部]`）| `experience`（`[经验]`）

`experience` MUST NOT 单独作为采纳/必修依据。

### 3.5 工作模式 / 隔离状态

- `worktree_mode ∈ {readonly-detached, branch-write}`：`reviewer`/`verifier` 固定 `readonly-detached`；`worker` 固定 `branch-write`。
- `isolation ∈ {worktree, unavailable}`：不可用时必须显式标注 `isolation=unavailable` 并降低确认等级。
- 团队任务结果 `task_outcome ∈ {done, partial, blocked, failed, unknown}`（与 `Verdict` 不混用）。

### 3.6 评估模式（既有设计）

`evaluation_mode ∈ {quick, full, soak}`；评估结论用 `Verdict` 原值；退出码按既有设计（0/1/2/3），不得另定义。

### 3.7 评审深度 ReviewDepth

`review_depth ∈ {multi_expert, full_panel}`

- `multi_expert`：≥3 个独立评审专家角色 + lead + 独立 verifier；用于 Harness 自进化/重大变动（非架构核心类）。
- `full_panel`：全部 6 个评审专家角色 + lead + 独立 verifier + 人裁决；用于架构变动、workloop 核心/调度/状态机、
  guard/审批/安全边界、契约/枚举/目录、评估器与基线、默认资产同步/回滚机制变动。
- **强制规则**：Harness 自进化、T7 / 重大变动 / 架构变动 MUST 走多专家评审（`REVIEW` 前后双评审，不可 `DIRECT`、不可豁免）；
  被优化对象/worker 不得自批或跳过评审自动合入；低风险自动合入仅限多专家评审 PASS + 硬门禁全绿 + verifier 通过的非核心资产。

## 4. 全局要求/约束与共识单一源

1. **唯一 owner**：本轮所有跨角色/跨文档的全局要求、约束、优先级、接口/字段/枚举口径、术语与最终裁决，
   由主持人（`lead`）统筹；其他角色只提发现与证据，**MUST NOT** 各自发布版本。
   **Harness 自进化、重大变动、架构变动 MUST 经多专家评审**（按 §3.7 `review_depth`，架构/核心/安全/评估器为 `full_panel`），
   不接受"模型自评通过/单人批准/低风险豁免"绕过；评审通过后核心类仍需人裁决，低风险非核心才可按受控白名单自动合入。
2. **共识形成**：专家独立评审 → lead 去重/验证 → 对分歧组织有证据的复核（必要时 verifier/专家再答）
   → lead 给出最终采纳/驳回/未决并记录理由。
3. **单一权威源**：每个全局约束/枚举/术语只在一处权威源定义（本契约/规格/decisions/评审历史），
   其他文件只引用路径；发现两处冲突必须合并/废除其一并更新引用，禁止并存近义口径。
4. **未决显式化**：无法达成共识或证据不足的项标 `UNKNOWN` + 未决问题/下一步 owner，不得用模糊措辞掩盖或推给用户猜。
5. **冲突词表**：禁止混用等价别名（例如 `blocker/阻断`、`must_fix/必修` 用作不同枚举；
   `confirmed/已验证` 作为两个 evidence_status；`PASS/pass/通过` 混写）。输出必须使用 §3 原值，中文解释可附在括号中。

## 4.1 文档产出与保鲜联动（唯一登记）

- 本体系所有文档产出：`shared/*.md`、`agents/*.md`、`skills/*/SKILL.md`、`team/**/*.md`、`specialties/**/*.md`、
  `docs/reviews/review-history.md`、`docs/reviews/evidence/<round>/**`、研究报告、评估报告、项目 `specialties/*.md`
  以及它们引用的规格/决策文档，均受 `~/.ai/skills/doc-freshness/SKILL.md` 唯一统筹。
- 产出后流程固定：按现实核实正文 → `bash ~/.ai/gates/check-freshness.sh --sync` 登记/更新哈希与核实日 →
  无参数门禁 0。只追加型 evidence/台账可在项目 `docs/doc-registry.tsv` 标 `ledger`；
  **MUST NOT** 为了过门禁只刷新日期、绕过登记或再建第二份登记表。
- 角色 findings/裁决/评估/团队 proof bundle 中若引用文档事实，须能对应到登记后的权威路径；
  未登记的新文档不得作为评审依据；文档变更与评审结论同批更新，避免"结论引用了已漂移文档"。

## 5. 交付与引用最小结构

- Finding：`id`（可选）、`role`、`severity`、`evidence_status`、`location`（`file:line`/符号/章节）、
  `claim`（问题+全局影响）、`counterexample`（反例/攻击输入）、`evidence`（命令/输出摘要/来源+SourceLevel）、
  `recommendation`（一句根治修法）、`overlap_roles`（可能重叠角色）。
- 发现无正文回抄；单角色默认 ≤4KB、硬上限 8KB。
- 团队派发 prompt 只内联 `reviewer-brief.md` 摘要 + 角色职责 + 命中的专项 + 切片；不复制 duty/contract 全文
  （需要细节回读路径）。
