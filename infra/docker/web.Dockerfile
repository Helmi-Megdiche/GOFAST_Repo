# apps/web as a standalone Next.js server. Build from the repo root:
#   docker build -f infra/docker/web.Dockerfile -t gofast-web .
# NEXT_PUBLIC_* values are inlined at build time, and the same image goes to staging and production
# (build once, tag = SHA). So only a value that is identical in every environment may be NEXT_PUBLIC_
# (the site address of production, the API_DOMAINS code switch). Anything that differs per environment
# stays a server-side runtime variable, never NEXT_PUBLIC_.
ARG NODE_IMAGE=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
COPY . .
ARG NEXT_PUBLIC_SITE_URL=http://localhost:3000
ARG NEXT_PUBLIC_API_DOMAINS
# The OAuth client id of the website (public by design). Empty: no Google button, no Google host in the CSP.
ARG NEXT_PUBLIC_GOOGLE_CLIENT_ID
# FE-09: "matomo" builds the cookie banner and the audience measurement in. Empty: none of it.
ARG NEXT_PUBLIC_ANALYTICS
ARG NEXT_PUBLIC_MATOMO_SITE_ID
# PRO-08: the address of the app in Shopify's store. Empty: no Shopify card on /pro/api.
ARG NEXT_PUBLIC_SHOPIFY_APP_URL
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL NEXT_PUBLIC_API_DOMAINS=$NEXT_PUBLIC_API_DOMAINS NEXT_PUBLIC_GOOGLE_CLIENT_ID=$NEXT_PUBLIC_GOOGLE_CLIENT_ID NEXT_PUBLIC_ANALYTICS=$NEXT_PUBLIC_ANALYTICS NEXT_PUBLIC_MATOMO_SITE_ID=$NEXT_PUBLIC_MATOMO_SITE_ID NEXT_PUBLIC_SHOPIFY_APP_URL=$NEXT_PUBLIC_SHOPIFY_APP_URL
# NEXT_OUTPUT is set here only: the e2e build (next build && next start) keeps its normal output.
ENV NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile --filter "@fastgo/web..." && pnpm --filter @fastgo/web build
# #32: the source maps leave what is served (and the server's chunks) for /sourcemaps, read only by infra/compose/where.sh.
RUN node packages/ui/scripts/move-sourcemaps.mjs /sourcemaps apps/web/.next/static apps/web/.next/server apps/web/.next/standalone/apps/web/.next/server

FROM ${NODE_IMAGE} AS run
# The server needs `node` only: no package manager stays in the image (npm, corepack and yarn come with the base).
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static apps/web/.next/static
COPY --from=build /app/apps/web/public apps/web/public
COPY --from=build /sourcemaps /sourcemaps
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
