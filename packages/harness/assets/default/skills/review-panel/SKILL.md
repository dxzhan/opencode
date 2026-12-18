---
name: review-panel
description: 多专家评审小组：召集 6 个角色（含安全专家）在独立 worktree 分维度挑错、主持人/lead 统筹共识与单一源、去重裁决、评估与演化留痕。Use when the user asks for a review, a second opinion, a design critique, or a pre-archive check on specs/requirements/architecture/rules. Examples: "评审这个方案", "帮我挑挑毛病", "过一遍评审", "这个设计有没有问题", "归档前评审一下".
---

# 评审小组（Review Panel）

> 强制门禁：**Harness 自进化、重大变动、架构变动等 MUST 多专家评审**（见 `~/.ai/harness/review-policy.md` T7 与
> `~/.ai/shared/contract.md` §3.7 `review_depth`；不可被 worker/模型自批，不适用低风险豁免）。

- **文档产出**：via doc-freshness（评审记录、`review-history.md`、`evidence/<round>/**`、研究摘要、修订留痕
  全部经它登记；收尾必须按现实核实后跑 `check-freshness.sh --sync` + 无参数门禁 0，不另建登记表）
- **术语/枚举单一源**：`~/.ai/shared/contract.md`（角色 ID、`severity`、`evidence_status`、`Verdict` 等）；
  全局要求/约束/最终裁决由主持人/lead 统筹共识后只落一份权威源，专家只提发现与证据。
主 Agent 担任主持人（review chair / team lead），负责召集、去重、裁决、统一共识与文档落地。角色定义位于 `~/.ai/agents/`：`critic`（反对者）、`product-manager`（产品专家）、`architect-reviewer`（架构师）、`qa-reviewer`（QA）、`senior-dev`（高级开发）、`security-reviewer`（安全与逻辑专家）。

## 固定体系与单一源（2026-12-18）

- **通用规范**：`~/.ai/shared/reviewer-duty.md`（唯一原文）与 `~/.ai/shared/reviewer-brief.md`（受校验摘要）；
  所有角色继承，MUST NOT 在各角色/prompt 复制正文造成漂移。
- **角色专项**：`~/.ai/agents/*.md`（只写独占职责/专项清单/输出格式）。
- **语言/框架/项目专项**：`~/.ai/specialties/{languages,frameworks,projects}/*.md` 与项目 harness
  `specialties/*.md`（旧 `.ai` 只读回退）；主持人按 `STACKS.md`/依赖/文件语言注入命中项，未命中写「专项未覆盖」。
- **团队与 worktree**：`~/.ai/skills/team/SKILL.md` + `~/.ai/team/README.md`。每个评审者在**独立只读
  detached worktree**（同一冻结 base）评审、互不读取报告；worker 在独立 branch+worktree 按 ownership 实施；
  verifier 独立证伪；清理/合并权唯一归 lead。
- **全局要求/约束与共识单一源**：凡跨专家/跨文档的全局要求、约束、优先级、字段/接口口径与裁决结论，
  由**主持人/team lead 统筹汇总各专家意见并要求形成共识**，最终只落一份权威源（`docs/reviews/review-history.md`/
  规格/裁决文档/项目 decisions 等），评审输出只引用、不各写一份；有分歧必须显式列正反、裁决与未决项
  （未决标 `UNKNOWN` + 下一步 owner），不能制造重复定义或含糊并存的多个口径。
- **评估与成本**：评分/去偏/校准按 `~/.ai/skills/evaluation/SKILL.md`；token/预算与风险路由见「召集的 token 纪律」。
  详细设计与外部证据见 `docs/design/team-review-system.md`。

## 重入协议（LLM 重入时必须执行）

**每次新会话开始评审前，必须执行以下步骤**：

1. **阅读评审历史**：`docs/reviews/review-history.md` — 了解已完成的评审、已修复的问题、覆盖范围
2. **检查 git log**：确认最近提交是否有新的代码变更
3. **确定评审范围**：
   - **全量评审**：跳过已修复的文件，聚焦剩余问题和新变更
   - **增量评审**：只评审 `git diff` 变更的文件
   - **指定范围评审**：只评审用户指定的文件/模块
4. **避免重复**：不要重新报告已修复的问题（见 review-history.md 已修复清单）
5. **更新历史**：评审完成后更新 `docs/reviews/review-history.md`

**评审范围决策树**：

```
新会话开始
  ├─ 用户要求全量评审？
  │   ├─ 是 → 读 review-history.md → 跳过已修复文件 → 聚焦剩余问题
  │   └─ 否 → 继续
  ├─ 用户要求增量评审？
  │   ├─ 是 → git diff 确定变更文件 → 只评审变更
  │   └─ 否 → 继续
  └─ 用户指定文件/模块？
      ├─ 是 → 只评审指定范围
      └─ 否 → 询问用户
```

## 研究型评审机制（核心增强）

**每次评审必须融入外部最佳实践研究**，确保建议基于行业最新共识而非纯经验判断。

