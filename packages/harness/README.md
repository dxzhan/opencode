# @opencode/harness

OpenCode 原生内置的 harness 能力包。独立组织，尽量只通过一个内部插件注册点接入官方 core，避免与上游 `official/dev` 持续产生冲突。

## 当前包含

1. **全局 `~/.ai` 原生引导与两级解析**
   - `assets/default/**` 保存内置的规则、评审专家、skills、feedback 经验、gates 脚本等；构建时由 `script/generate-defaults.ts` 压成 `src/default-bundle.ts`。
   - 首次启动若 `~/.ai` 不存在，自动从内置默认模板初始化；已存在则不改写。
   - `bootstrap.ts` 提供 global `~/.ai` + 项目 `<dir>/.ai` 两级只读合并（项目同名文件覆盖全局；忽略 `state/`、`.git/`）。

2. **原生记忆系统整合**
   - 与 OpenCode 已有个人工作区 `HomeMemoryPlugin` 对齐：`<global.data>/files/memory/projects/<project>/`（`<project>` 为项目目录名的安全化名称）；旧 `.ai/` 抽取副本位于其中的 `harness/` 子目录。
   - 启动时把项目旧的 `.ai/` 文档**复制抽取**到全局项目记忆目录（跳过 `state/`/`.git/`/`node_modules/`，不覆盖已有全局版本，不删除项目原文件）；相同内容记为 `unchanged`，内容不同记为 `conflict` 且保留全局版本，不在重复抽取时重复复制。
   - 抽取过程在 `<global.data>/files/memory/projects/<project>/harness/.import.json` 写入可核验 manifest：含 `schemaVersion`、项目/源/目标路径、本次 `copied`/`skipped`/`unchanged`/`conflicts`，以及每个文件的 `entries[]`（相对 `path`、`sourceSha256`、`targetSha256`、`sha256`、`size`、`status`），可用 SHA-256 复核全局副本与源文件。
   - `memory` 工具支持 `read/write/list/search/delete/path`：读写均落在全局项目记忆目录，不写入项目目录；读取/列表/搜索保持 global 优先、旧项目 `.ai/` 只读回退（来源标记 `global`/`legacy`，`list`/`search` 跳过内部 manifest 与运行时 `state/`）。`write`/`delete` 拒绝路径逃逸，并禁止覆盖或删除抽取的 `.import.json`；`delete` 只删除全局副本，不触碰项目旧 `.ai/`。`path` 返回当前项目的全局记忆目录。

3. **原生 workloop 任务系统**
   - 任务/DAG/证据持久化在 OpenCode KV storage（按项目目录隔离），不修改官方数据库 schema/migration。
   - `workloop` 工具：`add/list/show/ready/retry/cancel/status`；`add` 可选 `model` 与 `maxAttempts`。
   - 原生循环每 15s 认领一个依赖满足且已到 `nextAutoAt` 的 pending 任务，在独立 Session 中执行，订阅 `session.execution.*` 事件结算；同一项目串行。
   - 任务未显式指定 `model` 时继承当前项目最近一次普通会话的模型（跳过 workloop 自己创建的 worker 会话）；显式 `model` 始终优先。
   - 运行中 worker 带租约：认领时写入 `leaseExpiresAt`/`heartbeatAt`，默认 30 分钟到期。重启后能按会话状态恢复（idle 即结算，会话失联则按重试策略处理）；租约过期会中断 worker 并按失败处理，避免单个卡死的 running 任务堵死整个池。
   - 失败自动重试与退避：同时尊重流水线阶段的 `max_attempts`/`backoff_s` 与任务的 `maxAttempts`，未耗尽时自动回到 pending 并设置 `nextAutoAt = now + backoff_s`，任一上限耗尽才标 `blocked`，不会无限重试；手动 `retry` 重置尝试次数与调度字段。
   - 完成判据由项目流水线证据决定（兼容 `.ai/superagent/pipeline.toml` 阶段与 assert），不采信 worker 自述。
   - 流水线配置优先读全局抽取副本 `<global.data>/files/memory/projects/<project>/harness/superagent/pipeline.toml`，兼容旧项目 `.ai/`；运行日志统一写全局 `<global.data>/harness/workloop/runs/<project>/`，不再往项目目录写运行期状态。
   - 已通过的阶段在重试时跳过；多模型回退等仍待演进。
   - TUI 原生进度面板：`/workloop` 命令（或命令面板 `Workloop tasks`）打开列表/状态统计/详情视图；进行中任务排在最前并高亮，展示 sessionID、耗时与当前流水线证据，支持 `r` 手动刷新、定期轮询并在任务变化事件到达时刷新。
   - TUI 读取的服务端 RPC 定义与纯投影位于 `src/workloop/api.ts` / `src/workloop/projection.ts`（`opencode.harness.workloop`：`snapshot` 返回当前项目目录的任务摘要与 pending/running/done/blocked/cancelled 统计，`detail` 返回 brief/origin/dependsOn/evidence 各阶段 verdict/exitCode/logPath/sessionID/耗时，`changed` 在任务变更时通知）；TUI 侧独立文件 `packages/tui/src/feature-plugins/system/workloop.tsx` 仅做最小 builtin 接线，不新增官方 DB schema/migration。

