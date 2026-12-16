---
name: structured-criteria-not-strings
description: 判据不能用字符串匹配，字符串会被注释与字面量满足
type: feedback
evidence: D
scope: global
status: active
origin: 上浮自 wxdump（该项目已验证）
created: 2026-09-29
---

# 判据必须结构化，不能靠字符串匹配

> **来源**：同上前一条。一个门禁的判据是"注释里出现 `repair:` 即通过"，一个讨论该规则本身的注释因此通过了它自己。

## 症状
该项目 有三处高风险判据天然 tempt 人去写字符串匹配：① `check_no_injection` 搜危险符号 ② 架构检查搜微信原始字段名 ③ 目录注册一致性检查搜文件路径。这三处都会同时命中**代码、注释、文档字符串**。

## 根因
字符串在任何文本里都可能出现，包括在"谈论这个字符串的地方"。

## 规则
**判据 MUST 用结构化手段：语法树、模式定义、命令实跑、schema 校验。字符串匹配只能作为补充，MUST NOT 作为主判据。**

## If-Then
- **IF** 需要判断"代码里是否使用了某个 API"
  **THEN** MUST 用语法树分析调用，MUST NOT 用文本搜索
- **IF** 需要判断"某字段名是否泄漏进领域层"
  **THEN** MUST 解析类型定义，MUST NOT 搜文本
- **IF** 需要判断"某配置项是否被实现"
  **THEN** MUST 读结构化配置并交叉校验实际产物，MUST NOT 搜字符串
- **IF** 字符串搜索在完整语法树中不可用
  **THEN** 它 MUST 作为辅助信号，且 MUST 明确标注"MUST NOT 单独作为判据"

## 为什么
字符串判据的失败模式是**双向**的：既会漏（变量拼接绕过），也会误（注释触发）。而门禁误报会导致开发者养成"忽略门禁输出"的习惯 —— 那时门禁比没有更糟。

## 反面清单
- ❌ `grep -q "危险符号" file && exit 1`
- ✅ 解析语法树，检查调用表达式的被调用者

## 关联
- `.ai/rule.md` §六 第 3 条
- `<项目>/.ai/agents/failure-modes.md` B-06
- 与 [[gate-strength-needs-adversarial-sample]] 配套
