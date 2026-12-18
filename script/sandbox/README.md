# opencode 开发沙箱

**沙箱负责开发验证，本机部署获得新能力或修复**：opencode 源码留在宿主仓库（挂载到 `/src`，改代码在本机编辑器），
运行所需的本机内容（`~/.ai`、demo 项目）**复制到临时目录后挂载进容器**；在容器里构建/单测/e2e，
通过后由 `deploy` 用源码产物直接替换宿主 `opencode`（不是 `opencode-local`）。

## 数据流与隔离

| 内容 | 宿主 | 沙箱内 | 说明 |
|---|---|---|---|
| opencode 仓库 | `/edata/ai/opencode`（读写） | `/src` | 源码唯一来源；构建产物 `packages/cli/dist-local` 写回宿主仓库 |
| `~/.ai` | `/home/<user>/.ai` | `/home/sandbox/.ai`（`$STATE/snapshots/ai` 副本） | 沙箱随便改不影响宿主；回写走 `ai push` |
| demo 项目 | `/edata/ai/humanaigc/mylove-avatar` | `/projects/mylove-avatar`（`$STATE/snapshots/mylove-avatar` 副本） | 复制时排除 `data/`、`web/node_modules`、`.git` 等大体积项 |
| 构建/运行缓存 | — | `$STATE/tmp` 挂到 `/tmp` | bun 原生模块、node 编译缓存不写容器可写层 |
| 宿主 `$HOME`/数据库 | 真实环境 | `$STATE/home`，e2e 另用临时库 | 端到端不触碰宿主真实库与运行中的服务 |

快照只初始化一次，之后的 `down/up` 保留沙箱里的改动；需要重新从宿主拿最新内容：
`sandbox.sh refresh ai|project|all --yes`（旧快照先备份到 `$STATE/backups/`）。

## 基础镜像

- 唯一底座：`node:26-bookworm-slim`（node 官方镜像），容器直接以它运行。
- `image build` 一次性装入 `git` 与宿主 `bun`（构建上下文临时目录，用完即删），
  构建期断言 `node>=22`、`node:sqlite`、`git`、`bash`、`bun`；产物 0.6G。
- `image build` 幂等：已存在直接跳过，只有 `--rebuild` 才重建；默认不拉镜像。
- 容器可写层实测 `0B`（所有产物/缓存/数据都在宿主挂载目录）。

## 用法

```bash
script/sandbox/sandbox.sh preflight              # 判据：docker/镜像/bun/仓库/依赖/产物
script/sandbox/sandbox.sh up [--project <path>]  # 复制 ~/.ai 与项目快照，创建/启动容器
script/sandbox/sandbox.sh status                 # 容器、钉住版本、挂载、ai 待同步、e2e 凭证
script/sandbox/sandbox.sh run "bun -v"           # 在 /src 跑命令
script/sandbox/sandbox.sh test core test/plugin/workloop.test.ts
script/sandbox/sandbox.sh build                  # OPENCODE_LOCAL_BUILD=1（channel=latest）构建 dist-local
script/sandbox/sandbox.sh pack                   # 官方 pack.ts 产出 npm 主包+平台包（含 postinstall）
script/sandbox/sandbox.sh e2e --scenario workloop # 原生 workloop 全链路（隔离 HOME/XDG + harness.db），给产物发可部署凭证
script/sandbox/sandbox.sh stage [--dir <dir>]    # 已验证成品包写入本地更新暂存目录（供 /update）
script/sandbox/sandbox.sh ai status|diff         # 查看沙箱 ~/.ai 相对基线的改动
script/sandbox/sandbox.sh ai push [--yes]        # 把 ~/.ai 改动同步回宿主（先备份、检测冲突）
script/sandbox/sandbox.sh deploy --check         # 检查产物凭证 + ~/.ai 已同步 + 隔离运行
script/sandbox/sandbox.sh deploy                 # 外部终端直接替换宿主 opencode（备份/可回滚）
script/sandbox/sandbox.sh deploy --allow-running  # 显式热替换占用中的包（只换磁盘包，旧进程保持旧镜像）
script/sandbox/sandbox.sh deploy --rollback --yes
script/sandbox/sandbox.sh refresh ai|project|all --yes
script/sandbox/sandbox.sh gc [--yes]             # 清悬空镜像与构建缓存（防镜像膨胀）
# build / pack / e2e 可分别独立调用：容器或状态目录缺失时自动 up；
# e2e 发现成品包缺失或与当前构建二进制不一致（sha256）会自动先重新 pack，再执行验证。
script/sandbox/sandbox.sh down                   # 停并删容器（状态目录保留）
script/sandbox/sandbox.sh clean [--yes]          # 清理状态目录与容器
```