### 强制研究阶段（评审前）

**评审前必须完成外部研究**，否则不得启动评审：

1. **识别评审领域**：根据评审对象确定需要研究的技术领域
2. **WebSearch 搜索**：使用 websearch 工具搜索以下内容：
   - 最近 5 年高赞技术文章（Medium、Dev.to、Hacker News）
   - 相关领域顶级论文（arXiv、IEEE、ACM）
   - GitHub Top 10 相关项目的最佳实践（stars > 1000）
   - 行业标准与规范（OWASP、ISO、RFC）
3. **GitHub 项目分析**：分析 Top 10 高星项目的架构决策和最佳实践
4. **论文/文章质量评分**：根据发表时间、引用数、会议级别评分
5. **蒸馏提炼**：从搜索结果中提取可落地的最佳实践
6. **生成研究摘要**：供各评审角色参考

### 搜索策略

| 评审领域 | 搜索关键词示例 | 关注点 |
|----------|---------------|--------|
| 架构设计 | "microservices architecture best practices 2025" | 服务拆分、通信模式、数据一致性 |
| API 设计 | "RESTful API design patterns top GitHub" | 版本控制、错误处理、分页策略 |
| 数据库 | "PostgreSQL performance optimization high stars" | 索引策略、查询优化、分区方案 |
| 安全 | "web application security OWASP 2025" | 认证授权、数据加密、输入验证 |
| 测试 | "testing strategies microservices best practices" | 契约测试、集成测试、性能测试 |
| 前端 | "React performance optimization 2025" | 渲染优化、状态管理、代码分割 |
| DevOps | "CI/CD pipeline best practices GitHub" | 部署策略、监控告警、回滚机制 |

### 研究摘要模板

```markdown
## 研究摘要：[评审领域]

### GitHub Top 10 项目分析
1. **[项目1]**（stars: [数量]）：[架构决策/最佳实践]
2. **[项目2]**（stars: [数量]）：[架构决策/最佳实践]
...

### 论文/文章质量评分
| 来源 | 标题 | 发表时间 | 引用数 | 级别 | 质量评分 |
|------|------|----------|--------|------|----------|
| [来源] | [标题] | [时间] | [引用] | [级别] | [A/B/C/D] |

### 关键发现
1. **[发现1]**：[具体实践]（来源：[文章/论文/项目]）
2. **[发现2]**：[具体实践]（来源：[文章/论文/项目]）

### 行业共识
- [共识1]
- [共识2]

### 争议点
- [争议1]：正方观点 vs 反方观点

### 对本项目的启示
- [启示1]
- [启示2]
```

### 研究输出格式

每个评审角色在输出发现时，必须标注：

```
**位置**：文档+章节
**问题**：为什么是坑 + 全局影响分析
**外部最佳实践**：
- [来源1] 具体实践内容
- [来源2] 具体实践内容
**项目现状**：当前实现/设计
**差距分析**：与最佳实践的差距
**建议修法**：结合外部实践的改进方案
```

## 评审对象文档地图（按项目配置）

**主持人必须在评审前确认以下文档路径**（按项目实际情况调整）：

| 类别 | 默认路径模式 | 说明 |
|------|-------------|------|
| 需求文档 | `openspec/specs/*-requirements.md` 或 `docs/requirements*.md` | 功能需求主体 |
| 架构文档 | `openspec/specs/*-architecture.md` 或 `docs/architecture*.md` | 系统架构设计 |
| 数据模型 | `openspec/specs/*-data-models.md` 或 `docs/data-model*.md` | 数据库表结构、Pydantic 模型 |
| API 文档 | `docs/api*.md` 或 `opensapi.yaml` | API 接口文档 |
| 配套文档 | `docs/` 下相关技术文档 | 设计文档、技术方案 |

**自动发现策略**：如果上述默认路径不存在，主持人应：
1. 搜索 `openspec/specs/` 目录下的所有 `.md` 文件
2. 搜索 `docs/` 目录下的所有 `.md` 文件
3. 根据文件名和内容判断文档类型
4. 在评审 prompt 中明确指定本轮必读文件

## 执行流程

