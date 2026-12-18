# @opencode/harness

OpenCode 原生内置的 harness 能力包。独立组织，尽量只通过一个内部插件注册点接入官方 core，避免与上游 `official/dev` 持续产生冲突。

## 当前包含

1. **全局 `~/.ai` 原生引导与两级解析**
   - `assets/default/**` 保存内置的规则、评审专家、skills、feedback 经验、gates 脚本等；构建时由 `script/generate-defaults.ts` 压成 `src/default-bundle.ts`。
   - 新部署若 `~/.ai` 不存在，由原生 `ai-sync.ts` 初始化“仍需文件承载的覆盖层”（rules/agents/skills/memory 模板等），已原生化旧脚本/门禁/engine/adapters/tools 目录不再默认下沉；老部署已有旧脚本只读兼容不删除。
   - 已有 `~/.ai` 使用 `.harness/manifest.json` 基线做三向合并：缺失默认自动补齐（additive）、本地未改过的默认自动升级并先备份、用户改过且默认变化则保留用户版并生成 `.harness/pending` diff 待确认（不覆盖）；老部署无 manifest 安全接管（已有内容保留为本地基线，只补缺失）；用户删除默认文件记 tombstone 不自动复活，可显式 restore；并发写入用 `.harness/lock` 互斥、原子 rename/manifest、失败回滚；只读/初始化失败时回退内嵌默认并告警 `E_AI_INIT_READONLY`。
   - `bootstrap.ts` 提供三层只读合并：global `~/.ai` → 旧项目 `<dir>/.ai`（只读 legacy 回退）→ 官方项目记忆 `<global.data>/files/memory/projects/<project>/harness/`（唯一真源，同名文件优先覆盖前者）；忽略 `state/`、`.git/`；`~/.ai` 缺失/不可读时 registry/docs 读内嵌默认覆盖层作为只读 fallback（不写盘）。条目同时报告实际 `root`/`absolutePath` 与 `legacy` 标记，读取不回写旧路径。

2. **原生记忆系统整合**
   - 与 OpenCode 已有个人工作区 `HomeMemoryPlugin` 对齐：`<global.data>/files/memory/projects/<project>/`（`<project>` 为项目目录名的安全化名称）；旧 `.ai/` 抽取副本位于其中的 `harness/` 子目录。
   - **路径决策（2026-12-17 确认，长期有效）**：沿用 OpenCode 官方个人工作区 `<global.data>/files/memory/projects/<project>/harness/` 作为项目相关内容的**唯一真源**；不启用 `~/.ai/project/`，不做向 `~/.ai/project` 的迁移或双写。harness memory/autonomy/pipeline/workloop service 配置读写全部同源走该路径；旧项目 `<project>/.ai/` 仅保留只读兼容回退。
   - 启动时把项目旧的 `.ai/` 文档**复制抽取**到全局项目记忆目录（跳过 `state/`/`.git/`/`node_modules/`，不覆盖已有全局版本，不删除项目原文件）；相同内容记为 `unchanged`，内容不同记为 `conflict` 且保留全局版本，不在重复抽取时重复复制。
   - 抽取过程在 `<global.data>/files/memory/projects/<project>/harness/.import.json` 写入可核验 manifest：含 `schemaVersion`、项目/源/目标路径、本次 `copied`/`skipped`/`unchanged`/`conflicts`，以及每个文件的 `entries[]`（相对 `path`、`sourceSha256`、`targetSha256`、`sha256`、`size`、`status`），可用 SHA-256 复核全局副本与源文件。
   - `memory` 工具支持 `read/write/list/search/delete/path`：读写均落在全局项目记忆目录，不写入项目目录；读取/列表/搜索保持 global 优先、旧项目 `.ai/` 只读回退（来源标记 `global`/`legacy`，`list`/`search` 跳过内部 manifest 与运行时 `state/`）。`write`/`delete` 拒绝路径逃逸，并禁止覆盖或删除抽取的 `.import.json`；`delete` 只删除全局副本，不触碰项目旧 `.ai/`。`path` 返回当前项目的全局记忆目录。

