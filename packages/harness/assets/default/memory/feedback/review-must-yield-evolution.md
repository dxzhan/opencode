# review-must-yield-evolution

- **形态**：多专家评审产出「发现了 N 个问题」并全部修复，然后收工 —— **评审机制自身暴露的缺陷随轮次蒸发**
- **来源**：2026-09-29 补 `review-panel` skill 时发现。原流程第 7 步只写"发现了什么"，
  `review-history.md` 没有任何字段记录"为什么没更早发现"。**挑错这个动作本身的盲区无人记录。**
- **判据缺失**：闭环标准只校验产出质量，不校验元产出 → 评审可以"全绿"而什么都没沉淀
- **后果**：同一个盲区在每一轮评审里重复出现；人工成本全额付出，经验全额流失
- **scope**: 全局
- **治理落点**：`~/.ai/gates/check-review-evolution.sh`（8 项检查，6 个反向样本已验）

## 关键判别：文档的错 vs 我们没看见

| 形态 | 归属 | 动作 |
|---|---|---|
| 文档没写清楚 | 被评审对象 | 常规修订 |
| **我们根本没检查这一项** | **评审机制** | **走进化流程** |

Q1 必须先答这个。**混淆两者的后果**：该加门禁时只加了条款，
于是"规则说了但没人执行"变成下一轮的重复问题。

Q2 继续分：没检查 → 门禁缺口；检查了但判据不清 → 判据缺陷。
**「判据不可用」时 MUST 改判据设计，MUST NOT 继续加规则**（core-rules §九）。

## 反面清单

| 做法 | 为什么不行 |
|---|---|
| 只记"发现了什么" | 下一轮无法复用 —— 不知道该改什么机制 |
| 靠"没有元产出文件"表示"没问题" | 缺失与"确实没有"不可区分 → 门禁无法判别 → 形同虚设 |
| 元产出只写散文 | 门禁读不了 markdown，checkbox 靠自觉 = 没有判据 |
| 人工发现了就认为门禁没用 | **人工能发现的，门禁必须也能发现** |
| 复现 1 次就升 L1 铁律 | 单次可能是偶然；L1/栈层 MUST recurrence ≥2 |
| 落点 gates/ 但没配反向样本 | 按 `gate-must-be-wired`，等于没写 |
| 新增 3 条以上铁律不回头看 | 过度晋升；晋升率 >25% 通常意味着在堆规则而非解决问题 |

## 正例（本 harness 的做法）

- `review-history.md` 同目录 MUST 有 `review-evolution.jsonl`（单行 JSON，8 必填字段）
- 空评审轮 MUST 显式写 `{"finding":"无门禁缺口", ..., "landing":"不上浮：本轮无"}`
- 门禁 8 项：字段齐全 / kind 合法 / L1 落点 recurrence≥2 / gates 落点 adversarial=true /
  落点文件存在 / 空文件拒绝

## 反向样本（门禁强度自证）

| 注入 | 实测 |
|---|---|
| 只有 review-history 无 jsonl | 拒 |
| jsonl 空文件 | 拒 |
| L1 落点但 recurrence=1 | 拒 |
| gates 落点但 adversarial=false | 拒（同时报落点文件不存在） |
| 落点文件不存在 | 拒 |
| kind 不在枚举内 | 拒 |
| 合规三行（含"无门禁缺口"行） | 通过 |

## 关联
- 门禁编写纪律：`~/.ai/harness/topics/gate-authoring.md`
- 机制成本与晋升：`core-rules §九`
- 门禁必须接线：`gate-must-be-wired`
- 反向样本要求：`gate-strength-needs-adversarial-sample`
- 外部依据（晋升门槛/健康度指标/反模式）：`~/.ai/harness/candidates/self-evolution.md`
