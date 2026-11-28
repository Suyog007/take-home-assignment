# One image for every Node service (api, worker, migrate): one install, one
# build, one image — compose runs it with a different command per service.
#
# No tool is downloaded mid-build: `pnpm fetch` fills the store from the
# lockfile alone (cached until pnpm-lock.yaml changes), every install after it
# is `--offline`, and the build uses the workspace's own turbo.

ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS base
# openssl: Prisma's schema engine (migrate deploy) needs it on Alpine.
# pnpm is pinned and prepared here, in a cached layer, not on first use.
RUN apk add --no-cache openssl && corepack enable && corepack prepare pnpm@11.5.1 --activate
WORKDIR /repo
# Non-interactive pnpm: it may recreate node_modules between fetch and install without asking for a TTY.
ENV CI=true
# An explicit store, so later stages can take just the downloaded packages.
ENV PNPM_STORE_DIR=/pnpm-store

FROM base AS store
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --store-dir "$PNPM_STORE_DIR"

FROM store AS builder
COPY . .
RUN pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR"
RUN pnpm turbo run build --filter=@lomi/api --filter=@lomi/worker --filter=@lomi/db

# A clean tree with only the store: production dependencies of api, worker and db, nothing else.
# `pkg...` also selects dev-only workspace packages; @lomi/config (lint/tsconfig) is excluded explicitly.
FROM base AS prod-deps
COPY --from=store /pnpm-store /pnpm-store
COPY . .
RUN pnpm install --offline --frozen-lockfile --prod --store-dir "$PNPM_STORE_DIR" --filter "@lomi/api..." --filter "@lomi/worker..." --filter "@lomi/db..." --filter "!@lomi/config"

FROM ${NODE_IMAGE} AS runtime
RUN apk add --no-cache openssl
ENV NODE_ENV=production
WORKDIR /app
# Production dependencies + package manifests (workspace links resolve through them)…
COPY --from=prod-deps /repo/package.json /repo/pnpm-workspace.yaml ./
COPY --from=prod-deps /repo/node_modules node_modules
COPY --from=prod-deps /repo/apps/api/package.json apps/api/package.json
COPY --from=prod-deps /repo/apps/api/node_modules apps/api/node_modules
COPY --from=prod-deps /repo/apps/worker/package.json apps/worker/package.json
COPY --from=prod-deps /repo/apps/worker/node_modules apps/worker/node_modules
COPY --from=prod-deps /repo/packages/core/package.json packages/core/package.json
COPY --from=prod-deps /repo/packages/core/node_modules packages/core/node_modules
COPY --from=prod-deps /repo/packages/queue/package.json packages/queue/package.json
COPY --from=prod-deps /repo/packages/queue/node_modules packages/queue/node_modules
COPY --from=prod-deps /repo/packages/db/package.json packages/db/package.json
COPY --from=prod-deps /repo/packages/db/node_modules packages/db/node_modules
# …compiled output only (no sources), and Prisma's schema/migrations/config for `migrate`.
COPY --from=builder /repo/apps/api/dist apps/api/dist
COPY --from=builder /repo/apps/worker/dist apps/worker/dist
COPY --from=builder /repo/packages/core/dist packages/core/dist
COPY --from=builder /repo/packages/queue/dist packages/queue/dist
COPY --from=builder /repo/packages/db/dist packages/db/dist
COPY --from=builder /repo/packages/db/prisma packages/db/prisma
COPY --from=builder /repo/packages/db/prisma.config.ts packages/db/prisma.config.ts
USER node