3. **独立 `harness.db` 存储（schema v5）**
   - 原生 harness 自己的 SQLite 数据库固定在 `<global.data>/harness/harness.db`（WAL 模式，`PRAGMA user_version` 自行迁移），与 OpenCode 官方数据库完全解耦：不共享表、不共享迁移，也不使用 OpenCode KV 存 harness 运行态。
   - `src/db.ts` 提供自己的状态表 `harness_state(key,value,updated_at)` 与 `StorageDomain` 适配层；workloop 任务/DAG/证据、审批、通知、自主状态均按项目目录前缀隔离存在此库，打开官方数据库与项目目录都不受影响。v3 增加 service 观测/审计/采样表；v4 增加 `harness_lesson` 经验教训结构化表；**v5 增加 `harness_worktree` 任务/评审 worktree 结构化状态表**（唯一真源；`worktrees.md` 仅由模板+DB 投影）。测试用临时 DB 验证持久化、分页扫描、LIKE 转义、v4→v5 备份迁移与拒绝打开更高版本。
   - **每任务终态经验教训闭环**（`src/lessons.ts` + tick 扫描）：任务终态（done/blocked/cancelled/skipped）先做机械事实提取（证据/重试/耗时/阻塞/恢复），无信号记 `skipped` 不调用模型；有信号落 `harness_lesson` candidate 并异步调用同会话 `session.generate` 生成结构化 JSON，经结构+事实一致性双校验后升级 active（失败保留机械摘要，绝不改变任务结论）。终态复盘按任务签名缓存已终结记录（pending 模型摘要不缓存），稳定状态每拍不再重复脱敏/哈希与逐任务查库，缓存键随当前终态任务集合裁剪；全局提升用一次 `sourceFingerprints` 查询替代逐 fingerprint 查询。自动生成项目权威 Markdown 投影 `<global.data>/files/memory/projects/<project>/harness/experience/lessons.md`（带 generated/id/hash，只读勿手改；LLM 通过读文件/memory 工具读取，程序查 DB）；同 fingerprint 达阈值 3 后提升到 `~/.ai/memory/lessons/<fingerprint>.md` 并记录 promoted。派发新 worker 时按标签/依赖/指纹相关度选 Top-K（默认 3 条、2000 字符上限）作为 advisory 注入 brief，不覆盖原目标，并记录注入次数。
   - 健壮性与自清理：WAL + `busy_timeout` + `synchronous=FULL`；启动及每小时维护做 `VACUUM INTO` 校验备份（默认保留 14 份/30 天）、完整性检查与 WAL truncate；损坏时隔离坏库并从最新通过校验的备份恢复，无可用备份才新建空库并上报错误；所有阶段互相独立，备份失败不会跳过清理/裁剪；重入/残留清理会按年龄清除中断的临时备份/恢复文件、保留最近 5 份隔离坏库并修剪过期隔离文件；只裁剪过期的终态任务/已读或超期通知/已决审批，且保护仍被存活 DAG 依赖的 done 任务不被误删。
   - `workloop` 工具：`add/list/show/ready/retry/cancel/status/autonomy`；`add` 可选 `model` 与 `maxAttempts`；`autonomy`（可带 `reset`）返回当前项目自主锚点、配置路径与运行态/暂停原因。