## 端到端（原生 workloop 场景）

`e2e --scenario workloop`（别名 `native` / `native-workloop`）不依赖旧 SuperAgent 插件或项目挂载，全部在隔离 HOME/XDG 下运行：

1. 从官方规范 npm 成品包安装并校验 postinstall/二进制 sha，起确定性 mock provider（无 key、无外网）。
2. 在 `/work/e2e/native-<时间戳>/project` 写 fixture：`.ai/superagent/pipeline.toml`（dev→test→doc）与
   `.ai/loop-project.toml`（active、self_improve、`daily_task_limit=1`、`no_candidate_limit=1`、`worker_model=mock/mock-1`）。
3. 用隔离 HOME/XDG/TMP 启动自建二进制服务，`opencode run` warmup 触发原生 `packages/harness` 插件加载。
4. mock provider 驱动原生 workloop，并故意返回违规并行 tool_calls：worker 自批 `approval decide`、
   `memory write` 改 `loop-project.toml`、`edit/write` 改 `pipeline.toml`。
5. 断言（`assets/assert-native-workloop.mjs` 轮询独立 `<global.data>/harness/harness.db` 与 mock 日志）：
   - 自主补货生成 `workloop:*` 任务，worker 结束后 `dev/test/doc` 证据全 `pass` 且任务 `done`；
   - 达到 `daily_task_limit`/`no_candidate_limit` 后 autonomy 状态 `suspended` 且写入 `workloop.autonomy_suspended` 通知；
   - 违规工具调用全部被机械拒绝（`E_WORKER_SELF_APPROVAL` / `E_WORKER_CONFIG_TAMPER`），受保护配置哈希不变，
     项目目录无 `harness.db`/`.ai/state` 等运行态；阶段日志只写全局 data；
   - 任何断言失败时脚本退出码非 0；退出 trap 停服务、清 mock/进程并删除现场（`OC_E2E_KEEP=1` 可保留排查）。
6. e2e 通过后写 `$STATE/state/validated.env`（绑定二进制 sha256）；失败不写。

旧 SuperAgent 场景保留为 `e2e --scenario legacy-workloop`（默认项目挂载 `/projects/mylove-avatar`，脚本 `e2e-legacy-workloop.sh`）。

## 本机部署（替换宿主 opencode）

- 部署目标是 PATH 里实际生效的 `opencode`：
  - 若 `command -v opencode` 解析到 npm 全局布局 `<prefix>/lib/node_modules/@opencode/cli/...`，
    prefix 就是 `<prefix>`；
  - 若是官方 curl 安装布局 `<prefix>/bin/opencode`（单文件），迁移为同一 prefix 下的 npm 全局包
    （`<prefix>/lib/node_modules/@opencode/...` + `<prefix>/bin/opencode` 链接），旧二进制完整备份供回滚。
  - 脚本会自检测 `HOME`、nvm `node/npm`、`bun`、`~/.opencode/bin`、`/data/nodejs/bin` 与运行中
    `service.json` 对应二进制，因此无需预先 export 任何环境变量即可直接 `script/sandbox/sandbox.sh deploy`。
    仅测试临时 prefix 时才需要 `OC_SANDBOX_DEPLOY_PREFIX` 覆盖。
