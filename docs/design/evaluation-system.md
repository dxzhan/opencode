# 交付能力评估体系设计（Evaluation System）

- 状态：方案定稿（2026-12-17 与用户逐轮确认），待分阶段垂直切片实施
- 关联：`docs/design/workloop-scheduler-engine.md`（最高纪律一至五）；`script/sandbox/runtime/`（运行态沙箱适配器）；`packages/harness/src/evaluation`（原生 TS 评估内核规划）
- 核心目标：**交付能力必须正向、不可劣化**。评估体系是自进化的基线系统，不是死阈值/死报告；它驱动 workloop 持续优化，并阻止功能、性能、安全、迁移或用户体验回归。

## 1. 最高原则

1. **硬门禁 + 分维度 scorecard**：功能/兼容/安全/性能/可靠性/可观测/运维/工程质量各维度独立门禁；任一门禁失败即整体 FAIL；禁止加权平均掩盖单维度失败（scorecard 只用于趋势/评价，不用于洗白）。
2. **结果封闭集**：`PASS | FAIL | SKIP | UNKNOWN`；`FAIL/UNKNOWN` 不得算通过；必需能力/场景缺失或失败 = `FAIL`；可选能力缺失 = `SKIP` 明确记录且不计 PASS。
3. **不劣化 + 自进化基线**：性能/资源指标对同环境指纹的**历史最佳基线 0% 劣化**（默认 max_percent=0/min_abs=0）；通过且改善时基线自动棘轮（ratchet）向更优值收紧，绝不自动放宽；原始采样/指纹/版本/commit 可审计。
4. **能力正向**：功能/安全/可靠性切片必须交付验收增量（场景/契约/反向样本/可观测指标增量）+ 无回归；性能/资源优化类任务必须有可复现 before/after 正向指标，无正向数据不得 done/应回退。
5. **机械判定**：报告/基线/阈值/凭证/waiver/退化门禁全部机器可读、可复跑、绑定 tarball/binary sha256 与 Git commit；不依赖模型自述“已完成/更好”。
6. **用户可无感但事实可见**：评估在后台自动执行不打扰；结果/趋势/债务在报告/Scheduler status/`harness`/CLI 可查；必要失败/waiver 到期才通知。
7. **平滑演进 + 自清理**：评估套件/指标/基线版本化；旧指标退役保留兼容周期；waiver 强制到期/复审并生成债务任务；报告/基线有保留与清理策略。
8. **评估未使用时零负担**：评估能力默认休眠；不后台运行、不注册 tick/监听/守护/automation、不启动服务、不扫描环境、不联网/上报、不写 `~/.ai`/home/数据库/基线/报告/临时目录、不新增 DB schema/migration、不进入启动关键路径；命令处理器惰性动态加载（仅显式调用时 import/执行）；仅在用户/CI 显式执行 `evaluate`/运行态评估时产生开销。以运行态/开发态无调用基线对比验证：未使用评估时启动/内存/磁盘/网络增量为 0（无新增进程/文件/事件），二进制/tarball 体积增量作为指标纳管（最小化/惰性分包，不允许无审批劣化）；评估相关后台痕迹检查纳入验收与反向样本。

## 2. 三层评估门禁

| 层 | 运行位置 | 内容 | 门禁凭证 |
|---|---|---|---|
| Dev Gate | 开发态沙箱/CI | 单测、集成、typecheck、lint、静态检查、OpenSpec 工件、反向样本/对抗测试 | 退出码 + 测试/证据 |
| Delivery Runtime Gate | 纯净运行态沙箱（只读根、无外网、独立用户卷、每场景重建） | 只安装 pack tarball：fresh install、存量接管、升级/回滚、迁移、安全、性能、可观测/UX 黑盒套件；每场景独立容器 | `runtime validated` 凭证绑定 tarball/平台包/二进制 sha + 能力清单 + 报告哈希 |
| Positive/Baseline Gate | 评估内核 + 基线仓库 | 硬阈值、历史最佳基线不劣化、环境指纹、waiver/债务、scorecard 趋势、正向收益/优化证据 | `evaluation-report.json` + baseline ratchet commit/PR；`deploy` 必须 Dev e2e + Runtime 全绿 + Positive 全绿 |

