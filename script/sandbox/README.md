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
script/sandbox/sandbox.sh build                  # OPENCODE_CHANNEL=local 构建 dist-local
script/sandbox/sandbox.sh e2e --scenario workloop # 坐实链路并给构建产物发「可部署凭证」
script/sandbox/sandbox.sh ai status|diff         # 查看沙箱 ~/.ai 相对基线的改动
script/sandbox/sandbox.sh ai push [--yes]        # 把 ~/.ai 改动同步回宿主（先备份、检测冲突）
script/sandbox/sandbox.sh deploy --check         # 检查产物凭证 + ~/.ai 已同步 + 隔离运行
script/sandbox/sandbox.sh deploy                 # 替换宿主 opencode（旧版留 .prev，原子替换）
script/sandbox/sandbox.sh deploy --rollback --yes
script/sandbox/sandbox.sh refresh ai|project|all --yes
script/sandbox/sandbox.sh gc [--yes]             # 清悬空镜像与构建缓存（防镜像膨胀）
script/sandbox/sandbox.sh down                   # 停并删容器（状态目录保留）
script/sandbox/sandbox.sh clean [--yes]          # 清理状态目录与容器
```

## 端到端（workloop 场景）

`e2e --scenario workloop`（默认项目挂载 `/projects/mylove-avatar`）：

1. 把项目快照的 `.opencode` / `.ai` 复制到 `/work/e2e/<时间戳>/project`，插件 `dist` 在副本内现编译。
2. 写入最小锚点 + 三段流水线（dev→test→doc）+ mock 模型配置。
3. 起 mock provider（确定性、无 key、无外网；只证明编排正确，不证明模型质量）。
4. 起自建二进制服务 → 触发目录加载 → 等 marker `workloop: registered`。
5. 断言：成功样本 `done` 且三段 evidence 全 `pass`、模型被调用；失败样本落 `blocked`（`dev:fail`）。
6. e2e 通过后写 `$STATE/state/validated.env`（绑定二进制 sha256）；失败不写。

## 本机部署（替换宿主 opencode）

- 默认目标是 `command -v opencode` 的真实路径（本机 = `/data/nodejs/lib/node_modules/@opencode/cli/bin/opencode.exe`），
  也可用 `OC_SANDBOX_DEPLOY_TARGET` 覆盖（测试用临时路径）。
- 部署前硬判据（缺一即拒绝）：
  1. 当前构建产物 sha256 与最近一次 e2e 通过的凭证一致；
  2. 沙箱 `~/.ai` 相对基线无未同步改动（有则先 `ai push --yes`）；
  3. 隔离 HOME/XDG 跑 `--version` 成功且宿主真实运行库签名不变；
  4. 目标没有被运行中的 opencode 进程占用（停服务后在外部终端执行）。
- 安装：先 `cp -a` 生成 `<target>.prev-<时间戳>`，再临时文件 + `mv` 原子替换；不自动重启服务。
- 回滚：`deploy --rollback --yes`（目标被占用时同样拒绝）。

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
