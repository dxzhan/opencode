# agent-file-is-not-a-subagent

- **形态**：写了 `~/.config/opencode/agent/<name>.md`，frontmatter 合法，
  但**该 agent 不在 Task 工具的可调 `subagent_type` 集合里** → 永远调不起来
- **来源**：2026-09-29 首次真实跑多专家评审时发现。`~/.config/opencode/_archive/harness-keeper.withdrawn-20260929.md` 存在、
  `~/.ai/gates/check-assets.sh` 报"可加载"，但 Task 工具的 subagent 列表里没有它
- **判据缺失**："文件存在 + frontmatter 合法"被当成了"可用"
- **后果**：**比没有还糟** —— 编排文档里写了派它，模型照做，调用失败，
  整个评审轮次少一个角色而无人察觉（因为"派了就算做了"）
- **scope**: 全局
- **治理落点**：`~/.ai/gates/check-assets.sh`（可调度性提醒）+ 首次真实运行验证

## 判别：三类"写了但没用"

| 形态 | frontmatter 检查 | 可调度 | 接线证据 |
|---|---|---|---|
| 门禁脚本存在 | ✅ 通过 | ✅ 可执行 | ❌ 无调用方 |
| skill 定义存在 | ✅ 通过 | ❌ 不在可调列表 | — |
| agent 定义存在 | ✅ 通过 | ❌ 不在 subagent 列表 | — |

**共同点**：所有"存在性"检查都通过，**但它没有产生任何效果**。

## 反面清单

| 做法 | 为什么不行 |
|---|---|
| 用"文件存在 + 格式合法"判断可用 | 存在 ≠ 可用。本 case frontmatter 完全合法 |
| 只做静态检查就宣称"已接入" | 必须**真跑一次**才能证明接线 |
| 在编排文档里写"派 X 角色"而不验证 X 可调 | 派不出去的那一轮，评审看起来仍然"完成" |

## 正例

- **定义 → 静态检查 → 真实调用** 三段都要过，缺一段就是没接入
- 首次新增 agent/skill/gate，MUST 跑一次真实调用并贴输出

## 关联
- `gate-must-be-wired`：只写不接入 = 不存在
- `gate-strength-needs-adversarial-sample`：接入了也要证明能拒
- `core-rules §三`「模型可见 ⟺ 记录」：不可调度的 agent 在 prompt 里"存在"但不起作用