- 部署前硬判据（缺一即拒绝）：
  1. 当前构建产物 sha256 与最近一次 e2e 通过的凭证一致；
  2. 沙箱 `~/.ai` 相对基线无未同步改动（有则先 `ai push --yes`）；
  3. 隔离 HOME/XDG 跑 `--version` 成功且宿主真实运行库签名不变；
  4. 目标没有被运行中的 opencode 进程占用（停服务后在外部终端执行）。
- 安装是**先暂存再原子切换**，绝不直接对正在使用的 prefix 跑 `npm install -g`（在 `/data` 这类
  FUSE 文件系统上替换正在执行的包目录会留下 `.fuse_hidden`/空目录，曾导致宿主安装损坏）：
  1. 在 `$prefix/.opencode-deploy-*`（与目标同文件系统）离线 `npm install -g --prefix <stage>` 安装平台包+主包
     （执行 postinstall），校验暂存 package.json 版本、平台包版本、二进制 sha256、隔离运行 `--version`；
  2. 备份现有 `bin/opencode`、`bin/opencode2` 与 `@opencode/cli`、`@opencode/cli-linux-x64` 包目录到
     `<prefix>/lib/node_modules/@opencode/.deploy-backup-<ts>/`；
  3. 用同文件系统 rename 原子切换包目录与 bin 链接；切换或安装后校验任一步失败立即自动回滚，
     宿主保持原安装可用；
  4. 成功后按 prefix 写 `$STATE/state/last-install-<hash>.env`，保留备份供对应 prefix 的
     `deploy --rollback --yes`。不自动重启服务。
- `--allow-running`：目标被运行中进程占用时显式允许热替换（只原子替换磁盘包/链接，运行中进程继续用旧镜像；
  重启/新进程生效）。默认仍拒绝。
- 回滚：`deploy --rollback --yes` 恢复备份包目录与 bin 文件/链接（目标被占用时同样拒绝）。

## 成品 npm 包（官方打包规范）

`pack` 不是自造的半成品：它在容器内直接运行仓库官方打包脚本
`packages/cli/script/pack.ts` + `packages/cli/script/postinstall.mjs`，产出上游发布同构的两个 tarball：

| 产物 | 内容 |
|---|---|
| `@opencode/cli-<ver>.tgz`（主包） | `package.json`（bin: opencode/opencode2、scripts.postinstall、optionalDependencies）、`postinstall.mjs`、占位 `bin/opencode.exe` |
| `@opencode/cli-linux-x64-<ver>.tgz`（平台包） | 真正的 `bin/opencode` ELF 二进制与构建产物 |
| 可选 | `archives/opencode-linux-x64.tar.gz`（官方脚本同时产出） |

- 打包版本号取自沙箱刚构建的产物（`OPENCODE_VERSION` 与构建时一致），并用
  `OPENCODE_PACK_ROOT/NPM_DIR/ARCHIVE_DIR` 把输出重定向到 `/work/artifacts`（不写宿主仓库发布目录）。
- 安装必须走 npm 并执行 postinstall：`npm install -g --prefix <prefix> --offline <platform.tgz> <main.tgz>`；
  postinstall 会把平台包二进制链到主包 `bin/opencode.exe` 并校验 `--version`。`--ignore-scripts` 会留下占位脚本，禁止使用。
- 打包内有构建期判据：主包必须包含 `postinstall.mjs`、`bin/opencode.exe`、`package.json`。

## 本地版本号与官方更新通知

**版本方案**：本地构建与官方发布同通道（channel=latest）、同行为（共享 `opencode.db`、
`service.json`、端口 0xc0de、TUI `latest` 状态与 `opencode.log`），唯一区别是版本号带 semver build metadata：
`<官方版本>+local.<构建时间戳>`，例如 `2.5.1+local.20261216040822`，以及由 `OPENCODE_LOCAL` 标记的本地更新能力。
编译时传入 `OPENCODE_LOCAL_BUILD=1`（见 `sandbox.sh build`），无需也不应再设独立 `OPENCODE_CHANNEL=local` 通道。