4. **原生 workloop 任务系统**
   - 原生循环每 15s 认领一个依赖满足且已到 `nextAutoAt` 的 pending 任务，在独立 Session 中执行，订阅 `session.execution.*` 事件结算；项目默认串行（`max_parallel_tasks` 可在预算内并行）。
   - 任务级 worktree/branch 隔离（`src/workloop/worktree.ts` + `harness_worktree` 表为唯一真源）：每个 worker 任务创建独立 branch+worktree 并冻结 base commit，worker 只能写 ownership 范围内路径；主会话/并发任务命中 ownership 的写入被 guard 机械拒绝（shell fail-closed 解析命令/路径，`cd` 与嵌套解释器/动态 shell 被拒，合并前再按不可变 SHA 做 ownership 校验并拒绝越界）；仅主流程结算时唯一合并，失败/中断/取消/崩溃先保留未提交改动为 `refs/harness-workloop/preserved/...` + patch 再清理（同 head 重试复用 ref/patch；合并成功崩溃按已合并收敛）；`review start/run` 原生创建 `harness_worktree` readonly-detached worktree 并绑定只读 guard，结束后清理；`review-worktree.sh` 保留仓库内 round-dir helper 支持嵌套路径且拒绝符号链接/穿越；结构化状态投影到模板生成的 `worktrees.md`（模板 `team/templates/worktree-state.md`）。
   - Worktree 隔离影响/回滚矩阵：**schema** v4→v5 自动迁移前做校验备份，回滚需停 workloop/服务后恢复 premigrate 备份并装回旧版（v5 库拒绝旧版降级打开）；**行为** 非 git 项目不再进入 worker（显式 `worktree isolation unavailable` 失败）；**资源** pipeline 阶段自动注入 `TMPDIR/TMP/TEMP/WORKLOOP_RESOURCE_NAMESPACE`，worker 手动 shell 需自行 export 同一 TMPDIR（session API 无 env 注入；端口/缓存隔离尚未自动分配）；**已知未覆盖** OS 级沙箱/网络隔离、Windows 符号链接语义、worktree ref/patch 自动 GC。
   - 任务未显式指定 `model` 时继承当前项目最近一次普通会话的模型（跳过 workloop 自己创建的 worker 会话）；显式 `model` 始终优先。若最近会话是 `opencode/*-free` 而宿主可用模型里存在 `opencode-go/<去-free 同名>`（工作区已开通 Go 时 free 模型会被 `FreeLimitGoActiveError` 拒绝），自动升级到对应 Go 模型；全部 free 且 Go 可用时回退到第一个可用 Go 文本模型，避免无人值守 worker 反复失败并提示切换模型。
   - 运行中 worker 带租约：认领时写入 `leaseExpiresAt`/`heartbeatAt`，默认 45 分钟到期（项目锚点 `round_deadline_ms` 可覆盖）。重启后能按会话状态恢复（idle 即结算，会话失联则按重试策略处理）；租约过期会中断 worker 并按失败处理，避免单个卡死的 running 任务堵死整个池。每拍 `store.reconcile` 幂等重算上游失败传播，补全崩溃在“写 blocked 后、传播 skipped 前”留下的 pending 后继；无法解码/目录不匹配的任务记录以 `invalidKeys` 显式暴露并写 `workloop.corrupt_state` 告警通知，不静默丢弃。
   - 失败自动重试与退避：同时尊重流水线阶段的 `max_attempts`/`backoff_s` 与任务的 `maxAttempts`，自动重试会把本轮证据追加到任务证据历史（旧失败证据不被覆盖，阶段上限跨多轮仍生效），未耗尽时自动回到 pending 并设置 `nextAutoAt = now + backoff_s`，任一上限耗尽才标 `blocked`，不会无限重试；阶段归因只看本轮 `currentEvidence`，历史失败不把后续 worker/prompt 失败误判为旧阶段耗尽；手动 `retry` 重置尝试次数与调度字段。
   - 完成判据由项目流水线证据决定（兼容 `.ai/superagent/pipeline.toml` 阶段与 assert），不采信 worker 自述。**最高纪律：能力固化优先于模型自律**——状态机、约束与验收必须落到代码、hook、门禁与测试，不把关键边界只写在任务 brief / prompt 里。
   - 机械 guard（`src/workloop/guard.ts` + `execute.before`）：对运行中的 workloop worker 会话，代码级拒绝其用 `approval action=decide` 自批闸门、用 `memory` 改写 `loop-project.toml` / `pipeline.toml`、用文件编辑工具改受保护配置；补单独测试，不依赖 worker 自觉。
   - 跨进程实例租约与重入 fencing（`src/workloop/loop-lease.ts` + `harness_lease` 表）：同一项目只允许一个活跃 tick；旧实例假死超过 TTL 后新实例以更高 epoch 接管，旧实例恢复后 renew/verify/release 全部失败并自停，不能覆盖新心跳/任务/结算写入。
   - worker 监控（`src/workloop/monitor.ts`）：每个 running worker 每拍探测 `session.context`（硬超时 10s），记录 `workerPhase/monitorOwner/lastProbeAt/probeFailures/stalledSince/recoveryAttempts/lastRecoveryAction/lastRecoveryAt`；探测失败/租约过期先同会话中断续作，次数耗尽或会话不可用则重新派出新 session，全程发通知并投影到 `observe` / TUI，不无限等待 worker 返回。**服务重入健壮性**：running 任务记录当前监控实例 `monitorOwner`，重启/租约接管后 owner 变化触发同会话**断点续作**（不新建会话、保留历史进度），由续作看门狗监控进度指纹（续作后 idle 仍在旧指纹或 60s 无进展即干预），原会话不可用才按有界重试重派；重入续作/重派写通知与审计。monitor 主动中断会写 `recoveryInterruptAt` 期望标记，事件链路据此忽略对应 `reason=user` 中断（只消费一次/60s 过期），避免恢复动作反被误判成用户打断而 blocked；真实用户中断无标记仍如实 blocked，状态迁移清理标记。
   - 心跳与外部只读门禁：每拍写 `harness/workloop/<encoded>/autonomy/heartbeat`（含 owner/epoch/phase/计数），长 check 与异步流水线结算（dev/test/doc 阶段期间周期进度回调，phase=settle）都会续租刷新心跳，避免长阶段超过 90s loop lease TTL 被 fence 丢弃结算；`observe` / `workloop autonomy` 只读展示，外部脚本 `assets/default/gates/check-native-workloop-heartbeat.sh` 只判新鲜度，不调模型。
   - DAG 失败传播：前置 `blocked/cancelled/skipped` 时后继机械标 `skipped`（`upstream_failed:<code>`）并可手动 retry，不堵其他分支；`add` 与 `update` 把依赖指向失败上游时都立即传播，不留下永久 pending；`skipped` 计入 TUI/观测/裁剪。
   - 旧快照与并发写保护：任务带内部 `revision`，在认领/重排/重试/取消/终态等生命周期迁移时递增；`update`/`requeueTask`/`blockTask`/`retry`/`cancel` 落库前按 id 重读当前持久化任务并核对状态、revision 与 running 执行归属，状态已被并发取消/完成/重排（包括同状态重新认领后的旧 session 快照）时拒绝旧快照（`E_WORKLOOP_STALE`），`update` 基于最新任务合并同一执行内的 metadata patch 不回滚并发字段；长异步结算不会复活已取消/已删除任务；终态任务禁止再被 block/requeue，写盘前做 Task schema 校验与非法租约参数拒绝，避免写坏记录。
   - 项目隔离硬约束：task/approval/notify/autonomy/heartbeat 全部按项目目录前缀 + payload.directory 双重校验隔离；误写跨目录记录也被过滤（`test/isolation.test.ts` 反向样本）。
   - 失败归因与 blocked 自愈：`environment`（模型路由/凭据/配额/网络/服务错误）用独立 `infraFailures` 退避，不消耗任务内容 attempts；耗尽转 `blockedKind=environment` + `blockedRetryAt` 由 blocked monitor 到期自动探测重试；legacy 环境类 blocked 自动识别重排；`task` 内容失败才按 `maxAttempts` 进 blocked。`active` worker 用进度指纹 `lastProgressAt/lastProgressKey` 探测僵死（15m 无进展判 stalled 进入续作/重派），测试见 `test/blocked-monitor.test.ts`。
   - 候选准入四要素（`Candidate` schema）：`workloop:*` 自动候选必须带 `evidence/acceptance/impact/fingerprint`，`store.add` 缺项直接 `E_WORKLOOP_INPUT` 拒绝。
   - 流水线配置优先读全局抽取副本 `<global.data>/files/memory/projects/<project>/harness/superagent/pipeline.toml`，兼容旧项目 `.ai/`；运行日志统一写全局 `<global.data>/harness/workloop/runs/<project>/`，不再往项目目录写运行期状态。
   - 已通过的阶段在重试时跳过；`pipeline.toml` 必须至少声明一个 `[stage.<code>]`，空流水线直接 `E_CONFIG_MISSING_KEY` 拒绝，避免无证据空转完成；失败归因只看本次失败证据，历史失败不会把后续环境/worker 错误误判为内容失败；异步阶段超时/超限即使子进程捕获 SIGTERM 后 exit 0 也强制记非零失败，不能伪装 pass；多模型回退等仍待演进。
   - **Workloop 全局/项目开关（防无限运行）**：`harness.db` 持久化 `enabled/paused/stopped`（`harness/control/workloop/global` 与 `harness/control/workloop/project/<dir>`，另支持 `OPENCODE_WORKLOOP_DISABLED=1`/`OPENCODE_WORKLOOP_MODE` 环境变量），生效模式取全局/项目/环境最严格者；`paused` 不派发新任务/不补货、运行中允许收尾，`stopped` 立即中断运行中 worker 并把任务退回 pending；写入/中断失败不会伪装成功：tick 写 `workloop.stopped_failed` 告警、RPC/服务控制返回显式失败并保留已退回计数；损坏状态按 paused 安全侧处理。入口：CLI `opencode workloop control --mode enabled|paused|stopped [--global] [--directory DIR]`，Web 顶部徽标 + 自主循环页项目/全局开关按钮，TUI `h/s/y`（项目）与 `shift+h/s/y`（全局）；TUI RPC `control`（`action=set_control`）与 Web `/api/control` 同样可用；`workloop` 工具不暴露 `set_control`，避免模型或 worker 自行切换开关（worker guard 另机械禁止 worker retry/cancel/autonomy reset）。tick 认领/补货/blocked 自愈在非 enabled 时机械跳过。
   - 使用说明与国际化：新增 `packages/harness/src/workloop/guide.ts` 作为内置帮助单一事实源（运行原理/任务状态机/自动补货/审批/快捷键/Web 说明），TUI workloop 面板按 `?` 随时打开滚动帮助，Web 管理台点“使用说明”或按 `?` 打开帮助弹窗；仓内文档见 `docs/guide/workloop-guide.md`。TUI/Web 新增界面默认中文（`zh-CN`），经 `OPENCODE_WORKLOOP_LOCALE`（优先）或 `OPENCODE_LOCALE=en` 切换英文，非法值回退中文；共享轻量字典机制在 `packages/harness/src/i18n.ts`（无第三方依赖、无后台开销），TUI 字典在 `packages/tui/src/feature-plugins/system/workloop-i18n.ts`，Web 字典在 `packages/harness/src/service/html-i18n.ts`。Web 管理台还支持页头语言选择器、URL 查询参数 `?lang=en` 或 `?locale=en`（`zh-CN`/`en`、`zh`/`en-*` 归一化），以及 `localStorage["opencode.workloop.locale"]` 覆盖服务端环境默认值（优先级：查询参数 > localStorage > 环境变量 > 默认 `zh-CN`；非法值回退 `zh-CN` 且不抛异常）。
   - TUI 与 Web 功能对等（TUI 日常主入口）：`/workloop` 命令（或命令面板 `Workloop tasks`）打开多页签面板：Tasks（DAG/列表 `v` + 右侧任务详情 brief/证据/日志 + `j/k` 选择、新建/编辑/重试/取消）、Live（worker 与最近活跃根会话切换 + 主 server API/events SSE 实时会话时间线，工具默认折叠、`m` 展开脱敏后的输入/输出、`g` 加载更早）、Approvals（审批批准/拒绝 + 通知确认/全部确认）、Events（自主状态 p/u/z、事件/审计/指标、评估报告查看）、Config（loop-project/pipeline 校验摘要与编辑保存）；`r` 按当前页签刷新 snapshot/详情/时间线/观测/配置并显示 refreshing 状态、更新时间与 toast 明确反馈。顶部继续展示自主循环有效状态、心跳 tick/新鲜度、配置错误与挂起原因、未读通知数、待审批数与统计；`r` 刷新、`o` 打开 Web 管理台、`esc` 返回。写操作经 RPC `control`/`ack`/`decideApproval`/`saveConfig` 显式执行；`control` 的 `add_task`/`update_task` 支持 `title/brief/priority/dependsOn/agent/model/maxAttempts`，`update_task` 必须至少提供一个可编辑字段，`maxAttempts` 由存储层统一校验为 >=1 整数（Web 服务 `update_task` 共用同一存储校验，非法值/空补丁显式返回失败而非静默忽略）；TUI 直接复用 `@opencode/harness/service/state` 校验并读取 `<state>/workloop-service.json`，状态文件损坏/过期时显式报错，不另写宽松解析或误连默认端口。
   - TUI 常驻感知：会话侧边栏 `Workloop` 区块与 prompt 底部状态指示仅在项目有活动/未读/待审批时出现，展示 running/blocked/pending/done、当前运行任务耗时、自主状态与最近通知；共享 `WorkloopFeed` 2s 轮询 + `changed` 事件推送，新未读通知只对基线之后的新增项弹一次 toast（已读/历史不重复），评估页面外无额外后台。
   - TUI 读取/交互的服务端 RPC 定义与纯投影位于 `src/workloop/api.ts` / `src/workloop/projection.ts`（`opencode.harness.workloop`：`snapshot` 返回任务摘要/统计/autonomy（含损坏态 `stateCorrupt` 与心跳标记）/未读通知/待审批；`detail` 返回任务详情与证据；`control` 执行 retry/cancel/pause_autonomy/resume_autonomy/reset_autonomy/add_task/update_task/set_control；`ack` 确认通知；`decideApproval` 决策审批；`config`/`saveConfig` 校验读取与保存锚点配置；`observability`/`evaluation` 读取事件审计指标与评估报告；`changed` 在任务/通知/审批/配置经 RPC 或工具写入后通知）；TUI 侧独立文件 `packages/tui/src/feature-plugins/system/workloop.tsx`/`workloop-feed.ts`/`workloop-data.ts` 仅做最小 builtin 接线，不新增官方 DB schema/migration。
   - 模型/套餐提示去重：TUI 全局通知对 `provider.free-limit|go-limit|go-access|go-active` 不做 `Session failed` toast（由会话内联 `UsageLimitNotice` 说明），避免其它项目遗留 free 模型自动化会话每 5 分钟全局弹出 “Switch to an OpenCode Go model”，干扰已使用 Go 模型的当前会话。

