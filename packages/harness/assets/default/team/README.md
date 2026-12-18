# Team 体系（评审 + 实施 worker + 验证）

> 目标：把多专家从「几个角色提示词」变成可发布、可初始化/升级的团队协议：
> **通用规范（shared）→ 角色（agents/team roles）→ 专项（specialties/项目 harness）**，
> 团队里既能跑评审专家，也能按专长派实施 worker；所有角色在独立 worktree 中隔离工作，
> 共享证据与成本纪律控制幻觉和 token 浪费。

## 固定目录

```
~/.ai/
├── shared/contract.md                            # 名称/角色ID/枚举/共识/文档保鲜统一契约（唯一权威）
├── shared/reviewer-duty.md / reviewer-brief.md    # 通用强制动作（唯一原文/受检摘要）
├── agents/*.md                                    # OpenCode 可调度角色（6 评审专家）
├── specialties/{languages,frameworks,projects}    # 语言/框架/项目专项（项目实例落项目 harness）
├── skills/{review-panel,review-researcher,evaluation,team}/SKILL.md
└── team/
    ├── README.md（本文件）
    ├── roles/{lead,reviewer,worker,verifier,researcher}.md
    ├── templates/{ownership,worktree-brief,proof-bundle,token-budget}.md
    └── scripts/review-worktree.sh
```

项目专项真源：`<global.data>/files/memory/projects/<project>/harness/specialties/<name>.md`；
旧 `<project>/.ai/specialties/<name>.md` 只读回退。

## 角色与权限

| 角色 | 职责 | 写权限 | 独立上下文/worktree |
|---|---|---|---|
| `lead`（主持人） | 冻结 base、拆分任务、建 owner/worktree、路由角色、裁决去重、收敛、唯一合并清理 | 集成主线 + evidence 文档 | 主控 |
| `researcher` | 外部最佳实践检索与来源分级 | 只写研究报告 | 是（只读代码） |
| `reviewer`（6 专家） | 按独占维度独立评审 | **只读** | 是（各自 frozen base 的 detached worktree） |
| `worker` | 按语言/框架/项目专项实施具体任务 | 仅自己 branch/worktree 的 ownership 范围 | 是（一 branch + 一 worktree） |
| `verifier` | 独立复验 finding/claim，尝试证伪，跑确定性门禁 | **只读**（可复跑测试） | 是（fresh context；尽量不同模型/供应商） |

## 引用链（禁止复制导致漂移）

1. 每个团队角色/评审研究员 prompt = `shared/reviewer-brief.md` 摘要 + 角色职责（`team/roles/*` 或 `agents/*`）
   + 本项目相关专项（`specialties/` 命中项）+ 分配到的切片/证据指针。需要细节再指路 `shared/reviewer-duty.md`。
2. `skills/review-panel` 负责评审编排；`skills/review-researcher` 提供来源分级；
   `skills/evaluation` 提供评分/去偏/校准；`skills/team` 负责团队 orchestration（含 worker）。
3. 项目 `STACKS.md` 决定加载语言/框架专项；项目 harness `specialties/` 覆盖全局专项；
   未命中须记录「专项未覆盖」。

## 隔离与并行原则

1. **冻结 base commit** 与范围/diff；开始后主线漂移只重基线不偷换评审对象。
2. **每个评审者一个只读 detached worktree**：`bash ~/.ai/team/scripts/review-worktree.sh create <round-dir> <role> <base>`；
   评审者不共享工作树、不看其他评审报告，防止文件污染与从众锚定；结束由 lead `remove`+`prune` 清理。
3. **每个 worker 一个 branch + worktree + ownership**：文件/资源有唯一 owner；共享文件串行或指定 owner；
   端口/数据库/临时目录/缓存隔离；只有 lead 可合并；worker 不 push。
4. **WIP 上限按评审容量定**，不是能开多少 session 就开多少；待审 diff 积压说明并行过度。
5. **失败/中断清理**：worktree、进程、临时文件在成功/失败/中断都清理；证据摘要落盘不作为垃圾保留。

## 反幻觉与成本硬约束

- 通用规范见 `~/.ai/shared/reviewer-duty.md`（含 evidence/反例/来源等级/未知三态/prompt-injection/claim 状态封闭集）。
- 每条结论绑定 `文件:行号` 或符号 + 可复跑命令/来源；没查证写 `UNKNOWN`，不得编造输出/引用/stars/引用数。
- 评审者默认 ≤4KB（硬上限 8KB）finding-only，不回抄正文/transcript；lead 裁决只留 summary+指针。
- 按风险路由 specialist，跳过的维度与理由进覆盖台账；总预算写在 `templates/token-budget.md`，
  超限停止扩展并缩范围；评审模型档位与 token/cost 记入 dispatch-log。
- 评估/评分遵循 `evaluation` skill：绝对 rubric、盲测无序、无历史分数锚定、记录评分一致性与不确定性，
  verdict 由固定规则得出，不以模型票数替代判据。

## 文档产出与保鲜联动（唯一入口）

- 团队所有文档产出（ownership/worktree-brief/proof-bundle/token-budget、dispatch-log、评审报告/历史/证据、
  研究/评估报告、规格/决策）均经 `~/.ai/skills/doc-freshness/SKILL.md`：核实正文 →
  `bash ~/.ai/gates/check-freshness.sh --sync` → 无参数门禁 0；只追加型 evidence/台账可按规则标 `ledger`。
- 名称/枚举/结果值一律引用 `~/.ai/shared/contract.md`；全局要求/约束/裁决由 lead 统筹共识并只落一份权威源，
  禁止重复定义、近义别名或多口径并存；未决标 `UNKNOWN` + owner。

## 初始化与部署

- 本目录全部随 `packages/harness/assets/default/` 打包进 workloop 默认 bundle；
  目标机器无 `~/.ai` 时初始化，已有 `~/.ai` 时按 manifest 三向合并（缺失补/未改升级/用户改冲突 pending），
  升级前自动备份，可回滚。