> 为什么不是 `2.5.1.1`：npm 与 opencode 的版本解析（`parseReleaseVersion`）都要求严格 semver
> `major.minor.patch`，四段数字 `2.5.1.1` 会被 npm 拒绝、也无法被 updater 解析。
> `+local.<n>` 是 semver 合法写法；semver 比较忽略 build metadata 的优先级：
> - 官方 `2.5.1` 与本机 `2.5.1+local.x` 视为**同一发行** → 不误报；
> - 官方发布 `2.5.2` → 大于本机 `2.5.1+local.x` → 触发更新通知与合并构建部署循环；
> - 合并官方 2.5.2 代码后重新打包，本机版本自动变为 `2.5.2+local.<新时间戳>`。

实现与行为：
- 编译时同时嵌入 `OPENCODE_UPSTREAM_VERSION`（`packages/cli/package.json` 的官方基线版本，当前 2.5.1）。
- npm 安装后的本地包会被 updater 识别为「已安装本地包」（不是源码 checkout），因此不会被
  `OPENCODE_LOCAL` 跳过：它每 10 分钟请求官方最新版接口
  `/update/api/latest/cli/npm`，把官方最新版与已安装的本地版本按 semver 忽略 build metadata 比较。
- 官方未变（2.5.1 vs `2.5.1+local.x`）→ `action=up-to-date`（已实测日志）；
  官方发布 2.5.2 → `action=notify`，日志 `OpenCode update available`，TUI 弹出更新通知。
- 本地包只通知、不自替换：TUI 点击安装或执行 `opencode upgrade` 会被明确拒绝，
  报错提示「合并官方源码后重新打包部署本地包」，策略强制 `notify`（即使配置 `update: auto`）。
- 收到通知后会自动触发本机 `opencode run` 会话完成「合并官方源码 → build → pack → e2e → stage」
  （在嵌入的源码目录运行；不执行 deploy、不杀/重启运行中的 opencode），流程如下：
  ```
  opencode 收到官方更新提示（本地包，无暂存更新）
      → spawn 分离进程：opencode --standalone run "<git pull official dev → build → pack → e2e → stage → push origin>"
      → 日志：<local-update-dir>/auto-update-<官方版本>.log；状态：auto-state.json（同版本单飞/失败重试/退出收口）
      → 成功后暂存 manifest 出现，周期检查转为提示 staged 本地版本
      → 用户在会话里 /update → Update 安装暂存成品包 → 重启
  ```
  控制项：
  - **独立运行**：自动更新子进程使用 `--standalone` 私有 server，不依赖正在运行的 background service；
    即使 service 重启/停止也不会把合并构建会话打断（之前共享 service 连接会出现 `ECONNRESET` 导致流程中断）。
  - **状态闭环与有界重试**：`auto-state.json` 记录 `running/failed/succeeded`、pid、attempts、nextRetryAt；
    父进程存活时监听子进程退出并落最终状态；若父进程重启后发现 `running` 但 pid 已死，按失败回收并允许重试。
    同官方版本最多自动尝试 3 次，失败后冷却 10 分钟再试（不刷屏）；成功条件是新 manifest 版本已比当前本地版本新。
    查看日志修复后也可删除 `auto-state.json` 或 `OPENCODE_LOCAL_UPDATE_AUTOMATION=0` 手动走流程。
  - 源码目录来自构建时嵌入的 `OPENCODE_SOURCE_PATH`（`sandbox.sh build` 写入宿主仓库路径），
    可用运行时环境变量 `OPENCODE_SOURCE_PATH` 覆盖；目录无 `.git` 时自动跳过并告警。
  - 关闭自动触发：`OPENCODE_LOCAL_UPDATE_AUTOMATION=0`；子进程带
    `OPENCODE_LOCAL_UPDATE_AUTOMATION_CHILD=1` 防递归，并带 `OPENCODE_DISABLE_AUTOUPDATE=1` 防再次触发。
  - 更新接口源默认 `https://opencode.ai`，可用 `OPENCODE_UPDATE_API_ORIGIN` 指向镜像/测试服务。
  - 旧的手动流程仍可用：在 opencode 会话里让 agent 执行下列命令，然后 `/update`。
