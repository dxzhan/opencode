# Workloop TUI / Web 使用说明

> 面向用户与运维的快速说明；TUI 面板内按 `?`、Web 管理台内按 `?` 或点“使用说明”可随时打开同一份内置帮助。
> 默认语言为中文（`zh-CN`）；可通过 `OPENCODE_WORKLOOP_LOCALE=en`（优先）或 `OPENCODE_LOCALE=en` 切换英文，非法值回退中文。
> Web 管理台还可使用页头语言选择器、URL 查询参数 `?lang=en` / `?locale=en`，或 `localStorage["opencode.workloop.locale"]` 覆盖显示语言（优先级：查询参数 > localStorage > 环境变量 > 默认中文）。

## 1. Workloop 运行原理

- **调度节拍**：每个项目每 15 秒一拍（tick），串行认领一个依赖满足且 ready 的 `pending` 任务，在独立 worker 会话中执行；支持 DAG 依赖、优先级、任务租约/重试/退避，以及跨进程 `harness_lease` 租约与 fencing（防止旧实例假死恢复后重复认领）。
- **完成判据**：流水线阶段（`dev/test/doc` 等）全部 `pass` 才标记 `done`，不采信 worker 自述；阶段失败按任务/阶段 `maxAttempts` 与退避重试，耗尽或命中可恢复环境阻塞后进入 `blocked` 并通知。
- **重启/重入恢复**：`running` 任务记录 `monitorOwner`；服务重启导致 owner 变化时，tick 对旧执行走**同会话断点续作**（不新建会话、不重复已完成步骤），随后由 monitor 看门狗持续检查是否产生真实进度；无进展及时进入 `stalled` 并续作/有界重派，避免任务静默卡住或丢进度。
- **用户任务优先**：TUI/Web/工具人工创建的任务（非 `workloop:*` origin）永远优先于 `WL-GATE-*` / `WL-SELF-*` 自动任务，即使自动任务 priority 更高。
- **自动补货循环**：用户任务全部完成且任务池空闲后自动进入补货：
  1. 先跑 `check_command`；失败生成 `WL-GATE-*` 门禁修复任务（同因未完成去重）。
  2. check 通过且 `self_improve=true` 时按 `focus_cycle` 轮转生成 `WL-SELF-*` 自我迭代任务（`correctness` / `refactor` / `performance` / `security` / `reliability` / `integration` 等）：检查并落地一项真实重构/性能优化/安全加固等改进 → 先跑受影响测试再跑全量相关检查 → 把新发现的问题或改进点用 `workloop add` 形成后续任务，保持补货循环。
  3. 如果确认当前没有值得做且可验证的改进，可进入 SAFE/挂起等待用户新需求；**新增或重试用户任务会自动唤醒**自主补货，并在用户任务完成后自动继续。
  4. `daily_task_limit` 是每日预算等待窗口：达到上限只进入 waiting/cooldown，窗口滚动后自动继续，不再永久挂起。
- **任务编号**：自动补货任务统一使用 `<prefix>-<类型>-<N>`，`<N>` 是项目级单调递增序号（任务总数与历史最大数字后缀的较大值 + 1），从编号即可看出项目累计任务数。
- **审批与通知**：命中人机闸门（`destructive/push/contract/money/compliance` 等）会创建审批等待用户裁决；审批过期、任务终态、挂起/恢复/续作等写入通知与事件审计。
- **经验教训闭环**：任务终态自动提取经验写入 `harness.db` 的 `harness_lesson`，异步模型摘要经双校验后生成项目 `harness/experience/lessons.md` 只读投影；同类教训达阈值提升全局，并在派发新 worker 时按相关度注入 advisory（不覆盖原任务目标）。

## 2. TUI 使用说明

打开：TUI 中输入 `/workloop`，或在命令面板选择 `Workloop tasks`。

### 2.1 页签

| 页签 | 快捷键 | 功能 |
|---|---|---|
| Tasks | `1` | DAG/列表视图、任务详情（brief/证据/日志）、新建/编辑/重试/取消 |
| Live | `2` | worker 与最近活跃根会话、实时消息/推理/工具调用时间线（流式增量、工具默认折叠、历史分页、自动滚动/暂停） |
| Approvals | `3` | 待审批与通知列表，批准/拒绝/确认 |
| Events | `4` | 自主状态/心跳、事件/审计/指标、评估报告、autonomy 控制 |
| Config | `5` | `loop-project.toml` / `pipeline.toml` 校验摘要、查看与编辑保存（校验 + 备份 + 审计） |

### 2.2 快捷键

