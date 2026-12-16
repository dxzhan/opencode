# script-first-by-default

- **固化载体**：`~/.ai/scripts/ledger.sh`（台账行操作；同族：`~/.ai/scripts/event-add.sh` / `~/.ai/scripts/talk-log.sh` / `~/.ai/gates/check-freshness.sh --sync`）
- **形态**：模型手写"固定逻辑"——拼 JSON、算时间戳、按 ID 在长文件里找行、复制表格格式、逐项校验
- **判据缺失**：没有"这件事该不该交给脚本"的判断点，于是每次都顺手手写
- **后果**：token 花在搬运上；且这类手写**正确性依赖当次注意力**
  （漏一个转义、多一个竖线、错一个顺序 ⇒ 文件坏掉或台账错位，还很难被发现）
- **scope**: 全局（不限于文档——代码、构建、发布、校验同理）

## 判据

**换个人来做，结果是否唯一？**

- 唯一 ⇒ **MUST 脚本**（可复现、可审计、可反向样本证伪）
- 不唯一 ⇒ 模型写（判断、取舍、措辞、结构设计）

推论：模型 SHOULD 把 token 花在第二类。**每多做一次第一类，就多一次犯错机会与一次浪费。**

## 反面清单

| 做法 | 为什么不行 |
|---|---|
| 现场写 10 行 python 拼 jsonl | 转义/时间格式/首行 boot 都是固定逻辑，手写等于每次重新实现一遍 |
| 通读 120KB 台账找一行 | 一条状态变更花掉约 3 万 token，还容易被无关内容带走注意力 |
| 工具每次回显整份文件"方便核对" | 省下的手写成本又被输出吃回去 |
| 写脚本但不带 `--self-test` | 把"模型可能错"换成"脚本可能恒真"，更糟 |
| **"脚本还不会"⇒ 这次手工做** | 手工每次都在赌注意力，经验不沉淀；正确动作是**先改脚本再用脚本**——"不会"是要修的缺陷，不是免责理由 |
| 把"需要判断的事"也硬塞进脚本 | 脚本猜一个最接近的结果 = 假绿，比不做更危险（拿不准 MUST 报错） |

## 正例

- `~/.ai/scripts/ledger.sh`：`status` 只改状态列（含 `\|` 转义保护）、`move` 遇到"多行附录"**拒绝**而不是静默丢内容
- `~/.ai/scripts/event-add.sh`：boot 行、uuid、带时区 ISO、JSON 转义全包，模型只给 kind/summary/detail
- 两者都带 `--self-test`（正向 + 反向样本），实测 8 条 / 5 条全按预期

## 关联

- 边界与已/未脚本化清单：`~/.ai/harness/topics/mechanization-boundary.md`
- 重复验证的固化：`~/.ai/memory/feedback/mechanize-repeated-verification.md`
- 载体审计（新卡片必须声明载体）：`~/.ai/gates/check-mechanization.sh`
