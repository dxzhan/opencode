# Worktree Brief（派发给 reviewer/worker 的最小上下文）

- 角色：`<agent/team role>`；任务：`<一句话目标>`
- Base commit（冻结）：`<sha>`；diff/范围：`<base..head 或 paths>`；图谱状态：`graph=ready|stale|unavailable @ <indexed_at>`
- 独立 worktree：`<path>`（reviewer 只读 detached；worker 仅写本 branch）
- 专项（按命中加载，未命中写"未覆盖"）：
  - 项目：`<项目 harness specialties/*.md 或 N/A>`
  - 语言：`~/.ai/specialties/languages/<lang>.md`
  - 框架：`~/.ai/specialties/frameworks/<fw>.md`
- 共享规范：只内联 `~/.ai/shared/reviewer-brief.md` 摘要；细节回读 `reviewer-duty.md`
- 分配切片（只读这些）：`<paths/q-list/符号列表>`
- 允许操作 / 禁止操作：`<只读 | 仅写 ownership 文件 | 禁止 push/merge/跑网络/改配置...>`
- 必须运行的检查（若适用）：`<command>`，记录真实退出码
- 预算：读入 ≤`<KB/tokens>`；产出 ≤`<KB>`；最大轮次/超时 `<N/min>`
- 交付：finding-only 或 proof bundle（`~/.ai/team/templates/proof-bundle.md`）+ 未覆盖项 + 证据指针