- `stage` 只要求 Dev e2e（可先出包/暂存预览）；`deploy` 硬性要求 Dev e2e + Runtime 全部必需场景 PASS + Positive 无劣化且凭证匹配当前 artifact；缺任一凭证拒绝部署。
- 每切片 Dev Gate 快速执行；每次交付/pack/deploy 前 Runtime 全矩阵 + 基线比较；夜间/周期长稳 soak、趋势报告与优化巡检可选但纳入持续治理。

## 3. 评估维度与结果

| 维度 | 代表指标/判据 | 门禁 |
|---|---|---|
| 功能正确性/验收 | 场景通过率、用户旅程、设计不变量、OpenSpec tasks/验证、审批/调度状态机闭环 | 必需场景全 PASS；占位/假通过/无证据 FAIL |
| 兼容/迁移/回滚 | fresh、旧 `~/.ai` 无 manifest、用户冲突/tombstone、旧 DB/配置/插件、升级、回滚、导出；数据丢失计数 | 零数据丢失、旧读兼容、失败显式且可回滚；必需迁移场景 PASS |
| 性能/资源 | install/version/service_ready/API/warmup/restart 时延、调度 tick/claim/恢复延迟、吞吐、RSS/CPU、tarball/二进制体积、DB/事件/日志/通知增长 | 硬阈值 + 同指纹历史最佳 0% 劣化；统计采样中位数/min/p95；优化类必须有 before/after 正向 |
| 可靠性/恢复 | SIGKILL/崩溃窗口、租约过期接管、重入/续作/重派、幂等/防双活、恢复时限、备份/恢复 | 必需故障注入场景 PASS；不永久挂起/不重复成功 |
| 安全 | guard/fence/权限/子会话继承、路径逃逸、shell 注入、秘密脱敏、审批自批、包完整性/postinstall、只读根/无网/挂载边界 | 零容忍：任何安全断言失败即 FAIL；对抗样本必须被拒 |
| 可观测/UX | 真实进度字段、待你处理聚合、SLO 可见延迟、通知/摘要噪音计数、无伪造 ETA/百分比、不自动注入 LLM 上下文、无黑盒 | 可机械计时/计数断言；SLO 阈值；通知去重/静默路径断言 |
| 运维健康 | 备份完整性/恢复演练、裁剪/保留、残留临时/锁/隔离文件、磁盘/DB 增长、自清理 | 零泄漏/可恢复/可重入幂等 |
| 工程质量 | 测试+类型+门禁+文档/deprecation+存量影响矩阵+中文详细审计注释+可复现命令 | 缺项不得标 done；流水线证据可复现 |

## 4. 原生评估内核（`packages/harness/src/evaluation`）

规划模块（详细中文审计注释，原生 TS，无外部脚本依赖）：

1. `protocol.ts`：封闭结果类型、ScenarioResult/MetricSample/EvaluationReport/ValidatedCredential schema、能力清单（suite/manifest）schema、报告版本与 hash；schema 校验失败即 `UNKNOWN/FAIL`，不猜测。
2. `registry.ts`：指标/场景注册表（versioned）：
   - MetricDefinition：`id`、`dimension`、`description`、`unit`、`direction: lower_is_better|higher_is_better`、`source`（dev/runtime/soak）、`scenario`、`aggregation`（median/min/p95/sum/ratio）、`samples`、`hardLimit`（或引用受保护阈值文件）、`baselinePolicy`、`owner`、`since`、`deprecated`/`replacedBy`、`capability`。
   - ScenarioDefinition：`id`、`required`、`suites`、`requiresCapabilities`、`fixture`/`runner`、`timeoutMs`、`assertions/evidence`、`lifecycle`。
   - 指标新增/修改只能通过注册表变更（受保护评审/版本化），不允许测试内隐式私造指标绕过；旧指标 deprecated 保留至少一个发布周期并可映射新指标，禁止静默删除掩盖历史。
