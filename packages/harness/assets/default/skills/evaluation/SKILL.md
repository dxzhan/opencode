---
name: evaluation
description: 评估与 LLM-as-judge 方法论：用可复验 rubric、盲测/去偏、校准与元评估量化评审/实现/LLM 输出质量，控制幻觉与 token 成本。Use when the user asks to evaluate outputs, judges, review quality, prompts, agents, or compare baselines and scorecards. Examples: "怎么量化评估这个方案", "评审质量怎么测", "LLM judge 有偏差怎么办", "比较 before/after 和成本", "设计评分表".
---

# 评估技能（Evaluation）

- **文档产出**：via doc-freshness（评估报告/基线/证据/评分表必须逐份核实后经
  `bash ~/.ai/gates/check-freshness.sh --sync` 登记；只追加报告在项目登记表可标 `ledger`；MUST NOT 另建登记格式）。
- **通用规范**：继承 `~/.ai/shared/reviewer-duty.md` 的证据分级、反幻觉、未知三态与 token 预算；
  名称/枚举/结果值 MUST 使用 `~/.ai/shared/contract.md`（`PASS|FAIL|SKIP|UNKNOWN` 等）。
- **配合**：`review-panel` 评审编排；`team` 独立 verifier；`docs/design/evaluation-system.md` 与
  `docs/design/team-review-system.md`。

## 1. 什么时候用 / 不用

- 用：比较多个方案/模型/评审者/prompt、验证评审是否有效、建立 before/after 基线、评估 agent 输出质量、
  校准 LLM judge、统计误报/漏报与成本。
- 不用：单个事实可直接用确定性工具验证（直接跑工具，不引入 judge）；没有验收判据时先补判据，不能先打总分。

## 2. 评估对象与判据（先于分数）

1. **定义契约**：对象（输出/代码/评审报告/agent 行为）、输入分布、调用者、硬约束（安全/合规/不可伪造）。
2. **硬门禁优先**：能用确定性判据（编译/测试/断言/静态规则）的指标先定为 PASS/FAIL，LLM 只做解释或软维度。
3. **封闭输出集**：每条结论 `PASS | FAIL | SKIP | UNKNOWN`；证据不足用 `UNKNOWN`，不得伪装 PASS/FAIL。
4. **数据来源与分母**：每个指标写清样本数、分母/分子、来源、抽样方式、置信/不确定性；
   基线必须可复现（环境/commit/命令/时间）。

## 3. 评分协议（降低 LLM-as-judge 偏差）

- **绝对 rubric 优先**：按维度列明确分档（如 0-4 分 + 锚点描述）并要求给出证据位置；
  不使用单次 pairwise 偏好替代评分。
- **盲测/去锚定**：不把作者身份、历史分数、尝试次数、上一轮 verdict 放进 judge 上下文；
  候选顺序随机化/交换复验；必要时多 judge 轮换（CyclicJudge 思路）与独立冷藏验证。
- **自去偏**：judge 提示显式提醒长度/格式/自信语气/权威引用/同模型偏好等偏差，并要求给出反证；
  但警告不能替代盲测与结构约束。
- **评分一致性与不确定性**：记录同输入重复/换序的 verdict 稳定性、评分者间一致性/分歧；
  报告差异与未决，不把平均分当唯一证据。
- **Rubric 顺序/ID 偏差控制**：固定维度顺序与匿名 ID 不暗示优劣；做顺序敏感性测试。
- **抗幻觉**：judge 每条主张须引用可核对证据；无引用/伪造引用直接拒绝；
  引用/数字无法核对时标 `UNKNOWN`，MUST NOT 补一个"合理"值。

## 4. 评估专用指标模板

| 指标 | 定义 | 判据/来源 | 目标/阈值 | 备注 |
|---|---|---|---|---|
| 任务/质量通过率 | 通过 oracle 的样本/总样本 | 确定性门禁或结构化 rubric | 不劣化且 ≥ 目标 | 分母写清 |
| 严重缺陷召回 | 发现的真实必修/真实必修总数 | 注入坏样本/人工标注 | 越高越好 | 需反例集 |
| 误报率 | 被 verifier 驳回的 confirmed 数/报告总数 | 独立 verifier | 越低越好 | 与召回 tradeoff |
| 重复/从众率 | 重复 finding 数/总 finding | 去重/独立评审对比 | 越低越好 | 检查独立性 |
| 未覆盖/UNKNOWN 率 | 未覆盖维度/总维度 | 覆盖矩阵 | 显式记录 | 不得藏为通过 |
| token/调用成本 | 总量与每有效发现成本 | 实际计量 | 预算内 | 含重试/失败 |
| 延迟 | p50/p95 | 实际计时 | 预算内 | 与审查容量匹配 |
| 稳定性 | 换序/重复 verdict 一致率 | 对照运行 | 达到约定 | 低稳定性需复核 |

## 5. 元评估与自检（防止评估失效）

- **注入坏样本**：故意缺陷、伪造引用、prompt injection、回归样例、空实现；确认评估能抓到，
  抓不到就是评估失效（不是"无问题"）。
- **校准集**：保留人工标注/已知 ground truth 小集，定期检查 judge 敏感度/特异度与偏差漂移；
  无标注时标 `UNKNOWN` 并说明。
- **对比基准**：与单 agent/单 reviewer/旧 rubric/人工抽查比较；相同任务判据下比较质量与成本。
- **演化**：指标长期无区分度/噪声过大时按 `criteria-evolution.md` 修订/退役，不堆规则。

## 6. 输出格式

```markdown
## 评估报告：<对象>
- 范围/base/环境/命令：
- 硬门禁结果（PASS/FAIL/SKIP/UNKNOWN + 证据路径）：
- 分维度 rubric 分数（维度/分数/锚点/证据）：
- 偏差与稳定性检查（盲测/换序/重复/一致性/不确定性）：
- 成本与耗时（token/调用/延迟/预算）：
- 误报/漏报/覆盖缺口：
- 结论（固定规则）：`PASS | FAIL | UNKNOWN`（未覆盖/证据不足不得 PASS）
- 后续动作（最小可执行/负责人）：
```

## 7. 参考依据（来源分级 `[外部]`，检索于 2026-12-18，未在本机复现）

- Chain-of-Verification（ACL Findings 2024）：独立验证问题与独立作答降低自我确认幻觉。
- *All Verdicts are Not Equal*（AACL 2026）：重复/换序会翻转 verdict；rubric 评分比 pairwise 更可信。
- *Quantifying Biases in LLM-as-a-Judge*（ICML 2026）与 *Anchoring Bias*（CIKM 2026）：
  长度/同模型偏好/历史分数锚定偏差需要上下文工程控制。
- *The Judge Can Debias Itself*（EMNLP Findings 2026）：偏差感知提示/自去偏有效但不能替代结构约束。
- 详细书目与 GitHub 实践对标见 `docs/design/team-review-system.md` §6。
