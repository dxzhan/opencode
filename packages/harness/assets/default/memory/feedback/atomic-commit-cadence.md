# 原子提交节奏（一能力一批 · 提交是闭环后的盖章）

> 门禁 `~/.ai/gates/check-commit-cadence.sh`（反向样本见 `~/.ai/gates/adversarial-samples.jsonl`）。
> **提交不是「改完了」，而是「这个能力闭环了」的验收动作**：前置没做完就提交 = 把未验收的状态写成事实。

## 一、为什么（2026-10-27 本项目实发）

三个能力（删除历史提示 / 回收站开关 / resume 降级修复）攒在同一工作区：`session.h`、
`sessionimpl.{h,cpp}`、`appcontroller.{h,cpp}`、`torrentscontroller.cpp` 被三者共同改动
⇒ 提交时只能按 hunk 拆（脆弱、可能拆出不可编译的中间态、`git status` 里也看不出哪个能力已完成）。
根因不是提交不够细，而是**把批次理解成「攒多个能力」**；反事实：一能力一批时每个提交的工作区只有自己的文件。

## 二、动作链（前置 → 提交 → 后置）

| # | 阶段 | 动作 | 完成判据（证据） |
|---|---|---|---|
| 1 | 测试 | 定向场景 + 本能力**全量一次**（W7） | 场景输出 + 全量汇总 0 失败 |
| 2 | 文档保鲜 | living 视图写核实时间、文档地图登记、内容与代码一致 | `<项目>/scripts/doc-lint.sh` 通过 |
| 3 | 归档 | change 合并进 specs 并移入 `archive/` | `openspec validate --strict` + 目录已归档 |
| 4 | 台账 | 本能力 P 条目迁出 `<项目>/.ai/agents/improvements-done.md`，代码锚一致 | `~/.ai/gates/check-followup-comments.sh` 通过 |
| 5 | 标记 | 本能力留下的 TODO 已带 P 编号并登记（或已清理） | 同上 |
| 6 | 翻译（**仅含 i18n 产物的项目**） | 可见文案 → lang / webui ts 同步 | 项目自带的 tsync 检查（示例：scripts/check-webui-tsync.sh；无 i18n 链路的项目此步不适用） |
| 7 | 门禁 | 项目聚合 + 相关全局门禁 | `<项目>/scripts/run-all-gates.sh` 通过（pre-commit 另有 doc-lint + 迁移链兜底） |
| — | **提交** | 最小原子单元（≤12 非生成物文件），信息写「改了什么 / 为什么 / 证据」 | 可独立回滚；一条 commit 只解释一件事 |
| 8 | 后置 | 工作区只剩刻意未提交项 | `git status` 自检（不得带下一个能力） |
| 9 | 后置 | 更新进度锚 + 代码图谱索引 | active-task 与索引已更新 |
| 10 | 后置 | 当日 jsonl 记 event（含 commit hash） | 日志有行且带 hash |
| 11 | 后置 | 向用户汇报 hash + 证据 + 未提交清单 | 汇报已发 |

**顺序不可颠倒**：测试 / 文档 / 归档 → 提交 → 干净工作区 → 下一个能力。

- **文档先于提交**：文档是代码的契约，提交后再补等于往提交里埋谎言；提交后发现不一致 ⇒
  在**下一次提交之前**修（它成为下一轮的前置项）。
- **归档先于提交**：归档才是「能力闭环」的判定；`openspec/`、`.ai/` 不入库，所以归档不产生
  提交内容，但 MUST 已完成——否则「提交了」会被误读成「能力已验收」。
- **后置未清就开下一个能力** ⇒ 立刻回到本次实发的交叉状态；这是唯一不可通融的顺序约束。
- **与 W7 的关系**：W7 的「批次」**就是**这里的「一个能力」（改 → 定向验证 → 全量一次 → 归档 → 提交）；
  MUST NOT 读成「攒几个能力再一起跑」——那正是不可拆交叉的制造机。

## 三、关联与保鲜（谁管谁：不重复、也不遗漏）

| 关联 | 载体 | 保鲜手段 |
|---|---|---|
| 代码标记 ⇄ 台账条目 | `TODO(...) ... [P<编号>]` ⇄ `<项目>/.ai/agents/pending-improvements.md` 的 `代码锚` | `~/.ai/gates/check-followup-comments.sh` 四判据 |
| 台账 ⇄ change | 台账 `linked_changes` 列 | `doc-lint` ③（双向） |
| change → specs | 归档时合并进 `<项目>/openspec/specs/` | `openspec archive` + `validate --strict` |
| 文档 live 视图 ← 代码 | 核实时间 + 内容 | `~/.ai/gates/check-freshness.sh` + `doc-lint` |
| 提交 → 以上全部 | commit hash 是它们共同的时间点 | 当日 jsonl event 记 hash |

## 四、规模预算与例外

- 单提交非生成物文件 ≤ **12**（生成物：`src/lang/`、`src/webui/www/translations/`）；确实不可拆（如批量改名）⇒ 提交信息写 `Atomic-Commit-Exempt: <理由>`（留痕式豁免）。
  该豁免**同样适用于并发度判据**：剩余任务被评审额度 / 上游回复 / 用户裁决阻塞时，硬红会逼人把未完成项藏起来；两处都要求理由非空（裸写标记不算留痕），且条目照常逐条列出。
- 用户明确要求并行或紧急修复 ⇒ 按其指令执行，但仍 MUST 逐个能力分别提交。

## 五、门禁与它的边界

`~/.ai/gates/check-commit-cadence.sh` 判两件：① 最近 24h 内**勾选内容有变化**且未完成的 change > 1 ⇒ 红（按 tasks.md 内容哈希判定，文件被机械重写不算；首次运行只在 `~/.ai/state/commit-cadence.json` 建基线、不判定；**带非空理由的 `Atomic-Commit-Exempt:` 可豁免，条目照常列出**）；**①的作用域已知局限（2026-11-03 实测）**：tasks.md 在 gitignore 的 `openspec/` 下永远进不了提交，故「勾选 churn」不可能造成它声称要防的「同一提交混两个能力源码」—— 根修需「change → 文件归属」声明（当前不存在），故先给留痕豁免。② HEAD 非生成物文件 > 12 且无豁免 ⇒ 红。

**如实边界**：它量不出「这一个提交是否只做了一件事」，也量不出「前置 2/3/4 是否真做完了」——那些分别由 doc-lint、openspec、跟进标记门禁各自把关；MUST NOT 用本门禁通过宣称提交已闭环。