3. `fingerprint.ts`：环境指纹（镜像 ID、容器 CPU/内存限制、Node 版本、OS/架构、runner/采集器版本、采样策略）；生成稳定哈希并按指纹分桶基线；不同指纹不互比，新指纹首次仅标定并建立初始基线（`calibrating` 报告），后续同指纹严格不劣化。
4. `baseline.ts`：
   - 基线文件仓库布局 `script/sandbox/runtime/baselines/<fingerprint>/<version>.json` + 最新索引；本机原始采样详细报告在 `<runtime-state>/reports/`；基线记录版本、commit、artifact sha、指纹、指标值、统计（min/median/p95/samples）、生成了基线/是否棘轮。
   - **自动棘轮**：评估 PASS、指纹一致、且新指标优于当前历史最佳（按 direction）时，自动生成新基线内容 + 独立审计变更（基线文件 diff + 旧/新值/采样/报告摘要/commit/指纹）；默认 CI/显式命令生成独立 commit/PR，**不自动 push/merge**；工作区 dirty 时只生成候选 patch/报告不覆盖用户变更。
   - **不可自动放宽**：性能目标阈值可随通过基线自动收紧（只变严），任何放宽/waiver 必须显式评审审批并记录。
   - 基线/阈值文件纳入受保护变更：修改必须独立评审/审批、记录旧值→新值、理由、影响、回归证据、旧基线/waiver 审计；自动流程只能更新版本基线（改善时）不能改硬安全界限/放宽阈值。
5. `compare.ts`：硬阈值 + 历史最佳基线比较器（按指纹，0% 默认劣化），waiver 应用（需未到期/匹配指纹/指标/值；超限仍失败），输出逐 metric 结果（value/min/median/p95/baseline/allowed/delta/trend/result）与报告。
6. `waiver.ts`：waiver/budget 记录 schema（metric、fingerprint、oldBaseline、allowedValue、rationale、benefitEvidence、approvedBy、expiresAt、reviewAt、relatedTask）；到期自动失效并生成评估债务/优化任务；查询 TUI/报告；不允许代码随 PR 隐式改阈值。
7. `scorecard.ts`：按维度汇总 pass/fail/skip/unknown、趋势（相对上一版/历史最佳）、新能力增量、评估债务、优化机会；只作评价展示，不平均掉任一硬失败。
8. `report.ts`：机器可读 `evaluation-report.json` + Markdown/终端摘要；写评估结果/基线/凭证到 harness.db 或证据存储，绑定 artifact/commit/指纹；只读投影供 `scheduler status`/`harness status`/TUI/CLI。
9. `credential.ts`：ValidatedCredential 生成/校验（version、tarball/platform/binary sha、fingerprint、report hash、scenario statuses、threshold/waiver 结果、timestamp）；deploy 读取校验，篡改/不匹配拒绝。
10. `integration.ts`：与 workloop 对接：
   - Evaluator/Verifier 契约实现：任务完成/切片门禁可调用评估套件并产出 evidence；Task/Job 证据门禁绑定报告 hash/凭证。
   - 优化任务生成：FAIL/劣化生成必需修复任务（高优、阻断交付）；机会型优化（scorecard 差距/热点/趋势）按阈值 + 去重指纹 + 冷却 + 每日上限生成少量候选任务（复用候选四要素：evidence/acceptance/impact/fingerprint），写明 before/after 指标目标与验收命令。
   - 优化类任务无 before/after 可复现正向指标不得 done；失败/无收益回退并记录否证。

## 5. 运行态沙箱（开发态/运行态分离，评估执行载体）

