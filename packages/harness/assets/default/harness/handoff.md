# handoff.md — 中断写锚 / 恢复列进度（判断点 D2/D3 正文）

> **初版：单项目一手案例 [单样本]，第二项目复现后按 `layering.md` §三复核。**
> 判断点实例（项目裁决与验收用例 ID）由各项目裁决表承载，L1 不持项目路径与项目用例 ID；一手案例出处在对应项目层失效台账（去指针回迁 2026-10-01）。
> 锚文件格式与生命周期在 `~/.ai/SCHEMA.md` §四。
> 触发接线：项目 AGENTS 启动协议（读锚）+ `closure.md` §六（写锚）+ dev-loop SKILL（clock-in/out）。

## 为什么要独立成文件

进度在打断时丢失的失效已实测发生（[单样本]）：凭会话记忆恢复 → 内容漂移、已完成项被重做。
恢复载体 MUST 是持久锚，MUST NOT 是会话上下文或按日 session。

## D2 中断写锚

| 字段 | 内容 |
|---|---|
| 输入 | 锚文件存在性；锚 `^- \[ \]` 未闭计数；活跃 change tasks.md 未勾计数；中断栈状态 |
| 判据 | 触发事件（与锚状态无关）：(a) 用户消息引入新目标或切换话题；(b) 会话收尾（closure）；(c) context-hygiene 清理/上下文压缩前。事件可判定时按活跃状态分支：有活跃未完成工作（锚有未闭条目，或本会话正在推进某 change 且其 tasks.md 存在未勾项）→ `WRITE_SNAPSHOT`；无 → `NO_PENDING_TASK` |
| 输出（封闭集） | `WRITE_SNAPSHOT / NO_PENDING_TASK / UNKNOWN` —— 三值均可达：锚有未闭 → WRITE；任务已收尾后用户开新话题 → NO_PENDING；事件不可判定 → UNKNOWN → 按 `WRITE_SNAPSHOT` 走安全侧 |
| 禁止 | 判定 `WRITE_SNAPSHOT` 却未写/刷新锚即开始打断任务；锚内出现第二个 `## 权威进度` 块 |
| 判据缺失 | `UNKNOWN` → 按 `WRITE_SNAPSHOT`（廉价安全侧），该分支 MUST 由项目层在裁决表登记安全侧对应用例；锚不存在且无可判定活跃工作 → `NO_PENDING_TASK`（不建空锚） |
| 判据来源 | `grep -c '^## 权威进度' <锚>` == 1；`grep -c '^- \[ \]' <锚>`；`grep -cE '^- \[ \]' <活跃 change>/tasks.md` |

写锚 = **整体重写一次事务**：权威进度行现算（带读取时间戳）+ 条目 + 中断栈 push（ISO 时间戳，进行中唯一）+ `updated` 刷新。

## D3 恢复列进度

| 字段 | 内容 |
|---|---|
| 输入 | 锚（存在或不存在）；`## 权威进度` 节内 `- <path> N/M` 行；`grep -cE '^- \[x\]' <path>` 实测；tasks.md mtime 与锚 `updated` |
| 判据 | 任一：(a) 打断任务完成；(b) 用户说「继续/刚才做到哪」；(c) 启动协议读到锚有未闭条目 |
| 输出（封闭集） | `RECONCILED / STALE_FIXED / NO_SNAPSHOT / UNKNOWN`；在**恢复的同一回合**输出固定四段 `已完成 / 进行中 / 下一步 / 打断期间`（4 标签 MUST 全出现）并**随即执行**下一步动作；只输出四段不推进 = 空转 |
| 禁止 | 不列进度直接推进；引用锚内 N/M 而不现算 tasks 实测；多 path 只对账其一；输出模糊量词（大概/左右/差不多） |
| 判据缺失 | 无锚 → `NO_SNAPSHOT`（列活跃 change tasks.md 全部未勾项作顶替）；计数命令失败 → `UNKNOWN`（报告判据不可得，MUST NOT 填最接近值）；mtime 检测触发 → 先对账再推进（`STALE_FIXED`） |
| 判据来源 | `grep -cE '^- \[x\]' <path>`（real_x）；`grep -cE '^- \[[ x]\]' <path>`（real_t）；锚 `## 权威进度` 节行；`stat -c %Y <tasks.md>` vs 锚 `updated` |

对账后 MUST 回写锚（权威进度行现算值覆盖）；不一致以 tasks.md 实测为准；中断栈顶标已完成。

## 关联

- 模板：`decision-point-pattern.md`（六字段）
- 保留：`context-hygiene.md` §二 第三类保留项（锚不随清理删除）
- 收尾触发：`closure.md` §六
- 一手案例：[单样本]（完整记录在项目层失效台账，L1 不持项目路径）

## P263 状态载体单一源对账契约（L1，2026-12-01）

- `scripts/work-queue.sh snapshot --json` 能力契约：`{doing,todo,done,done_count}`（done 含 evidence；`done_count` 保留）；非法→rc3 + `work-queue: UNKNOWN`；**不硬编码所有项目都有**。
- handoff `--touch` **capability 探测**；无队列→**legacy + 披露 `queue_sync=none`**，不一律 UNKNOWN；**仅 L3 项目启用**。
- `source=change:<id>`（仅约束**新增**；grandfather；`non-change` 披露豁免；strip→字面→`archive/*-<id>`；不可解析→红/UNKNOWN）。
- `queue_sync: enabled|disabled`；`--no-queue-sync`→`disabled`→`anchor: UNKNOWN` rc3；仅 `--touch` 写。
- `state_hash` canonical（~/.ai/scripts/state-hash.sh）；排除 generated_at/updated/绝对路径/review markers/queue_sync；仅 change-sourced + tasks；**不自愈、不作完成判据**。
- canonical `← 下一步` 生成块内唯一；`NO_PENDING_TASK` 仅空队列；UNKNOWN rc3 + `*: UNKNOWN`；不输出 OK。
- `closure-state`（`change=`+`status`，无 `tasks=N/M`）节尾单一源；收尾对账门禁（**project-level `scripts/check-closure-state`**，P263 落地，非 L1 全局脚本）；P263 已落地。
