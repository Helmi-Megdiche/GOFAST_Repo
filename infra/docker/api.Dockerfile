# One image for the three processes of apps/api (api, ws, worker) and for the migration job.
# The command picks the process (see infra/compose/compose.app.yaml). Build from the repo root:
#   docker build -f infra/docker/api.Dockerfile -t gofast-api .
ARG NODE_IMAGE=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@fastgo/api..." \
 && pnpm --filter @fastgo/contract bundle \
 && pnpm --filter @fastgo/api build

FROM ${NODE_IMAGE} AS deps
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
ENV NODE_ENV=production
# Production dependencies only. The workspace packages are bundled into dist/ (tsup noExternal);
# the contract package stays because the api reads its bundled spec at start.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/contract/package.json packages/contract/
COPY packages/domain/package.json packages/domain/
COPY packages/i18n/package.json packages/i18n/
COPY packages/config/package.json packages/config/
RUN pnpm install --frozen-lockfile --prod --filter "@fastgo/api..."

FROM ${NODE_IMAGE} AS run
# The server needs `node` only: no package manager stays in the image (npm, corepack and yarn come with the base).
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app ./
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/packages/contract/dist packages/contract/dist
# Migration job: node 24 runs the TypeScript of src/db as is (only `pg` is imported). Direct to
# PostgreSQL as fastgo_migrator, never through PgBouncer.
COPY apps/api/src/db apps/api/src/db
COPY apps/api/migrations apps/api/migrations
# Code stays owned by root and only readable by `node`: a bug in the app cannot rewrite its own code.
RUN rm -f apps/api/src/db/*.test.ts
USER node
WORKDIR /app/apps/api
EXPOSE 4000 4001 4002
CMD ["node", "dist/main.js"]