- **开发态沙箱**：现有源码挂载/缓存/热迭代容器与状态目录（`opencode-sandbox` / `OC_SANDBOX_HOME`），命令兼容旧入口并新增 `dev <action>` 映射；只用于开发/快速测试/build/pack。
- **运行态沙箱**：独立容器/独立状态（`opencode-sandbox-runtime` / `OC_SANDBOX_RUNTIME_HOME`），`runtime` 子命令：
  - `up`（准备/校验历史产物与 runtime state）、`down`、`status`、`install`（归档/校验当前 artifact）、`test`（统一编排，支持 `--scenario/--suite/--keep-on-fail/--previous`）、`bench`/`security`/`migrate`（suite 别名）、`report`（最新/历史报告摘要）、`clean`。
  - **纯净隔离**：`docker run --read-only --network none`（仅回环供 mock/service），tmpfs `/tmp`，仅 `/home/sandbox`、`/work` 临时可写挂载；`/opt/tests`、`/opt/artifacts`、`/opt/previous` 只读挂载；禁止源码/开发缓存/宿主 `~/.ai`/真实库；每场景干净重建容器+独立临时卷目录并销毁；容器资源默认固定 `--cpus=2 --memory=512m`（可配，计入环境指纹）。
  - **交付物**：只接收 `work/artifacts` 的 npm 主包+平台包 tarball（校验 postinstall/版本/二进制 sha）；打包/阶段归档到 runtime state 版本目录，保留 current + previous（供升级/回滚；也支持 `--previous` 指定目录）；不读 dist-local 源码产物。
  - **测试载体**：`script/sandbox/runtime/runner.mjs`（Node ESM 黑盒夹具，只读挂载 `/opt/tests`，不依赖源码），内置确定性 mock provider（loopback；只证明编排不证明模型质量）；场景库+能力清单 `suite.json`（scenario required/optional/suites/requiresCapabilities）+ fixtures（`fixtures/legacy-ai` 等）。
  - **版本/能力语义**：交付物归档带 suite/capabilities 清单；必需场景所需能力缺失/失败 = FAIL；可选缺失 = SKIP 计入报告；未知场景/报告缺失 = UNKNOWN/FAIL。
  - **凭证与报告**：`runtime test` 通过后写 `runtime validated` 凭证（绑定 artifact sha/version/报告 hash/fingerprint）；`stage` 可先出包，`deploy` 必须 e2e + runtime 全绿 + positive 门禁无劣化；报告保留最近 N（默认10）/30天，原始采样/infra 日志按版本保留 current+previous；清理容器/临时卷但保留基线/凭证/最近报告；失败自动 `--keep-on-fail` 可选保留现场。
  - **升级/回滚场景**：runtime state 保存 previous 产物；有 previous 时执行 prev install→warmup→current 升级→校验版本/数据（`~/.ai`/DB/配置）保留→rollback prev→校验版本/数据保留；无 previous 明确 SKIP 不计 PASS。

## 6. 自进化机制（评估不是死基线/死规则）

1. **基线棘轮**：同指纹 PASS 且改善 → 自动生成新基线候选与审计 commit/PR；退化/持平不覆盖历史最佳（历史最佳只向更优方向演进）；不同指纹按桶独立标定/演进。
2. **性能目标自动收紧**：性能/资源目标阈值可由当前通过基线自动收紧（只能变严）；硬安全界限受保护；任何放宽/waiver 独立评审审批+审计，禁止自动放宽。
3. **套件/指标自进化**：每个能力切片同步向注册表新增/更新场景与指标（含定义/数据源/方向/采样/owner/版本/能力声明），旧指标/场景按 deprecation 流程保留兼容周期并映射替代；suite/manifest 与交付物绑定，防止删测试/删指标规避门禁；评估运行器/阈值版本进入环境指纹。
4. **评估驱动 workloop 自迭代**：
   - Evaluator/Verifier 在 Task 完成/切片交付时运行相应评估套件并写证据；未通过/劣化不得 done。
   - FAIL/回归/安全/迁移问题自动生成必需修复任务（高优先级、阻断交付）；机会型性能/可靠性/安全/UX 优化依据 scorecard 差距/趋势/热点阈值，按去重指纹+冷却+每日上限生成有限候选任务，候选带 evidence/acceptance/impact/fingerprint 与 before/after 指标目标。
   - 优化任务必须提供可复现 before/after 指标改善证据才能 done；无正向收益回退并记录否证；评估结果驱动自主 focus（性能/安全/可靠性/UX）循环，避免无目标堆功能。
