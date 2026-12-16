# tools/REGISTRY.md — 多工具适配层

> **目录分工（2026-11-06）**：本目录只放**适配文档**（本文件 + `LOADER-BEHAVIOR.md`）。
> AI 自身的动作脚本已集中到 `~/.ai/scripts/`：`~/.ai/scripts/setup.sh`、
> `~/.ai/scripts/handoff.sh`、`~/.ai/scripts/long-run.sh`、`~/.ai/scripts/verify-loop.sh`、
> `~/.ai/scripts/sweep-tmp.sh` —— 与「工具怎么接」这类文档分开。
> 判据：**能被 `bash` 直接执行、且只服务 AI/harness 的** → `scripts/`；**描述怎么接** → `tools/`。
> （本处 MUST 写全路径：同层裸名约定只对**同目录**成立，`tools/` 与 `scripts/` 是兄弟目录，
> 裸名会让 check-refs 判悬空——那是真悬空，不是门禁过严。）

> **问题**：不同工具读的入口文件不同。若每配一个工具就复制一份 harness，几轮之后必然漂移。
> **解法**：harness 单一事实源在 `~/.ai/`；各工具的入口文件全部是指向 `~/.ai/harness/AGENTS.md` 的**符号链接**。改一处，全部生效。

→ **各工具实际如何加载规则（含未实测的坑）见 `~/.ai/tools/LOADER-BEHAVIOR.md`**

## 一、工具 → 入口映射

| 工具 | 读取的用户级入口 | 接法 | 本机状态 |
|---|---|---|---|
| **opencode** | `~/.config/opencode/AGENTS.md` | symlink → `~/.ai/harness/AGENTS.md` | ✅ 已有 AGENTS.md（内容不同，需合并后替换） |
| **Claude Code** | `~/.claude/CLAUDE.md` | symlink → `~/.ai/harness/AGENTS.md` | ⬜ 待建 |
| **Codex CLI** | `~/.codex/AGENTS.md` | symlink → `~/.ai/harness/AGENTS.md` | ⬜ 未安装该工具 |
| **kimi-code** | 读 `AGENTS.md`（已从二进制字符串验证）；另读 `.kimi-code/` | 用户级入口同上；项目级用 `AGENTS.md` | ✅ 已安装 |
| **通用/其它** | `AGENTS.md`（agents.md 约定） | 项目根放 `AGENTS.md` | — |

**已验证**：kimi 二进制内含 `AGENTS.md` 与 `~/.claude/CLAUDE.md` 两个路径引用；opencode 使用 `~/.config/opencode/AGENTS.md`。

## 二、为什么收敛到 `AGENTS.md`

`AGENTS.md` 是当前多个工具共同采用的约定（agents.md），它的价值在于**跨工具可移植**。用别的文件名做主入口，会导致每个工具都要单独维护一份。

**代价**：各工具的**特有能力**（自定义 subagent、skill、command）不在 `AGENTS.md` 里，需要各自的目录。目标是用 symlink 收敛到 `~/.ai`，但**实际接线分三档**（最后核实 2026-09-29，`opencode debug skill` 实测）：

```
已接线：~/.config/opencode/skills → ~/.ai/skills/     # 复数 = opencode docs 规定路径；自有 skill（review-panel/dev-loop/review-researcher/pending-improvements/doc-freshness）本体在 harness
已接线：~/.config/opencode/agent  → ~/.ai/agents/      # 5 个评审 agent 本体在 harness（opencode debug agent 实测可载）
留守：  ~/.config/opencode/skill/（单数）= 真实目录      # 第三方 skill（gitnexus-* 等），非本 harness 资产
```

**发现技能的 6 个路径**（opencode docs）：`.opencode/skills/`、`~/.config/opencode/skills/`、`.claude/skills/`、`~/.claude/skills/`、`.agents/skills/`、`~/.agents/skills/` —— `~/.ai/` **不在其中**，所以必须经 `skills` symlink 才能被加载；`opencode debug skill` 是零 token 验证手段。

## 三、项目级接入（两种方式）

### 方式 A：项目根 `AGENTS.md` 继承（推荐，适用于多数项目）

项目根的 `AGENTS.md` **不复制** harness 内容，只写增量：

```markdown
# AGENTS.md — <项目名>

## 继承
全局层：见 `~/.ai/harness/AGENTS.md`（自动继承，无需重复）
适用技术栈：见 `<项目>/.ai/STACKS.md`
本文件只写 L3（项目特有），L1/L2 已在全局生效。

## 启动协议
<项目特有步骤>

## 不可协商约束
<项目特有的红线>

## 文档地图
<项目文档索引>
```

**优点**：零重复、零漂移风险。**缺点**：换到不理解"继承"约定的工具时，agent 可能只读项目 `AGENTS.md` 而漏掉全局层。

### 方式 B：显式引用（对漏读风险敏感时）

项目 `AGENTS.md` 开头显式声明：

```markdown
> **本项目继承全局 harness。启动时 MUST 先读 `~/.ai/harness/AGENTS.md` 及其链路，
> 读完再读本文件。**
```

## 四、一键安装与校验

```bash
~/.ai/scripts/setup.sh          # 建立 symlink（幂等）
~/.ai/scripts/setup.sh --check # 只校验，不改动
~/.ai/scripts/setup.sh --repair # 修复失效链接
```

`setup.sh` MUST：
- **幂等**：重复运行不产生副作用
- **不覆盖已有真实文件**：若目标已是真实文件（非本 harness 的 symlink），MUST 备份为 `.bak-<日期>` 并报告，MUST NOT 静默覆盖
- **可校验**：报告每个链接的状态（OK / 已存在真实文件 / 缺失 / 断链）

## 四之二、内部工具（不是给工具用的入口，是给人/AI 用的动作）

| 工具 | 作用 | 判据/守门 |
|---|---|---|
| `~/.ai/scripts/handoff.sh` | 进度锚读写：`--recover`（D3 四段 + 现算 tasks N/M）/ `--touch "<一句话>"`（D2 刷新 updated + 唯一进行中；写前断言四节齐全 + 原子写，半截锚拒写） | 自检 10 条（`--self-test`，临时目录内，自清理） |
| `~/.ai/scripts/long-run.sh` | >60s 命令的心跳包装（HB-2/HB-5） | 退出码透传，见 `memory/feedback/long-task-progress.md` |
| `~/.ai/scripts/verify-loop.sh` | 编程 loop 的收敛判定 | 契约串 + 退出码 |

锚失效由门禁 `~/.ai/gates/check-anchor.sh` 守（A1–A4：权威进度==1 / 下一步==1 或显式 `NO_PENDING_TASK` / 进行中≤1 / updated≤7 天）。

## 五、变更纪律

- **MUST NOT** 在工具目录里直接编辑 symlink 指向的文件 —— 编辑会穿透到 `~/.ai/`
- 若某工具需要**超出 harness 的额外内容**（如某个工具特有的配置），MUST 放在 `~/.ai/tools/<tool>/` 下，**MUST NOT** 直接改 harness 核心
- harness 变更影响所有项目：改 L1 前 MUST 扫一遍现有项目，确认无项目依赖旧表述

## 六、未解决

- Codex CLI 未在本机安装，其用户级入口路径**未经实证**，仅按 agents.md 约定推定。首次安装后 MUST 用 `--check` 校验
- 各工具对"项目级 `AGENTS.md` 与全局 `AGENTS.md` 的合并顺序"行为可能不同（有的全读、有的就近覆盖）。MUST 在首次使用时观察实际行为并记入本表
