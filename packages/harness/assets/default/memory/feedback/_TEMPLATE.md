---
name: <英文短名>
description: <一句话：这条约束防什么>
type: feedback
evidence: <A 官方文档或论文 | B 厂商官方 | C 技术媒体/高质量社区 | D 社区讨论与个人经验 | X 仅本项目推导，无外部验证>
scope: <global | planning | crypto | restore | ops>
status: active | deprecated
created: YYYY-MM-DD
---

# <中文标题>

> **来源**：<具体到可核查：项目路径+文件，或论文/文章出处>

## 症状
<在本项目中它会表现为什么 —— 必须是本项目语境，不接受通用描述>

## 根因
<为什么会发生>

## 规则
**一句话的禁止或要求**

## If-Then
- **IF** <触发情形>
  **THEN** <必须做的动作>

## 为什么
<不这么做，在本项目里会怎样 —— 说清具体后果而非"不安全">

## 反面清单
- ❌ <被禁止的做法>
- ✅ <正确做法>

## 关联
- 通用条款：`~/.ai/harness/core-rules.md` §<节>
- 栈条款：`~/.ai/stacks/<stack>/STACK.md`
- 项目落地：`<项目>/.ai/rule.md` §<节>、`<项目>/.ai/agents/failure-modes.md` <编号>

> **MUST 用 `~/.ai/...` 绝对路径跨层引用。** 相对路径在跨层时不可解析。
