# apps/backoffice as a standalone Next.js server. Build from the repo root:
#   docker build -f infra/docker/backoffice.Dockerfile -t gofast-backoffice .
# No build argument: the app has no NEXT_PUBLIC_ value, and API_ORIGIN stays unset so Next makes no /v1 rewrite (Caddy routes /v1).
# PUBLIC_WEB_URL is read at run time (compose.yaml).
ARG NODE_IMAGE=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
COPY . .
# NEXT_OUTPUT is set here only: the e2e build (next build && next start) keeps its normal output.
ENV NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile --filter "@fastgo/backoffice..." && pnpm --filter @fastgo/backoffice build
# #32: the source maps leave what is served (and the server's chunks) for /sourcemaps, read only by infra/compose/where.sh.
RUN node packages/ui/scripts/move-sourcemaps.mjs /sourcemaps apps/backoffice/.next/static apps/backoffice/.next/server apps/backoffice/.next/standalone/apps/backoffice/.next/server

FROM ${NODE_IMAGE} AS run
# The server needs `node` only: no package manager stays in the image (npm, corepack and yarn come with the base).
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build /app/apps/backoffice/.next/standalone ./
COPY --from=build /app/apps/backoffice/.next/static apps/backoffice/.next/static
COPY --from=build /app/apps/backoffice/public apps/backoffice/public
COPY --from=build /sourcemaps /sourcemaps
USER node
EXPOSE 3000
CMD ["node", "apps/backoffice/server.js"]
