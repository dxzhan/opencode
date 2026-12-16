# 沙箱基础镜像：构建一次、长期复用（registry 不可达时也能建，不联网）。
#
# 只做两件事：钉住一个稳定 tag，并把「容器底座必须能跑 node/git/bash」写成构建期判据。
# node 由底座提供；bun 从宿主只读挂载（避免版本分叉）；e2e/插件依赖都在挂载卷里。
ARG BASE=mcr.microsoft.com/playwright:v1.64.1-noble
FROM ${BASE}

LABEL ai.sandbox.base=opencode-dev
LABEL ai.sandbox.requires="node>=22,node:sqlite,git,bash"

# 构建期判据：底座缺任何一项就直接失败，而不是等到 e2e 才炸。
RUN set -eu; \
    node -e 'const [a]=process.versions.node.split(".").map(Number); if(a<22) process.exit(3)'; \
    node -e 'if(typeof require("node:sqlite").DatabaseSync!=="function") process.exit(4)'; \
    git --version >/dev/null; \
    bash -c 'exit 0'

WORKDIR /src
