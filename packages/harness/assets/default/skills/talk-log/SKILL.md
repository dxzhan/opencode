---
name: talk-log
description: 在项目内逐条记录用户原话（时间戳倒序、相同内容只记一条），并按周自动归档到 archive/talk-<周一>.md。Use when the user asks to record what they said, to archive old conversation notes, or to check the talk log's ordering/duplication/archival state. Examples: "记录我说过的话", "归档上周的对话", "把这些话记进 talk.md", "talk 记录体检"
---

# 用户原话记录（Talk Log）

- **文档产出**：none

> 为什么是 `none`：talk 记录是**历史留痕**（"当时说过什么"），不承载"当前事实"，
> 由本 skill 的归档周期管理，不进文档保鲜登记——按核实时间判它新旧没有意义。

## 0. 数据在哪（每项目一份）

| 文件 | 内容 |
|---|---|
| `<项目>/.ai/memory/talk/talk.md` | 最新在上（时间戳**倒序**） |
| `<项目>/.ai/memory/talk/archive/talk-<周一>.md` | 一周一个文件，文件名 = 该周**周一**日期 |

机制（脚本 + 本 skill + 门禁）在 `~/.ai`；**数据留在各项目**——对话内容逐项目不同，机制全局相同。

## 1. 三条硬口径

1. **逐字原话**：正文是用户说的话，不改写、不摘要、不补写。
   会话上下文丢了的消息 **留空并说明**，MUST NOT 代写（代写就是伪造证据）。
2. **时间戳 = 记录时刻**，不是"当时说话的时刻"。工具不伪造历史时间；
   倒序保证最新在最上面，`check` 判据也是按这个数值判。
3. **相同内容只记一条**：`add` 命中已有条目（含归档里的）就**跳过**，
   并且**不更新旧条目的时间戳**（否则等于把"又说了一遍"伪装成"新的一句话"）。

## 2. 用法

```bash
# 记一条 —— 写入路径只需一次 shell 调用（推荐 stdin，多行安全）
printf '%s' "$USER_TEXT" | ~/.ai/scripts/talk-log.sh add --quiet   # → 一行：talk-log: + 或 =
~/.ai/scripts/talk-log.sh add --quiet "一句话"

~/.ai/scripts/talk-log.sh archive   # 把早于 7 天的条目按周归档（默认 7 天，TALK_ARCHIVE_DAYS 可改）
~/.ai/scripts/talk-log.sh check     # 判定：倒序 / 该归档是否已归档 / 归档文件名与周一致 / 重复
~/.ai/scripts/talk-log.sh list      # 打印条目时间与首行（**只在排障时用**）
```

### 2.1 写入 MUST NOT 读 talk.md（省 token）

判重、判序、是否需要归档，**全部由脚本内部完成**：`add` 会自己扫 `talk.md` 与全部归档，
模型不需要、也不应该为了这三点去 `cat` / `Read` 这个文件。

- 单条写入的固定输出：`talk-log: +`（记了）或 `talk-log: =（已记录过，跳过）`（去重命中）
- 批量补录：循环调用即可，每条输出约 12 字节，与文件长度无关
- 唯一需要读文件的情形：**排障**（`list`，每次 ≤ 条目数行）或用户明确要求通读

判断"是否已记录"**不要**靠读文件比对 —— 重复内容由 `add` 去重并回 `=`，
`check` 另有独立判据抓手工粘贴造成的重复。

归档规则：以**条目所在周的周一**为文件名；同一周的所有条目进同一个文件；
跨周条目出现在错误的归档文件里会被 `check` 判红（防手工搬运）。

## 3. 什么时候必须记

- 用户提出要求、纠正、裁决、给出边界（"不要 X"、"按这个方案"）——**决策类原话必须留**
- 用户复述同一要求（会被去重，不影响记录完整性）
- 不需要记：纯确认（"继续"、"好"）也只记一条（去重后），不需要逐次留痕

## 4. 判据（门禁在管什么）

`~/.ai/gates/check-talk-log.sh` 调 `talk-log.sh check`：

| 判据 | 抓的失效 |
|---|---|
| 时间戳倒序 | 手工插入导致的乱序 |
| 无早于 7 天的条目 | 该归档没归档（文件越长越难查） |
| 归档文件名是周一且内容落在该周 | 跨周错放（手工搬迁、时区错算） |
| 同一原话只出现一次 | 重复记录（含跨越 talk.md 与归档的重复） |

## 5. 与其他机制的分工

- **会话记忆**（教训/规则提炼）走 `.ai/memory/project/daily/*.jsonl` + `memory-evolution` 流程；
  本 skill 只解决"用户原话的长期留存与归档"，不替代记忆提炼。
- 文档保鲜（核实时间/登记）见 `~/.ai/skills/doc-freshness/SKILL.md`——talk 记录不参与其登记。
