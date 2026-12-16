# 卡片：子代理模型选择（free 优先，额度不足回落 DeepSeek V4.1 Flash）

来源：2026-11-26 用户明确指令——「子代理优先用 free 模型，如果 free 模型额度不够了，
就用 DeepSeek V4.1 Flash 1017」。同日实测：未显式指定 model 的子代理落到按量计费的
OpenCode Models 通道，日志报 `Insufficient balance` + `Timed out waiting for response
headers`，表现为派发后长时间无回执。

## 规则（封闭顺序）

1. 子代理默认用 **`opencode-go/hy4-flash-free`**（本项目 provider 的 free 模型，成本 0；
   无 max 变体，effort 记 default）。
2. 该模型额度不足 / 派发返回 quota、rate-limit、transport timeout、连续无回执时，
   **回落 `opencode-go/deepseek-v4.1-flash`**（用户点名的 DeepSeek V4.1 Flash 1017）。
3. 每次派发 MUST 在当轮评审证据目录的派发记录（`<项目>/docs/reviews/evidence/<轮>/dispatch-log.md`）
   记 `model=<provider/id#variant>`；缺记 = 未证明。
4. MUST NOT 回落到未点名的付费模型；MUST NOT 在 free 额度不足时无限重试 free。

## 推理档位（与模型选择同等重要）

- **评审角色**（critic/architect/QA/senior/PM）：按 `~/.ai/harness/LLM.md §五` 取**最高可用档**；
  free 模型没有高档时如实记 `effort=default`，不因省 token 降档。
- **`dev-worker` 执行已评审的 tasks/OpenSpec 提案**：用**低档**（`low`，无则 `minimal`，再无可选
  `none`）。2026-11-26 用户指令：方案已锁定，执行只需照做并留证，高思考度只烧 token。
- 每次派发 MUST 记 `model=` 与 `effort=`；缺记 = 未证明。

## 反面清单

- ❌ 不写 model 让平台默认选（2026-11-26 实测落到无余额通道）。
- ❌ free 超时后仍反复重试 free（浪费 6–8 分钟/次）。
- ❌ 回落付费模型但不留痕，或回落到非 DeepSeek 的模型（违反用户指定）。

## 机械可判定

- dispatch-log 的 model 字段可 grep 校验；
- 「free 失败→DeepSeek」的顺序可从 dispatch-log 的两次记录复现；
- 本卡片由 `~/.ai/gates/check-mechanization.sh` 校验「固化载体」行。

- **固化载体**：prompt-only（理由：模型与档位选择发生在工具调用层，当前没有可读的
  调用日志契约可供门禁判定；只能要求派发记录写 `model=` / `effort=` 并由复核者人工比对，
  MUST NOT 声称已有机械判据）。
