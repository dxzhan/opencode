# SCHEMA.md — 全局记忆格式

> **格式不一致等于信息丢失**：解析不了的文件等于没写。

## 一、目录结构

```
~/.ai/
├── MEMORY.md                 本文件（索引）
├── SCHEMA.md                 格式契约
├── harness/                  L1 马具：与项目无关的骨架
│   ├── AGENTS.md             可移植入口（各工具 symlink 指向它）
│   ├── layering.md           三层作用域与冲突消解
│   ├── core-rules.md         跨栈铁律（MUST 条款，无叙事）
│   ├── LLM.md                模型能力契约 + 本机现状
│   ├── decision-point-pattern.md  判断点定义模板
│   ├── learning-routing.md   学习落点路由
│   └── closure.md            收尾闭环
├── stacks/                   L2 技术栈层
│   ├── REGISTRY.md
│   └── <stack>/STACK.md      必读 / 本项目相关 / 形态库
├── scripts/                  AI 自身的动作脚本（setup / handoff / long-run / verify-loop / sweep-tmp）
├── tools/                    多工具适配（文档；脚本在 scripts/）
│   ├── REGISTRY.md
│   └── LOADER-BEHAVIOR.md
├── shared/                   通用规范单一源（contract.md / reviewer-duty.md / reviewer-brief.md）
├── agents/                   工具特有的 subagent 定义（6 评审专家，含 security-reviewer）
├── skills/                   工具特有的 skill 定义（含 review-panel / evaluation / team / doc-freshness）
├── team/                     团队角色模板、proof/ownership/预算模板、worktree helper
├── specialties/              语言/框架/项目专项分层覆盖（项目实例在项目 harness specialties/）
└── memory/
    ├── feedback/*.md         行为卡片（跨栈）
    ├── reference/            通用技术参考
    │   ├── shared/
    │   └── <stack>/
    └── user/profile.md       用户画像
```

## 二、behavior 卡片（`memory/feedback/`）

每条一张卡。**卡片是形态与来源，MUST 条款在 `harness/core-rules.md`。两者 MUST NOT 重复。**

```markdown
---
name: <英文短名>
description: <一句话：这条防什么>
type: feedback
evidence: <A 官方文档或论文 | B 厂商官方 | C 技术媒体 | D 社区与个人经验 | X 仅本项目推导>
scope: global | <stack>
status: active | deprecated
origin: <可选：来源项目>
---

# <中文标题>
> **来源**：<可核查出处>
## 症状      在通用语境下它表现为什么 —— 不接受项目专有描述
## 根因
## 规则      一句话
## If-Then   IF … THEN …
## 为什么    不这么做会怎样 —— 说清具体后果
## 反面清单  ❌ 被禁止 / ✅ 正确
## 关联      core-rules.md §X / stacks/<s>/STACK.md / 其他卡片
```

**纪律**：
- MUST NOT 预造
- MUST NOT 把项目专有描述留在跨栈卡片的「症状」节 —— 应上浮具体表述、下沉项目表述
- 弃用 MUST 用 `status: deprecated` 保留并加 `superseded_by`，MUST NOT 直接删除

## 三、栈卡片（`stacks/<stack>/STACK.md`）

三节固定：
- **必读** — 该栈的通用 MUST 条款
- **本项目相关** — 只在该栈语境下成立的补充
- **形态库** — 指向 `memory/feedback/` 中该栈的卡片

## 四、项目层

项目层结构与判别见 `harness/layering.md` 与 `harness/learning-routing.md`。
项目 MUST 用 `<项目>/.ai/STACKS.md` 声明适用栈。

### 项目层锚文件：`<项目>/.ai/memory/active-task.md`（R7）

- **生命周期**：覆盖式、全文件仅此一份内容；**含 `^- [ ]` 未闭条目期间 MUST NOT 删除**，直至恢复记录关闭（D3 对账确认无未闭项）；过期 session 可删，锚不可（2026-10-01 R7 簇 5，覆盖 `~/.ai/SCHEMA.md` 原「session 过期即可删除」的语义边界）
- **唯一性判据**：`grep -c '^## 权威进度' <锚>` == 1（覆盖式 Edit，不 Append）
- **格式模板**（四节固定）：

```markdown
# active-task（覆盖式；含未闭条目期间 MUST NOT 删除）

updated: <ISO 时间戳>          ← 判断点 D2/D3 同事务写入
来源 session: <project>/.ai/memory/sessions/<date>.md

## 权威进度
- <path>/<change>/tasks.md N/M（读取于 YYYY-MM-DD HH:MM）   ← 可多行；N/M 为 checkpoint 声明，恢复时现算

## 条目
- [x] <已完成项>
- [ ] <未完成项> ← 下一步        ← 全文件 MUST 恰 1 行带「← 下一步」
- [ ] NS: <短期等待项>            ← 排除出对账分母
- [ ] P-xxx → 见 pending-improvements   ← 结构性项只留指针

## 中断栈
- <ISO> | <内容> | 状态: 进行中|已完成@<ISO>      ← 进行中 MUST 唯一
## 恢复记录
- （完成打断后回填：时间 + 四段输出结论）
```

- **判断点正文**：`harness/handoff.md`（D2 写锚 / D3 恢复四段）；触发接线在各项目 AGENTS 启动协议。

## 五、技术断言标注

- MUST 带 `文件:行号`
- **行号会漂移**，关键结论同时用**函数名或代码片段**冗余标识
- 来自公开资料或逆向分析的 MUST 标注「未经独立验证」