0. **重入检查（必须）**：阅读 `docs/reviews/review-history.md`，了解评审进展，确定本轮评审范围
1. **召集前研究（强制）**：主持人根据评审领域，使用 websearch 搜索相关最佳实践，分析 GitHub Top 10 项目，生成研究摘要供各角色参考
2. **召集（token 纪律）**：见下方「召集的 token 纪律」。默认串行；高价值高风险变更在预算允许时可在**各自独立只读 worktree** 中并行，**不反复询问用户选择派发模式**（只有需人类裁决/权限升级才问）。派出 SUBAGENT，prompt 中指明：冻结 base commit、独立 worktree 路径、评审对象文件路径/切片（按上方文档地图/专项选择）、本轮特别关注点、**研究摘要**、**已修复清单**（从 review-history.md 提取）、共享动作摘要、输出格式（编号发现 ≤8~10 条，每条含 位置/问题/证据状态/外部最佳实践/建议修法）。
   - **派发前先探活**（W 规则见 `~/.ai/memory/feedback/waste-prevention.md`）：先派 **1 个**角色，确认返回可用再并行其余；一次性派 6 个而端点不可用时 6 次全空转（2026-10-22 实际发生）。按风险路由跳过无关角色时记录理由与覆盖缺口。
   - **每次派发 MUST 同时启动超时看门狗**（机械判据，见 `~/.ai/memory/feedback/subagent-dispatch-watchdog.md`）：
     `bash ~/.ai/scripts/subagent-watchdog.sh --dir <evidence轮目录> --role <角色名> --timeout-min <N>` 后台运行。
     角色原文落盘为成功（rc=0）；超时 rc=2 会写 `<role>.TIMEOUT`，失败 rc=3 读 `<role>.FAILED`。
     同角色重试时**必须加** `--expect <原角色>.md`（角色名可换如 `qa-retry`，回执文件不变），
     否则重试成功也会被误判 TIMEOUT（2026-11-26 实测并已修脚本自检）。
     **派发前 MUST 写检查点**：`bash ~/.ai/scripts/subagent-checkpoint.sh --dir <轮目录>
     --role <角色名> --session <ses_id> --reset`；看门狗加 `--max-attempts 2`。
     看门狗退出 4 ⇒ 读 `<role>.RELAUNCH` 与 `<role>.session`，**用同一 sessionID** 发
     「继续/断点续作」提示（MUST NOT 新建会话重头再来）；退出 2 才记未覆盖。
     拉起次数记入 `<role>.attempt`，达到上限 MUST 停止并如实披露。
     **MUST NOT** 只靠「等后台通知」：2026-11-25 QA 两次 `Timed out waiting for response headers`
     期间会话停住且无机械判据。超时/失败 ⇒ 记「未覆盖」、停止等待，最多串行重试 1 次；
     不得把「已派发」写成「已评审」。
   - **验证口径**：评审建议里要求「重跑全部测试/整轮构建」的，MUST 先按 W1–W6 判断是否为重复成本；缺判据支撑的全量重跑降级为「建议」，不进本轮执行清单。
3. **裁决与共识**：主持人对全部发现逐条去重后裁决——采纳 / 部分采纳 / 降级 / 驳回，并说明理由；对全局要求/约束、跨文档口径与冲突项，主持人/team lead MUST 统筹各专家形成明确共识：列出分歧、证据与最终裁决，只写入**单一权威源**（评审记录/规格/decisions），避免重复定义、口径并存或含糊推回用户。冲突发现以"全局影响更大者"优先；**外部最佳实践支撑且证据可复验的发现优先采纳**；必要分歧可交独立 verifier 复核。

   **不同角色的发现不同权**（防止 token 成本最高的角色声音最大）：

   | 来源 | 裁决基准 |
   |---|---|
   | 全部 6 个角色 | 判据 + 影响面；**涉及机制有效性的主张 MUST 附实测命令输出**，否则降级为「待验证」 |
   | 任何角色 | **MUST 附可机械判定的判据**；无判据的意见 MUST 驳回 |

   > 角色不是权威。加了角色不等于加了判据 —— **无判据的意见仍然驳回**。
4. **修订**：按裁决结果统一修订文档；跨文档引用规范为 `<文件名> §x.x`。
5. **收敛复扫**：grep 复扫残留矛盾词、重复定义/近义枚举/引用完整性；按 `shared/contract.md` 对齐名称与枚举。
   未收敛则回到第 1 步（最多 3 轮，仍不收敛则升级人工裁决）。
6. **留痕**：重大分歧与驳回理由写入对应 change 的 `evidence/`（无活跃 change 时写入 `docs/reviews/`）；**研究来源与关键发现记入 evidence/research.md**。**各角色发现 MUST 在派发返回后立即落盘**（`evidence/` 或 `/tmp`，按角色分文件），MUST NOT 只留在 Task 返回里 —— 返回可截断，截断即发现丢失（本项目 2026-09-30 实际发生：5 份评审原文需从 opencode.db 找回）。
7. **更新历史（必须）**：评审完成后更新 `docs/reviews/review-history.md`，记录本轮发现、修复状态、覆盖范围；
   同步更新本轮文档登记（**文档保鲜联动**：逐份核实后 `bash ~/.ai/gates/check-freshness.sh --sync` + 无参数门禁 0；
   证据/日志类可在项目 `docs/doc-registry.tsv` 标 `ledger`，其他文档按默认类别登记，MUST NOT 只刷日期或漏登）。
8. **教训提炼（必须）**：见下方「教训提炼与进化」。
9. **进化落位（必须）**：把上一步的产出按层归属写进 harness 或项目（见下方「进化落位」）。

## 评审后的压缩（角色级 + 轮次级，MUST）

> 规则单源：`~/.ai/harness/context-hygiene.md §五`。本节只写执行顺序，不复制判据。

