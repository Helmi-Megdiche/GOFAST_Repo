#!/usr/bin/env bash
# Mints a recipient's personal link for one order and prints its token (the full-stack smoke, the delivery day). The
# SMS that carries the link is sent by the worker, the database keeps the token's sha256 only and the fake SMS sender
# logs no text, so a test cannot read it anywhere: this does what the worker does (prepareTrackingSms, apps/api/src/
# orders/tracking-sms.ts), as the fastgo_worker login. Fake data only, with the guards of sms-code.sh: it refuses to
# run when the env file says APP_ENV=production or the running api has NODE_ENV=production.
# Usage: smoke/recipient-link.sh <order uuid> [env-file]   (prints the token only, exit 1 if the order gave no link)
set -euo pipefail
cd "$(dirname "$0")/.."
order=${1:-}; envf=${2:-.env.example}
# the id goes into SQL: only this shape passes
[[ $order =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "recipient-link: the order must be a UUID" >&2; exit 2; }
[ -f "$envf" ] || { echo "recipient-link: no env file $envf" >&2; exit 2; }
if grep -Eq '^[[:space:]]*APP_ENV[[:space:]]*=[[:space:]]*"?production' "$envf"; then
  echo "recipient-link: refused, APP_ENV=production in $envf" >&2; exit 3
fi
dc() { docker compose --env-file "$envf" "$@"; }
running=$(dc exec -T api printenv NODE_ENV 2>/dev/null || true)
if [ "$running" = production ]; then echo "recipient-link: refused, the running api has NODE_ENV=production" >&2; exit 3; fi
pw=$(grep -E '^FASTGO_WORKER_PASSWORD=' "$envf" | cut -d= -f2- || true)
[ -n "$pw" ] || pw=fake-worker
# 16 random bytes in 22 base64url characters; only their sha256 goes to the database
token=$(openssl rand -base64 16 | tr '+/' '-_' | tr -d '=\r\n')
[[ $token =~ ^[A-Za-z0-9_-]{22}$ ]] || { echo "recipient-link: openssl gave no token" >&2; exit 1; }
hash=$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)
# 30 days: PROVISIONAL.recipientLinkDays (apps/api/src/provisional.ts); smoke-helpers.test.sh keeps the two together
dc run --rm -T --no-deps -e PGPASSWORD="$pw" --entrypoint psql db-setup \
  -h pgbouncer -p 5432 -U fastgo_worker -d fastgo -v ON_ERROR_STOP=1 -Atc \
  "select core.mint_recipient_link('$order'::uuid, '$hash', now() + interval '30 days')" >/dev/null \
  || { echo "recipient-link: no link for order $order" >&2; exit 1; }
printf '%s\n' "$token"
