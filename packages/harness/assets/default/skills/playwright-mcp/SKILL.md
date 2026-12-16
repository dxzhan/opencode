---
name: playwright-mcp
description: 用 Playwright MCP 驱动本机 Chrome 做界面探索、取稳定选择器、生成/调试 e2e 断言。Use when the user asks to open a web UI and click through it, verify a UI behavior in a browser, capture selectors/snapshots for writing e2e tests, or debug a failing browser-level test. Examples: "打开这个页面点一遍", "帮我看下这个按钮点下去会发生什么", "给这个功能写条 e2e", "这个 e2e 为什么红".
---

# Playwright MCP（浏览器探索 → 固化为 e2e）

- **文档产出**：none
> **分工**：MCP 负责**一次性探索**（点、看、取选择器）；产物 MUST 固化成脚本，判据才算成立。
> 只靠 MCP 点一遍 = 没有判据（下次不会自动跑，也不会在 CI/本地构建后跑）。

## 一、什么时候用哪个

| 场景 | 用 |
|---|---|
| 探索页面结构、确认点击后发生了什么、取 `role/name` 选择器 | **本 MCP**（`browser_*`） |
| 需要"改完代码自动验证"的可复现判据 | 项目 e2e 脚本（Node Playwright 库，全局安装 + 本机 Chrome） |
| 只想看控制台/网络错误 | MCP 的 `browser_console_messages` / `browser_network_requests` |
| 跑整套回归 | 项目编排器（串行、独占端口），**不是** MCP |

**MUST NOT** 用 MCP 反复点同一套流程当作"回归已通过"——那是脚本的职责。

## 二、工具地图（25 个）

```
  导航   browser_navigate / browser_navigate_back / browser_tabs
  观察   browser_snapshot（首选：返回 role+name 的可访问性树）/ browser_find /
         browser_console_messages / browser_network_requests / browser_network_request
  交互   browser_click / browser_type / browser_fill_form / browser_select_option /
         browser_press_key / browser_hover / browser_drag / browser_drop /
         browser_file_upload / browser_handle_dialog
  断言   browser_evaluate（谨慎）/ browser_wait_for
  证据   browser_take_screenshot / browser_emulate_media / browser_resize
  逃生   browser_run_code_unsafe（仅在上述都不够时）/ browser_close
```

## 三、探索 → 固化的四步

1. **导航**：`browser_navigate` 到目标页；等页面自身就绪（项目轮询多，别用 networkidle 语义）。
2. **取结构**：`browser_snapshot` 拿可访问性树 → 选择器优先 `role` + `name` 或稳定的 `id` / `data-*`。
   **MUST NOT** 依赖界面文案做选择器（会被翻译改掉）。
3. **验证行为**：真点一次，看结果落在哪里（DOM 变化 / 下载 / 请求 / 持久化）。
   把"用户可观察的结果"记成断言候选，而不是"元素存在"。
4. **固化**：写进项目 e2e 脚本（模板见项目 playbook），跑绿后**冻结**（记录 verified_at），
   以后改产品只做增量修改，不再重新生成。

## 四、硬约束

- **隔离**：MCP 以 `--isolated`（内存 profile）+ `--headless` 启动，不碰用户正在用的浏览器会话；
  需要复用登录态时显式传 `--storage-state`，不要改用户默认 profile。
- **不做破坏性操作**：删除、清库、改全局设置前 MUST 先问；探索时优先在只读路径上走。
- **判据不看"能跑通"**：一条断言必须能回答"产品坏掉时它会不会红"；答不上就别写。
- **时序**：状态类断言先定义稳定态（终态 / 连续 N 次不变 / 显式事件），MUST NOT 用 `sleep`。
- **凭据**：不把密码/token 写进脚本或快照；需要时读环境变量。

## 五、与项目资产的关系（不复制项目内容）

- 安装/运行时的**唯一事实源**在项目的 e2e 公共库（全局 Node Playwright + 本机 Chrome，仓库不落依赖）。
- 用例清单/覆盖门禁/编排器由项目自己维护；本 skill 只定义"怎么探索、怎么固化、什么算判据"。
