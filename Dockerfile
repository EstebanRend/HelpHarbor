# syntax=docker/dockerfile:1.7
# Production images for staging and the public demo.
#
#   docker build --target api -t helpharbor-api .
#   docker build --target web --build-arg API_BASE_URL=https://api.staging.example.com -t helpharbor-web .
#
# The web app's `/api/*` rewrite is fixed when Next.js builds, so the web image
# is built per environment with that environment's API URL.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH \
    TURBO_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1
# Installed with npm rather than Corepack, whose signature check fails on some Node 22 releases.
RUN npm install --global pnpm@10.18.0 && npm cache clean --force
WORKDIR /repo

# Dependencies first so they stay cached until the lockfile changes.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/e2e/package.json apps/e2e/
COPY packages/contracts/package.json packages/contracts/
COPY packages/sla-engine/package.json packages/sla-engine/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile --config.manage-package-manager-versions=false

FROM deps AS build-api
COPY tsconfig.base.json turbo.json ./
COPY packages packages
COPY apps/api apps/api
RUN pnpm exec turbo run build --filter=@helpharbor/api \
 && pnpm --filter @helpharbor/api deploy --prod --legacy /out/api

FROM deps AS build-web
ARG API_BASE_URL
RUN test -n "$API_BASE_URL" || (echo "build with --build-arg API_BASE_URL=<the API's URL>" >&2; exit 1)
ENV API_BASE_URL=$API_BASE_URL HELPHARBOR_WEB_STANDALONE=1
COPY tsconfig.base.json turbo.json ./
COPY packages packages
COPY apps/web apps/web
RUN pnpm exec turbo run build --filter=@helpharbor/web

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]

# NestJS API + BullMQ workers. Run `node dist/database/indexes-cli.js` before
# each release (the staging pre-deploy command) and `node dist/seed/seed.js` to seed.
FROM runtime AS api
COPY --from=build-api --chown=node:node /out/api ./
ARG APP_VERSION=0.0.0
ENV APP_VERSION=$APP_VERSION API_PORT=4000 LOG_FORMAT=json
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.API_PORT+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]

# Next.js standalone server. API_BASE_URL is also read at runtime by Server Components.
FROM runtime AS web
COPY --from=build-web --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build-web --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
ARG API_BASE_URL
ENV API_BASE_URL=$API_BASE_URL PORT=3000 HOSTNAME=0.0.0.0
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/web/server.js"]
