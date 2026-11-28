# The UI is its own small image: static files on nginx (not the shared Node image).
# Build context: the repo root (the UI imports @lomi/core's types and helpers).
#
# No tool is downloaded mid-build: `pnpm fetch` fills the store from the
# lockfile alone (cached until it changes), the install is `--offline`, and
# `pnpm --filter "@lomi/web..." run build` builds core, then web, in dependency order.

FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
WORKDIR /repo
# Non-interactive pnpm: it may recreate node_modules between fetch and install without asking for a TTY.
ENV CI=true
ENV PNPM_STORE_DIR=/pnpm-store

FROM base AS store
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch --store-dir "$PNPM_STORE_DIR"

FROM store AS builder
COPY . .
RUN pnpm install --offline --frozen-lockfile --store-dir "$PNPM_STORE_DIR" --filter "@lomi/web..."
RUN pnpm --filter "@lomi/web..." run build

FROM nginx:1.29-alpine AS runtime
COPY apps/web/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
