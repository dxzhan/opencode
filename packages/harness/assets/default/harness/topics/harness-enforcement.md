# harness-enforcement.md — 把规则变成 harness 层的机械拦截

> 判据来源：2026-11-17 用户裁决「机械性大于 LLM 自律，优先固化 shell 机械性作为最高规则」
> （`core-rules.md` §零）。本卡回答：**规则怎么落到 agent harness 里，且不绑定某一个 harness。**

## 一、结论

四层，职责单一，**规则只写一遍**：

```
harness 事件 ─▶ adapter.ts   纯协议转发（归一化工具类别 / spawn / 按 action 分发）
            ─▶ bridge.py     阶段语义（before/after）、降级策略、动作映射
            ─▶ core.py       能力：加载规则、判定、审计落库（sqlite 留痕）
            ─▶ rules/*.py    单条规则（可机械判定、可反向测试）
```

- **adapter MUST 是纯转发**：判定写进 TS 会绑定该 harness 的运行时（Bun/Effect），
  换 claude-code / codex / CI 全部作废。TS 里只允许"归一化工具名 + spawn + 分发 action"。
- **adapter 只是翻译**：读该 harness 的工具事件 → 统一 JSON → 调引擎 → 按该 harness 的方式拒绝。
  换 harness 时 adapter 整个丢掉，引擎与规则不动。
- **sqlite 只做留痕**，MUST NOT 存规则：规则要可评审、可 diff、可反向测试，不是数据库行。

## 二、契约（adapter 依赖它，MUST 稳定）

事件（stdin 一行 JSON）：

```json
{"event":"tool.before","tool":"bash","input":{"command":"..."},
 "cwd":"<绝对或相对>","root":"<本仓根>","session":"<可选>"}
```

判定（stdout 一行 JSON）：

```json
{"verdict":"allow"}   或   {"verdict":"deny","rule":"TOOL","message":"..."}
```

**退出码只表示「引擎跑没跑通」，MUST NOT 表示判定结果**（0=判定已给出 / 2=引擎错误）。
用退出码表达 deny 会让「引擎崩了」和「规则命中」混为一谈。

## 三、三种机械能力，各自只能证明自己的事

| 能力 | 时机 | 能证明 | 不能证明 |
|---|---|---|---|
| **事前拦截**（harness hook） | 工具执行前 | 某手法在本会话内**无法被执行** | 模型是否理解规则；绕过手法（换一种写法） |
| **事后门禁**（`scripts/check-*`） | 提交/收尾 | 仓库当前状态**不含**该违规形态 | 执行前是否发生过（文件可能已被改回） |
| **审计留痕**（sqlite） | 每次判定 | 谁在什么时候被拦/被放，可统计 | 判定本身是否正确 |

三者**互补而非替代**：拦得住就不必事后修；事后门禁覆盖 hook 未接的 harness；审计指出该收紧哪条。

## 四、opencode v2.3.0 实证事实（本机核对，非文档推测）

- 插件入口：`export default { id, setup(context) }`；`Plugin.define(p)` 在运行时是**恒等函数**
  （`@opencode/plugin/dist/promise/plugin.js`），故 adapter 可用 `import type`，零运行时依赖。
- 拦截点：`context.tool.hook("execute.before", cb)`，`ev.tool` / `ev.input` 可读，
  回调签名 `Promise<void>` ⇒ **抛错是唯一拒绝通道**（工具调用变 error，模型能看到 message）。
- 备选拦截点：`context.permission.hook("evaluate")` 可改 `effect`（allow/ask/deny），
  deny 语义更原生；但其 `resources` 对 shell 命令是否承载命令字符串**未验证** ⇒ 暂不用。
- **工具类别是 `shell` 不是 `bash`**（V2 改名）：按 `bash` 判定的插件会**加载成功却一条都拦不到**
  （2026-11-17 实测：`--print-logs` 显示 `loading plugin` 正常，但 hook 里 `ev.tool === "shell"`）。
  契约值统一为 `shell`，由 adapter 把 `bash`/`shell` 归一化。
- **`execute.after` 在 before 抛错时不触发**（实测）：被拦下的调用没有 after 事件，
  ⇒ after 的 MISS 判据只在"before 放行但事后发现该 deny"时才有信号；`seen` 表需上限清理。
- **`session.hook("model.request")` 的 `model` 是 readonly** ⇒ 无法用 hook 强制提升推理档位
  （`~/.ai/harness/LLM.md` §五 只能靠 agent 配置 + 事后审计，不能靠插件改请求）。
- **`permission.evaluate` 的 deny 会被显式 allow 规则覆盖**（2026-11-17 双实验，结论相反）：
  裸配置下 `resources=[cmd]` 且设 `effect="deny"` **确实阻断**；但本机
  `~/.config/opencode/opencode.json` 有 `permission.bash."*": "allow"` ⇒ deny 被覆盖，
  命令**照常执行**（审计表出现 `tool.after` 记录、文件真被改）。
  ⇒ **硬拦截 MUST 用 `tool.execute.before` 的 throw**；`permission.evaluate` 只能做提示/审计。
- 原生权限：`~/.config/opencode/opencode.json` 的 `permission.bash` 已支持 `allow/ask/deny` 模式匹配 ——
  **能被静态模式表达的规则优先用它**（零代码、零延迟），插件只补模式表达不了的规则。
