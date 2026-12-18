# Worktree 状态投影（DB 生成，勿手改）

- 项目：`{{project}}`
- 生成时间：`{{generatedAt}}`
- 记录数：`{{count}}`
- 真源：`harness.db` 的 `harness_worktree` 表；本文件由模板 `~/.ai/team/templates/worktree-state.md` + DB 记录确定性生成。
- 写权限：worker 仅写 ownership 范围；reviewer/verifier 为 `readonly-detached`；仅 lead/主流程合并。

| Task | Mode | Branch | Base | Ownership | Status | Worktree | Preserved |
|---|---|---|---|---|---|---|---|
{{rows}}

## 恢复与回滚

- 失败/中断/取消清理前先保存未提交改动为 `refs/harness-workloop/preserved/...` 与 patch 文件。
- 合并冲突自动 `merge --abort` 回滚主工作树；主工作树不残留半合并状态。
- 崩溃恢复清理未注册/终态孤儿 worktree；运行中任务重入保持原 worktree 断点续作。