5. **评估债务与 waiver 自清理**：waiver 强制到期/复审时间，到期自动失效并生成债务/优化任务；超期后再次超限直接 FAIL；waiver 列表在报告/TUI/status 可见；禁止永久豁免静默挂账。
6. **评估体系自检**：定期运行 suite 有效性检查（注入故意破坏/历史回归/变异场景确认评估能抓到，避免评估失效/假通过）；指标长期无区分度或噪声过大时走注册表评审调整/退役；报告保留趋势与基线历史，评估机制本身变更同样受评测（meta-evaluation）。

## 6.5 目标环境评估（用户部署环境）

评估体系有两类语境，共用同一 protocol/registry/report/归因引擎：

1. **开发/交付评估**：在开发态/运行态沙箱验证交付物（正确性、兼容、性能不劣化、安全、迁移、UX）。
2. **目标环境评估**：在用户已部署环境运行轻量/完整评估，判断**目标环境是否满足最低要求**以及是否出现性能劣化/配置/安全问题；用于诊断“部署到用户环境后变慢/异常”的原因，并区分交付回归与环境不足。

### 6.5.1 环境要求 profile（版本化）

- 受保护仓库源文件 `script/sandbox/runtime/environment-requirements.json`（构建时嵌入二进制/harness；用户离线可用，不可静默放宽；本地 override 必须在报告中标记 override 且不能作为官方/CI 门禁依据）。
- 内容（按版本/能力）：
  - 平台：OS/架构支持列表（Linux/macOS/Windows 视发布矩阵）；
  - 硬件底线：最小 CPU 核数（默认 ≥2）、内存（硬下限 ≥512MB/推荐 ≥1GB）、可用磁盘（≥1GB）、可写本地文件系统支持 SQLite WAL/锁/原子 rename、loopback 可用、端口可绑定；
  - 性能/延迟最低能力包络：服务就绪时长、API 延迟、SQLite WAL 写入事务延迟、临时 DB quick_check、启动/版本时延等绝对下限/上限（区分 hard minimum 与 expected baseline）；
  - 安全/配置姿态：数据目录/凭据/`~/.ai` 权限不可世界可写、服务绑定 loopback、数据库可打开/备份可校验、配置/锚点可解析；
  - 可选推荐项（警告不阻断）：磁盘余量、内存余量、文件系统类型（FUSE/NFS 警告）、CPU steal/负载过高等。
- 环境指纹 `env_fingerprint`：OS/内核/架构、CPU 型号/核数、内存、文件系统类型/挂载、容器/物理机标记、磁盘余量等级、评估器版本、内置 profile 版本、采样策略；**不包含**交付版本号（便于升级前后比较），版本/commit 单独记录。
- 用户本地基线：按环境指纹自动建立/演化（首次 PASS 写本地基线；同环境升级后对比本地历史最佳 + 仓库绝对 profile + 发布基线归因；改善自动棘轮；不劣化门禁用于评估/`--require` 可阻断；不同环境指纹不互比；原始采样/报告本地保存可审计）。
- **初始基线（本机）**：以当前开发宿主机作为首个 `host-environment` 初始环境基线，`script/sandbox/runtime/environment-baselines/initial-host-20261217.json` 记录环境指纹（`f8ee692f...`：linux/x64/16 CPU/14881MB/AMD Ryzen 7 4800H/ext2-3/node v26.15.0）、初始 `version_ms` 采样（median 88.37ms/min 83.14ms/p95 98.29ms）、版本/commit/policy（`maxRegressionPercent=0`、`autoRatchet=true`）；这是初始参考种子，后续评估命令首次运行补全 full/quick 环境指标并自动棘轮，禁止手写伪造指标；不同主机首次以各自指纹标定，不与本机初始基线直接互比。

