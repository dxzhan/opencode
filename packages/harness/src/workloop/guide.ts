import { type Dictionary, type Locale, translate } from "../i18n.js"

/**
 * Workloop TUI / Web 内置使用说明（单一事实源，供 TUI `?` 帮助面板与 Web 使用说明弹窗共用）。
 *
 * 审计要点：
 * - 默认中文（zh-CN），可随 OPENCODE_WORKLOOP_LOCALE / OPENCODE_LOCALE 切换英文；
 * - 只描述当前真实存在的行为/快捷键/RPC，不写未实现承诺；
 * - `docs/guide/workloop-guide.md` 是对应仓内说明文档，修改行为或快捷键时两边同步更新。
 */
export interface WorkloopGuideSection {
  readonly id: string
  readonly title: string
  readonly lines: ReadonlyArray<string>
}

const MESSAGES = {
  "guide.title": { zh: "Workloop 使用说明", en: "Workloop Guide" },
  "guide.close": { zh: "按 ? 或 Esc 关闭", en: "Press ? or Esc to close" },

  "section.principles.title": { zh: "运行原理", en: "How Workloop Works" },
  "section.principles.l1": {
    zh: "每 15s 一拍（tick）：对一个项目串行认领一个依赖满足且 ready 的 pending 任务，在独立 worker 会话中执行；支持 DAG 依赖、优先级、租约/重试/退避与跨进程租约 fencing。",
    en: "One 15s tick per project: serially claim one dependency-ready pending task and run it in a dedicated worker session; supports DAG dependencies, priority, leases/retries/backoff and cross-process lease fencing.",
  },
  "section.principles.l2": {
    zh: "完成由流水线证据机械判定：dev/test/doc 等阶段全部 pass 才标 done，不采信 worker 自述；失败按 maxAttempts/退避重试，耗尽或环境阻塞进入 blocked 并通知。",
    en: "Completion is proven mechanically by pipeline stages (dev/test/doc): only all-pass evidence marks done; failed stages retry with bounded attempts/backoff, then block with notifications.",
  },
  "section.principles.l3": {
    zh: "重启/重入恢复：running 任务记录 monitorOwner，服务重启后 owner 变化会触发同会话断点续作（不新建会话、不重复已完成步骤），续作后由 monitor 看门狗继续检查是否真正推进，无进展会及时干预/有界重派。",
    en: "Restart/re-entry recovery: running tasks record monitorOwner; after a service restart the owner change triggers same-session checkpoint resume (no new session, no repeated work), and the monitor watchdog checks for real progress and intervenes/redispatches if stalled.",
  },
  "section.principles.l4": {
    zh: "自动补货与优先级：用户任务（TUI/Web/工具人工创建）永远优先于 workloop:* 自动任务；用户任务全部完成后池空才进入自动补货。自动补货先跑 check_command：失败生成 WL-GATE-* 修复任务，通过后按 focus_cycle（correctness/refactor/performance/security/reliability/integration）轮转生成 WL-SELF-*，落地改进→跑测试验证→把新发现问题再补货形成循环。",
    en: "Replenishment and priority: user tasks (created via TUI/Web/tools) always run before workloop:* auto tasks; auto replenishment starts only after all user tasks finish and the pool is idle. It runs check_command first: failures create WL-GATE-* repair tasks; on success it rotates focus_cycle (correctness/refactor/performance/security/reliability/integration) into WL-SELF-* tasks that implement an improvement, verify with tests, and enqueue newly discovered follow-ups to form a continuous loop.",
  },
  "section.principles.l5": {
    zh: "自动挂起与唤醒：确认当前没有值得做的改进（SAFE/无候选）时挂起等待用户指令；新增/重试用户任务会自动唤醒，并在用户任务完成后自动继续补货。每日自动任务上限只是等待窗口，窗口滚动后自动继续，不会永久停机。任务编号后缀 -<N> 是项目级递增序号，可据此看出累计任务数。",
    en: "Auto-suspend and wake: when there is genuinely no worthwhile candidate (SAFE/no candidates), autonomy suspends and waits for the user; adding/retrying a user task wakes it automatically and replenishment resumes after the user task finishes. The daily auto-task limit is only a waiting window and resumes automatically after it rolls over. Task-code suffix -<N> is a project-wide ordinal showing cumulative task count.",
  },

  "section.tabs.title": { zh: "TUI 页签与功能", en: "TUI Tabs & Features" },
  "section.tabs.l1": {
    zh: "打开方式：在 TUI 输入 /workloop（或命令面板选择 Workloop tasks）。面板顶部显示 autonomy 状态、15s 心跳、全局/项目开关生效状态；右上角 o 打开 Web 管理台，esc 返回。",
    en: "Open with /workloop (or command palette: Workloop tasks). The header shows autonomy status, heartbeat, and effective global/project switch; o opens the Web console and esc goes back.",
  },
  "section.tabs.l2": {
    zh: "1 Tasks：DAG/列表视图切换(v)，j/k 选择，右侧查看任务详情/证据/日志；n 新建，e 编辑，t 重试，x 取消，l 读取证据日志，r 刷新。",
    en: "1 Tasks: toggle DAG/list (v), select with j/k, view detail/evidence/logs on the right; n new, e edit, t retry, x cancel, l load evidence log, r refresh.",
  },
  "section.tabs.l3": {
    zh: "2 Live：worker/最近根会话列表与实时时间线（消息/推理/工具调用），流式增量、历史分页、自动滚动；j/k 切换会话，m 展开/折叠工具调用，g 加载更早消息，r 刷新。",
    en: "2 Live: worker/recent root sessions and real-time timeline (messages/reasoning/tool calls) with streaming, paginated history and auto-scroll; j/k switch session, m toggle tool details, g load older, r refresh.",
  },
  "section.tabs.l4": {
    zh: "3 Approvals：待审批与通知列表；a 批准，d 拒绝，c 确认选中通知，b 全部确认。4 Events：自主状态/心跳/事件/审计/指标/评估报告；p 暂停 autonomy，u 恢复 autonomy，z 重置 autonomy 状态。5 Config：查看校验 loop-project.toml 与 pipeline.toml，e 编辑保存（校验+备份+审计）。",
    en: "3 Approvals: pending approvals and notifications; a approve, d deny, c ack selected, b ack all. 4 Events: autonomy/heartbeat/events/audit/metrics/evaluation; p pause autonomy, u resume autonomy, z reset autonomy. 5 Config: view/validate loop-project.toml and pipeline.toml; e edits and saves with validation, backup and audit.",
  },

  "section.tuiShortcuts.title": { zh: "TUI 快捷键", en: "TUI Shortcuts" },
  "section.tuiShortcuts.l1": {
    zh: "1/2/3/4/5 页签 · j/k 上下选择 · v 切换 DAG/列表 · r 刷新 · ? 本帮助 · esc 返回",
    en: "1/2/3/4/5 tabs · j/k move · v toggle DAG/list · r refresh · ? this help · esc back",
  },
  "section.tuiShortcuts.l2": {
    zh: "n 新建任务 · e 编辑/打开 · t 重试任务 · x 取消任务 · l 证据日志 · m 工具调用详情 · g 更早会话消息",
    en: "n new task · e edit/open · t retry task · x cancel task · l evidence log · m tool details · g older session messages",
  },
  "section.tuiShortcuts.l3": {
    zh: "a 批准审批 · d 拒绝审批 · c 确认通知 · b 全部确认 · p 暂停 autonomy · u 恢复 autonomy · z 重置 autonomy",
    en: "a approve · d deny · c ack notification · b ack all · p pause autonomy · u resume autonomy · z reset autonomy",
  },
  "section.tuiShortcuts.l4": {
    zh: "h 暂停本项目 · s 停止本项目 · y 启用本项目 · shift+h 暂停全局 · shift+s 停止全局 · shift+y 启用全局 · o 打开 Web 管理台",
    en: "h pause project · s stop project · y enable project · shift+h pause global · shift+s stop global · shift+y enable global · o open Web console",
  },
  "section.tuiShortcuts.l5": {
    zh: "生效模式取最严格：stopped > paused > enabled（全局、项目、环境变量共同决定）；第一行 [paused] 表示开关被暂停，不是 tick 故障。",
    en: "Effective mode is strictest of stopped > paused > enabled across global, project and env; [paused] in the header means the switch is paused, not a tick failure.",
  },

  "section.web.title": { zh: "Web 管理台", en: "Web Console" },
  "section.web.l1": {
    zh: "入口：TUI 按 o，或运行 opencode workloop open；默认 http://127.0.0.1:49375（可经 workloopPort / OPENCODE_WORKLOOP_PORT 覆盖）；opencode serve 同源 /workloop 反代也可访问。仅本机 loopback。",
    en: "Entry: press o in TUI or run `opencode workloop open`; default http://127.0.0.1:49375 (override via workloopPort / OPENCODE_WORKLOOP_PORT); also same-origin at /workloop via `opencode serve`. Loopback only.",
  },
  "section.web.l2": {
    zh: "页面功能：项目选择与任务统计、Workloop 开关与自主循环控制、任务列表/DAG 与新建编辑重试取消、实时会话时间线（工具折叠/展开、历史分页、自动滚动/暂停、脱敏截断、本机查看原文二次确认并审计）、审批/通知、事件/审计/指标、配置编辑、评估报告、使用说明与帮助。",
    en: "Features: project selector and task stats, workloop switch and autonomy controls, task list/DAG with create/edit/retry/cancel, live session timeline (tool collapse/expand, history paging, auto-scroll/pause, redaction/truncation, audited local raw view), approvals/notifications, events/audit/metrics, config editor, evaluation reports, and in-page help.",
  },
  "section.web.l3": {
    zh: "Web 快捷键：? 打开/关闭使用说明 · Esc 关闭弹窗（页面按钮同样可点击）；所有写操作带 CSRF token 与 Origin 校验，危险动作二次确认并写审计。",
    en: "Web shortcuts: ? open/close help · Esc close dialog (buttons are also clickable). All writes carry CSRF token and Origin checks; risky actions require confirmation and are audited.",
  },

  "section.controls.title": { zh: "状态与排障", en: "States & Troubleshooting" },
  "section.controls.l1": {
    zh: "enabled：正常调度与补货；paused：不派发新任务/不补货，运行中允许收尾；stopped：立即中断运行中 worker 并退回 pending。Corrupt/非法开关状态按 paused 安全侧处理。",
    en: "enabled: normal dispatch and replenish; paused: no new dispatch/replenish, running workers may finish; stopped: interrupt running workers and requeue as pending. Invalid/corrupt control state fails safe to paused.",
  },
  "section.controls.l2": {
    zh: "顶部出现 paused：按 shift+y 启用全局（或 opencode workloop control --mode enabled --global）；仅按 y 只启用本项目，若全局仍 paused 不会生效。出现 suspended：按 u 恢复 autonomy（或 z 重置），之后新用户任务完成后也会自动唤醒。",
    en: "Header shows paused: press shift+y to enable global (or `opencode workloop control --mode enabled --global`); y only enables the project and has no effect while global is paused. Shows suspended: press u to resume autonomy (or z to reset); new user tasks also wake it after completion.",
  },
  "section.controls.l3": {
    zh: "数据与安全：唯一真源是独立 harness.db（项目级按目录隔离）；项目相关内容位于 <global.data>/files/memory/projects/<project>/harness/，旧 <project>/.ai 仅只读回退；不写项目目录、不改官方数据库、不复制会话内容进 harness.db。",
    en: "Data and security: the single source of truth is the standalone harness.db (isolated by project directory); project content lives under <global.data>/files/memory/projects/<project>/harness/ with legacy <project>/.ai read-only fallback; never writes project dirs or the official DB, and does not copy session content into harness.db.",
  },
} as const satisfies Dictionary