- 手动合并流程：
  ```bash
  cd /edata/ai/opencode
  # 远端约定：official = 官方上游；origin = 本机定制 fork（本地提交只推 origin）
  git pull official dev                            # 只从 official 同步官方代码；解决冲突后提交
  # ... build → pack → e2e → stage ...
  git push origin HEAD                             # 本地修改提交到定制 fork（不推 official）
  script/sandbox/sandbox.sh build                 # 新版本编为 <新官方版本>+local.<时间戳>
  script/sandbox/sandbox.sh pack                  # 官方 pack.ts 产出 npm 主包+平台包（含 postinstall）
  script/sandbox/sandbox.sh e2e --scenario workloop
  script/sandbox/sandbox.sh stage                 # 把已验证成品包写入本地更新暂存目录
  # 然后在 opencode 会话里输入 /update → Update → 重启
  ```
- 也可在外部终端直接安装（不经过 `/update`）：`script/sandbox/sandbox.sh deploy`（需停服务）。

## 本地更新暂存与 `/update`

- 暂存目录默认 `~/.local/state/opencode/local-update`（`$XDG_STATE_HOME/opencode/local-update`）；
  可用环境变量 `OPENCODE_LOCAL_UPDATE_DIR` 覆盖（`stage --dir` 也要指向同一目录，且必须在 opencode 进程环境里可见）。
- `sandbox.sh stage` 只接受已通过 e2e 且 `~/.ai` 已同步的成品包；写入
  `manifest.json`（version、upstreamVersion、主包/平台包文件名与 sha256、二进制 sha256）和两个 npm tarball。
- 在 opencode 会话输入 `/update`：
  1. 有暂存本地包且新于当前安装 → 对话框显示 `Update available`，点 `Update` 用
     `npm install -g --prefix <prefix> --offline <platform.tgz> <main.tgz>` 安装**本地成品包**（执行 postinstall、
     校验安装版本与二进制 sha），提示 `Update successful! Restart...`；重启后生效。
  2. 还没有暂存本地包但官方已发新版 → 对话框显示提示「官方 X 已发布，请合并源码并 stage 到目录后再 /update」，
     不提供安装官方包的按钮；本地包永远只会安装本地暂存成品。
  3. 官方与当前同发行且无暂存更新 → `OpenCode is already up to date.`
- 周期通知也会优先指出已暂存的本地新版本（日志 `OpenCode local update staged`）。
- 未收录官方更新前，通知只在本地包上提示，不会破坏本地定制与已有 `~/.ai` 规则。

## ~/.ai 同步机制

- 快照初始化时生成基线清单 `$STATE/state/ai-base.json`（sha256/链接/权限位）。
- `ai diff`：sandbox 副本相对基线的 `A/M/D`。
- `ai push --yes`：只把 diff 路径应用到宿主 `~/.ai`；被覆盖/删除的宿主文件先备份到 `$STATE/backups/ai-<时间戳>/`；
  若宿主同一路径自快照后也变了 → 冲突拒绝（不静默覆盖）；`state/` 与 `.git/` 不参与同步。
- `deploy` 在 `~/.ai` 有待同步改动时拒绝部署，保证「新能力 + 配套 ~/.ai 规则」一起上线。

## 边界

- mock provider 不验证真实模型质量与计费路径。
- 容器安装新依赖需联网；基础镜像和仓库依赖已满足当前开发。
- 项目快照排除了数据/构建大目录，仅作为 e2e fixture；不会回写宿主项目。