### 6.5.2 入口与模式（安装后的 opencode 内置）

- 入口：`opencode harness evaluate`（或等价 CLI 子命令，接入官方 CLI/插件扩展能力；如原代码缺少命令能力则扩展 core/plugin 命令能力）：
  - `--mode quick`（默认，≤10s）：只读探测系统/硬件/磁盘/权限/文件系统/loopback、当前安装版本、服务健康/API 延迟、SQLite WAL 临时探针（独立临时路径不碰真实数据）、DB 大小/完整性/备份状态、`~/.ai` manifest/doctor/pending/tombstone/冲突、安全姿态（权限/绑定地址等）；不修改用户配置/数据。
  - `--mode full`（完整，隔离）：创建隔离临时 HOME/XDG/项目目录 + loopback mock provider，不触碰真实用户数据/真实服务，使用当前已安装二进制启动临时服务跑启动/预热/API/轻量调度/AI sync/恢复/安全反向探针，采集与交付评估同源指标并归因；可选跑卫生/只读探测。
  - `--mode soak`（可选长稳）：分钟/小时级运行/重启/并发/负载趋势检测泄漏/增长/退化；默认本地手动或计划任务运行。
  - 支持 `--json` 机器可读、`--report <path>`、`--require`（非 PASS 返回非零）、`--save-baseline`/自动本地基线策略、退出码封闭集。
- 默认本地报告、零上传、路径/用户名/凭据脱敏、不自动修改系统/用户数据；只给出可执行建议/错误码/下一步。**评估未调用时零负担**：安装/服务启动不自动运行环境评估/扫描、不写报告/基线/状态、不发通知/警告（仅显式执行 `evaluate` 或用户主动调用 `doctor`/status 时检查）；命令实现惰性加载且不注册后台任务；显式 `--require` 或安全/数据损坏风险才返回非零/阻断。

### 6.5.3 归因分类与退出码（封闭集）

| 分类 | 判据（有证据才归因） | 退出码（`--require` 下非 PASS 非零） |
|---|---|---|
| `PASS` | 全部绝对要求满足，同指纹/同环境基线无劣化，无安全/配置问题 | 0 |
| `ENV_INSUFFICIENT` | 硬件/磁盘/内存/文件系统/WAL/端口等绝对最低要求失败 | 3 |
| `CONFIG_ISSUE` | 配置/权限/端口/服务/DB 打不开/锚点配置错误/权限世界可写、用户数据本身异常 | 3 |
| `DELIVERABLE_REGRESSION` | 同指纹/同环境基线对比出现显著劣化且环境要求满足/环境未变（可排除环境变化） | 1 |
| `ENV_DEGRADED` | 环境满足 hard minimum 但显著差于同类发布基线/要求（硬件压力/IO 慢/负载高），证据显示环境因素 | 3（warn/report） |
| `SECURITY_RISK` | 安全姿态失败/权限泄漏/服务暴露/包完整性/危险配置 | 3 |
| `UNKNOWN` | 判据不可得/样本不足/噪声过大/环境指纹变化无法归因/依赖缺失 | 2 |

- 归因顺序：hard minimum/config/security -> ENV_*；同指纹且环境未变（指纹/负载/内核/FS 相同）而指标相对历史基线退化 -> `DELIVERABLE_REGRESSION`；指纹变化/环境压力证据明确 -> `ENV_DEGRADED`；证据不足 -> `UNKNOWN`，不猜不误判。
- 报告输出：分类、证据（指纹、绝对要求/基线比较、采样 min/median/p95、原始值）、建议修复/下一步、本地基线更新状态；不将报告自动注入 LLM 上下文；可选 `harness`/`scheduler status`/`doctor` 展示环境健康与本地基线/债务。