export type WorkloopGuideKey = keyof typeof MESSAGES

export const WORKLOOP_GUIDE_MESSAGES = MESSAGES

const SECTION_DEFS: ReadonlyArray<{ readonly id: string; readonly title: WorkloopGuideKey; readonly lines: ReadonlyArray<WorkloopGuideKey> }> = [
  {
    id: "principles",
    title: "section.principles.title",
    lines: [
      "section.principles.l1",
      "section.principles.l2",
      "section.principles.l3",
      "section.principles.l4",
      "section.principles.l5",
    ],
  },
  {
    id: "tabs",
    title: "section.tabs.title",
    lines: ["section.tabs.l1", "section.tabs.l2", "section.tabs.l3", "section.tabs.l4"],
  },
  {
    id: "tui-shortcuts",
    title: "section.tuiShortcuts.title",
    lines: [
      "section.tuiShortcuts.l1",
      "section.tuiShortcuts.l2",
      "section.tuiShortcuts.l3",
      "section.tuiShortcuts.l4",
      "section.tuiShortcuts.l5",
    ],
  },
  {
    id: "web",
    title: "section.web.title",
    lines: ["section.web.l1", "section.web.l2", "section.web.l3"],
  },
  {
    id: "controls",
    title: "section.controls.title",
    lines: ["section.controls.l1", "section.controls.l2", "section.controls.l3"],
  },
]

export function workloopGuide(locale: Locale): ReadonlyArray<WorkloopGuideSection> {
  return SECTION_DEFS.map((section) => ({
    id: section.id,
    title: translate(MESSAGES, locale, section.title),
    lines: section.lines.map((key) => translate(MESSAGES, locale, key)),
  }))
}

export function workloopGuideTitle(locale: Locale): string {
  return translate(MESSAGES, locale, "guide.title")
}

export function workloopGuideCloseHint(locale: Locale): string {
  return translate(MESSAGES, locale, "guide.close")
}

/** 纯文本渲染（终端/弹窗/文档调试共用；TUI/Web 可自行按 section 排版）。 */
export function workloopGuideText(locale: Locale): string {
  return workloopGuide(locale)
    .map((section) => `${section.title}\n${section.lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n\n")
}
