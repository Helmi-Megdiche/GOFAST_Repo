# apps/driver (the Vite SPA, for the iPhone PWA and browsers) behind its own small Caddy. Build from the repo root:
#   docker build -f infra/docker/driver.Dockerfile -t gofast-driver .
# check:dist:api builds dist-api with auth, missions and cash on the API, and FAILS the image build when a fake driver's PIN,
# the fake SMS code or a dev tool is inside.
ARG NODE_IMAGE=node:24-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54

FROM ${NODE_IMAGE} AS build
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
COPY . .
# #32: FG_SOURCEMAPS asks for the source maps, then they leave what is served for /sourcemaps (read by infra/compose/where.sh).
RUN pnpm install --frozen-lockfile --filter "@fastgo/driver..." && FG_SOURCEMAPS=1 pnpm --filter @fastgo/driver check:dist:api \
  && node packages/ui/scripts/move-sourcemaps.mjs /sourcemaps apps/driver/dist-api

FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# The official binary carries a file capability (to bind ports under 1024). With cap_drop ALL and no-new-privileges the kernel
# then refuses to run it: remove it, this server listens on 8080. setcap comes with the official image (libcap).
RUN setcap -r /usr/bin/caddy && adduser -D -H -u 10001 static
# The root filesystem is read-only in compose: whatever Caddy writes goes to /tmp.
ENV XDG_CONFIG_HOME=/tmp/config XDG_DATA_HOME=/tmp/data
COPY --from=build /app/apps/driver/dist-api /srv
# Outside /srv: never served.
COPY --from=build /sourcemaps /sourcemaps
COPY infra/docker/driver.Caddyfile /etc/caddy/Caddyfile
COPY apps/driver/csp.caddy /etc/caddy/csp.caddy
USER 10001:10001
EXPOSE 8080
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