1. **角色级**：角色返回后先把发现落盘到 `evidence/<轮>/<角色>.md`，再把原始返回压成一行交接摘要（角色、发现数、采纳/驳回、指针）；未落盘 MUST NOT 压缩。
2. **轮次级**：裁决、修订、未决项落位后，写 `<项目>/docs/reviews/evidence/<轮>/context-compaction.md`，字段按 L1 §五；缺字段 = 未压缩。
3. **重入**：下一轮先读 `<项目>/docs/reviews/evidence/<轮>/context-compaction.md` + `<项目>/.ai/memory/active-task.md`；需要细节按 `pointers` 局部读取，MUST NOT 重贴角色原文。
4. 压缩凭据 MUST 进本轮留痕清单，与 `review-history.md`、`review-evolution.jsonl` 同批更新。

## 评审纪律（必须写进每个 SUBAGENT 的 prompt）

- **反对者**：每条发现必须附全局影响分析——该改动对整体方案、其他模块、后续阶段的潜在影响；禁止只针对当前讨论内容挑刺，也禁止虚构问题凑数。
- **所有角色**：解决方案必须是全局最优而非局部补丁——说明对整体架构、长期演进的考量；拒绝"短期打补丁、长期埋雷"；优先选择实现成本低且不关闭未来选项的方案。
- **所有角色**：**必须引用外部最佳实践**——每条建议至少引用一个外部来源（文章/论文/GitHub 项目），纯经验判断需标注"经验判断，无外部验证"。
- **所有角色**：**不得报告已修复的问题**——检查 review-history.md 已修复清单，跳过已修复项。

## 召集的 token 纪律

> **问题（实测）**：多个角色各自读 `reviewer-duty.md` 全文 = N 倍重复，
> 占角色总成本的 50%。而这些内容对每个角色**完全相同**。

### MUST：派发模式由主持人按预算/风险自动决定（默认串行）

- **不再就派发模式反复询问用户**：默认**串行**（逐角色单发，可靠）；仅当变更高风险且预算允许、
  能保证每个评审者在独立只读 worktree 中互不影响时，才并行派发相关角色；跳过无关角色须记录理由/覆盖缺口。
- 实测（2026-10-19）：多角色并行全部 `Rate limit exceeded`、0 产物；改串行单发后成功。
- 单角色失败按预算串行重试（默认 ≤1 次）；回执被中断但产物文件已落盘 ⇒ **以落盘内容为准**，
  MUST NOT 重派（重派产生第二份产出；两份不一致时无法判定哪份有效）。

### MUST：子代理模型顺序（free 优先 → DeepSeek 回落）

用户 2026-11-26 指令：子代理**优先用 free 模型**（`opencode-go/hy4-flash-free`）；
该模型额度不足/派发失败（quota、rate-limit、transport timeout、连续无回执）时，
回落 **`opencode-go/deepseek-v4.1-flash`**（DeepSeek V4.1 Flash 1017）。
每次派发 MUST 在 `dispatch-log.md` 记 `model=<provider/id#variant>`；缺记 = 未证明。
MUST NOT 回落到其它付费模型，MUST NOT 在额度不足时无限重试 free。
判据来源：`~/.ai/memory/feedback/subagent-model-fallback.md`。

### MUST：评审用最高推理档（实施用中档）

- 派发 SUBAGENT 时 MUST 按 `~/.ai/harness/LLM.md §五` 选该模型**可用的最高推理档**（`max` > `xhigh` > `high`）；
  变体名 MUST 从模型清单实查，**MUST NOT 猜测或编造**（写错变体名 = 静默回落默认档）。
- 派发记录（`<项目>/docs/reviews/evidence/<轮>/dispatch-log.md`）MUST 记 `model=<provider/id#variant>`；无变体支持的模型记
  `effort=default`。**缺记 = 未证明按本契约执行。**
- 模型不支持变体时不因此降低评审范围：该做的复核仍要做，只是没有档位可调。
- 评审后的实施阶段切到 `medium`（见 `~/.ai/skills/dev-loop/SKILL.md`）；档位不是判据，结论仍以 `file:line` 为准。

### MUST：代码图谱优先（评审者不得靠全仓 grep 找落点）

- 评审对象含代码时，派发 prompt MUST 带 `project` id、图谱工具（`search_graph` / `trace_path` /
  `get_code_snippet` / `query_graph`）与退化条件；MUST NOT 让评审者猜路径。
- 评审者 MUST 先用图谱定位，只有字符串字面量、非代码文件、图谱不足三种情形可退化 grep，
  并在发现里写明 `graph=insufficient:<原因>`。摘录卡 SHOULD 由 `get_code_snippet` 生成。
- **派发前**主持人 MUST 跑 `index_status`：非 `ready` 或 `indexed_at` 早于待审代码最后修改 ⇒ 先
  `index_repository(mode="moderate")`。派发记录 MUST 记 `graph=ready|stale|unavailable` + `indexed_at`。
