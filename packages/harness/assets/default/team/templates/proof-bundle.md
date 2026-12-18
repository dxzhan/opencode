# Proof Bundle（worker/verifier 交付模板，默认 ≤4KB）

- Task / 角色 / Branch / Worktree / Base commit：
- 结论状态：`done | partial | blocked | failed | unknown`（不得用 done 掩盖未验证）
- 改动摘要（文件:行号 + 为什么；不贴大段 diff）：
- 实际验证命令与退出码（受影响测试集 + 全量相关检查；含失败/跳过原因）：
- 证据指针（日志/报告/artifacts 路径 + hash 若适用）：
- 风险/兼容/回滚方式：
- 未覆盖项 / 需要 lead 或其他角色裁决项：
- 外部来源（如有，含证据等级；无则写无）：
