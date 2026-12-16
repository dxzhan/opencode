# skill-description-is-the-only-trigger

- **形态**：skill 正文写得很好，但 `description` 写得抽象 → 永远不被触发
- **判据缺失**：`description` 是**唯一**进入系统提示的部分（正文只在触发后才读），
  但常被当成"一句话简介"来写，而不是"触发条件 + 可被说出口的原话"
- **后果**：能力存在、格式合法、门禁全绿，**但用户说"帮我评审一下"它不响**
  —— 与 `agent-file-is-not-a-subagent` 同构：存在 ≠ 可用
- **scope**: 全局
- **来源**：某 TS 项目的 skill 写法（description 全部是 `Use when... Examples: "..."`）

## 判别：description 写对了没有

**反例**（我写过的）：`...当需要判断"该不该做下一轮、下一轮做什么、什么时候停"时使用。`
→ 抽象，模型得靠语义猜测用户是否匹配。

**正例**（可采纳的模式）：
```
description: <做什么>. Use when <触发情形>. Examples: "<用户可能说出口的原话1>",
"<原话2>", "<原话3>".
```

**判据**：把 description 给一个**没读过正文**的人看，
他能否仅凭这一句判断"现在这个请求该不该用它"？不能 → 写得太抽象。

## 三要素

| 要素 | 作用 | 缺了会怎样 |
|---|---|---|
| 做什么 | 语义锚点 | 不知道它管什么 |
| Use when | 触发情形 | 找不到调用时机 |
| **Examples（用户原话）** | **直接匹配用户的表述** | **只能靠语义猜测命中率** |

**Examples 必须是用户真的会说的话**，不是功能名罗列。
❌ "Examples: 索引、状态查询"  ✅ "Examples: \"索引这个仓库\", \"重新分析\"" 

## 反面清单

| 做法 | 为什么不行 |
|---|---|
| description 只写"做什么" | 正文不会先被读 → 没有触发依据 |
| Examples 写成功能名 | 用户不会这样说 → 匹配不上 |
| description 超长 | 它常驻系统提示，每个 skill 都占额度 |
| 指望用户在 prompt 里点名 skill | 把负担转给用户 |

## 关联的形态（同一类问题）

- `agent-file-is-not-a-subagent`：文件存在 ≠ 可调度
- `mechanize-repeated-verification`：写了 ≠ 会执行

**共同点**：三者都是「静态检查全过，但能力实际为零」。

## 关联
- 资产可加载性门禁：`~/.ai/gates/check-assets.sh`
- 可调度性：`~/.ai/memory/feedback/agent-file-is-not-a-subagent.md`
