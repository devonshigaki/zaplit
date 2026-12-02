# Multi-stage monorepo build for production
FROM node:22-alpine AS base

FROM base AS builder
RUN apk add --no-cache libc6-compat
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@10.32.1 --activate

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY zaplit-com/package.json ./zaplit-com/
COPY zaplit-org/package.json ./zaplit-org/
COPY scripts-ts/package.json ./scripts-ts/
COPY packages ./packages

RUN pnpm install --frozen-lockfile --config.strict-dep-builds=false

COPY zaplit-org ./zaplit-org

ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter zaplit-org build

RUN mkdir -p /app/deploy/zaplit-org/.next && \
    if [ -f /app/zaplit-org/.next/standalone/zaplit-org/server.js ]; then \
      cp -a /app/zaplit-org/.next/standalone/. /app/deploy/; \
    else \
      cp -a /app/zaplit-org/.next/standalone/. /app/deploy/zaplit-org/; \
    fi && \
    cp -a /app/zaplit-org/.next/static /app/deploy/zaplit-org/.next/static && \
    cp -a /app/zaplit-org/public /app/deploy/zaplit-org/public 2>/dev/null || true

FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080
ENV HOSTNAME="0.0.0.0"

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder --chown=nextjs:nodejs /app/deploy/ ./

WORKDIR /app/zaplit-org
RUN mkdir -p .next/cache && chown -R nextjs:nodejs .next

USER nextjs

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://localhost:' + (process.env.PORT || 8080) + '/api/health', (r) => {process.exit(r.statusCode === 200 ? 0 : 1)})" || exit 1

CMD ["node", "server.js"]

