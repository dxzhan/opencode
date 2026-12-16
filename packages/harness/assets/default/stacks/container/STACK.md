# stacks/container

> **样本量 6**。
> **形态主要来自 compose 文件的实际写法差异**，不是来自理论最佳实践。

## 必读

- **有依赖的容器 MUST 有 healthcheck**：`depends_on` 只等容器启动，不等服务可用。无 healthcheck 时上游会在后端未就绪时开始连，表现为间歇性连接失败，且**首次运行正常、重启后失败**。
- **MUST NOT 用 `restart: unless-stopped` 掩盖启动失败**：它会让"配置错"表现为"服务反复重启"，把确定性的配置错误变成难查的时序问题。
- **数据库凭据 MUST 用变量插值**（`${DB_USER}`），MUST NOT 硬编码。硬编码后改密码只改一处，容器仍用旧值。
- **`volumes` 挂载宿主路径会覆盖镜像内路径**：绑定的源目录在宿主不存在时，Docker 会**自动创建为 root 拥有的空目录**，随后容器内写入的产物落到那里且权限错乱。MUST 预先创建并设对属主。
- **MUST NOT 在 compose 里写 `privileged` / `cap_add` 作为"修不好就放开"的退路**：它把权限问题变成安全问题，且在宿主机上生效范围远大于容器。
- **镜像构建上下文 MUST 有 `.dockerignore`**：缺它会把 `node_modules`、`.git`、`.env` 打进构建上下文，导致构建极慢且**密钥进镜像层**。

## 开发 / 测试 / 运行环境一致性（origin: qBittorrent-Enhanced-Edition，2026-10-05）

- **依赖 MUST 用构建指定版本，MUST NOT 用系统/apt 版本兜底**：宿主 Qt 6.4 的插件/库与构建 6.11 二进制混用，症状是静默 ABI 错配（插件拒载或行为漂移），不是清晰报错。
- **二进制 RUNPATH 内嵌什么路径，运行环境 MUST 按同路径复现**：把依赖目录 bind mount 到 RUNPATH 的原字面路径（如 `CACHE:/usr/src`），rpath 直接命中；`LD_LIBRARY_PATH` 拼接是第二套真相，与构建容器的挂载约定一分叉就变成"某条链路能跑、另一条缺库"。开发/测试/运行三环境共用同一挂载约定，路径逐字一致。
- **多架构下 `image: tag` 是移动靶**：经典 overlay2 存储一 tag 只指一架构，另一架构拉取后 tag 即翻转，原架构消费者下次平台错位（症状 `image's platform does not match` + `cannot execute: required file not found`）。MUST `platform:` 显式 pin，取值按宿主 `uname -m` 推导后注入。
- **容器内运行 uid MUST 显式声明**：默认 root 往 bind 目录写，宿主 `rm -rf` 会被子目录 root 属主卡死、残留只能 sudo 清。用 `user: "${UID:-0}"` 映射成宿主 uid；**需要 root 的服务（如 apt-get）刻意不映射**——按服务判定，不搞全文件一刀切。

## docker compose 运用（同上 origin）

- **compose 的 `:?` 变量校验是文件级的**：一个文件里只起单个服务，也会校验文件内其他服务的必需变量 ⇒ 按**入口**拆文件（一入口一文件），否则入口被它根本不用的变量卡死。
- **`compose run` 默认不发布服务的 `ports`**：要端口必须 `-P/--service-ports`，否则映射缺失且**无任何报错**（表现为"容器起来了但连不上"）。
- **宿主 shell 的 export 不进容器**：容器内要用的开关/过滤值 MUST 经服务 `environment:` 段直通；值里含 `|`、引号时 MUST NOT 随整条命令串进（shell 会按管道/字面量展开）——传纯值，容器内用双引号展开。
- **镜像名需要运行时回落（本地 tag → 官方 tag → 重试 pull）的链路 MUST NOT 收编进 compose**：`image:` 只能静态声明，收编即「脚本一份、compose 一份」双源，回落逻辑必然漂移；这类链路保持脚本单源，其他服务再进 compose。

## docker 体积纪律（同上 origin）

- **体积膨胀只可能来自 `docker build`**（层被 commit 进镜像）。`docker run --rm` 的可写层用完即弃：apt/编译工具链装在**运行期**容器不进镜像；build/test scratch 依赖一律 bind mount 产物目录；**self-contained runtime image** 只复制实际需要的 `.so` / app / 最小 runtime，MUST NOT 把编译工具链、源码、cache、docs 塞进 runtime。判断一次操作是否让镜像变大，只看有没有触发 build/commit。
- **Base image 选型**：Ubuntu **26.04**；Debian **bookworm**（满足 glibc/toolchain/Qt/系统库版本要求时优先更小 slim）；Alpine **3.25**（真正 musl-static + runtime 依赖已满足时优先更小）。MUST 显式钉版本，MUST NOT 用 `latest`；MUST NOT 为省事把 **build image** 当 **runtime image**。
- **Build / runtime 分离**：build/toolchain image 承载编译器、Qt/QtTools dev、源码构建依赖、cache、测试；runtime image 只承载 app + 最小 runtime libs + CA certs + 必要 config。两者分别按实际依赖 `ldd` / plugin `ldd` / launch + SQLite + `.dockerignore` + 镜像 size 检查；选择 base + flavor 的前提是 **功能满足**，最小不等于牺牲必需能力。