5. **原生自主补货 / 自我迭代（`workloop/autonomy.ts`）**
   - 完全用 TypeScript 原生实现，替代旧 `~/.ai/scripts/loop-tick.py` 的无人值守语义，不调用 Python 或旧 SuperAgent 数据库。
   - 项目自主锚点 `loop-project.toml` 优先读全局记忆目录 `<global.data>/files/memory/projects/<project>/harness/loop-project.toml`，兼容只读回退旧项目 `.ai/loop-project.toml`；严格解析、缺必填/未知键/重复键/删除默认 `human_stop` 直接报 `E_AUTONOMY_CONFIG`，不静默取默认值。
   - **优先级与自动补货循环**：用户任务（非 `workloop:*` origin）永远优先于自动任务（即使自动 priority 更高）；只在 `status=active` 且任务池无 pending/running 时补货：先执行原生 `check_command`（超时杀进程组并返回 124），失败按 `✗/❌` 或 `name: FAIL` 解析成 `WL-GATE-*-<N>` 修复任务（同因未完成去重，已完成后复发沿用递增序号）；检查通过且 `self_improve=true` 时按 `focus_cycle`（correctness/refactor/performance/security/reliability/integration 等）轮转补 `WL-SELF-*-<N>` 自我迭代任务（`<N>` 为项目级单调递增序号：取任务总数与历史最大数字后缀的较大值 + 1，历史无后缀/旧 `-R<n>` 任务计入总数，新任务编号后缀始终带数字，从编号即可看出项目累计任务数），brief 要求落地重构/性能/安全等真实改进→受影响测试集→全量相关检查→把新发现问题再用 `workloop add` 补货形成循环；确认无值得做的改进时允许保持干净并走 SAFE/挂起等待新需求。`daily_task_limit` 仅作为等待窗口（`rate_limited` 不永久挂起，窗口滚动自动继续）；自动挂起后新增/重试用户任务会自动唤醒，并在用户任务完成后自动恢复补货。补货两段锁前后均校验 loop lease fence，被接管的旧实例返回 `status=fenced` 且不写自主状态/不建任务。
   - 停机保护：连续无候选达到 `no_candidate_limit - 1` 先进入 SAFE 模式并写 `workloop.autonomy_safe_mode` 通知（暂停自我迭代、只保留门禁修复），达到 `no_candidate_limit` 自动挂起并写 `workloop.autonomy_suspended` 通知；配置指纹变化（或 `workloop autonomy reset`）清除 SAFE/挂起；`draft`/`paused` 不执行检查也不建任务。
  - 状态损坏 fail-closed：持久化自主运行态损坏/不可解码/读取失败不再静默回初始态（否则会丢掉暂停/挂起并继续补货），而是返回 `stateCorrupt` 安全暂停（视图状态 suspended）、首拍写回合法安全态并只发一次 `workloop.autonomy_state_corrupt` 告警；损坏标记与原因同步保留在 RPC snapshot、TUI 展示（`suspended (state corrupt)`）、心跳与 observe 报告中；配置指纹变化不会解除，需用户显式 resume/reset 才清除标记并恢复。
   - 单轮硬上限：锚点必填 `round_deadline_ms`（当前项目写 45m），认领/续作按此写 `leaseExpiresAt`；默认租约也统一为 45m。
   - 注释纪律：workloop 关键代码必须有详尽中文注释，显式标注职责、不变量、边界、坑点、恢复路径与待完善点，供大模型读码审计。
   - 自主任务同样走 workloop DAG、优先级、租约与流水线证据结算，worker 自述不采信。