4. **原生技能与评审角色注册**
   - 启动时把 global `~/.ai/skills` + project `.ai/skills` 注册进 OpenCode 原生 skill 列表；把带 `mode+description` frontmatter 的评审角色（`~/.ai/agents/*.md` / 项目 `.ai/agents/*.md`）注册为原生 agent，项目层覆盖全局层。
   - 默认内置多专家评审（architect-reviewer / critic / product-manager / qa-reviewer / senior-dev）与 review-panel 等 skills，新安装无需依赖旧插件或手工符号链接。

5. **原生多角色 review 工具（不依赖 `.opencode/plugins/superagent`）**
   - `review` 工具每次从 global `~/.ai/agents/*.md` 与项目 `.ai/agents/*.md` 实时读取评审角色（项目同名角色覆盖全局），返回角色 id / 作用域 / 定义路径。
   - `action`：`roles` 列出可用评审角色；`split` 把一条评审任务按角色拆成多份带角色定义路径与输出要求的 prompt；`start` 为每个角色创建独立子 Session 并在后台启动；`collect` 等待并读取各子 Session 的最后一条 assistant 文本结论；`run` 串行启动全部角色、等待完成并汇总结论。
   - 角色继承父 Session 的模型，子 Session 通过 `parentID` 关联且带 `metadata.source = harness-review`；启动/等待/读取失败按角色如实返回 `failed` 与错误信息，不伪装成成功。

6. **原生 harness 文档 / 规则查询工具**
   - `harness_docs` 工具按 global `~/.ai` + 项目 `.ai` 两级合并读取三类知识：`rules`（`harness/`、`stacks/`、项目 `rule.md`/`STACKS.md`/`agents/{decisions,failure-modes,unknowns,project}.md` 等）、`best-practices`（`harness/topics/`、`harness/candidates/`、`playbooks/`、`memory/reference/` 等）与 `feedback`（`memory/feedback/` 等）；同一相对路径项目层覆盖全局层。
   - `action`：`list` 按类别/关键词列出、`search` 返回命中片段、`read` 按相对路径读取完整合并文档；每条结果都返回 `source`/`scope`（global 或 project）、相对 `path`、所属根目录 `root` 与 `absolutePath`，并拒绝 `..` 路径逃逸。

