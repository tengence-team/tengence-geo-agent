# tengence-geo-agent 容器镜像
# 基础镜像与 website/website-mobile 一致：阿里云私仓 node:22-alpine

# 运行阶段 - node:22-alpine
FROM registry.cn-shenzhen.aliyuncs.com/tengence/node:22-alpine AS runner
WORKDIR /app

# 淘宝镜像 CDN 部分时段仅返回 IPv6 记录，阿里云 ECS 无公网 IPv6 → 强制 IPv4（与 website-mobile 一致）
ENV NODE_OPTIONS="--dns-result-order=ipv4first"
ENV NODE_ENV=production

# 复制源码（node_modules、tests 等已在 .dockerignore 排除）
# workspaces 内部包（@tengence/geo-*）依赖 npm 在源码就位后建立符号链接，须先 COPY 再安装
COPY . .

# 生产依赖安装（淘宝镜像源 + 缓存挂载加速；内部 workspace 包由 npm 链接到 node_modules/@tengence）
# 预发构建沙箱网络偶发抖动：降低并发、加大超时与重试，避免单个 tgz 超时整包失败
RUN --mount=type=cache,target=/root/.npm \
    npm config set registry https://registry.npmmirror.com && \
    npm config set fetch-retries 5 && \
    npm config set fetch-retry-mintimeout 20000 && \
    npm config set fetch-retry-maxtimeout 120000 && \
    npm config set fetch-timeout 120000 && \
    npm config set maxsockets 3 && \
    npm ci --omit=dev --prefer-offline --no-audit --no-fund

# 非 root 运行（与 tengence-mcp 一致）+ 状态目录
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 geo && \
    mkdir -p /var/data /var/logs && chown -R geo:nodejs /app /var/data /var/logs
USER geo

# 端口（HTTP/BFF 入口：/api/agent/runs + SSE + /api/health）+ 状态卷
EXPOSE 8788
VOLUME /var/data

# 启动 HTTP/BFF 入口
CMD ["node", "packages/geo-http/bin/geo-http.js"]