6. **原生技能与评审角色注册**
   - 启动时把 global `~/.ai/skills` + 官方项目记忆 `harness/skills`（旧项目 `.ai/skills` 只读回退）注册进 OpenCode 原生 skill 列表；把带 `mode+description` frontmatter 的评审角色（`~/.ai/agents/*.md` / 项目 `harness/agents/*.md`，旧 `.ai/agents/*.md` 只读回退）注册为原生 agent，官方项目 overlay 覆盖 legacy 与全局层。
   - 默认内置多专家评审（architect-reviewer / critic / product-manager / qa-reviewer / senior-dev）与 review-panel 等 skills，新安装无需依赖旧插件或手工符号链接。

7. **原生多角色 review 工具（不依赖 `.opencode/plugins/superagent`）**
   - `review` 工具每次从 global `~/.ai/agents/*.md` 与项目官方记忆 `harness/agents/*.md`（旧 `.ai/agents/*.md` 只读回退）实时读取评审角色（官方项目 overlay 覆盖 legacy 与全局），返回角色 id / 作用域 / 定义路径。
   - `action`：`roles` 列出可用评审角色；`split` 把一条评审任务按角色拆成多份带角色定义路径与输出要求的 prompt；`start` 为每个角色创建独立子 Session 并在后台启动；`collect` 等待并读取各子 Session 的最后一条 assistant 文本结论；`run` 串行启动全部角色、等待完成并汇总结论。
   - 角色继承父 Session 的模型，子 Session 通过 `parentID` 关联且带 `metadata.source = harness-review`；启动/等待/读取失败按角色如实返回 `failed` 与错误信息，不伪装成成功。