7. **原生审批闸门（approval）**
   - `src/approval.ts`：沿用旧 SuperAgent 的五类人机闸门（`git_push` / `delete_data` / `restore_backup` / `change_secret` / `install_dependency`），默认动作 `deny`，TTL 与旧规格一致；`detectGate` 保留保守关键字匹配，命中才请求审批，未命中不承诺安全。
   - 审批记录持久化在 OpenCode KV storage（按项目目录隔离），不建项目库、不写项目 `.ai/state`；支持 `request`（同 kind/scope 未决请求幂等复用）、`list`、`decide`、`expire`、`check`。`expire` 对超期未决请求按默认动作收口（`status=denied`、`decidedBy=expiry`），写入 `reason`/`action` 与决策 note 前用 `redactSecrets` 脱敏常见凭据。
   - `approval` 工具：`policies` / `check` / `request` / `list` / `decide` / `expire`；`decide` 通过原生 `ctx.permission.assert`（`action=approval`）受宿主权限规则约束。
   - 工具执行前 hook（`ctx.tool.hook("execute.before")`）：对非 harness 工具提取 shell 命令或工具参数文本，命中闸门且无已批准记录时自动建/复用 pending 审批并拒绝本次工具调用（`ToolFailure` 带审批 id 与到期时间）；harness 自带元工具（`workloop`/`memory`/`review`/`harness_docs`/`approval`/`notify`/`observe`）不拦截，避免审批工具自身死锁或任务 brief 中提及 `git push` 被误拦。

8. **原生通知（notify）**
   - `src/notify.ts`：按项目 KV 持久化的通知 feed（`info`/`success`/`warning`/`error`，可带 `taskCode`/`approvalId`/`sessionID`），支持 `add`/`list`（`unreadOnly`/`limit`）/`ack`/`ackAll`，标题与正文同样脱敏。
   - `notify` 工具：`list` / `ack` / `add`；有 `sessionID` 时插件对 host 的 `ctx.experimental.push.send` 做尽力而为的推送（`approval.*` 与 error 带 attention），推送失败只记日志，不改变 KV feed 的已记录事实。
   - 最小自动闭环：审批请求/超期/决定、workloop 任务 `done`、`blocked`（含用户中断）自动写入通知；轮询 tick 每拍调用审批过期处理并生成过期通知。

9. **原生观测（observe）**
   - `src/observe.ts`：对原生 KV 中任务、审批、通知做只读投影，派生任务状态统计、ready 数、DAG 边（`dependsOn` 前置状态与未满足标记）、死信（blocked）、证据缺口（running 无证据或最后 verdict=unknown）、未决审批剩余时间、未读通知数；取不到的字段留空，不猜。
   - `observe` 工具：`snapshot` 返回结构化 JSON 投影，`report` 返回 Markdown 报告；只读，不向项目目录写报告文件。

## 旧 SuperAgent 能力迁移盘点

