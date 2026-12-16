# 卡片：subagent 派发必须有超时看门狗（机械判据）

来源：2026-11-25/26 W20/W21 归档前评审，QA 角色首派 + 串行重试均
`Timed out waiting for response headers`（无产物），期间会话被动停住、
无任何可机械判定的「多久算失败」。同时 architect/PM 首派也超时、重试才成功。

症状：
- 派发后只能等后台通知；若端点卡住，没有超时点时、没有落盘证据、没有降级路径。
- 「已派发」容易被写进 dispatch-log 当作「已评审」，污染覆盖矩阵与归档判据。

机械判据（已实现）：
- 工具：`~/.ai/scripts/subagent-watchdog.sh`（`--self-test` 正控 + 反向样本全绿）。
- 用法：每次派发同时后台启动
  `bash ~/.ai/scripts/subagent-watchdog.sh --dir <evidence轮目录> --role <角色名> --timeout-min <N>`。
- 封闭退出码：0 = `<role>.md` 已落盘；2 = 超时并写 `<role>.TIMEOUT`；3 = 存在 `<role>.FAILED`；1 = 参数错。
- 同角色重试 MUST 传 `--expect <原角色>.md`：2026-11-26 QA 重试成功但看门狗把重试角色名
  当成回执文件名 ⇒ 误落 TIMEOUT。脚本已加 `--expect` 与自检正控，skill 已同步。
- 心跳：≤60s 打印 `[hb]`，满足长任务可核验心跳判据。

## 自动拉起与断点续作（2026-11-26 补）

- 派发前写检查点：`subagent-checkpoint.sh --dir <轮目录> --role <角色> --session <ses>
  --reset`，落盘 `session/attempt/prompt`。
- 看门狗加 `--max-attempts N`：超时且 attempt < N ⇒ 写 `<role>.RELAUNCH`、退出 **4**；
  宿主 MUST 用**同一 sessionID** 发「继续/断点续作」提示，MUST NOT 新建会话重头再来。
- 达到上限才写 `<role>.TIMEOUT`、退出 2 ⇒ 记未覆盖，停止等待。
- 机械判据：自检含 0/2/3/4 四个退出码 + RELAUNCH/TIMEOUT 文件存在性；
  拉起链可从 `<role>.attempt` 与 `<role>.RELAUNCH` 逐次复现。

反面清单：
- ❌ 只写「派发后等待回执」的提示词条款（无脚本 = 无防护）。
- ❌ 超时后无限重试（浪费 + 隐藏问题）。
- ❌ 把未回执角色计为「已覆盖」或据此归档。
- ❌ 用「grep 日志里有没有派发行」当回执证据。

接线：`~/.ai/skills/review-panel/SKILL.md` 执行流程第 2 步已写入 MUST；
门禁 `~/.ai/gates/check-subagent-watchdog.sh` 校验脚本可运行与接线证据（含反向样本）。

- **固化载体**：`~/.ai/scripts/subagent-watchdog.sh`（封闭退出码 0/2/3/1 + 心跳） +
  `~/.ai/gates/check-subagent-watchdog.sh`（自检正反样本 + review-panel 接线证据） +
  项目侧 `scripts/run-all-gates.sh` 的 A 段经 `~/.ai/scripts/setup.sh --check` 调用全局门禁。
