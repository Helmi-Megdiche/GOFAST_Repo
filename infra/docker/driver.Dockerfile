# apps/driver (the Vite SPA, for the iPhone PWA and browsers) behind its own small Caddy. Build from the repo root:
#   docker build -f infra/docker/driver.Dockerfile -t gofast-driver .
# check:dist:api builds dist-api with auth, missions and cash on the API, and FAILS the image build when a fake driver's PIN,
# the fake SMS code or a dev tool is inside.
ARG NODE_IMAGE=node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
RUN npm install -g corepack@latest && corepack enable
WORKDIR /app
COPY . .
# #32: FG_SOURCEMAPS asks for the source maps, then they leave what is served for /sourcemaps (read by infra/compose/where.sh).
RUN pnpm install --frozen-lockfile --filter "@fastgo/driver..." && FG_SOURCEMAPS=1 pnpm --filter @fastgo/driver check:dist:api \
  && node packages/ui/scripts/move-sourcemaps.mjs /sourcemaps apps/driver/dist-api

# The static server: plain Caddy, no module. Built here because the Go libraries inside the official binary are older than their fixes.
# The three versions are those of caddy.Dockerfile (waf.test.sh compares them).
FROM caddy:2.11-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS caddy
ARG CADDY_VERSION=v2.11.9
ARG GO_NET_VERSION=v0.65.0
ARG GO_COMPRESS_VERSION=v1.20.5
# XCADDY_SETCAP=0: the builder image asks for a file capability (to bind ports under 1024) on the binary. With cap_drop ALL and
# no-new-privileges the kernel refuses to run a file that has one; this server listens on 8080 and needs none.
RUN XCADDY_SETCAP=0 xcaddy build "${CADDY_VERSION}" --with "golang.org/x/net/http2@${GO_NET_VERSION}" --with "github.com/klauspost/compress@${GO_COMPRESS_VERSION}" --output /usr/bin/caddy

FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
# The system packages of the base wait for its next build: take their fixes now.
RUN apk upgrade --no-cache && adduser -D -H -u 10001 static
COPY --from=caddy /usr/bin/caddy /usr/bin/caddy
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