- 索引不可用/重建失败 ⇒ 如实记 `graph=unavailable|stale` 并降级最小读取；MUST NOT 声称「已用图谱核对」。
- 细则与覆盖率语义（`best_effort` / `parse_partial`）见 `~/.ai/harness/topics/code-graph-first.md`。

### MUST：读取面瘦身（2026-10-20 实测 单角色 ≈407 KB → 目标 ≤120 KB）

| 手段 | 做法 |
|---|---|
| 增量切片 | 按返工项机械切分 `q-hunks/Q<编号>.diff`（只含该编号相关 hunk），角色只读本角色负责的切片 |
| 索引替代全文 | `q-list.md`：每条一行（编号 / 位置 / 一句话 / 落点），全角色先扫它 |
| diff 上下文 | 生成 diff 用 `-U1`（`-U3` 的上下文在 758 行 diff 里约占 36 KB） |
| 主持人独占 | `q-landing.md` 只在主持人手里；角色 prompt 内联它需要的 1–2 行，不整份下发 |
| 产出瘦身 | 角色产出 **finding-only**：位置（`文件:行号`）+ 主张 + 反例 + 修法；**MUST NOT 回抄已读正文**；单份 ≤8 KB |
| 精简概览 | `surface-lite.txt`（≤3 KB）：只列判据文件、行数、hunk 数，不列文件清单明细 |

**判据**：角色读入量估算 > 目标值时 MUST 先切分再派发；MUST NOT 用「读全一点更保险」解释超出。

### MUST：共享内容由主持人内联，不让每个角色重读

```
每个 subagent 的 prompt 结构：
  1. 内联：共享动作指令版（~/.config/opencode/shared/reviewer-brief.md，22 行）
  2. 指路：「判据含糊或需举例时，回读 ~/.config/opencode/shared/reviewer-duty.md 全文」
  3. 只指派【本角色】要读的目标文件切片
  4. 本角色定义由平台自动注入，无需在 prompt 重复
```

**MUST NOT** 在 prompt 里复制 `reviewer-duty.md` 全文 —— 6 份副本 = 漂移。

**MUST NOT** 让 6 个角色都读全部目标文档 —— 按维度切片：

| 角色 | 该读什么 | 不该读什么 |
|---|---|---|
| critic | 目标文档**全文**（它找矛盾，需要全局视野） | 无关 change |
| architect | 各 change 的 design.md（**跨文档比对**） | tasks.md |
| qa | 目标 change 的 spec + tasks + 判据条款 | 其他 change 的实现细节 |
| senior-dev | 目标 change 的 tasks + 仓库实际状态 | 其他 change |
| product-manager | 需求文档 + 目标 change 的 proposal | 架构实现细节 |
| security-reviewer | 变更 diff + 信任边界/鉴权/数据处理/依赖/脚本路径 | 无关模块的业务背景 |

**判据**：若一个角色读了 3 个 change 的全部文件，它大概率在做别人的活。

### MUST：派完确认派齐了

**派完 MUST 核对**：本轮应派 N 个角色，实际派了几个。
**漏派时 MUST 在 review-history 记录「本轮只派了 X，漏 Y，原因 Z」** ——
MUST NOT 让「漏派」看起来像「评审完成」。

> **实例（2026-09-29 真实发生）**：首轮评审有多个可调角色，实际只派了 2
> （QA + 架构师）。PM 的「用户价值/范围」维度 0 覆盖，架构师也自报
> 「未覆盖 30/40/50/60 五份提案」。轮次却看起来完成了。

### 可调度性 MUST 先验

派之前 MUST 确认角色**在 Task 工具的可调列表里**。
**agent 文件存在 + frontmatter 合法 ≠ 可调度**（本 harness 真实踩过：
`harness-keeper.md` 两项都过，但一次都没跑起来）。

当前可调列表：`architect-reviewer` `critic` `product-manager` `qa-reviewer` `senior-dev` `security-reviewer`
（`~/.ai/gates/check-assets.sh` 会校验声明的角色是否在列表内）。

## 覆盖追踪（Coverage Tracking）

### 覆盖矩阵

每次评审后，主持人必须更新 `docs/reviews/review-history.md` 中的覆盖矩阵：

```markdown
## 覆盖矩阵

### 按层级覆盖
| 层级 | 已评审文件 | 状态 |
|------|-----------|------|
| API 层 | [文件列表] | ✅/⚠️/❌ |
| Service 层 | [文件列表] | ✅/⚠️/❌ |
| ORM 层 | [文件列表] | ✅/⚠️/❌ |
| Utils 层 | [文件列表] | ✅/⚠️/❌ |
| Core 层 | [文件列表] | ✅/⚠️/❌ |

### 按功能覆盖
| 功能模块 | 评审状态 | 备注 |
|----------|----------|------|
| 认证授权 | ✅/⚠️/❌ | [备注] |
| 媒体管理 | ✅/⚠️/❌ | [备注] |
| ... | ... | ... |
```

### 覆盖状态说明

- ✅ **已评审**：已完成全量扫描，无未修复的 CRITICAL/HIGH 问题
- ⚠️ **部分评审**：已评审但存在未修复的 MEDIUM/LOW 问题
- ❌ **未评审**：尚未进行评审

