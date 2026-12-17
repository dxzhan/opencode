# Workloop Web 管理台与服务生命周期设计

> 状态：首版实现中（已确认用户问答 3 轮）。约束：**禁止 git push**；所有改动只保留本地提交。

## 1. 目标与边界

- 新增独立的 workloop Web 管理台服务，随 `opencode service` 启动、重启、停止。
- 详细观测与操作迁移到 Web：DAG 交互图、任务详情与流水线证据日志、自主循环/心跳/事件/指标趋势、审批/通知、评估报告、配置编辑与写操作控制台。
- TUI 只保留极简感知：侧边栏/prompt 状态栏摘要（running/blocked/未开始计数、当前任务、未读/审批数量）与 `/workloop` 极简 DAG/列表；按 `o` 打开 Web 管理台，不再在 TUI 承载日志/证据/写操作。
- 不修改官方 `opencode.db`；新增的观测/审计/采样表只放在独立 `harness.db`（自有迁移 v3、保留策略与清理）。
- 不把运行态写入项目目录；配置只写全局记忆目录；日志只读任务 evidence 声明的路径。

## 2. 服务生命周期

- 形态：独立子进程，由 `opencode serve --service` 内的 supervisor 托管（只在 managed service 模式运行）。
- 入口：
  - 内部命令：`opencode workloop-service --hostname 127.0.0.1 --port <port> --state-dir <dir> --data-dir <dir> --parent-pid <pid>`（也可手工前台运行排障）。
  - 用户命令：`opencode workloop status [--json]`、`opencode workloop open [--print]`（默认尝试打开系统浏览器并打印 URL）。
  - TUI 快捷键：`o` 打开 Web 管理台（读取状态文件并探测 `/api/health`，不可用时显式 toast 提示，不伪装成功）。
- 端口与状态：
  - 默认固定端口 `49375`（`opencode service set workloopPort <port>` 或 `OPENCODE_WORKLOOP_PORT` 覆盖；测试环境 `OPENCODE_TEST_HOME` 未配置端口时用临时端口 0 防冲突）。
  - 只绑定 `127.0.0.1`；状态文件 `<global.state>/workloop-service.json`（0600，原子 rename），记录 `id/version/hostname/port/url/pid/startedAt/status/error/restartCount/parentPid/dataDirectory/mainServerOnline`。
- 故障恢复：
  - 子进程退出/端口冲突：supervisor 指数退避重启（1s→2s→…→30s），写 `status=degraded + error + restartCount`；不阻断主 server 启动。
  - 主 service 停止/重启：server finalizer 发送 SIGTERM 并等待（超时 SIGKILL）；子进程也每隔 2s 检查 parent PID，父进程消失自动退出。
  - 状态文件在正常关闭时清理（仅当仍指向本进程 PID）。

## 3. 安全模型（本机免登录 + CSRF/Origin + 确认审计）

- 只允许 loopback Host（`127.0.0.1`/`localhost`/`[::1]`）；拒绝非 loopback Host。
- 写请求（POST/PUT）必须带页面注入的随机 CSRF token（`meta[name=wl-csrf]` 读出后放 `X-WL-CSRF` 头）并校验 `Origin`（若存在）为 loopback 同端口；防跨站 CSRF。
- 危险操作（取消任务/重试/审批决定/配置保存/恢复自主循环/重置）在 Web 端二次确认；每次写操作记录 `harness_service_audit`，成功控制动作另写 `harness_service_event`。
- 主 opencode server 离线时：管理台自动降级只读（读 harness.db 正常，写接口统一 503 并明确提示，UI 禁用写按钮）；不直接操作会话进程。
- 日志读取：仅允许读取目标任务 evidence 中记录的 `logPath`（截断上限 256KB）；评估报告读取仅允许 reports 目录单层目录名；项目参数只接受已发现项目目录。

## 4. 数据模型（harness.db v3）

- `harness_service_event(id, project_directory, at, kind, level, task_code, message, data_json)`：任务状态变化/配置更新/控制事件/主服务上下线事件。
- `harness_service_audit(id, project_directory, at, actor, action, target, result, detail_json)`：写操作审计（web actor）。
- `harness_service_metric(id, project_directory, at, name, value, detail_json)`：心跳/任务状态采样趋势（running/pending/blocked/done/heartbeat_tick，默认 15s 采样）。
- 迁移：v3 在既有 v1→v2 迁移后创建表与索引；迁移前照旧做 premigrate 备份与 quick_check。
- 清理：启动后每小时 `pruneServiceData()`；默认事件 30 天/50k、审计 180 天/10k、指标 14 天/200k（超限按 id 淘汰最旧）。

## 5. HTTP API 与实时流