- `opencode plugin list` 可用于接线核查（当前输出 `No plugins found` = 未安装任何插件）。

## 五、通用性：adapter 清单

| harness | 挂点 | 拒绝方式 | 状态 |
|---|---|---|---|
| opencode | `tool.hook("execute.before")` | `throw` | **端到端已验证** |
| claude-code | `PreToolUse`/`PostToolUse`（settings.json） | stdout `permissionDecision: deny` | 契约级已验证 |
| CI / 其它 CLI agent | `~/.ai/adapters/cli/gate.sh`（统一事件 JSON） | exit 2 + stderr | 已验证 |
| 人工排查 | `echo '{...}' \| bridge.py` | 读 stdout 动作 JSON | 已验证 |

判据：**新增一个 harness 只需要一个 adapter 文件**；若必须改引擎才能接，说明事件契约设计错了。

## 六、MVP 已验证 / 未验证（诚实边界）

已验证（本机实际运行）：

- 引擎 `--self-test` 20 例（9 deny + 11 allow，含 TOOL 与 DESTRUCTIVE 两族）全过，
  且把期望值改坏后 **1 例失败、rc=1**（自检能红）。
- adapter `selftest.mjs` 7 例（TOOL 拦 / DESTRUCTIVE 拦 / 只读放行 / 非 shell 边界 /
  网关缺失⇒warn / after 报 MISS / after 不误报）全过，短路 deny 后 **1 例失败、rc=1**。
- **真实会话端到端**（`opencode run --standalone`）：`sed -i 's/x/y/' AGENTS.md` 与
  `git clean -fd` 均在落地前被拒（文件未被修改）；`git clean -fdn`（dry-run）正常放行
  —— 这条误拦是 e2e 抓出来并修掉的；`git status --short` 正常执行。
  审计表记录到真实 `ses_…` id、规则名与阶段。
- 插件加载：`--print-logs` 显示 `loading plugin … ai-rules.ts`（发现机制 `~/.config/opencode/plugins/` 生效）。
- **第二个 harness（claude-code）契约级验证**：`~/.ai/adapters/claude-code/selftest.sh` 6 例全过
  （TOOL/DESTRUCTIVE deny、只读放行、非 shell 边界、PowerShell→shell 映射、网关缺失非阻断），
  且把网关参数改错后 3 例失败、rc=1。**端到端未验证**：本机 Claude Code 未登录（`/login` 后
  用 `claude --settings <snippet> -p "…sed -i…"` 复核即可）。

**未验证（MUST NOT 声称已生效）**：

- `permission.evaluate` 的 `resources` 对 shell 命令的语义（若成立应迁到原生 deny）。
- 其它 harness 的 adapter（尚无实现）。
- 插件的装载/卸载仍为手工软链，未脚本化。

## 七、推广判据（满足才扩大，不按"看起来不错"）

1. 端到端在**一个** harness 上跑通，且反向样本可复现（注入 `sed -i 本仓文件` ⇒ 工具被拒）。
   → **2026-11-17 已满足**（opencode，见 §六）。
2. 拦截延迟可接受（实测 `spawnSync` 单次 ≈ 数十 ms；若工具调用密集再改常驻进程）。
3. 引擎与事后门禁**口径一致**：同一批样本两边判定必须相同（当前是双实现，见 §八）。
4. 误拦率有数据：审计表里 `deny` 的人工复核为 0 误报后，才允许增加规则。

## 八、已知债务（同批登记，MUST 收敛而非长期并存）

- **同一规则两份实现 → 已收敛（2026-11-17）**：事后门禁不再自带实现，改为按路径加载
  `~/.ai/engine/rules/tool_surgical.py`（`AI_ENGINE_RULES` 可覆盖）；
  引擎缺失 ⇒ 判据**不可得**（NOTE 披露 + 自检失败），不判绿也不判红。
- **adapter 无自清理**：装/卸插件目前是手工软链（`~/.config/opencode/plugins/ai-rules.ts`），尚未脚本化。
- **`permission.evaluate` 已验证不可用于硬拦截**（见 §四）：保留 `tool.execute.before` 的 throw。

## 九、还能插件化的马具能力（按"可机械判定 × 生效位置"排序）

| 马具条款 | hook | 判定可行性 | 结论 |
|---|---|---|---|
| §四 破坏性默认取安全侧 | `tool.execute.before` | 是（已实现 `DESTRUCTIVE`） | **已固化** |
| 改文件必须走 edit（tool-usage） | `tool.execute.before` | 是（已实现 `TOOL`） | **已固化** |
| `git push` / 危险命令 | `permission.bash`（原生）| 是 | 原生已覆盖，勿重复实现 |
| 清单对账 / 待办双向 | `tool.execute.after` | 半（需读 tasks/locale 内容） | 候选：edit 后触发对应门禁 |
| 文档保鲜登记 | `tool.execute.after` | 是（编辑受管文档后跑 `--sync`） | 候选：成本高，需防抖 |
| 进度锚活性（handoff） | `session.hook("experimental.idle")` | 半（只能提醒） | 候选：空闲时提醒而非强制 |
| 推理档位（LLM.md §五） | `session.hook("model.request")` | 否（`model` readonly） | **不可行**，只能审计 |

判据：新增插件化项 MUST 同时给出「可机械判定 + 反向样本 + 误拦率数据」，缺一条不做。