### 覆盖率目标

- **层级覆盖率**：≥90%（按文件数计算）
- **功能覆盖率**：100%（所有核心功能模块必须评审）
- **CRITICAL 修复率**：100%
- **HIGH 修复率**：≥80%

## 角色覆盖矩阵（谁主责哪条维度）

> 不只看"文件有没有被读"，还要看**每条维度有没有人负责**。

| 角色 | 评什么（主责） | 条件 | 判据来源 |
|---|---|---|---|
| `critic` 反对者 | **不成立的东西**：自相矛盾、循环论证、无依据断言、过度设计、虚假完整性 | 总是 | 仓库实际状态 + 文档原文对比 |
| `architect-reviewer` 架构师 | **跨时间/跨边界**：演进断裂、数据模型不闭合、迁移缺失、边界泄漏、不可逆未标注 | 总是 | GitHub Top10 架构对标 |
| `product-manager` 产品专家 | **用户价值 + 范围控制 + 需求扩展项** | 总是 | 竞品对比 + 6 条扩展项判据 |
| `qa-reviewer` QA | **判据可判定性**：不可测指标、不可复验验收、组合爆炸、假通过路径、不可达分支 | 总是 | 可测性四问（定义/分子分母/数据源/自动测量） |
| `senior-dev` 高级开发 | **明日开工卡点**：信息缺失、伪可实施、空转代码、与仓库冲突、工具链不匹配 | 总是 | `ls`/`grep` 核对仓库实际 |
| `security-reviewer` 安全专家 | **安全与逻辑刚性边界**：信任边界/注入面/路径逃逸/鉴权口径/敏感数据/资源滥用 | 触碰代码、鉴权、数据处理、配置/依赖时必派 | 攻击者视角三层清单 + 反例/确定性扫描 |

> **角色不是标签，是互斥的发现类型。** 若两个角色在同一份文档上会报出同一条发现，
> 说明职责未分化 —— 主持人 MUST 合并或重写它们的「唯一职责」段。
> **判据**：每个角色 MUST 至少能说出 **3 条"只有我能发现"的问题类型**。说不出 → 该角色没有存在价值。

**未被任何角色主责的维度 = 盲区。** 本轮开始前主持人 MUST 确认：
本轮的每个维度都有主责人吗？无主责 → 该维度本轮未被评审（要显式声明，不能默认"应该有人看了"）。

## 教训提炼与进化

> **为什么多专家评审必须带这一步**：6 个角色从 6 个角度挑错，产出的是**被评审对象的缺陷**。
> 但评审过程本身也在暴露**我们评审机制的缺陷** —— 这次为什么没更早发现？是门禁缺失？
> 是判据不明？还是层归属错了？**这部分产出不沉淀，下一轮还会犯同样的漏。**
>
> **判别标准**：发现若是「**文档没写清楚**」→ 被评审对象的缺陷，走常规修订。
> 若是「**我们根本没检查这一项**」→ 评审机制的缺陷，走本节进化。

### 一、三问筛选（主持人执行，SUBAGENT 提候选）

对本轮每条被驳回或反复出现的发现，提三个问题：

| 问 | 若答 | 则 |
|---|---|---|
| **Q1 这是文档的错，还是我们没看见？** | 没看见 | 门禁缺口 → §二 |
| **Q2 为什么没看见？是没检查，还是检查了但判据不清？** | 没检查 | 门禁缺口 → §二 |
| | 检查了但判据不清 | 判据缺陷 → §三 |
| **Q3 这个问题会在别的项目重演吗？** | 会 | 上浮到 L1 → §四 |
| | 不会 | 留在项目 → §四 |

**Q1 的关键**：分清「**规则说了但我没执行**」和「**规则没说**」。
前者是执行问题（门禁强度不够，见 `gate-strength-needs-adversarial-sample`），
后者是规则缺失（要新增条款）。**混淆这两者会导致该加门禁时只加了条款。**

### 二、门禁缺口 → 新增门禁

- IF 本轮出现「本该被门禁拦住却没拦住」的情况
- THEN MUST 判定：现有门禁**不存在**（新增）还是**存在但没接线**（修接线）
- THEN 新增的门禁 MUST 带**反向样本**（正确实现遇故意违规输入必须被拒），否则按 `gate-must-be-wired` 视为不存在
- THEN MUST 归入既有 `~/.ai/gates/`，MUST NOT 塞进项目脚本

**判据**：MUST NOT 因为「这次人工发现了」就认为门禁没用 ——
人工发现正说明门禁该存在。人工能发现的事，门禁必须也能发现。

### 三、判据缺陷 → 补判据或改判据设计

- IF 门禁/检查存在但判据不足以区分好坏
- THEN 先问：**是判据缺失还是判据本身不可用**
  - 缺失 → 补判据
  - 不可用（反复无法判定） → **改判据设计**，MUST NOT 继续加规则
