# One Dockerfile for every Node service. `turbo prune` keeps the build context to
# the target package and its workspace dependencies; `pnpm deploy` produces a
# self-contained production folder for the runtime image.
#
#   docker build --build-arg PACKAGE=@lomi/db .

ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS base
# openssl: Prisma's schema engine (migrate deploy) needs it on Alpine.
RUN apk add --no-cache openssl && corepack enable
WORKDIR /repo

FROM base AS pruner
ARG PACKAGE
COPY . .
RUN pnpm dlx turbo@2.11.13 prune "${PACKAGE}" --docker

FROM base AS builder
ARG PACKAGE
# Dependency manifests first, so the install layer is cached across source edits.
COPY --from=pruner /repo/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /repo/out/full/ .
RUN pnpm turbo run build --filter="${PACKAGE}..."
RUN pnpm --filter="${PACKAGE}" deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS runtime
RUN apk add --no-cache openssl
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /out/ .
USER node
