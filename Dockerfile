# auto-doc-crawler 管理后台容器
# 基础镜像 node:24-slim（node:sqlite 需 >=22.5）+ 系统 Chromium（SPA 渲染）
FROM node:24-slim

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    CHROMIUM_PATH=/usr/bin/chromium

RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 依赖层（package-lock 驱动，纯 JS 依赖无原生编译）
COPY package.json package-lock.json ./
COPY scripts/patch-cheerio-select.mjs ./scripts/patch-cheerio-select.mjs
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# 应用层
COPY run.mjs LICENSE ./
COPY src ./src
COPY public ./public
COPY fixture-site ./fixture-site

# 持久化目录（compose 中绑定宿主机卷）
RUN mkdir -p /app/data /app/output

EXPOSE 8787

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "run.mjs", "admin", "--port", "8787"]
