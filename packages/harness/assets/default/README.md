# wxdump 马具（harness）

> **一句话**：`~/.ai/` 是一套与项目、与工具都无关的判据与纪律；项目只写自己特有的那一层；各 AI 工具通过一个 `README.md` + 一条 symlink 继承。

---

## 1. 三层结构

```
L0 通用规范   ~/.ai/shared/（contract / reviewer-duty / reviewer-brief）
L1 全局内核   ~/.ai/harness/  ~/.ai/stacks/  ~/.ai/memory/feedback/
              与语言、框架、领域都无关的判据与纪律
团队/专家     ~/.ai/agents/（6 评审 agent）· ~/.ai/skills/{review-panel,evaluation,team} · ~/.ai/team/
专项覆盖层    ~/.ai/specialties/{languages,frameworks,projects}（项目专项落项目 harness specialties/）

L2 技术栈层   ~/.ai/stacks/<stack>/STACK.md
              只在该栈成立的失效形态与环境事实
              已建：python · sqlite · vue · kotlin-android · llm-integration

L3 项目层     <项目>/.ai/
              只在该项目成立的载体、约束、判据、优先级
              项目 MUST 用 .ai/STACKS.md 声明适用的栈
```

**加载顺序**：L1（全部）→ L2（项目声明的栈取并集）→ L3（仅项目的）
**优先级**：L3 > L2 > L1。但 L3 MUST NOT 静默冲突 L1 —— 确需不同必须显式写「对全局规则的覆盖 + 理由」。

**判别一个内容放哪层**，三问：
1. 依赖具体语言/框架吗？→ **L2**
2. 依赖具体业务领域吗？→ **L3**
3. 都不是 → **L1**

**上浮判据**：一条形态若在**两个以上**（不同栈的）项目里复现，才允许上浮到 L1。单项目踩的坑留在项目内。

---

## 2. 为什么收敛到 `AGENTS.md`

`AGENTS.md` 是当前多个工具共同采用的约定。用它做唯一可移植入口，意味着：

- 换一个工具，**不需要重新配任何内容**
- 改一处，**所有工具、所有项目同时生效**

各工具的特有能力（subagent、skill、command）不进 `AGENTS.md`，用各自的目录 + symlink 收敛。

---

## 3. 接入

```bash
~/.ai/scripts/setup.sh            # 建立 symlink（幂等）
~/.ai/scripts/setup.sh --check    # 只校验
~/.ai/scripts/setup.sh --repair   # 修断链
```

### 已接入的工具

| 工具 | 用户级入口 | 状态 |
|---|---|---|
| opencode | `~/.config/opencode/AGENTS.md` | ✅ |
| Claude Code | `~/.claude/CLAUDE.md` | ✅ |
| Codex CLI | `~/.codex/AGENTS.md` | ✅（该工具未装，路径按约定推定） |
| kimi-code | `~/.kimi-code/AGENTS.md` | ✅ |
| 通用 | `~/.agents/AGENTS.md` | ✅ |

`setup.sh` **不覆盖已有真实文件**（会先备份为 `.bak-<日期>`），**幂等**，**可校验**。

### 项目接入（二选一）

**方式 A：继承（推荐）** — 项目根 `AGENTS.md` 只写增量：

```markdown
# AGENTS.md — <项目名>
## 继承
全局层：见 `~/.ai/harness/AGENTS.md`（自动继承）
适用技术栈：见 `<项目>/.ai/STACKS.md`
本文件只写 L3。
```

**方式 B：显式引用** — 对"漏读"风险敏感时，在项目 `AGENTS.md` 开头加一行：

> 本项目继承全局 harness。启动时 MUST 先读 `~/.ai/harness/AGENTS.md` 及其链路，读完再读本文件。

---

## 4. 目录

