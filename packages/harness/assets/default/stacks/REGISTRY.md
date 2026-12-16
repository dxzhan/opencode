# stacks/REGISTRY.md — 技术栈注册表

> **L2 层。** 项目用 `<项目>/.ai/STACKS.md`（项目侧声明文件） 声明自己适用哪些栈，运行时取并集。
> 混合栈项目声明多个即可。

## 一、可用栈

> **样本量必须登记。** 未经标注的栈无法判断其条目可信度 —— 一个项目的经验与五个项目的经验不同重。

| 栈 | 目录 | 何时声明 | 覆盖内容 | 样本 |
|---|---|---|---|---|
| **python** | `python/` | 有 Python 代码 | 作用域绑定、异常、依赖、类型、并发、加密回退 | 2 |
| **sqlite** | `sqlite/` | 用 SQLite | WAL、预分配、FTS5、PRAGMA、代次护栏、库膨胀 | 2 |
| **vue** | `vue/` | 有 Vue 前端 | 大列表、虚拟滚动、状态与事实分离、响应式失效 | 1 ⚠ |
| **kotlin-android** | `kotlin-android/` | 有 Android 端 | 权限模型、后台存活、端侧推理、免 root 数据通路 | 2 |
| **llm-integration** | `llm-integration/` | 项目含模型能力 | **必读**：判据、能力分层、派生标记、降级、评测 | 2 |
| **node** | `node/` | 有 Node 工具链 | hardlink 去重、inode 判据、原生 addon 落盘、peer 冲突退出码、ESM/CJS 边界 | 4 |
| **java** | `java/` | 有 Java/Spring | 编译期≠运行期、条件装配静默跳过、迁移双链路、验证深度分层、构建占用耦合 | 1 ⚠ |
| **cpp-qt** | `cpp-qt/` | 有 C++/Qt | 多架构三元组、缓存隔离、架构戳、容器内重建、编码与 `tr()` 陷阱；**运行时形态待补** | 1 ⚠ |
| **container** | `container/` | 用容器 | healthcheck、restart 掩盖失败、凭据插值、bind mount 覆盖、.dockerignore、开发/测试/运行环境一致性（RUNPATH 同路径、platform pin、uid 映射）、compose 运用（`:?` 文件级校验 / `-P` / environment 直通 / 回落链路不收编）、体积纪律 | 6 |

未列出的栈：**MUST NOT** 硬塞进某个已有栈。评估是否新增一个栈目录。

**待建**：Go、Rust（除 `node-wasm-app` 外无实证）、Kotlin 服务端。

## 二、加载规则

```
项目 .ai/STACKS.md 声明的栈
  → 读 stacks/<stack>/STACK.md 的「必读」节
  → 「本项目相关」节按需
```

**MUST NOT** 把某栈的内容当成全局铁律。它只在声明了该栈的项目生效。

## 三、栈内容的收录标准

放进某个栈的条目 MUST 满足：**在两个以上使用该栈的项目里复现过**。

只有单个项目踩过的坑 → 放项目 `~/.ai/memory/feedback/`，**MUST NOT** 直接上浮到栈层。

## 四、栈与全局的关系

- 栈层**不重复** `~/.ai/harness/core-rules.md` 的通用条款。它只写"只在该栈成立"的具体形态
- 栈层 MUST NOT 写业务领域内容
- 若某栈的形态其实跨栈成立 → **上浮到 `~/.ai/harness/core-rules.md`**，MUST NOT 留在栈里

## 五、新增一个栈

MUST 满足：
1. 有**两个以上**实际项目使用它
2. 存在只在该栈成立的失效形态
3. 各栈的 `STACK.md` 结构与现有栈一致（模板见 `~/.ai/stacks/REGISTRY.md` §三）

MUST NOT 为"将来可能用到"而建栈。
