# review-policy —— 改动分级判断点（R1，2026-10-01 裁决定稿）

> 按 `decision-point-pattern.md` 六字段成文。**本文件是分级的排他权威**：review-panel 与 dev-loop
> 只引用本文件，MUST NOT 另立分级判据。判据状态：**初版 2026-10-01**，按 `criteria-evolution.md` 迭代。

| 项 | 内容 |
|---|---|
| 输入 | 改动触碰面清单（机械枚举，见「判据来源」） |
| 判据（初版） | 命中任一即 `REVIEW`：**T1** 触碰 openspec/ 规格或提案正文；**T2** 公共接口/数据格式/持久化 schema 变化；**T3** 密钥、安全边界、原始数据只读红线；**T4** 跨模块架构（新增模块/改层间依赖/新增门禁或改判据）；**T5** 不可逆操作（迁移、删除、覆盖）；**T6** 影响面无法枚举；**T7 Harness 自进化 / 重大变动 / 架构变动**（修改 Harness 自身规则/技能/专家/契约/默认资产/评估器/基线/调度或核心架构） |
| 输出（封闭集） | `DIRECT`（小改：直接实施 + 常规门禁）/ `REVIEW`（大改：实施前 + 实施后双评审）/ `UNKNOWN`（→ 按 `REVIEW`，合法路径） |
| 强制多专家评审 | **T7 / Harness 自进化 / 重大变动 / 架构变动 MUST 走多专家评审**：`REVIEW` 前后双评审，不可判 `DIRECT`、不适用低风险豁免；`full_panel`（6 评审专家 + 独立 verifier + lead 共识）强制用于架构/核心调度/安全边界/契约/评估器与基线变动；其余自进化/重大变动至少 `multi_expert`（≥3 个独立专家角色 + lead + 独立 verifier，按风险路由并记录覆盖/跳过理由）。 |
| 禁止 | MUST NOT 用"感觉不大"降级；MUST NOT 跳过实施后评审；MUST NOT 在 SKILL/文档里自立分级判据；MUST NOT 让被评审/被演化对象自批或跳过专家评审自动合入 |
| 判据缺失 | 输出 `UNKNOWN` → 按 `REVIEW`，且记 UNKNOWN（供 M3 统计） |
| 判据来源 | 本文件 T1–T7 + 机械触碰面命令 + `~/.ai/shared/contract.md`（`review_depth`/枚举）；两处并存时以本文件为准 |

**判据来源（机械命令，实施前判级用）**：
- 项目侧（git 仓库）：`git diff --name-only <merge-base>...HEAD` + 未提交 `git status --short` + `ls openspec/changes docs/`
- harness 侧（`~/.ai` 当前非 git 仓库 = 已知限制）：判级时与实施后各采一次
  `find ~/.ai/harness ~/.ai/gates ~/.ai/skills ~/.ai/agents ~/.ai/memory -type f \( -name '*.md' -o -name '*.sh' -o -name '*.jsonl' \) | xargs ls -l; ls -l ~/.ai/README.md`，
  **两次快照的差集 = 疑似逃逸信号**（快照 MUST 存项目侧评审证据目录 `<项目>/docs/reviews/evidence/<轮>/surface-after.txt`，无快照 = 该信号不可测）
- scope 外的并行工作流（同仓其他未提交改动）不计入本判级 surface，但 `scope` 字段 MUST 注明并行流

实施后评审 MUST 用同命令反查差集：**差集文件 = 疑似逃逸信号；仅当该差异同时构成「本应前置发现的问题」时**
才写入 `~/.ai/memory/grading.jsonl` 的 `escape_ref`（M1 数据源 = 问题口径，与 `criteria-evolution.md` M1 同源；
纯 surface 漏列/应急修复记 §6 类执行记录，不计 M1）。

**双评审**：实施前 = 提案/设计评审（review-panel 流程）；实施后 = 归档前评审（规格一致性 + 元产出）。
推理档位按 `~/.ai/harness/LLM.md §五`：**评审用最高可用档，按已通过提案实施用中档**；档位记入本轮证据，缺记 = 未证明。
小改 `DIRECT` 直接实施，但 MUST 过全部门禁。T7（Harness 自进化 / 重大变动 / 架构变动）永不降级为 DIRECT；
评审深度按 `~/.ai/shared/contract.md` 的 `review_depth`：`full_panel`（架构/核心/安全/契约/评估器）或
`multi_expert`（≥3 独立专家 + lead + verifier）；被优化对象/worker 不得自批自合并。

**判定台账**：每改动判级即写 `~/.ai/memory/grading.jsonl`（写入者 = 当轮主持人，时点 = 实施前）：
`date` / `scope` / `surface`（机械命令产出；判级时快照 MUST 留档 —— **首条 2026-10-01 记录为手工计划清单 = 已知偏差**，
差集候选与定性见该轮项目裁决文件 §6 处置 13（项目层，L1 不持文件名），自下轮起按本行执行）/ `verdict` ∈ `DIRECT|REVIEW|UNKNOWN` /
`hits`（命中 T 条目）/ `escape_ref`。

**逃逸补写协议（append-only）**：发现逃逸时 MUST **追加新行**（MUST NOT 改旧行）：
`verdict` 复刻原判级值、`escape_ref` 指向证据、`date` = 发现日、`scope`/`surface`/`hits` **复刻原判级行** —— 该行即 M1 的计数单元；
行计数口径按指标分列（防极性歧义）：**M3 的分母 MUST 只统计 `escape_ref` 为空的判级行**（补写行不入 M3 分母）；
**E2 的分子 MUST 只取 `escape_ref` 非空的补写行**（MUST NOT 把同一过滤同向套给两个指标）；
`review-evolution.jsonl` 同轮另记元产出（那是评审台账，**不是 M1 数据源**，两处不得混标）。

**豁免**（与 T 集正交，由 review-panel 承载）：纯错字、纯格式化、门禁文件内注释行 → 可跳过多专家评审，
仍 MUST 过门禁；豁免不放宽 T 集，MUST NOT 扩大解释。**T7 / 重大变动 / 架构变动 / Harness 自进化不适用任何豁免**
（包括低风险资产自动合入路径：必须先通过多专家评审，核心/架构/安全/评估器仍需人裁决）。

**逃逸通道**：判 `DIRECT` 后，在**门禁 / 用户 / 任意后续评审（含任意后续轮）**处发现"本应前置发现"的问题
= 逃逸 → **同轮收紧 T 清单（MUST 送 review-panel，MUST NOT 自改）** + 追加 grading.jsonl 补写行 +
记 `review-evolution.jsonl`（元产出）。

**迭代入口（单向）**：T 集与阈值的修订走 `criteria-evolution.md §二 M 表`的迭代动作列（动作行内亦挂 review-panel 路由，修订须符合 §一 原则）；
本文件不定义指标，不反向引用 M 表（防回环）。
