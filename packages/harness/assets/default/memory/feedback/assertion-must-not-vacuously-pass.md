---
name: assertion-must-not-vacuously-pass
description: 期望值为 0 的相等断言恒真空过，是最常见的假绿来源
type: feedback
evidence: D
scope: global
status: active
origin: 上浮自 wxdump（该项目已验证）
created: 2026-09-29
---

# 断言不得恒真空过

> **来源**：某项目在数据回填的验证中使用"处理前后计数相等"作为断言，而期望计数是 0 —— 于是该断言在任何数据上（包括数据完全没被处理的情况）都通过。

## 症状
该项目 的覆盖率、恢复率相关断言尤其危险：如果写成"回填后缺失消息数 == 0"，而期望本来就是 0，那这个断言永远不会失败。判断点 5 的差异清单更是天然容易写成空列表比较。

## 根因
断言的**期望值本身没有意义**时，无论数据如何变化它都成立。这类断言比没有断言更糟 —— 它提供"已验证"的假信号。

## 规则
**MUST NOT 使用期望值为 0 的计数相等作断言。MUST 用存在性断言（某条具体记录确实存在）或比率型断言 + 置信区间。**

## If-Then
- **IF** 断言"某集合为空"
  **THEN** MUST 同时断言另一侧存在非空内容，MUST NOT 只断言空
- **IF** 断言"处理前后相等"
  **THEN** MUST 先断言处理前**确实存在**待处理数据，否则该相等无意义
- **IF** 判定是比率
  **THEN** MUST 给样本量，MUST 用置信区间下界，MUST NOT 用点估计

## 为什么
wxdump 的核心承诺是"告诉你恢复了什么、没恢复什么"。一个恒真的断言会让"缺失清单为空"这个结论看起来像是被验证过的，而它其实什么都没验证 —— 用户据此认为数据完整。

## 反面清单
- ❌ `assert len(missing) == 0`
- ✅ `assert total_expected > 0; assert missing_ratio <= threshold_with_CI`

## 关联
- `.ai/rule.md` §六 第 6 条
- `<项目>/.ai/agents/failure-modes.md` C-04
- `03` 提案的 `discipline/gates`