- THEN 封闭输出集缺「未知」分支的，MUST 补上（见 `closed-set-needs-real-unknown`）

**判据**：本节产出的判据若跨项目成立，上浮 L1；否则留项目 `decisions.md`。

### 四、层归属落位

| 产出 | 落点 | 判据 |
|---|---|---|
| 跨栈铁律 | `~/.ai/harness/core-rules.md` | 换语言/框架/领域都成立 |
| 触发型检查 | `~/.ai/harness/topics/*.md` | 动特定东西时才触发，不进启动量 |
| 技术栈形态 | `~/.ai/stacks/<stack>/STACK.md` | 依赖具体语言/框架，且 ≥2 个项目复现 |
| 项目判据 | `<项目>/.ai/agents/decisions.md` | 只在本项目成立的判断点 |
| 项目形态 | `<项目>/.ai/agents/failure-modes.md` | 「我们会怎么错」的具体形态 |
| 行为纪律 | `~/.ai/memory/feedback/<name>.md` | 需记录来源、症状、反面清单 |

**MUST NOT**：把一次评审的产物直接塞进 `core-rules.md` ——
它是启动必读文件，预算 300 行，超了说明该下推（见 `core-rules §十`）。

### 五、落位前必查：判据从哪来

**不要凭印象写条款。** 落位前 MUST 先检索，确认新条目不与既有内容重复：

| 要加什么 | MUST 先查 |
|---|---|
| L1 铁律 | `~/.ai/harness/core-rules.md` 全部 15 节 |
| 触发型检查 | `~/.ai/harness/topics/`（已有 4 个：变更级联 / 运行期验证 / 凭据卫生 / 门禁编写） |
| 栈形态 | `~/.ai/stacks/REGISTRY.md` + 该栈 `STACK.md` |
| 行为卡片 | `~/.ai/memory/feedback/`（已有 21 张）+ 项目 `memory/feedback/` |
| 项目判据 | `<项目>/.ai/agents/decisions.md` |
| 外部经验 | `~/.ai/harness/candidates/`（未审定的外部来源停在这里，**MUST NOT 直接进 L1**） |

**检索到相近内容时的三个选项**（按此优先级）：
1. **扩展既有条目** —— 优先。改一处好过加一条
2. **外推到既有章节** —— 若新形态证明既有条款适用，补一个例子而非新条款
3. **确需新增** —— 才能新增，且 MUST 说明为什么既有条目不够

**MUST NOT** 因为「写新条款比改旧条款省事」而选 3。

### 六、晋升的门槛

| 产出 | 复现门槛 | 依据 |
|---|---|---|
| 卡片 | 1 次真实案例即可 | 记录事实，不是立规矩 |
| 项目纪律 | ≥2 次 | 单次可能是偶然 |
| 栈形态 | ≥2 个**不同**项目 | 单项目经验不可上浮 |
| L1 铁律 | ≥2 个**不同技术栈** | 见 `layering.md` 层归属判据 |

**防「过度晋升」**：本轮若新增了 3 条以上铁律，MUST 回头检查是否该合并或下推。
**晋升率超过 25% 通常意味着在堆规则而非解决问题**（见 `candidates/self-evolution.md` §三）。

### 七、机器可判定的元产物（门禁依赖）

> **为什么要有这一节**：闭环标准里的 checkbox 是给人勾的，门禁读不了 markdown。
> 若元产出只存在于散文里，下一轮必然漏做。**MUST 同时产出机器可判定的旁挂文件。**

每轮评审 MUST 在 `review-history.md` **同目录**生成 `review-evolution.jsonl`，
每行一个 JSON 对象（**仅记录"评审机制暴露的问题"，不含被评审对象的缺陷**）。

**必填字段**：

| 字段 | 类型 | 说明 |
|---|---|---|
| `date` | string | `YYYY-MM-DD` |
| `finding` | string | 一句话：这次暴露了什么机制缺陷 |
| `kind` | enum | `gate-missing` / `gate-unwired` / `criteria-missing` / `criteria-unusable` / `discipline-missing` |
| `evidence` | string | 判据来源：本轮第几条发现 / 门禁输出 / 具体文件行号 |
| `action` | string | 具体动作（新增 X 门禁 / 补 Y 判据 / 升 Z 条目） |
| `landing` | string | 落点路径，**或** 显式 `"不上浮：<理由>"` |
| `recurrence` | int | 复现次数；落点为 L1 或 `stacks/` 时 **MUST ≥ 2** |
| `adversarial` | bool | 落点为 `gates/` 时是否已配反向样本；`gates/` 落点 MUST 为 `true` |

**行格式（严格）**：单行 JSON，无换行、无尾逗号、UTF-8。
`landing` 若为文件路径，MUST 用 `~` 开头（跨机器可解析）。

**门禁**：`~/.ai/gates/check-review-evolution.sh` 校验以下各项，**任一不满足即失败**：

