#!/usr/bin/env bash
# Prints the latest SMS code waiting in core.outbox for one phone (GH-183, the full-stack smoke job). Fake data only:
# it refuses to run when the env file says APP_ENV=production or the running api has NODE_ENV=production. The worker must not run (start the
# stack with `--scale worker=0`), or it closes and empties the row within 2 s (see ../README.md, "Reading the SMS code").
# Never run it with the worker or a real SMS provider: +21621 is a real Tunisian mobile range.
# Usage: smoke/sms-code.sh +216XXXXXXXX [purpose] [env-file]   (prints the digits only, exit 1 if no code waits)
set -euo pipefail
cd "$(dirname "$0")/.."
phone=${1:-}; purpose=${2:-}; envf=${3:-.env.example}
# the phone and the purpose go into SQL: only these shapes pass
[[ $phone =~ ^\+216[0-9]{8}$ ]] || { echo "sms-code: phone must be +216 and 8 digits" >&2; exit 2; }
[[ -z $purpose || $purpose =~ ^[a-zA-Z]+$ ]] || { echo "sms-code: purpose must be letters only" >&2; exit 2; }
[ -f "$envf" ] || { echo "sms-code: no env file $envf" >&2; exit 2; }
if grep -Eq '^[[:space:]]*APP_ENV[[:space:]]*=[[:space:]]*"?production' "$envf"; then
  echo "sms-code: refused, APP_ENV=production in $envf" >&2; exit 3
fi
dc() { docker compose --env-file "$envf" "$@"; }
running=$(dc exec -T api printenv NODE_ENV 2>/dev/null || true)
if [ "$running" = production ]; then echo "sms-code: refused, the running api has NODE_ENV=production" >&2; exit 3; fi
pw=$(grep -E '^FASTGO_WORKER_PASSWORD=' "$envf" | cut -d= -f2- || true)
[ -n "$pw" ] || pw=fake-worker
where="topic='sms.code' and processed_at is null and payload->>'phone'='$phone'"
[ -n "$purpose" ] && where="$where and payload->>'purpose'='$purpose'"
code=$(dc run --rm -T --no-deps -e PGPASSWORD="$pw" --entrypoint psql db-setup \
  -h pgbouncer -p 5432 -U fastgo_worker -d fastgo -Atc \
  "select payload->>'code' from core.outbox where $where order by created_at desc limit 1")
[[ $code =~ ^[0-9]+$ ]] || { echo "sms-code: no code waits for $phone" >&2; exit 1; }
printf '%s\n' "$code"
