# Caddy with the Coraza WAF module (H1, GH-235). Build context: infra/docker (compose.yaml sets it).
# Every input is pinned: the images by digest, xcaddy and the module by version (xcaddy checks them against go.sum).
# Caddy 2.11, not 2.10: every coraza-caddy v2 release (v2.2.0 to v2.7.0) requires Caddy 2.11 in its go.mod. Keep CADDY_VERSION equal to the tag of both digests (2.11-builder-alpine and 2.11-alpine on 15 Dec 2026).
# waf.test.sh reads the three ARG lines below to build the same binary without Docker (the builder image already carries
# xcaddy; XCADDY_VERSION is only for that local build).
ARG CADDY_VERSION=v2.11.9
ARG XCADDY_VERSION=v0.4.7
ARG CORAZA_CADDY_VERSION=v2.6.2

FROM caddy:2.11-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS builder
ARG CADDY_VERSION
ARG CORAZA_CADDY_VERSION
RUN xcaddy build "${CADDY_VERSION}" --with "github.com/corazawaf/coraza-caddy/v2@${CORAZA_CADDY_VERSION}" --output /usr/bin/caddy

FROM caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
COPY --from=builder /usr/bin/caddy /usr/bin/caddy
COPY caddy-entrypoint.sh /usr/local/bin/caddy-entrypoint.sh
ENTRYPOINT ["/usr/local/bin/caddy-entrypoint.sh"]
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