- 页面：`GET /`（内嵌 HTML/CSS/JS，中文界面；无第三方依赖）。
- 只读：
  - `GET /api/health`：服务/版本/pid/port/uptime/主服务在线状态/项目数。
  - `GET /api/projects`：从 harness_state 反解全部项目目录及计数（严格目录分区）。
  - `GET /api/snapshot?directory=`：任务摘要（含 dependsOn/状态/blocked 信息）、stats、autonomy、通知/待审批、mainServerOnline。
  - `GET /api/task?directory=&code=`：任务详情+evidence。
  - `GET /api/log?directory=&code=&stage=&attempt=`：读取该任务 evidence 声明日志（截断）。
  - `GET /api/observability?directory=&hours=`：事件/审计/指标采样/主服务状态。
  - `GET /api/config?directory=`：loop-project.toml 与 pipeline.toml 内容、来源/目标路径、hash、校验摘要。
  - `GET /api/evaluations`、`GET /api/evaluation?name=`：读取约定目录 `<global.data>/harness/evaluation/reports/*` 的真实报告；无报告时显示空状态。
  - `GET /api/stream?directory=`：SSE（hello/refresh/event/ping），任务/通知/写操作/主服务状态变化触发前端刷新，另有 5s 轮询兜底。
- 写操作（需 CSRF+Origin+主服务在线）：
  - `POST /api/control`：`add_task`、`update_task`（仅 pending/blocked 编辑 title/brief/priority/dependsOn）、`retry`、`cancel`（running 先通过主 server `/api/session/:id/interrupt` 中断，失败则拒绝取消并返回 409）、`pause_autonomy`、`resume_autonomy`、`reset_autonomy`、`ack_notification`、`ack_all`、`decide_approval`。
  - `PUT /api/config`：严格校验 `loop-project.toml`（`parseAutonomyConfig`）或 `pipeline.toml`（`parsePipeline`）→ expectedHash 防并发覆盖 → 备份旧文件到 `<global.data>/harness/workloop/config-backups/` → 临时文件原子 rename → 审计+事件。
  - `POST /api/evaluation/run`：评估内核未接入阶段明确返回 501 未启用错误（不伪装成功），写拒绝审计。

## 6. Web 页面信息架构（首版）

顶部：项目切换（所有发现项目，严格分区）、主服务在线/降级只读徽标、版本、刷新、新建任务。
导航页签：
1. **DAG 总览**：轻量 SVG 拓扑图（依赖分层、贝塞尔边、状态颜色、点击节点/列表选中、缩放/拖拽/重置、搜索、状态过滤）；执行中/阻塞/未开始/完成分组摘要；右侧任务详情（brief、依赖、attempts、session、blocked/retry、证据列表、日志查看、retry/cancel/edit）。
2. **自主循环**：状态/配置摘要/configError/suspended reason/manualPaused/心跳/最近自动任务；暂停/恢复/重置按钮；running/blocked 趋势图。
3. **事件与心跳**：事件时间线、写操作审计、状态/心跳趋势图。
4. **审批与通知**：审批列表（approve/deny 二次确认）、通知列表（单条确认/全部确认）。
5. **评估报告**：读取真实报告目录并查看 Markdown/JSON；触发按钮为骨架（501 显式提示）。
6. **配置**：loop-project.toml/pipeline.toml 结构化摘要+原始编辑，校验状态、冲突 hash、保存前确认与自动备份/审计提示。

## 7. TUI 极简调整

- 侧边栏：Workloop 标题 + 自主状态 + 心跳 age + 当前 running 任务一行 + 最多 2 条 blocked + running/blocked/pending/done 计数 + unread/approvals 计数 + `/workloop · o web`。
- Prompt 底部状态栏：单行摘要（状态标记 + 当前任务/阻塞/队列/attention 计数），点击或按 `o` 打开 Web。
- `/workloop` 面板：仅顶部状态/统计 + 极简 DAG/列表（`v` 切换）+ `o open web console`；移除详情、证据、日志、候选、审批/通知详情与写操作按键。

## 8. 兼容/回滚/测试

- 新增 `@opencode/harness/service` 导出与 CLI `@opencode/harness` 依赖（workspace）；`service-config` 新增可选 `workloopPort`，旧 `service.json` 无需迁移。
- 回滚：`OPENCODE_WORKLOOP_DISABLED=1` 可禁用子进程；服务状态文件可删除；harness.db v3 迁移只增表，旧代码（v2）遇到更高 user_version 会拒绝降级打开（按既有规则显式报错而非静默破坏）；deploy 包保留前版本备份。
- 测试：
  - `packages/harness/test/service.test.ts`：v3 表迁移/读写/保留清理；HTTP 读接口、CSRF 拒绝、主服务离线 503 降级、模拟主服务上线后写操作/审计/事件、配置校验+备份+hash 冲突、评估 501、state 文件生命周期。
  - `packages/tui/test/feature-plugins/workloop-open.test.ts`：状态文件/健康探测/打开失败显式提示。
  - TUI 极简视图与 DAG 单元/视图测试更新；`bun run check` 与 harness/tui/cli typecheck 为门禁。
- 后续（待用户继续完善）：真实评估内核/触发、结构化表单双向同步、更多图表时间范围/过滤、服务转发认证策略（若未来需要非本机访问）。