8. **原生 harness 文档 / 规则查询工具**
   - `harness_docs` 工具按 global `~/.ai` + 官方项目记忆 `harness/`（旧项目 `.ai/` 只读回退）三层合并读取三类知识：`rules`（`harness/`、`stacks/`、项目 `rule.md`/`STACKS.md`/`agents/{decisions,failure-modes,unknowns,project}.md` 等）、`best-practices`（`harness/topics/`、`harness/candidates/`、`playbooks/`、`memory/reference/` 等）与 `feedback`（`memory/feedback/` 等）；同一相对路径官方项目 overlay 覆盖 legacy 与全局层。
   - `action`：`list` 按类别/关键词列出、`search` 返回命中片段、`read` 按相对路径读取完整合并文档；每条结果都返回 `source`/`scope`（global 或 project）、相对 `path`、所属根目录 `root` 与 `absolutePath`，并拒绝 `..` 路径逃逸。

9. **原生审批闸门（approval）**
   - `src/approval.ts`：沿用旧 SuperAgent 的五类人机闸门（`git_push` / `delete_data` / `restore_backup` / `change_secret` / `install_dependency`），默认动作 `deny`，TTL 与旧规格一致；`detectGate` 保留保守关键字匹配，命中才请求审批，未命中不承诺安全。
   - 审批记录持久化在独立 `harness.db`（按项目目录隔离），不写官方库、不写项目 `.ai/state`；支持 `request`（同 kind/scope 未决请求幂等复用）、`list`、`decide`、`expire`、`check`。`expire` 对超期未决请求按默认动作收口（`status=denied`、`decidedBy=expiry`），写入 `reason`/`action` 与决策 note 前用 `redactSecrets` 脱敏常见凭据。
   - `approval` 工具：`policies` / `check` / `request` / `list` / `decide` / `expire`；`decide` 通过原生 `ctx.permission.assert`（`action=approval`）受宿主权限规则约束。
   - 工具执行前 hook（`ctx.tool.hook("execute.before")`）：先执行 workloop worker 机械 guard（`workloop/guard.ts`，拒绝自批审批、受保护配置篡改、worker 越权 harness sync/resolve/restore），再对非 harness 工具提取 shell 命令或工具参数文本，命中闸门且无已批准记录时自动建/复用 pending 审批并拒绝本次工具调用（`ToolFailure` 带审批 id 与到期时间）；常规 harness 元工具（`workloop`/`memory`/`review`/`harness_docs`/`approval`/`notify`/`observe`/`harness`）不触发模式匹配，避免审批工具自身死锁或任务 brief 中提及 `git push` 被误拦。

10. **原生通知（notify）**
   - `src/notify.ts`：按项目持久化在 `harness.db` 的通知 feed（`info`/`success`/`warning`/`error`，可带 `taskCode`/`approvalId`/`sessionID`），支持 `add`/`list`（`unreadOnly`/`limit`）/`ack`/`ackAll`，标题与正文同样脱敏。
   - `notify` 工具：`list` / `ack` / `add`；有 `sessionID` 的通知先落 feed 并带 `pushState/pushAttempts/pushNextAt/pushLastError` 投递状态，再对 host 的 `ctx.experimental.push.send` 推送（`approval.*` 与 error 带 attention）。推送失败保留未读通知本体并按 30s 起指数退避（封顶 15m）由 tick 自动重试；sender 抛错也转为失败记录，达到 5 次上限标 `pushState=failed` + 脱敏错误并在 `observe` 报告显式展示，进程在 add 与推送之间崩溃后下一拍仍能恢复投递。
   - 最小自动闭环：审批请求/超期/决定、workloop 任务 `done`、`blocked`（含用户中断）自动写入通知；轮询 tick 每拍调用审批过期处理并生成过期通知。

11. **原生观测（observe）**
   - `src/observe.ts`：对 `harness.db` 中任务、审批、通知做只读投影，派生任务状态统计、ready 数、DAG 边（`dependsOn` 前置状态与未满足标记）、死信（blocked）、证据缺口（running 无证据或最后 verdict=unknown）、未决审批剩余时间、未读通知数；取不到的字段留空，不猜。
   - `observe` 工具：`snapshot` 返回结构化 JSON 投影，`report` 返回 Markdown 报告；只读，不向项目目录写报告文件。

