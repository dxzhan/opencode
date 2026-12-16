# opencode 开发沙箱

隔离的 opencode 开发环境：**代码在宿主、执行在容器**。仓库以 bind mount 进入容器（`/src`），
改代码仍用本机编辑器；构建、类型检查、单测、端到端都在容器里跑，不污染宿主的 `$HOME`。

## 为什么存在

- 在源码上开发能力，而不是给二进制打补丁。
- 自建二进制被运行中的服务占用时，无法在宿主直接跑「起服务 + 端到端」；容器里可以。
- 宿主 `$HOME/.config/opencode`、`~/.local/share/opencode`、`~/.ai/state/harness.db` 不被测试触碰。

## 契约（改本目录前先读）

| 项 | 规则 |
|---|---|
| 仓库 | 只挂**本仓库**（`/src`，读写）。其它项目要用 `--consumer <path>` 显式只读挂到 `/consumer` |
| 基础镜像 | `node:26-bookworm-slim`（node 官方，唯一底座）；`image build` 时一次性装入 `git` 与 `bun`（宿主二进制拷入，不联网下载），容器直接以该镜像运行，**不每次装依赖** |
| 宿主隔离 | `HOME`/`XDG_*` 指向沙箱状态目录；容器内不写宿主配置；进程以宿主 UID 运行（产物归属与宿主一致） |
| 版本钉住 | 镜像 ID、bun 版本、仓库 HEAD 写进 `state/sandbox.env`，`status` 现算比对 |
| 模型 | 端到端用 `assets/mock-provider.mjs`：确定性、无 key、无外网。**它只证明编排正确，不证明模型质量** |
| 判据 | 全部走退出码；缺镜像/缺 bun/缺二进制一律非 0 并说明怎么补，MUST NOT 静默降级 |
| 缓存外置 | `/src`（构建产物 `dist-local`）、`HOME`/`XDG_*`、`/tmp`（bun 原生模块、node 编译缓存）全挂宿主状态目录，容器可写层不积累缓存（实测 < 1MB） |
| 清理 | 状态目录默认 `/tmp/opencode/opencode-sandbox`（tmpfs）；`clean` 默认只打印，`--yes` 才删 |

## 用法

```bash
script/sandbox/sandbox.sh preflight              # 判据：docker/镜像/bun/仓库/二进制
script/sandbox/sandbox.sh image build            # 建基础镜像（已存在则跳过，绝不重复建/拉）
script/sandbox/sandbox.sh up                     # 创建或启动容器（幂等）
script/sandbox/sandbox.sh status                 # 容器、钉住版本、挂载、占用
script/sandbox/sandbox.sh run "bun -v && node -v"  # 在 /src 里跑任意命令
script/sandbox/sandbox.sh test core test/plugin/workloop.test.ts   # 包名 + 相对测试路径
script/sandbox/sandbox.sh typecheck
script/sandbox/sandbox.sh build                  # 构建 local 通道二进制到 packages/cli/dist-local
script/sandbox/sandbox.sh e2e --scenario workloop --consumer <项目路径>
script/sandbox/sandbox.sh shell                  # 交互 shell（/src）
script/sandbox/sandbox.sh deploy --check         # 只验证产物能隔离运行、真实库不变
script/sandbox/sandbox.sh deploy                 # 装到 ~/.local/bin/opencode-local（带 .prev 备份）
script/sandbox/sandbox.sh deploy --rollback --yes
script/sandbox/sandbox.sh down                   # 停并删容器（状态目录保留）
script/sandbox/sandbox.sh gc [--yes]             # 清悬空镜像与构建缓存（防膨胀）
script/sandbox/sandbox.sh clean [--yes]          # 打印/执行清理
```

镜像解析顺序：`$OC_SANDBOX_IMAGE` → `opencode-sandbox-base:local` → `$OC_SANDBOX_NODE_BASE`
（默认 `node:26-bookworm-slim`）。底座只用 node 官方镜像，不引入第三方镜像。
`image build` 在 `node:26-bookworm-slim` 上只装 `git`、拷入宿主 `bun`（构建上下文临时目录，
构建完即删），并在构建期断言 node≥22 / `node:sqlite` / git / bash / bun。
默认不拉取；需要时 `sandbox.sh image --pull`。

## 镜像策略（不重复构建、不重复拉取）

- 基础镜像 `opencode-sandbox-base:local`：`FROM node:26-bookworm-slim`，一次性装入 `git` 与 `bun`
  （bun 从宿主二进制拷入，不联网下载），容器直接以它运行，不在每次启动时安装任何依赖。
- `image build` 幂等：已存在直接返回；只有显式 `--rebuild` 才重建（重建复用已缓存层）。
- registry 不可达时不拉取；需要时 `image --pull` 才联网。
- 仓库 `node_modules` 由宿主 `/src` 挂载直接复用，容器内不重装。
- 膨胀只可能来自 e2e 现场。`/work/e2e` 自动保留最近 5 次（`OC_SANDBOX_KEEP` 可调），
  旧现场在每次 e2e 开始时由脚本自清；`gc --yes` 清悬空镜像/构建缓存；`clean --yes` 删状态目录与容器。

## 部署（源码 → 本机能力）

```bash
sandbox.sh build               # 容器内构建 local 通道二进制（唯一的产物来源）
sandbox.sh deploy --check      # 隔离 HOME/XDG 跑 --version，断言真实运行库未被改动
sandbox.sh deploy              # 原子安装到 ~/.local/bin/opencode-local，旧版留 .prev-<时间戳>
sandbox.sh deploy --rollback --yes
```

`deploy` 拒绝覆盖**正被运行中进程使用**的目标二进制；安装只对新进程生效，
不重启当前服务——切换时机由人决定（会话结束/停机窗口）。

## 端到端（workloop 场景）

`e2e --scenario workloop --consumer <path>` 在容器内做完整链路：

1. 用 `/src` 里已构建的二进制（`packages/cli/dist-local/.../opencode`），缺则报错让你先 `build`。
2. 把 consumer 的 `.opencode`（插件源码/agents）与 `.ai` 拷到 `/work/e2e/<时间戳>/project`，
   `node_modules` 用符号链接指回只读的 `/consumer`，插件 `dist` 在副本内现编译。
3. 起 mock provider，写入最小锚点与三段流水线（dev→test→doc），注册项目、加一条待办。
4. 起服务 → 等插件 marker 出现 `workloop: registered` → 等待办被认领并结算。
5. 断言：成功样本 `done` 且三段 evidence 全 `pass`、模型确实被调用过；
   再放一条 stage 必失败的样本，断言落 `blocked` 且原因含 `dev:fail`。

任一步不符即非 0 退出。失败时打印服务日志尾部与 `path`，不猜原因。

## 边界（明确不承诺）

- mock provider 不验证真实模型行为、工具调用质量与计费相关路径。
- 容器内需要新依赖时 `bun install` 要联网；宿主 registry 不可达时请先在宿主装好再挂载。
- 不代替「宿主并排安装 + 用户切换」：`~/.local/bin/opencode-local` 的替换仍是宿主动作。
