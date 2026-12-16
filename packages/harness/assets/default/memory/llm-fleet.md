# llm-fleet.md — 本机可用的模型端点（环境事实，非判据）

> **性质**：随机器变化。**不是** harness 的一部分，不参与跨项目继承。
> 换机器、换账号就失效 —— 因此 MUST NOT 把这里的结论上浮到 `~/.ai/harness/`。
> 判据见 `~/.ai/harness/LLM.md`；栈级形态见 `~/.ai/stacks/llm-integration/STACK.md`。

> **最后核实**：2026-09-29（读 opencode 配置 `~/.config/opencode/opencode.json`，未调用端点）
> **核实方式**：只读该配置，未调用任一端点。**模型是否在线、上下文是否真为 256k，未经实测。**

## 后端

| 项 | 值 |
|---|---|
| provider | `modelscope` |
| endpoint | `https://api-inference.modelscope.cn/v1` |
| 本地权重 | **无** —— 未配置任何本地模型 |
| 云端 | 有 —— 云端推理按需付费，`llm-integration` STACK 要求显式授权 |

## 已配置模型

| 模型 | 标称上下文 | 定位 |
|---|---|---|
| `zai-org/GLM-5` | 256k | 通用主力 |
| `MiniMax-M2.5` | 256k | 长文/推理备选 |
| `moonshotai/Kimi-K2.5` | 256k | 长上下文备选 |
| `Qwen/Qwen3.5-397B-A17B` | 256k | 中文与工具调用备选 |
| `zai-org/GLM-4.7-Flash` | 256k | 低成本档 |

## 纪律

- **未实测的标称值 MUST NOT 写成"已支持"** —— 上表是配置里写的，不是验过的
- **本地优先的默认**：无本地模型时，本地类需求 MUST 显式降级或显式走云端授权，**MUST NOT 静默改走云端**
- 模型下线/换名时改本文件，**不改** `harness/LLM.md`