12. **原生 `~/.ai` 同步 / doctor 工具（harness）**
   - `src/ai-sync.ts`（详细中文注释含审计点/边界/坑点）：manifest 三向合并、安全接管、冲突 pending/备份/锁/原子写/失败回滚、tombstone/restore、doctor 只读检查+安全补齐、只读回退内嵌默认；`src/flags.ts` 提供 `harness_ai_sync` 本地 flag（local/dev/+local 默认开启，release 默认关闭，`OPENCODE_FLAGS`/`OPENCODE_HARNESS_FLAGS` 可覆盖）。
   - `harness` 工具：`doctor`（只读检查/计划）、`sync`（安全新增/未改默认升级/生成冲突，`dryRun` 可选）、`status`（manifest/pending/tombstone 摘要）、`resolve`（`path`+`decision=accept-default|keep-user`）、`restore`（恢复 tombstone）；worker 会话仅允许 `status`/`doctor`（`E_WORKER_PERMISSION`），sync/resolve/restore 属主会话/人工权限。
   - 验收测试 `test/ai-sync.test.ts` 覆盖：新部署无 `~/.ai` 初始化与旧脚本排除/内嵌 fallback、无 manifest 安全接管、未改自动升级备份、用户冲突保留+pending+resolve 两决策、tombstone/restore、manifest 损坏重建、活动锁超时、只读显式失败/doctor 标记、flag 语义。

13. **Workloop Web 管理台服务（`src/service/`）**
   - 独立子进程 `opencode workloop-service`（默认 `127.0.0.1:49375`，可 `service set workloopPort`/`OPENCODE_WORKLOOP_PORT` 覆盖），由 `opencode serve --service` 内 supervisor 随 `opencode service` 启动/停止/重试（1s→30s 退避、parent PID 监护、状态 `<state>/workloop-service.json` 0600 原子写），主 server 离线时管理台降级只读；`OPENCODE_WORKLOOP_DISABLED=1` 可关闭。
   - 用户入口：`opencode workloop status [--json]`、`opencode workloop open [--print]`；TUI 按 `o` 打开（读状态文件+探测 `/api/health`，不可用显式提示）。
   - 内嵌多语言单页管理台（默认中文 `zh-CN`，可由环境变量/页头语言选择器/`?lang=`/localStorage 切换英文 `en`，无前端构建）：DAG SVG 交互总览/搜索/过滤/缩放拖拽、任务详情与证据日志查看、新建/基础编辑/retry/cancel、自主循环 pause/resume/reset、事件/审计/趋势图、审批 approve/deny、通知 ack/ack all、评估报告目录读取与骨架触发（未启用明确 501）、`loop-project.toml`/`pipeline.toml` 原始编辑+校验+hash 冲突+自动备份+审计；**实时会话页签**展示 workloop worker 与最近活跃根会话选择、类 TUI 消息/推理/工具调用时间线（默认脱敏、工具折叠可展开、长文本折叠可展开、流式增量面板、自动滚动/暂停、加载更早、单条截断标记与“本机查看原文”二次确认）。
   - 安全：仅 loopback；本机免登录但写请求强制 CSRF token（`X-WL-CSRF`）+ Origin 校验；危险动作二次确认+`harness_service_audit` 审计；日志只读 evidence 声明路径；不写项目目录、不碰官方 DB；会话时间线经主 server API/events SSE 读取，脱敏/截断仅内存投影，不复制会话内容进 harness.db。
   - harness.db 自有表：v3 `harness_service_event`/`harness_service_audit`/`harness_service_metric`（迁移+保留清理；默认 30d/180d/14d）；v4 `harness_lesson`（项目/全局经验教训结构化真源，详见第 3 节）；v5 `harness_worktree`（任务/评审 worktree 生命周期结构化真源）。
   - 同源入口：`opencode serve` 把 `/workloop` 反代到 workloop service（保留 SSE/CSRF、重写 HTML `/api/` 前缀与 Host/Origin、剥离主服务 Authorization；非法 Origin 403、离线 503），独立端口仍可直接访问。管理台 `set_control stopped` 在主服务注册缺失/中断失败时返回显式 409 失败（任务仍退回 pending、停止开关仍生效），不伪装全部成功。
   - TUI 功能对等：侧边栏/prompt 状态栏保留摘要；`/workloop` 恢复多页签（Tasks/Live/Approvals/Events/Config）与完整详情/实时时间线/写操作/配置校验，TUI 为日常主入口；`r` 刷新会按页签重载并显示刷新状态/时间与 toast，不再看起来无响应。

## 旧 SuperAgent 能力迁移盘点

