# MEMORY.md — 全局索引

> **最后核实**：2026-09-29（全局索引，无环境依赖，随写入更新）
> **L1 全局记忆索引。** 项目级 `<项目>/.ai/memory/MEMORY.md` 存放该项目的已确认事实。
> **本文件只放跨项目内容**：行为卡片、通用技术参考、用户画像。
> 格式见 `SCHEMA.md`。

## 一、三层作用域

| 层 | 位置 | 装什么 |
|---|---|---|
| **L1 全局内核** | `~/.ai/harness/` `~/.ai/stacks/` `~/.ai/memory/feedback/` | 与语言、框架、领域**都无关**的判据与纪律 |
| **L2 技术栈层** | `~/.ai/stacks/<stack>/STACK.md` | 只在该栈成立的失效形态与环境事实 |
| **L3 项目层** | `<项目>/.ai/` | 只在该项目成立的载体、约束、判据、优先级 |

**加载顺序与冲突消解**见 `harness/layering.md`。项目 MUST 用 `<项目>/.ai/STACKS.md` 声明适用的栈。

## 二、马具入口

- [harness/AGENTS.md](harness/AGENTS.md) — **可移植入口**，各工具的 `AGENTS.md` 都 symlink 到它
- [harness/layering.md](harness/layering.md) — 三层作用域与冲突消解
- [harness/core-rules.md](harness/core-rules.md) — 跨栈铁律
- [harness/LLM.md](harness/LLM.md) — 模型能力契约 + 本机模型现状
- [harness/decision-point-pattern.md](harness/decision-point-pattern.md) — 判断点定义模板
- [harness/learning-routing.md](harness/learning-routing.md) — 学习落点路由
- [harness/closure.md](harness/closure.md) — 收尾闭环

## 三、技术栈

- [stacks/REGISTRY.md](stacks/REGISTRY.md) — 栈清单与加载规则
- 已建：`python` `sqlite` `vue` `kotlin-android` `llm-integration`

## 四、多工具接入

- [tools/REGISTRY.md](tools/REGISTRY.md) — 工具 → 入口映射、继承方式
- [scripts/setup.sh](scripts/setup.sh) — 一键建立 symlink（幂等）；`--check` 校验；`--repair` 修断链

## 五、行为约束（跨栈）

> 每条是**规则卡片**：症状 / 根因 / If-Then / 为什么 / 反面清单。`harness/core-rules.md` 是 MUST 条款，卡片是形态与来源。**两者不重复。**

### 门禁与判据
- [产物新鲜度：改了源≠改了交付物](memory/feedback/build-artifact-freshness.md) — 生成物（qm/qrc/moc/代码生成）MUST 重建后才可声明完成，门禁要查产物
- [门禁必须被接线](memory/feedback/gate-must-be-wired.md) — 写了但无调用方 = 防护价值为零
- [判据强度由反向样本证明](memory/feedback/gate-strength-needs-adversarial-sample.md) — "跑通了"不度量任何东西
- [判据必须结构化](memory/feedback/structured-criteria-not-strings.md) — 字符串会被注释与字面量满足
- [断言不得恒真空过](memory/feedback/assertion-must-not-vacuously-pass.md) — 期望为 0 的计数相等
- [判据作用域必须与契约同一](memory/feedback/criteria-scope-must-match-contract.md) — 作用域偏大/偏小/错位都会恒绿、恒红或测错对象
- [判据时序：状态型断言必须先定义稳定态](memory/feedback/criteria-timing-must-be-stable-state.md) — 中间态取样会假绿；操作后立刻读会假红；sleep 是掩盖不是修复
- [清单不是执行](memory/feedback/checklist-is-not-execution.md) — 列了≠做了；归档的 tasks 必须已对账或标注未完成

### 诚实与交付
- [禁止假实现](memory/feedback/no-fake-implementation.md) — 形状正确但内容虚假 = 不可察觉的污染
- [禁止宽泛捕获吞掉主动拒绝](memory/feedback/no-broad-except-swallow-rejection.md) — "不行"与"崩溃"在宽泛捕获眼里没区别

### 修复
- [修复必须横向清扫](memory/feedback/fix-must-sweep-related-paths.md) — 逐点打地鼠 = 同一形态还在别处
- [修复必须复核关联面](memory/feedback/fix-must-sweep-related-paths.md) — 修了超时漏了取消

### 封闭集与模型
- [封闭集要有合法且不罕见的未知出口](memory/feedback/closed-set-needs-real-unknown.md) — 否则会自信地给错值
- [封闭集本身是注入面](memory/feedback/closed-set-is-an-injection-surface.md) — 语法约束在数据面之外，审核看不到
- [禁止用模型评判模型产物](memory/feedback/no-llm-as-judge-wrong-ref-worse.md) — 且错误参考比不给参考更糟
- [期望值从确定性结构推导](memory/feedback/ground-truth-from-deterministic-structure.md) — 证据路径是答案的一部分

### 数据与安全
- [便利性不得压过完整性](memory/feedback/convenience-over-integrity.md) — 破坏性默认值取安全侧
- [数据出口必须经单一收口](memory/feedback/single-chokepoint-for-data-egress.md) — 逐个加防护必然遗漏
- [变更检测不得依赖文件大小](memory/feedback/change-detection-not-by-size.md) — 预分配定长文件的判据恒为假

### 机制
- [机制成本不得压过产出](memory/feedback/mechanism-cost-must-stay-below-output.md) — 评审/实施耗时比 ≤ 1

## 六、用户画像

- [开发者档案](memory/user/profile.md) — 跨项目通用的偏好与沟通风格

## 七、维护

新增条目 MUST 遵循 `harness/learning-routing.md` 的层归属判定。
**MUST NOT** 把单个项目踩的坑直接上浮到本文件 —— 上浮判据是"在两个以上项目复现"。
- `memory/feedback/mechanize-not-prompt.md` — **能机械判定的约束 MUST 落成脚本**（脚本 → 门禁 → 提示词）；载体审计门禁 `gates/check-mechanization.sh`（新卡片必须声明「固化载体」）
