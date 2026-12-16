# code-graph-first.md — 代码图谱优先（省 token，但不牺牲判据）

> **加载时机**：任务涉及「代码在哪 / 谁调用谁 / 改这里会影响什么 / 有没有重复实现」时 MUST 读本文。
> 适用：实现、影响分析、重构、**多专家评审中的代码核对**。
> **派生项目继承本卡**；项目层 MUST NOT 复制本文，只 MAY 引用 `~/.ai/harness/topics/code-graph-first.md`。

## 判据：什么时候必须用图谱

- **IF** 目标是定位符号/函数/类/路由/调用链/继承关系/影响面
  **THEN** MUST 先用 `search_graph` / `trace_path` / `query_graph` / `get_code_snippet`。
- 只有下列情形才 MAY 退化为 grep / glob / 整文件 read：
  1. 搜索**字符串字面量**、错误信息、配置值、注释文本；
  2. **非代码文件**（shell、配置、文档、翻译）；
  3. 图谱结果不足，或覆盖率报告为 `partial` / 无记录 —— 此时 MUST 在证据里写
     `graph=insufficient:<原因>`，并补**范围读取**，MUST NOT 凭印象补。
- **MUST NOT** 用「读整个文件」代替 `get_code_snippet`；单次读取 ≤200 行，先读符号周边。
- **MCP 锁**：每个代码探索回合 MUST **在同一回合内**调用图谱工具，并附一行
  `MCP: <tool>(<query>) -> <结果摘要>`；结果只能来自**本次调用的真实返回**，MUST NOT 预填或编造。
  只输出该行而不调用工具 = 空转，同样视为未使用图谱，不得再用 grep 补找。
- **IF** 准备对代码文件用 grep/glob/read
  **THEN** 必须命中下列允许清单并注明 `# grep-reason: literal|non-code|graph-insufficient:<证据>`；
  否则禁止执行。**禁止**用 grep 搜索函数名、类名、成员名、宏、信号槽、路由名或猜文件名。
- **误用纠正**：发现自己在用 grep 找符号 ⇒ 立即停止该路径，改用图谱取权威 `qualified_name`；
  同一会话第二次误用 MUST 自报 `MCP 违规：...` 并登记待改进。

## 多专家评审的硬要求

- 派发 prompt MUST 带：`project` id、可用图谱工具、允许退化的条件。
  MUST NOT 让评审者靠猜路径或全仓 grep 找落点。
- 评审发现的证据 MUST 是 `file:line`，SHOULD 附 `qualified_name` 或图谱查询语句；
  只有「大概在某个文件」的发现按**无判据**驳回。
- 摘录卡（q-hunks / evidence 片段）SHOULD 由 `get_code_snippet` 生成，保证行号与符号一致；
  由 grep 生成时 MUST 复核行号（文件可能已变）。
- 派发记录 MUST 记 `graph=ready|stale|unavailable` + `indexed_at`（见下）。

## 索引保险（评审前 / 实施后）

1. **评审前**：`index_status(project)`。
   `status != ready`，或 `indexed_at` 早于待审代码的最后修改 ⇒ MUST 先 `index_repository(mode="moderate")`。
2. **实施后**（测试通过）：`index_repository(mode="moderate")`，再 `check_index_coverage` 抽查被改文件。
3. 证据 MUST 记：`indexed_at` + `generation` + 被引路径的 coverage `status`。
4. 覆盖率是 **best_effort**：`no_recorded_issue` ≠ 证明完整；`parse_partial` 的范围 MUST 用 range read 补齐。
5. 索引不可用或重建失败 ⇒ 派发记录写 `graph=unavailable` / `graph=stale`，降级为最小读取；
   **MUST NOT** 把旧图结果当当前事实，MUST NOT 声称「已用图谱核对」。

## token 纪律

- 查询带 `limit` / 分页，先窄后宽；不把全库结果贴进上下文。
- 同一符号多次引用复用同一 `qualified_name`，不重复读文件。
- 评审读取面按 `surface-lite` 控制；**图谱查询结果也算读取面**，不因「是工具返回」就无限扩张。

## 反模式

- ❌ 「先 grep 一遍再说」——同名结果多，反而更贵，还容易漏调用链。
- ❌ 用 grep 找函数名/成员名，再用 read 补上下文——应当一次 `search_graph` + `get_code_snippet` 取权威 `qualified_name` 与行号。
- ❌ 「只是找一行」——符号定位没有「只是」；grep 的上下文与重复命中通常比图谱更贵。
- ❌ 索引过期仍用图谱结论——图是**快照**，不是实时数据库。
- ❌ 覆盖率 `partial` 当完整——必须补读缺失范围。
- ❌ 评审者不用图谱、主持人也不记 `graph=`——等于没接（判据不可复核）。
