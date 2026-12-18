# Ownership Manifest（每轮团队任务必填，lead 维护）

| Task | Owner 角色/worker | Branch | Worktree（固定路径） | 主责文件/目录 | 可读范围 | 禁止编辑 |
|---|---|---|---|---|---|---|
| T1 | `<role>` | `team/T1-<role>` | `<round>/worktrees/T1-<role>` | `<path/**>` | `<...>` | `<lockfile/schema/...>` |
| T2 | `<role>` | `team/T2-<role>` | `<round>/worktrees/T2-<role>` | `<...>` | `<...>` | `<...>` |

## 共享资源隔离

- 端口/数据库/缓存/临时目录/构建产物：每 worktree 独立命名；列出分配值。
- 契约/接口/schema/lockfile：唯一 owner 或显式串行依赖（写 `dependsOn`）。

## 合并与清理规则

- 唯一集成者：lead；worker/reviewer 不得 push/merge/删除他人 worktree。
- 完成/放弃/中断均清理 worktree（保留 proof bundle/摘要）；清理命令与结果记录。