- 每份 `review-history.md` MUST 有同名 `.jsonl`
- 必填字段齐全；`kind` 在枚举内
- `recurrence` 为整数；落点含 `harness/core-rules` 或 `stacks/` 时 `recurrence ≥ 2`
- 落点为 `gates/` 的行，`adversarial` MUST 为 `true`
- `landing` 为路径时，该文件 MUST 存在
- **每行 MUST 有 `adversarial` 或 `recurrence` 证据之一**（防随手填）

**空评审轮**：MUST 写一行 `{"date":...,"finding":"无门禁缺口","kind":"discipline-missing","evidence":"三问逐条过","action":"无","landing":"不上浮：本轮无","recurrence":0,"adversarial":false}`
—— **MUST NOT 靠"没有文件"表示"没问题"**，缺失与"确实没有"必须可区分。

### 八、写进 review-history

```
## <日期> 评审
### 本轮发现（被评审对象的缺陷）
...
### 评审机制暴露的问题（本节产出）
| 发现 | 类型（门禁/判据/纪律） | 处置 | 落点 |
|---|---|---|---|
| 未拦住 X | 门禁缺失 | 新增 check-xxx.sh | ~/.ai/gates/ |
| Y 判据无法区分 A/B | 判据不可用 | 改为封闭集 + UNKNOWN | <项目>/.ai/agents/decisions.md |
```

**MUST NOT** 只写前半部分。**只记录「发现了什么」而不记录「为什么没早点发现」
的评审历史，下一轮无法复用** —— 下一轮会重复同样的评审盲区。

## 闭环标准

终检通过前不得宣布完成：

- [ ] 无已知坑点
- [ ] 文档间自洽
- [ ] 分阶段划分合理
- [ ] 不过度设计
- [ ] 实现成本可承受
- [ ] **「教训提炼与进化」已执行**（Q1/Q2/Q3 三问逐条过，不适用也要显式写"本轮无门禁缺口"）
- [ ] **产出已落位**（每条指明落点文件，或显式写"判为不上浮"）
- [ ] **review-history 已记录「评审机制暴露的问题」**（不只记录发现了什么）

**后三项是本次评审的元产出。** 前五项不达标是评审失败，
后三项缺失是**评审只做了一半** —— 我们会在下一轮重复同一个盲区。

## 触发时机

**分级权威 = `~/.ai/harness/review-policy.md`**（T1–T7 判据与 `DIRECT`/`REVIEW`/`UNKNOWN` 封闭输出集）。
本节只列触发场景与豁免形态；**MUST NOT 在本 SKILL 内自立分级判据**（双源 = 漂移）。每改动判级写
`~/.ai/memory/grading.jsonl`（台账 schema 见 review-policy）。

- 需求侧/架构侧任一文档的实质性内容变更（新增功能、改约束、改选型）
- **OpenSpec proposal 定稿前**——触及契约/隐私/本体/公共文档或中高险必送评
- 中高风险 OpenSpec proposal 定稿前
- 用户明确要求评审
- **Harness 自进化 / 重大变动 / 架构变动（T7）** → **MUST 多专家评审**（`REVIEW` 前后双评审，不可 `DIRECT`、不可豁免）：
  - 架构/workloop 核心/调度/状态机、guard/审批/安全边界、契约/枚举/目录、评估器与基线、默认资产同步/回滚：
    `review_depth=full_panel`（全部 6 专家 + 独立 verifier + lead 共识 + 人裁决）；
  - 其他 Harness 自进化/重大变动：`review_depth=multi_expert`（≥3 个独立专家角色 + lead + verifier；
    按风险路由并记录覆盖/跳过理由）；被优化对象/worker 不得自批或跳过评审自动合入。
- **规则体系本身发生实质变更**（新增/删除/改写 `core-rules.md` 条款、门禁、卡片、栈条目、topics）→ 走上述 T7 多专家评审，
  **必须让 critic 跑共享动作 7（实测门禁）** 且不能被被优化者自批。

## 项目适配指南

### 首次使用

1. 新部署直接使用 workloop 默认资产同步到 `~/.ai/agents/`（`~/.config/opencode/agent` 指向该目录）；
   老部署可由 `harness sync` 补齐或手动创建 `~/.ai/agents/`。
2. 角色定义由默认资产提供：`critic.md`、`product-manager.md`、`architect-reviewer.md`、`qa-reviewer.md`、
   `senior-dev.md`、`security-reviewer.md`；通用纪律在 `~/.ai/shared/reviewer-duty.md`，
   语言/框架/项目专项在 `~/.ai/specialties/` 与项目 harness `specialties/`。
3. 创建 `docs/reviews/` 目录用于存储评审历史
4. 首次评审后，系统会自动创建 `review-history.md`

### Agent 定义模板

每个 agent 定义文件应包含：

```markdown
---
description: [角色描述]
mode: subagent
---

你是"[角色名]"——项目评审小组中的[角色定位]。这是纯研究/评审任务，除非明确要求否则不修改文件。

## 评审对象
[根据项目实际情况填写]

## 评审维度
[根据角色定位填写]

## 评审纪律
[参考 SKILL.md 中的评审纪律]
```