## 6.6 评估报告产出与 TUI 用户感知

### 6.6.1 报告产出与持久化

- 每次评估（交付/环境 quick/full/soak）产出双格式：
  - `evaluation-report.md`：人读 scorecard、维度 PASS/FAIL/SKIP/UNKNOWN、指标当前/基线/趋势/退步、环境指纹与归因、失败/建议/waiver/debt、命令与证据路径；
  - `evaluation-report.json`：机器判定/原始统计（min/median/p95/samples）、基线比较、能力清单、凭证 hash、失败原因、退出码映射；schema 校验失败即 UNKNOWN/FAIL，不猜测。
- 默认写入 `<global.data>/harness/evaluation/reports/<timestamp>-<scope>/`（如交付 runtime 报告同时写 runtime state 并在仓库基线提交引用报告摘要；用户环境本地评估写本地全局数据目录）；`--report <path>` 可显式导出；TUI/CLI 显示最新及历史路径；保留策略默认最近 N（10）/30 天自清理，基线/凭证记录保留更久；**不写项目目录**（报告只在 `.gitignore` 外由显式导出控制）。
- 报告/凭证只读投影进 RPC/工具：`evaluation.latest/summary/history/detail`，TUI/`scheduler status`/`harness status/doctor` 可查；报告不自动注入 LLM 上下文。

### 6.6.2 TUI 感知

- 新增 `/evaluation` 面板（与现有 `/workloop` 同风格，只读 `harness.db`/评估报告文件/RPC）：
  - 顶部：最新评估状态（PASS/FAIL/STALE/UNKNOWN）、scope（delivery/user-env）、版本/commit/环境指纹、生成时间/评估器版本、整体结论；
  - 维度 scorecard：功能/兼容迁移/性能资源/可靠性/安全/可观测UX/运维/工程质量 各 PASS/FAIL/SKIP/UNKNOWN + 失败数；
  - 指标与趋势：当前值 vs 历史最佳基线（差值/百分比/是否退步）、最近 N 版本趋势（无回归/改善标记、优化证据）、环境/基线来源；
  - 待处理/债务：失败项建议动作、waiver 到期/复审、评估债务任务、报告路径；
  - 历史报告列表：按时间/版本选择查看详情；`e` 显式触发 quick 评估（后台异步入队/运行、显示进度/可取消、不阻塞 TUI/不自动跑 full/soak；用户显式确认才运行），RPC `changed`/事件刷新。
- 全局状态栏/提示区轻量指示：有报告时显示 `eval ✓ / ! / ?` + 维度失败数/退步提示；无评估记录/未使用时隐藏或仅 `eval —`，不运行任何后台评估、不扫描环境、不阻塞启动；TUI 刷新只读取已存在报告/状态（零评估负担，遵循最高纪律三/评估零负担）。
- workloop 任务/Job 详情关联：评估相关 Task/Job 展示 evaluation report path/hash、维度结果、before/after 指标、是否通过 gate；未通过/劣化任务显示阻塞原因与建议重试命令。
- 通知策略：仅失败/回归(`DELIVERABLE_REGRESSION`/`FAIL`)/安全风险/环境不足/waiver 到期等 attention 类发 notify（一次去重）；PASS/首次标定静默入报告/TUI，不推送不打扰；报告/趋势/债务可查。

## 7. 第一批注册指标（当前交付 + 后续切片扩展）

