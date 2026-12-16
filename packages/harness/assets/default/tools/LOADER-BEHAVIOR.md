# LOADER-BEHAVIOR.md — 各工具实际怎么加载规则（联网核实，2026-09）

> **最后核实**：2026-09-29（opencode 为本机实测（3 轮对照）；kimi 为二进制自述；其余为官方文档）
> **为什么单独成文件**：这不是我的方案，是**工具方的实际行为**。我的方案建立在这些行为之上；
> 行为若与我假设的不同，方案静默失效 —— 所以必须独立记录并定期复核。
>
> **本机实测状态**（2026-09-29）：
>
> | 工具 | L1 找到文件 | L2 读到内容 | 证据方式 |
> |---|---|---|---|
> | **opencode** | ✅ | ✅ **全局 + 项目都读到** | 注入对照标记，3 轮一致 |
> | **kimi** | ✅ | ⚠️ **未完成**（后端配额 403） | 二进制自述已确认原生支持，见下 |
> | **kimi** | ✅ 原生（默认支持） | ❌ | `.agents/` skills 与 `AGENTS.md` **默认支持，无需迁移**；用户级 `$KIMI_CODE_HOME/AGENTS.md`（缺省 `~/.kimi-code`），项目级 `<project root>/.kimi-code/AGENTS.md` | **二进制自述**（内置技能原文） |
| **Claude Code** ⚠️未验 | ❌ **仅经 `@AGENTS.md` 导入** | ✅ 主文件 | 只加载其中之一；`@` 导入会与本文件其余内容合并。**本机用 symlink 而非 `@`，L2 因配额未验** | 二进制字符串确认读 `~/.claude/CLAUDE.md` |
> | Codex / Cursor / Zed / Amp / VS Code | — | — | **本机未安装，以下为外部文档** |
>
> **kimi 的自述证据**（从二进制提取，非推测）：kimi 内置的
> `import-from-cc-codex` 技能明确写着"**Kimi Code already supports `.agents` skills
> and AGENTS files by default**"，并把 `AGENTS.md` 与 `.agents/**` 列为"不需要迁移"的项。
> kimi 的项目级路径是 `<project root>/.kimi-code/AGENTS.md`，用户级是
> `$KIMI_CODE_HOME/AGENTS.md`（缺省 `~/.kimi-code`）。
> **含义：kimi 原生读 AGENTS.md，我的 symlink 指向正确但并非必需。**

## 核心事实：AGENTS.md 不是格式标准，是文件名

`AGENTS.md` **没有 schema、没有版本号、没有 MUST/SHOULD 语义** —— 官方 FAQ 明确它就是普通 Markdown。
真正不同的是**加载器**：它在哪找、按什么顺序合并、两个文件同时存在时谁赢。

**这一点决定了本方案的有效性边界**：symlink 能解决"同一份内容给多个工具"，
但**解决不了"某个工具根本不读这个文件名"**。

## 逐工具加载行为

| 工具 | 读 AGENTS.md | 读 CLAUDE.md | 同时存在时的顺序 | 证据 |
|---|---|---|---|---|
| **opencode** | ✅ 原生 | ✅ 作为回落 | 本地 **AGENTS.md 胜出，CLAUDE.md 被忽略**；全局 `~/.config/opencode/AGENTS.md` 优先于 `~/.claude/CLAUDE.md` | **本机实测**（3 轮对照一致） |
| **Codex CLI** ⚠️未装 | ✅ 原生 | ❌ | `AGENTS.override.md` → `AGENTS.md` → 配置回落；从根向下拼接，**越靠后（越近 cwd）位置越后，位置性覆盖** | 官方文档 |
| **Cursor** ⚠️未装 | ✅ 原生（含子目录） | 未记录 | **官方文档未给 AGENTS.md 与 `.cursor/rules` 的冲突顺序** | 官方文档 |
| **Copilot in VS Code** ⚠️未装 | ✅ 仅根目录 | ✅ | 官方明确"**no specific order is guaranteed**" | 官方文档 |
| **kimi** | ✅ 原生（默认支持） | ❌ | `.agents/` skills 与 `AGENTS.md` **默认支持**；用户级 `$KIMI_CODE_HOME/AGENTS.md`（缺省 `~/.kimi-code`），项目级 `<project root>/.kimi-code/AGENTS.md` | **二进制自述**（内置技能原文） |
| **Cline** ⚠️未装 | ✅ | 未记录 | 工作区优先于全局 | 外部文档 |
| **Zed** ⚠️未装 | ✅ | ✅ | 公开 9 条有序列表，**AGENTS.md 在 CLAUDE.md 之上** | 外部文档 |
| **Amp** ⚠️未装 | ✅ | ✅ | **每目录**回落 AGENTS.md → AGENT.md → CLAUDE.md | 外部文档 |