```
~/.ai/
├── AGENTS.md ← 实际在 harness/AGENTS.md
├── MEMORY.md              全局索引
├── SCHEMA.md              格式契约
├── README.md              本文件
├── harness/               L1 马具
│   ├── AGENTS.md          ★ 可移植入口（各工具 symlink 指向它）
│   ├── layering.md        三层作用域与冲突消解
│   ├── core-rules.md      跨栈铁律（9 节 MUST 条款）
│   ├── LLM.md             模型能力契约 + 本机模型现状
│   ├── decision-point-pattern.md   判断点定义模板
│   ├── learning-routing.md          学习落点路由
│   └── closure.md         收尾闭环
├── stacks/                L2 技术栈
│   ├── REGISTRY.md
│   └── {python,sqlite,vue,kotlin-android,llm-integration}/STACK.md
├── gates/                 门禁
│   ├── check-adversarial.sh       门禁反向样本登记与重放
│   ├── check-assets.sh             agent/skill 可加载性与可调度性
│   ├── check-brief-drift.sh        指令摘要与原文一致性
│   ├── check-roles.sh               评审角色差异化（独占类型不得塌陷）
│   ├── check-adversarial.sh       门禁反向样本登记与重放
│   ├── check-assets.sh             agent/skill 可加载性
│   ├── check-budgets.sh          文档体量预算（含反向样本）
│   ├── check-docker-hygiene.sh   docker 镜像/构建缓存卫生（项目有 docker/gc.sh 时委托其 --check）
│   ├── check-review-evolution.sh  评审元产出可判定性
│   ├── check-freshness.sh         文档保鲜（环境状态类需核实时间）
│   ├── check-refs.sh               交叉引用可解析
│   ├── check-staleness.sh          陈旧条目（引用路径是否还存在）
│   ├── check-hygiene.sh            结构健康度（唯一性/矛盾/接线）
│   ├── check-followup-comments.sh 代码内跟进标记（格式/编号/完工即清理）
│   ├── check-commit-cadence.sh    提交节奏（一能力一批 + 单提交规模）
│   ├── check-mechanization.sh      约束的载体审计（能机械判定的不许只写提示词）
│   ├── check-long-task-progress.sh 长任务心跳（规则/包装器/门禁三方自洽 + 行为自测）
│   ├── check-project-stacks.sh     项目必须声明 .ai/STACKS.md（否则 L2 技术栈层白写）
│   └── check-checklist-execution.sh 归档 change 的 tasks 清单必须已对账或标注未完成
├── scripts/               AI 自身的动作脚本（不随项目走，不属于任何工具）
│   ├── setup.sh                   symlink 建立/校验/修复 + 通配执行全部门禁
│   ├── handoff.sh                 进度锚读写（--recover / --touch）
│   ├── long-run.sh                长任务心跳包装器（exit code 透传，快命令不刷屏）
│   ├── verify-loop.sh             编程 loop 执行器（判据 + 反向搜索）
│   └── sweep-tmp.sh               过期 /tmp/ai-gate-* 清扫（SIGKILL 兜底）
├── tools/                 多工具适配（文档；脚本已移入 scripts/）
│   ├── REGISTRY.md
│   └── LOADER-BEHAVIOR.md
├── state/                 本机数据（不是规范，不入仓库、不跨机同步）
│   ├── commit-cadence.json
│   └── review-roots.txt           评审根目录清单（项目路径属本机数据，不放 gates/）
└── memory/
    ├── feedback/          38 张行为卡片（形态 + 来源 + 反面清单）
    ├── reference/
    └── user/profile.md
```

---

## 5. 核心设计取舍

**为什么用三层而不是"全局 + 项目"两层**
技术栈经验无法归类：Python 的事件循环作用域问题既不是"通用"（Vue 没有），也不是某个项目特有。强行塞进 L1 会让不写 Python 的项目读一堆无关内容；塞进项目层则永远无法复用。

**为什么规则分 `~/.ai/harness/core-rules.md`（条款）和 `feedback/`（卡片）两层**
两者职责不同：条款是可扫读的 MUST，卡片是形态与来源（含"为什么"与反面清单）。合成一层会导致规则文件被叙事淹没，扫不动。

**为什么不设"用户画像"在项目层**
用户画像是**跨项目**的，归 L1。早期有项目在项目内建画像，那等于伪造用户模型。

**为什么 `UNKNOWN` 必须是封闭集里的合法分支**
外部格式新增取值而系统未适配时，封闭集会让系统**从既有取值挑最接近的一个并自信地给出错误答案**。罕见分支会被优化掉、被测试排除、评审时被质疑 —— 所以它必须是正常路径之一。

---

## 6. 已知边界

- **Codex CLI 未在本机安装**，其用户级入口路径按 `agents.md` 约定推定，未实证。首次安装后跑 `--check`
- **各工具对"项目级与全局 `AGENTS.md` 的合并顺序"行为可能不同**（有的全读、有的就近覆盖），首次使用需观察
- **`~/.config/opencode/agent/` 已接入**（2026-09-29）：5 个评审 agent 本体在 `~/.ai/agents/`，目录 symlink 回 —— `opencode debug agent` 实测可载
- **L1 变更影响所有项目**：改前须扫一遍现有项目确认无依赖旧表述
- **层归属会漂移**：一条规则可能变得"其实只对一个栈成立"或"其实对所有栈成立"，需定期复查

---

## 7. 维护

| 我要… | 去哪 |
|---|---|
| 加一条跨栈规则 | `~/.ai/harness/core-rules.md` + `memory/feedback/` 加卡片 |
| 加一个技术栈 | `stacks/<stack>/STACK.md` + 在 `~/.ai/stacks/REGISTRY.md` 登记（需两个以上项目实证） |
| 改一个项目的判据 | 项目的 `<项目>/.ai/agents/decisions.md`（不重复全局） |
| 判断某内容该放哪层 | `~/.ai/harness/learning-routing.md` |
| 判断是否该注册新判断点 | `~/.ai/harness/decision-point-pattern.md` |
| 收尾做什么 | `~/.ai/harness/closure.md` |
| 某纪律的来源与形态 | `memory/feedback/*.md` |
| 接一个新工具 | `~/.ai/tools/REGISTRY.md` + `setup.sh` |
