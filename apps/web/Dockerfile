# Build from the repo root: docker build -f apps/web/Dockerfile .
FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
RUN corepack enable
WORKDIR /repo
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web ./apps/web
RUN pnpm install --frozen-lockfile --filter @sql-eval/web && pnpm --filter @sql-eval/web build

FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
# npm and corepack are never run here; removing them drops their bundled CVEs. apk upgrade picks up OS fixes newer than the pinned base.
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# NEXT_MANUAL_SIG_HANDLE hands SIGTERM to graceful.mjs (Next would exit 143 without draining health checks).
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3001 HOSTNAME=0.0.0.0 NEXT_MANUAL_SIG_HANDLE=true
WORKDIR /app
COPY --from=build --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --chown=node:node apps/web/graceful.mjs ./apps/web/graceful.mjs
USER node
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3001/api/healthz || exit 1
STOPSIGNAL SIGTERM
CMD ["node", "apps/web/graceful.mjs"]