| 旧能力 | 原生状态 | 说明 |
| --- | --- | --- |
| 任务池 / DAG / 依赖门控 / ready 排序 | 已迁移 | 独立 `harness.db` 按项目前缀隔离；`dependsOn` + 环检测 |
| 流水线证据（`pipeline.toml` 阶段、assert、日志 sha256、已 pass 阶段跳过） | 已迁移 | 兼容全局抽取副本与项目 `.ai/superagent/pipeline.toml`；日志只写全局 data；新增 `E_PROJECT_COUPLED` 校验（未标 `project_specific` 却命中 `project_coupled_patterns` 时拒绝） |
| 失败重试 / 租约 / 重启恢复 / 模型继承 | 部分迁移 | 有界重试、阶段 `max_attempts`/`backoff_s` 固定退避、`maxAttempts`、45m worker 租约过期中断（`round_deadline_ms` 可覆盖）、session 状态恢复、继承最近普通会话模型；旧版指数退避、全局硬顶配置和 needs_human 两档出口未迁移 |
| 五类审批闸门与默认 deny 过期 | 已迁移 | `harness.db` 审批记录 + `approval` 工具 + `execute.before` 工具拦截 + tick 过期处理 |
| 通知 | 部分迁移 | `harness.db` feed + 自动事件通知 + host push 持久化重试队列（pending/sent/failed 状态与退避）；无多渠道（群聊/邮件/PR） |
| 观测（obs） | 部分迁移 | `observe` 只读投影与 Markdown 报告；不落项目报告文件、不自动写 `report` 表 |
| 多角色评审工具 | 部分迁移 | `review` 角色读取、拆分、子会话启动/收集；旧版评审面板/轮次/结构化 findings/收敛 SQL/finding 转子待办未迁移 |
| 原生记忆 / 技能 / 规则查询 | 已迁移 | 全局个人工作区 + 项目 `.ai` 只读回退 + `memory`/`harness_docs` |
| SQLite 单库与运维（init/migrate/doctor/stats/backup/restore/checkpoint/prune/vacuum） | 部分迁移 | 已有独立 `harness.db`（WAL、`user_version` 自迁移、拒绝降级打开）；旧库导入、体量统计、保留清理与备份/恢复命令仍待迁移 |
| 项目注册表 / 调度作业（cron/fixed/window）/ 槽位锁 / fence | 未迁移 | 原生按 Location/directory 隐式隔离、单项目串行；无全局项目注册/禁用与 cron 作业 |
| 触发规则（`trigger emit` / 事件驱动二次判断）与 watchdog 停滞分类 | 未迁移 | 仅有 workloop tick 与审批过期；无 `loop_wait`/`approval`/`write_lost` 分类、无输出静默超时强制 SIGTERM/SIGKILL |
| 严格正向指标（baseline/version/min_samples）与完成视图/报告文件 | 未迁移 | 完成目前只由流水线各阶段 `evidence.verdict=pass` 判定；不采信 worker 自述；无指标版本与 report 生成 |
| 并发切片隔离（git worktree / ownership 冲突） | 已迁移 | 任务级独立 branch+worktree、冻结 base、ownership guard 与合并前校验、失败/中断/崩溃保留 ref+patch 并清理、评审只读 detached；默认项目串行，可配 `max_parallel_tasks` 预算内并行 |
| Adapter port（cli/ci/opencode）与多 harness guard 发布 | 未迁移 | 仅原生 OpenCode 插件；`approval` hook 只覆盖工具调用层，pipeline stage spawn 与外部进程不在拦截范围 |
| 审批 fallback_plan_json、waiting_approval 状态、guard verify 审计对账 | 未迁移 | 被拒请求不会自动走替代路径；`approval` 决策由工具记录，不是独立的人类身份认证边界，受宿主 permission 规则约束 |
| 旧 `loop-tick.py` / 无人值守锚点脚本 | 部分迁移 | 自主补货/检查/停机保护已用 TypeScript 原生实现并读写独立 `harness.db`；旧脚本仍作为默认资产保留给旧项目，不参与原生运行 |

### 与 mylove-avatar 旧插件的只读兼容说明

- 本次只在 `packages/harness` 内实现，不修改、不删除用户项目 `mylove-avatar` 下的 `.opencode/plugins/superagent/**`、`.ai/**` 或任何旧数据库/脚本。
- 原生 harness **不会打开**旧 `.ai/state/superagent.db`；它只使用自己的 `<global.data>/harness/harness.db` 与全局个人工作区文件，旧 `.ai/` 文档仅按既定逻辑复制抽取到全局记忆目录（不覆盖、不删除原件），`pipeline.toml` 仍兼容读取旧项目 `.ai/superagent/pipeline.toml`。
- 旧插件与其 `superagent` CLI 可继续独立存在（若用户自行保留），但两套状态互不共享；原生 `approval`/`notify`/`observe`/`workloop` 不依赖旧插件，也不承诺读取旧库里的 todo/approval/event 记录。

## 设计约束

- 新能力尽量全部放在本包；官方仓库只保留 `packages/core/src/plugin/internal.ts` 的一行注册与 `packages/core/package.json`/`bun.lock` 依赖声明。
- 不向官方数据库加表/迁移；状态使用独立 `<global.data>/harness/harness.db` 与全局个人工作区文件，最大限度与官方 core 解耦。
- 不默认把 AI 状态写进项目目录；项目目录保持纯粹，兼容读取并抽取旧 `.ai`。
- 集成测试 `packages/harness/test/plugin-integration.test.ts` 覆盖插件启动注册工具/RPC/hook、已注册工具权限断言与权限拒绝传播、RPC 控制面字段更新与拒绝、工具侧审批/通知/`workloop autonomy reset` 写操作的 `changed` 事件联动、损坏自主运行态经 RPC schema 投影保留 `stateCorrupt` 并由 reset 清除、worker 自批审批机械 guard，以及作用域注销时释放跨进程 loop lease/关闭独立数据库；服务端测试另覆盖 `set_control stopped` 在缺失主服务注册时显式失败且任务仍退回 pending。