| 旧能力 | 原生状态 | 说明 |
| --- | --- | --- |
| 任务池 / DAG / 依赖门控 / ready 排序 | 已迁移 | KV 按项目目录隔离；`dependsOn` + 环检测；无项目库 |
| 流水线证据（`pipeline.toml` 阶段、assert、日志 sha256、已 pass 阶段跳过） | 已迁移 | 兼容全局抽取副本与项目 `.ai/superagent/pipeline.toml`；日志只写全局 data；新增 `E_PROJECT_COUPLED` 校验（未标 `project_specific` 却命中 `project_coupled_patterns` 时拒绝） |
| 失败重试 / 租约 / 重启恢复 / 模型继承 | 部分迁移 | 有界重试、阶段 `max_attempts`/`backoff_s` 固定退避、`maxAttempts`、30min worker 租约过期中断、session 状态恢复、继承最近普通会话模型；旧版指数退避、全局硬顶配置和 needs_human 两档出口未迁移 |
| 五类审批闸门与默认 deny 过期 | 已迁移 | KV 审批记录 + `approval` 工具 + `execute.before` 工具拦截 + tick 过期处理 |
| 通知 | 部分迁移 | 项目 KV feed + 自动事件通知 + host push 尽力而为；无多渠道（群聊/邮件/PR）与离线重试队列 |
| 观测（obs） | 部分迁移 | `observe` 只读投影与 Markdown 报告；不落项目报告文件、不自动写 `report` 表（无自建库） |
| 多角色评审工具 | 部分迁移 | `review` 角色读取、拆分、子会话启动/收集；旧版评审面板/轮次/结构化 findings/收敛 SQL/finding 转子待办未迁移 |
| 原生记忆 / 技能 / 规则查询 | 已迁移 | 全局个人工作区 + 项目 `.ai` 只读回退 + `memory`/`harness_docs` |
| SQLite 单库与运维（init/migrate/doctor/stats/backup/restore/checkpoint/prune/vacuum） | 未迁移 | 不保留自建运行库；无旧库导入、体量统计、保留清理与备份/恢复命令；KV 数据当前不做自动裁剪 |
| 项目注册表 / 调度作业（cron/fixed/window）/ 槽位锁 / fence | 未迁移 | 原生按 Location/directory 隐式隔离、单项目串行；无全局项目注册/禁用与 cron 作业 |
| 触发规则（`trigger emit` / 事件驱动二次判断）与 watchdog 停滞分类 | 未迁移 | 仅有 workloop tick 与审批过期；无 `loop_wait`/`approval`/`write_lost` 分类、无输出静默超时强制 SIGTERM/SIGKILL |
| 严格正向指标（baseline/version/min_samples）与完成视图/报告文件 | 未迁移 | 完成目前只由流水线各阶段 `evidence.verdict=pass` 判定；不采信 worker 自述；无指标版本与 report 生成 |
| 并发切片隔离（git worktree / fileset 交集冲突） | 未迁移 | 当前同项目串行执行 |
| Adapter port（cli/ci/opencode）与多 harness guard 发布 | 未迁移 | 仅原生 OpenCode 插件；`approval` hook 只覆盖工具调用层，pipeline stage spawn 与外部进程不在拦截范围 |
| 审批 fallback_plan_json、waiting_approval 状态、guard verify 审计对账 | 未迁移 | 被拒请求不会自动走替代路径；`approval` 决策由工具记录，不是独立的人类身份认证边界，受宿主 permission 规则约束 |
| 旧 `loop-tick.py` / 无人值守锚点脚本 | 未迁移 | 默认资产仍按旧 CLI + `harness.db` 协议读取；未改写成原生 KV RPC，使用前需显式确认旧库/旧 CLI 可用 |

### 与 mylove-avatar 旧插件的只读兼容说明

- 本次只在 `packages/harness` 内实现，不修改、不删除用户项目 `mylove-avatar` 下的 `.opencode/plugins/superagent/**`、`.ai/**` 或任何旧数据库/脚本。
- 原生 harness **不会打开**旧 `.ai/state/superagent.db` 或自建 `harness.db`；运行时状态只进 OpenCode KV 与全局个人工作区文件，旧 `.ai/` 文档仅按既定逻辑复制抽取到全局记忆目录（不覆盖、不删除原件），`pipeline.toml` 仍兼容读取旧项目 `.ai/superagent/pipeline.toml`。
- 旧插件与其 `superagent` CLI 可继续独立存在（若用户自行保留），但两套状态互不共享；原生 `approval`/`notify`/`observe`/`workloop` 不依赖旧插件，也不承诺读取旧库里的 todo/approval/event 记录。

## 设计约束

- 新能力尽量全部放在本包；官方仓库只保留 `packages/core/src/plugin/internal.ts` 的一行注册与 `packages/core/package.json`/`bun.lock` 依赖声明。
- 不向官方数据库加表/迁移；状态使用 KV storage 与全局个人工作区文件。
- 不默认把 AI 状态写进项目目录；项目目录保持纯粹，兼容读取并抽取旧 `.ai`。
