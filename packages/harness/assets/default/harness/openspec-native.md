# openspec-native —— OpenSpec 原生工作流与 living 双视图（R2/R3，2026-10-01 裁决定稿）

> 修订自提案 B2（裁决簇 6/11/13/26）。分级权威 = `review-policy.md`（引用不复制）。

## 一、原生工作流

OpenSpec = L1 原生闭环：**提案 → 裁决 → 实施 → 归档**。
大改（命中 T1–T6）套 `review-policy.md` 双评审；小改 `DIRECT` 直接实施 + 常规门禁。
归档按 `closure.md`：§二 前置条件（含双视图同步）+ §六 自进化（M 表扫描）。
执行尺度的动手前四元组（干什么/怎么做/预期/验证）及其与本流程的对齐见 `execution-brief.md`（引用不复制）。

## 二、living 双视图（修碎片化）

- **默认载体**（项目仓库内相对路径）：docs/requirements.md = 全局需求视图；docs/design.md = 全局设计视图。
- **登记优先**：项目可在 AGENTS 文档地图登记**替代载体**（登记即生效）；同职能已登记文档即唯一载体，
  MUST NOT 另建；未登记不得视为存在。
- **内容来源** = 归档后 openspec/specs/ + 各 change 提案 Why/What 聚合。
- **同步义务**：每轮 change 归档 MUST 同步两视图（closure §二 第 7 条）；feature 未同步 = 未完成。
- **同步标记**（文件头部）：`最后核实 YYYY-MM-DD（同步 <change-id>）` —— 词与 check-freshness 的
  MARK 正则（`last_verified|最后核实|核实于`）**同源**，来源放括号不受门禁检查；
  MUST NOT 自造"最后同步"等正则外的标记词（判据双源 = 漂移起点）。
- **接线**：两视图的默认路径在 `~/.ai/gates/check-freshness.sh` 的**受管目录规则**里（单源）；本项目不交付时，
  在 `<项目>/.ai/doc-registry.tsv` 里登记一行 `undelivered`（显式声明不存在）→ 跳过并披露；
  **未登记 → exit 1**（堵"不写文件即门禁过"的幸存者通道）。改受管规则 MUST 只改门禁脚本，MUST NOT 在正文复写
  （项目根解析 `AI_PROJECT` → cwd 上溯，见 `~/.ai/gates/CONTRACT.md` §项目根解析；硬编码已移除 2026-10-01）。
- **bootstrap/迁移**：项目首个 change 归档前 MUST 创建两视图或登记替代载体，否则归档前置失败。

## 三、变更分类（保鲜第一，R3）

封闭集（6 值）：`SPEC_CHANGE` / `PUBLIC_CONTRACT_CHANGE` / `ARCH_CHANGE` / `BUSINESS_FACT_CHANGE` /
`NONE` / `UNKNOWN`。

- `NONE` 判据：diff 与五类均不命中**且**两视图无需更新（"没看出变化"不算 NONE）。
- `UNKNOWN`（判据缺失）→ 按 `SPEC_CHANGE` 行动（同步 + 标注待确认）**且记 UNKNOWN**，可统计；
  MUST NOT 静默挑最接近的已知值。
- 分级与分类是**两轴独立记录**：分级记 `~/.ai/memory/grading.jsonl`，分类记当轮同步记录（交叉不设封闭集，
  无行为依赖，已知简化）。

## 四、LLM 重入验收（fresh-session 五问）

living 文档 = 项目知识入口。归档前人工抽查（结果记 review-history，本轮不建门禁）：
这是什么 / 怎么跑 / 怎么验 / 全局需求是什么 / 全局设计是什么。
五问门禁化 = `criteria-evolution.md` 后置 E1。
