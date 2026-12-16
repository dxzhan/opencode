# @opencode/harness

OpenCode 原生内置的 harness 能力包。独立组织，尽量只通过一个内部插件注册点接入官方 core，避免与上游 `official/dev` 持续产生冲突。

## 当前包含

1. **全局 `~/.ai` 原生引导与两级解析**
   - `assets/default/**` 保存内置的规则、评审专家、skills、feedback 经验、gates 脚本等；构建时由 `script/generate-defaults.ts` 压成 `src/default-bundle.ts`。
   - 首次启动若 `~/.ai` 不存在，自动从内置默认模板初始化；已存在则不改写。
   - `bootstrap.ts` 提供 global `~/.ai` + 项目 `<dir>/.ai` 两级只读合并（项目同名文件覆盖全局；忽略 `state/`、`.git/`）。

2. **原生记忆系统整合**
   - 与 OpenCode 已有个人工作区 `HomeMemoryPlugin` 对齐：`<global.data>/files/memory/projects/<project>/`。
   - 启动时把项目旧的 `.ai/` 文档**复制抽取**到全局项目记忆目录（跳过 `state/`，不覆盖已有全局版本，不删除项目原文件）。
   - `memory` 工具读写均落在全局存储；读取兼容旧项目 `.ai/` 回退。后续 AI 记忆不再写入项目目录。

3. **原生 workloop 任务系统**
   - 任务/DAG/证据持久化在 OpenCode KV storage（按项目目录隔离），不修改官方数据库 schema/migration。
   - `workloop` 工具：`add/list/show/ready/retry/cancel/status`。
   - 原生循环每 15s 认领一个依赖满足的 pending 任务，在独立 Session 中执行，订阅 `session.execution.*` 事件结算；同一项目串行。
   - 完成判据由项目流水线证据决定（兼容 `.ai/superagent/pipeline.toml` 阶段与 assert），不采信 worker 自述。
   - 流水线配置优先读全局抽取副本 `<global.data>/files/memory/projects/<project>/harness/superagent/pipeline.toml`，兼容旧项目 `.ai/`；运行日志统一写全局 `<global.data>/harness/workloop/runs/<project>/`，不再往项目目录写运行期状态。
   - 已通过的阶段在重试时跳过；当前原型的租约/watchdog/多模型回退等继续演进。

4. **原生技能与评审角色注册**
   - 启动时把 global `~/.ai/skills` + project `.ai/skills` 注册进 OpenCode 原生 skill 列表；把带 `mode+description` frontmatter 的评审角色（`~/.ai/agents/*.md` / 项目 `.ai/agents/*.md`）注册为原生 agent，项目层覆盖全局层。
   - 默认内置多专家评审（architect-reviewer / critic / product-manager / qa-reviewer / senior-dev）与 review-panel 等 skills，新安装无需依赖旧插件或手工符号链接。

## 设计约束

- 新能力尽量全部放在本包；官方仓库只保留 `packages/core/src/plugin/internal.ts` 的一行注册与 `packages/core/package.json`/`bun.lock` 依赖声明。
- 不向官方数据库加表/迁移；状态使用 KV storage 与全局个人工作区文件。
- 不默认把 AI 状态写进项目目录；项目目录保持纯粹，兼容读取并抽取旧 `.ai`。