**统计**：同时读两个文件名的工具里，**只有 3 个（opencode / Zed / Amp）公开了优先级**。
其余是未定义行为 —— 依赖它做覆盖 = 依赖未定义行为。

## 会让我静默失效的四个陷阱

### 1. Claude Code 不会读 AGENTS.md

`CLAUDE.md` 第一行写 `@AGENTS.md` 是官方方案。
**symlink 也可行**，但 Windows 上需要管理员权限或开发者模式 → **官方更推荐 `@` 导入**。
`~/.claude/CLAUDE.md` 是本机用的 symlink，**若换到 Windows 必须改成 `@` 导入**。

### 2. VS Code 的嵌套 AGENTS.md 默认关闭

VS Code 由 `chat.useAgentsMdFile` 控制（默认只读工作区根），
嵌套需要开实验开关 `chat.useNestedAgentsMdFiles`。
**这意味着在 Cursor 里完美工作的嵌套布局，在 VS Code 里默认只有一部分被读。**

### 3. 规则"没加载"和"模型忽略了"无法区分

Cursor 的 `Apply Intelligently` 需要 description，`Apply to Specific Files` 需要真能匹配的 pattern。
**一个永远不加载的规则，与一个加载了但被模型忽略的规则，现象完全一样，修复方式完全不同。**

→ 处置：改完规则 MUST 验证它真的被加载（opencode: `/context`；Claude Code: `/context` 看 Memory files；
Cursor: 查规则类型），MUST NOT 假定"写了就生效"。

### 4. Cursor 不支持全局 `~/.cursor/AGENTS.md` <!-- not-installed -->

跨项目指令只能走 UI 里的 User Rules / Team Rules。
**本方案对 Cursor 的全局接入是不完整的**（项目级有效，跨项目无效）。

## 与本方案的关系

**本机 symlink 的诚实状态**（2026-09-29）：

| 入口 | 状态 |
|---|---|
| `~/.config/opencode/AGENTS.md` → harness | **L1+L2 实测通过** |
| `~/.kimi-code/AGENTS.md` → harness | L1 通过；路径与 kimi 自述一致，但 L2 因配额未验 |
| `~/.claude/CLAUDE.md` → harness | L1 通过；**symlink 而非官方推荐的 `@AGENTS.md`**；L2 因配额未验 |
| `~/.codex/AGENTS.md` → harness | **Codex 未安装，目录是我建的** —— 这是一个纯粹基于约定的推测 |
| `~/.agents/AGENTS.md` → harness | 仅 symlink 存在；无本机工具验证会读它 |

**kimi 的发现值得注意**：它原生读 `AGENTS.md`，我的 symlink 是多余的但无害。
**这说明"symlink 到 harness"不是唯一正确解**，各工具的原生路径可能更简洁。

**本方案成立的三个前提**（任一不成立则需改方案）：

1. 工具读 `AGENTS.md` 这个文件名 —— 成立（≥20 个工具），但 **Claude Code 是经 `@` 导入而非直接读**
2. symlink 在目标环境可用 —— **Windows 上不保证**
3. 用户级入口路径各工具不同 —— 成立，但**路径多为本方案推定，未实测**

**本方案明确不覆盖的**：

- 条件加载（glob 触发）—— `AGENTS.md` 纯 Markdown，**结构上无法表达**。
  Cursor 的 `.mdc`、Copilot 的 `.instructions.md`、Claude Code 的 `.claude/rules/` 都支持。
  大型 monorepo 里"几百条按路径触发的规则"是 AGENTS.md 做不到的。
- VS Code 下的嵌套布局（默认关闭）
- Cursor 的跨项目全局接入

## 体量参考（外部经验，未验证）

- Claude Code 侧建议根文件控制在 ~200 行以内（一个 HumanLayer 参考目标 < 60 行）
- 溢出时的去处：流程 → skills；路径相关 → 路径作用域文件；**需要强制而非记忆的 → hooks**
- **本 harness 的处置已与此一致**：`core-rules.md` 预算 300 行，溢出部分进 `topics/` 与 `stacks/`

## 来源

- https://www.alexdunlop.com/writing/claude-md-vs-agents-md （工具逐一对照表，2026-08-07）
- https://www.agentscli.com/foundations/rules/ （分层与导入语义）
- https://agent-config.com/learn/one-agents-md/ （`@` 导入 vs symlink）
- https://fp8.co/articles/AGENTS-md-vs-CLAUDE-md-vs-Cursor-Rules-Agent-Instruction-Files （2026-07-29）
- https://codersera.com/blog/agents-md-vs-claude-md-vs-cursor-rules-comparison-2026/ （VS Code 陷阱，2026-05-26）
- 工具官方文档（Codex / Cursor / Copilot / Claude Code 的 rules 与 memory 页）
