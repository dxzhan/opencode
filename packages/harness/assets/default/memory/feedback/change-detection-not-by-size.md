---
name: change-detection-not-by-size
description: 预分配定长文件的"大小变化"恒为假，基于大小的检测彻底失效
type: feedback
evidence: C
scope: crypto
status: active
created: 2026-09-29
---

# 变更检测不得依赖文件大小

> **来源**：多个来源一致记录：微信使用 SQLite 的 WAL 模式，而 **WAL 文件是预分配固定大小（4MB）**；因此任何基于文件大小的变更检测**永远返回"未变化"**。正确做法是用修改时间 + 解密帧时校验 salt，跳过旧周期遗留的帧。另一处相关记录：一个循环复用的 WAL 中同时存在当前 salt 与旧 salt 的帧，若不逐帧校验，会解出重复消息。

## 症状
`wxdump` 的解密流程涉及两类文件：WAL 文件（预分配定长）与主库文件（正常增长）。若变更检测统一用"大小是否变化"，WAL 的变化**永远检测不到** —— 表现为"第二次导入时最后几条新消息不出现"，且没有任何报错。

## 根因
预分配使文件大小与内容量**解耦**。这是一个"看起来合理但恒为假"的判据：它在测试数据小的时候看起来能工作，数据量一大就静默失效。

## 规则
**变更检测 MUST 用内容指纹 + 修改时间。MUST NOT 用文件大小。WAL 采纳 MUST 逐帧校验 salt。**

## If-Then
- **IF** 实现任何"文件是否变化"的判断
  **THEN** MUST 用内容指纹 + 修改时间；MUST NOT 用大小
- **IF** 处理 WAL
  **THEN** MUST 逐帧校验 salt，只采纳当前 salt 的帧
- **IF** 存在尚未检查点的 WAL 数据
  **THEN** MUST 报告边界位置与含义；MUST NOT 静默处理
- **IF** WAL 短于预分配大小
  **THEN** MUST 提示数据可能不完整

## 为什么
这是"静默失效"的典型：判据恒假时系统不报错，只是**永远少显示最后几条消息**。用户看到的是一个"完整性很好但总是差一点"的恢复结果 —— 而"差一点"恰恰是用户最需要系统帮他找出来的那部分。

## 反面清单
- ❌ `if file.size != last_size: reprocess()`
- ✅ `if content_hash(file) != last_hash or mtime changed: reprocess()`

## 关联
- `20-crypto-decrypt` 提案「增量与 WAL 处理」Requirement
- `<项目>/.ai/agents/failure-modes.md` E-01
- `unknowns.md` H-001