- 时延（中位数/min/p95，重复采样）：`install_ms`、`version_ms`、`service_ready_ms`、`api_flag_ms`、`warmup_ms`、`restart_warmup_ms`；后续：`scheduler_tick_ms`、`claim_latency_ms`、`dispatch_latency_ms`、`recovery_ms`、`progress_visible_latency_ms`。
- 资源/体积：`rss_mb`、`harness_db_kb`、`tarball_mb`、`binary_mb`（可选 CPU/事件/日志增长）；后续：`events_rows`、`notifications_per_active_hour`、`digest_count`、`guard_false_positive`。
- 可靠性/安全/迁移/UX：required scenario pass rate、SIGKILL/崩溃恢复断言、安全对抗通过数（零失败）、迁移数据丢失=0、回滚成功、用户修改保留、tombstone/restore、待你处理/SLO/摘要计数、无黑盒反例。
- 每个指标必须在注册表登记：定义、分子/分母/数据源、单位、方向、聚合与采样次数、硬阈值归属、基线策略、场景、owner、生命周期；未登记指标不能被门禁引用，避免拍脑袋/漏测。

## 8. 实施切片计划（步步为营，每步可运行/可验证/可评价/可回滚）

1. **WL-EVAL-KERNEL**：`packages/harness/src/evaluation` protocol/registry/fingerprint/baseline/compare/waiver/scorecard/credential/report 原生 TS + 单测（含 schema/单调不劣化/历史最佳/指纹分桶/waiver 到期/改善棘轮/阈值放宽拒绝反向样本）；`harness` 工具/CLI 可查询报告/scorecard/waiver；不改变现有行为（feature flag）。
2. **WL-SANDBOX-DUAL**：沙箱 dev/runtime 子命令与双容器双状态、只读根无网隔离、每场景重建、runtime artifact 版本 current/previous、runtime test 编排、suite/capabilities/fixtures、runner/compare、凭证写盘；fresh/install/restart/legacy/security 场景；stage/deploy 凭证门禁；报告/清理；可运行可评估 demo。
3. **WL-EVAL-PERF**：性能基准采样（预热/多次中位数/min/p95）、固定资源、环境指纹、tarball/二进制/DB/RSS 指标、历史最佳 0% 劣化、基线自动棘轮生成审计变更、报告趋势/CLI。
4. **WL-EVAL-MIGRATION**：升级/回滚（previous artifact）、旧 `~/.ai`/冲突/tombstone/只读、旧 DB/配置/OpenSpec fixtures、迁移零丢失与回滚断言、报告。
5. **WL-EVAL-SECURITY**：运行态安全对抗套件（guard/fence/权限/子会话/路径/shell/秘密/包完整性/只读无网/审批自批）+ 反向样本零容忍门禁。
6. **WL-EVAL-UX**：可观测/UX 场景（进度感知、待你处理、通知噪音/SLO、摘要去重、不注入上下文、无伪造 ETA/黑盒）与 workloop 自迭代优化任务生成/限流/dedupe/before-after 门禁。
8. **WL-EVAL-ENV**：环境要求 profile 版本化/构建嵌入、目标环境评估入口（opencode CLI/命令扩展，惰性加载）、quick/full/soak 模式、环境指纹、本地基线自动棘轮、归因封闭集与退出码、脱敏本地报告、显式 `--require` 门禁、零上传/不自动改系统；含 fresh/劣化/环境不足/配置/安全/UNKNOWN 场景反向样本，以及“未调用评估=零负担”自动化断言（无进程/无文件/无网络/无启动/无内存/体积基线门禁）。
9. **WL-EVAL-TUI**：Markdown+JSON 双格式报告写到全局数据目录并保留/清理、RPC 只读投影、`/evaluation` TUI 面板（scorecard/指标趋势/历史/债务/报告路径）、全局状态栏轻量指示、显式 `e` 异步 quick 评估/取消、workloop 详情关联、主会话摘要查询、失败/waiver 通知去重；评估未使用时 TUI 零负担与报告不注入上下文测试。
10. **WL-EVAL-SELF**：自进化治理（waiver 到期/债务任务、指标/场景 deprecation、阈值受保护变更/审批/审计、评估套件自检/变异/假通过检查、趋势报告与长期 soak）。

每步必须交付：可运行入口、Dev Gate 测试+反向样本、运行态/评估证据、性能基线不劣化、文档/废弃计划、存量影响矩阵、回滚/flag；缺项不得进入下一阶段。
