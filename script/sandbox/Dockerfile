# 沙箱基础镜像：node 官方 slim + 运行必需组件一次装齐（git、bun）。
#
# 构建一次、长期复用：`image build` 幂等（已存在跳过），只有 `--rebuild` 才重建。
# 容器直接以本镜像运行（不每次装依赖）；仓库与依赖从宿主挂载到 /src。
# bun 从宿主二进制拷入（构建上下文由 sandbox.sh 暂存），避免联网下载与版本分叉。
ARG BASE=node:26-bookworm-slim
FROM ${BASE}

LABEL ai.sandbox.base=opencode-dev
LABEL ai.sandbox.requires="node>=22,node:sqlite,git,bash,bun"

# 只补运行必需组件：git。其余（node、bash、tar）由官方镜像提供；bun 由下方 COPY 加入。
RUN set -eu; \
    apt-get update -qq; \
    apt-get install -y -qq --no-install-recommends git; \
    rm -rf /var/lib/apt/lists/*; \
    git --version >/dev/null; \
    bash -c 'exit 0'; \
    tar --version >/dev/null

# bun 由 sandbox.sh 暂存到构建上下文（宿主 bun 的真实二进制），不联网、不重复下载。
COPY bun /usr/local/bin/bun
RUN chmod 755 /usr/local/bin/bun

# 构建期判据：缺任何一项直接失败，不等到 e2e 才炸。
RUN set -eu; \
    node -e 'const [a]=process.versions.node.split(".").map(Number); if(a<22) process.exit(3)'; \
    node -e 'if(typeof require("node:sqlite").DatabaseSync!=="function") process.exit(4)'; \
    bun -v >/dev/null; \
    git --version >/dev/null

WORKDIR /src
