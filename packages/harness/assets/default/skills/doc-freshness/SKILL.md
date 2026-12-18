---
name: doc-freshness
description: 文档保鲜体系：所有设计/规则/使用文档的新建、修改、删除、继续使用都由本 skill 唯一统筹（登记 → 核实 → 同步 → 门禁判定），其他 skill 产出文档也必须经本 skill 登记。Use when the user asks whether documentation is stale, wants to add/rename/delete a doc, needs a doc registered, or checks doc sync before archiving/closure. Examples: "文档保鲜检查", "新增了文档要登记", "这个文档还准吗", "删掉这个文档顺便把登记迁出", "收尾文档同步做了没"
---

# 文档保鲜体系（Doc Freshness）

> **本文件是「文档生命周期怎么管」的唯一入口。** 受管目录规则、类别默认值、超期阈值
> 全部在门禁脚本里（单源）；此处**只写怎么用、什么时候必须用**，MUST NOT 复写数字与清单。
>
> **唯一统筹**：任何文档的**新建 / 修改 / 改名 / 删除**，以及「继续把某文档当依据」的判定，
> 都必须经过本 skill 的四步（§2）。其他 skill 若产出文档，MUST 调用本 skill 的登记流程
> （在它自己的 SKILL.md 里声明 `- **文档产出**：via doc-freshness`），**MUST NOT** 另建一套登记格式。

- **文档产出**：via doc-freshness（本 skill 自身即登记流程的入口，回归自身）

## 1. 为什么不能靠提示词

文档会过期，但**读起来仍像在生效**——陈旧的正确文本比缺失文本更危险。
而"记得同步文档"是纯提示词约束：上下文一长就丢、压缩后彻底消失、无法审计。
故本体系的所有判据都落在 `~/.ai/gates/check-freshness.sh` 上：**退出码说了算**。

## 2. 四步（新建 / 修改 / 删除 都走它）

```
① 登记  —— 新建文档后跑 `check-freshness.sh --sync`；表里出现该行（路径/类别/核实日/内容哈希）
           删除或改名后同样跑 --sync（旧行 MUST 迁出，否则判红）
② 核实  —— 打开文档，对照现实逐条核对（不是改字符串！）；有断言不符就改正文
③ 同步  —— 核实过之后再跑 `--sync`：它把「内容哈希 + 核实日期」更新为今天，并逐条打印
           ～重新核实 xxx（这份打印就是留痕：本轮到底核实了哪些文档）
④ 判据  —— 跑 `check-freshness.sh`（无参数）：0 = 通过。收尾以它为门，不以自觉为门
```

顺序不可颠倒：**先核实再 `--sync`**。反了就是「为了让门禁变绿而刷新日期」——
那是把判据替换成仪式（core-rules §一：判据先于结论）。

## 3. 判据（门禁在管什么）

| 判据 | 抓的失效 | 为什么是它 |
|---|---|---|
| A 登记行必须可解析 | 删除/改名后登记未迁出 | 否则"删掉的文档"在体系里仍挂着，读者按图索骥找不到 |
| B 受管集合 ⊆ 登记表 | **新建文档没登记**（孤儿文档） | 孤儿文档不得作为工作依据；不登记等于给门禁开幸存者通道 |
| C 内容哈希与登记一致 | **改了文档没重新核实** | 用哈希而非 mtime：mtime 在裸 checkout / CI 上等于检出时间，会判成"全都改过"（假红） |
| D 事实型（`living`/`env-state`）正文带核实时间且与登记一致 | 两处数字各写各的 | 单一事实源不允许有两个副本 |
| E 超期提醒 | 长期没人复核 | 提醒不失败——核实是人的动作，不是日历的 |
| F 每个 SKILL.md 声明 `文档产出` | 其他 skill 绕开本体系自建登记 | 唯一统筹要可判定，否则只是口号 |

## 4. 类别（决定"多严"）

- `living` / `env-state`（事实型）：**必须**带核实时间（`最后核实：YYYY-MM-DD` /
  `last_verified:` / `核实于`），且与登记表一致，并参与超期提醒。
- `rule` / `design` / `usage`（交付型）：要求登记 + 改了须同步；不断言"多久没过期"。
- `ledger`（追加型台账）：只要求登记（内容本来就天天变，哈希判定只会制造噪声）。
- `undelivered`：显式声明"本项目不交付此文档"，路径不必存在（堵"不写文件即门禁过"）。

类别默认值由门禁按路径给出；要覆写就改登记表那一行（并说明理由）。

## 5. 与其他 skill / 机制的分工

- **其他 skill 产出文档**：MUST 在产出后调用本流程（`--sync` 登记 + 核实），
  并在自己的 SKILL.md 声明 `- **文档产出**：via doc-freshness`。
  不产出文档的写 `none`。这条由判据 F 机械判定。
- **评审/团队/评估体系联动**：`review-panel` 的 `review-history.md`/`evidence/<round>/**`/研究摘要、
  `team` 的 ownership/worktree-brief/proof-bundle/token-budget 与 dispatch-log、`evaluation` 的报告/基线/评分表、
  以及 `shared/`/`team/`/`specialties/` 新资产，均为受管文档产出：按现实核实正文后同一轮 `--sync` 登记，
  只追加 evidence/台账可在项目登记表标 `ledger`；不得另建平行登记或只改日期过门禁。
- **收尾全清单**（测试 → 文档 → 提炼 → 索引）：`~/.ai/harness/closure.md`；
  本 skill 管其中「文档」的登记与保鲜。
- **living 双视图**（需求/设计在项目内的落点）：`~/.ai/harness/openspec-native.md`。
- **体量膨胀治理**（文档变大后的拆分与迁出）：`~/.ai/skills/pending-improvements/SKILL.md`。
- **引用是否可解析**：`~/.ai/gates/check-refs.sh`（本体系管"登记与新鲜"，它管"路径存在"）。
- **登记表位置**：全局 `~/.ai/doc-registry.tsv`，项目 `<项目>/docs/doc-registry.tsv`。
  项目表**放在仓内**（不是 `.ai/`）：这样 CI 与裸 checkout 也能判定，`.ai/` 的 gitignore 边界不牵连文档保鲜。
  某侧无法判定时，门禁会打印范围披露行（`— 先决缺失…` / `项目侧未检测到…`），**不冒充全绿**。

## 6. 何时不该用

- 已冻结的归档/快照（受管规则已把 `archive/`、`bak/`、`sessions/`、`daily/` 排除）
- 不承载事实断言的纯叙述（无状态声明可核）——这类写 `usage` 即可，不要求核实时间

## 7. 可粘贴提示词

### 7.1 收尾文档同步
```
1. 列出本轮新建/修改/删除的文档
2. 逐份对照现实核实正文（不是改日期）
3. 跑 bash ~/.ai/gates/check-freshness.sh --sync，贴出 +/~/- 三类明细
4. 跑 bash ~/.ai/gates/check-freshness.sh，贴退出码与最后一行
```

### 7.2 保鲜体检
```
跑 bash ~/.ai/gates/check-freshness.sh；对每个失败项给出：
现状（≤3 行）→ 需要核实什么 → 改正文还是改登记。
MUST NOT 为过门禁而只跑 --sync —— 那是把核实替换成刷新。
```