| 按键 | 作用 |
|---|---|
| `1` `2` `3` `4` `5` | 切换 Tasks / Live / Approvals / Events / Config |
| `j` / `k` | 下一条 / 上一条（按当前页签） |
| `v` | 切换 Tasks 的 DAG / 列表视图 |
| `r` | 按当前页签刷新数据并显示 refreshing/updated 与 toast 反馈 |
| `n` | 新建任务 |
| `e` | 编辑/打开当前项（Tasks 编辑；Events 打开评估报告；Config 编辑配置） |
| `t` | 重试选中的 blocked/cancelled/skipped 任务 |
| `x` | 取消选中的任务（运行中会中断 worker） |
| `l` | 读取选中任务证据日志 |
| `m` | 展开/折叠 Live 时间线工具调用详情 |
| `g` | Live 加载更早会话消息 |
| `a` / `d` | 批准 / 拒绝选中的审批 |
| `c` / `b` | 确认选中通知 / 确认全部通知 |
| `p` / `u` / `z` | 暂停 autonomy / 恢复 autonomy / 重置 autonomy 运行态 |
| `h` / `s` / `y` | 暂停 / 停止 / 启用**当前项目** workloop 开关 |
| `shift+h` / `shift+s` / `shift+y` | 暂停 / 停止 / 启用**全局** workloop 开关 |
| `o` | 打开 Web 管理台 |
| `?` | 打开/关闭本使用说明帮助面板 |
| `esc` | 关闭帮助或返回上一界面 |

### 2.3 顶部状态解读

- 第一行 `workloop [状态] tick ready · <directory>`：`tick ready` 表示最近一次刷新完成，`[paused]` / `[suspended]` 等才是运行态；第一行右上角显示 workloop 开关生效状态（`▶ enabled` / `⏸ paused` / `■ stopped`）。
- 生效开关规则：`stopped > paused > enabled`，由**全局、项目、环境变量**共同取最严格者。
  - `paused`：不派发新任务、不自动补货，运行中 worker 允许收尾；
  - `stopped`：立即中断运行中 worker 并把任务退回 `pending`。
- `suspended` 表示 autonomy 无候选/SAFE 后等待用户指令；新增用户任务会自动唤醒。
- 若顶部显示 `paused`：按 `shift+y` 启用全局（当前全局为 paused 时仅按 `y` 启用本项目不会生效）。
- 若显示 `suspended`：按 `u` 恢复 autonomy，或 `z` 重置运行态。

## 3. Web 管理台使用说明

入口：TUI 按 `o`；或命令行 `opencode workloop open`；默认地址 `http://127.0.0.1:49375`（可用 `workloopPort` 配置或 `OPENCODE_WORKLOOP_PORT` 覆盖）；也可通过 `opencode serve` 的同源 `/workloop` 反代访问。

- 仅绑定本机 loopback；写请求必须带页面注入的 CSRF token（`X-WL-CSRF`）并校验 loopback `Origin`；危险动作二次确认并写审计。
- 主服务离线时只读降级，不伪造操作成功。
- 页面能力与 TUI 对等：项目选择/统计、Workloop 开关与自主循环控制、任务列表/DAG 与新建/编辑/重试/取消、实时会话时间线、审批/通知、事件/审计/指标、配置编辑、评估报告、使用说明弹窗。
- **Web 快捷键**：`?` 打开/关闭使用说明；`Esc` 关闭弹窗；其余按钮/表单可直接点击操作。

### 3.1 实时会话时间线

- 数据经主 server API/events SSE 读取，不把会话内容复制进 `harness.db`。
- 工具调用默认折叠摘要，可展开查看脱敏后的输入/输出/错误；长文本截断可展开；支持流式增量、历史分页、自动滚动/暂停。
- “本机查看原文”需要二次确认并写审计。

## 4. 数据与安全边界

- 唯一真源是独立 `harness.db`（`<global.data>/harness/harness.db`），与官方 OpenCode 数据库完全解耦。
- 项目相关内容唯一真源是 `<global.data>/files/memory/projects/<project>/harness/`；旧 `<project>/.ai/` 仅只读回退，不迁移不双写。
- 不向项目目录写运行态，不修改官方 DB schema，不复制会话正文到 harness.db。
- 经验教训投影 `harness/experience/lessons.md` 由 DB 自动生成，带 generated/id/hash，请勿手改。

## 5. 快速排障

| 现象 | 处理 |
|---|---|
| 顶部 `paused`，任务不派发 | `shift+y` 启用全局（或 `opencode workloop control --mode enabled --global`）；只跑当前项目时再单独暂停其他项目 |
| 顶部 `suspended` | `u` 恢复 autonomy 或 `z` 重置；或新增用户任务后自动唤醒 |
| 停止后任务退回 pending | 停止是安全退回，重新用 `y` / `shift+y` 启用即可继续 |
| 服务重启后任务仍在 running | 新实例检测 `monitorOwner` 变更后自动同会话断点续作，并在 monitor 页签/通知中显示 reentry resume；无进展会被看门狗干预 |
| 实时会话为空 | 检查主 server 是否在线、项目是否有 worker 会话；按 `r` 刷新 |

## 6. 相关文档

- `docs/design/workloop-service.md`：Web 管理台、实时会话与开关设计
- `docs/design/workloop-scheduler-engine.md`：调度引擎设计
- `docs/design/evaluation-system.md`：评估体系
- `packages/harness/README.md`：原生 harness 实现说明
