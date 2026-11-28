# One image for every Node service (api, worker, migrate): one install, one
# build, one image — compose runs it with a different command per service.
# `turbo prune` keeps the context to those apps and their workspace packages;
# the runtime stage has production dependencies plus compiled output only.

ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS base
# openssl: Prisma's schema engine (migrate deploy) needs it on Alpine.
RUN apk add --no-cache openssl && corepack enable
WORKDIR /repo

FROM base AS pruner
COPY . .
RUN pnpm dlx turbo@2.11.13 prune @lomi/api @lomi/worker @lomi/db --docker

FROM base AS builder
# Dependency manifests first, so the install layer is cached across source edits.
COPY --from=pruner /repo/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /repo/out/full/ .
RUN pnpm turbo run build --filter=@lomi/api --filter=@lomi/worker --filter=@lomi/db

FROM base AS prod-deps
COPY --from=pruner /repo/out/json/ .
RUN pnpm install --frozen-lockfile --prod

FROM ${NODE_IMAGE} AS runtime
RUN apk add --no-cache openssl
ENV NODE_ENV=production
WORKDIR /app
COPY --from=prod-deps /repo/ .
# Compiled output only (no sources); Prisma's schema/migrations/config for `migrate`.
COPY --from=builder /repo/apps/api/dist apps/api/dist
COPY --from=builder /repo/apps/worker/dist apps/worker/dist
COPY --from=builder /repo/packages/core/dist packages/core/dist
COPY --from=builder /repo/packages/queue/dist packages/queue/dist
COPY --from=builder /repo/packages/db/dist packages/db/dist
COPY --from=builder /repo/packages/db/prisma packages/db/prisma
COPY --from=builder /repo/packages/db/prisma.config.ts packages/db/prisma.config.ts
USER node
