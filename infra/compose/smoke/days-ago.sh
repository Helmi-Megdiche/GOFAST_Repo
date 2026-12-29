#!/usr/bin/env bash
# Moves the stored dates of ONE thing back, for the money rehearsal (money.spec.ts): a weekly payout, a monthly invoice
# and the archive of a claim cannot be waited for, so the test moves the dates as the API's integration tests do. Fake
# data only. It rewrites history, so it runs on the local smoke stack alone, with the guards of seed.mjs: SITE_URL is a
# localhost origin and COMPOSE_PROFILES has `setup` (staging, whose APP_ENV is development, has neither), and neither the
# env file says APP_ENV=production nor the running api has NODE_ENV=production. One transaction as the database superuser, with the triggers that freeze history off for it alone
# (session_replication_role = replica; checks and unique constraints still hold). It fails when no row changed.
#   cash-session <uuid>    that session and its cash entries, 7 days back (always before the latest Tuesday, 00:00 Tunis)
#   invoice-draft <uuid>   the draft's month, and ended_at of its orders, one month back
#   claim <ref>            the claim's times and its messages', 31 days back
# Usage: smoke/days-ago.sh <kind> <uuid|ref> [env-file]   (prints nothing, exit 1 when nothing changed)
set -euo pipefail
cd "$(dirname "$0")/.."
kind=${1:-}; id=${2:-}; envf=${3:-.env.example}
uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
# the id goes into SQL: only these shapes pass
case $kind in
  cash-session | invoice-draft) [[ $id =~ $uuid ]] || { echo "days-ago: $kind takes a UUID" >&2; exit 2; } ;;
  claim) [[ $id =~ ^T-[0-9]{4,}$ ]] || { echo "days-ago: claim takes a reference, T-0000" >&2; exit 2; } ;;
  *) echo "days-ago: the kind must be cash-session, invoice-draft or claim" >&2; exit 2 ;;
esac
[ -f "$envf" ] || { echo "days-ago: no env file $envf" >&2; exit 2; }
if grep -Eq '^[[:space:]]*APP_ENV[[:space:]]*=[[:space:]]*"?production' "$envf"; then
  echo "days-ago: refused, APP_ENV=production in $envf" >&2; exit 3
fi
# The last line wins, as in docker compose; the env file has no spaces around the sign.
val() { grep -E "^[[:space:]]*$1=" "$envf" | tail -n 1 | cut -d= -f2- | tr -d "\"'\r" || true; }
[[ $(val SITE_URL) =~ ^https?://(localhost|127\.0\.0\.1)(:[0-9]+)?/?$ ]] \
  || { echo "days-ago: refused, SITE_URL in $envf is not a localhost origin" >&2; exit 3; }
[[ ,$(val COMPOSE_PROFILES), == *,setup,* ]] \
  || { echo "days-ago: refused, COMPOSE_PROFILES in $envf does not include setup (not the smoke stack)" >&2; exit 3; }
dc() { docker compose --env-file "$envf" "$@"; }
running=$(dc exec -T api printenv NODE_ENV 2>/dev/null || true)
if [ "$running" = production ]; then echo "days-ago: refused, the running api has NODE_ENV=production" >&2; exit 3; fi
pw=$(grep -E '^POSTGRES_PASSWORD=' "$envf" | cut -d= -f2- || true)
[ -n "$pw" ] || { echo "days-ago: no POSTGRES_PASSWORD in $envf" >&2; exit 2; }

# `changed` raises, so the transaction is rolled back, when the last statement touched no row.
changed="get diagnostics n = row_count; if n = 0 then raise exception 'days-ago: no row changed'; end if;"
case $kind in
  cash-session)
    body="update gestion.cash_sessions set opened_at = opened_at - interval '7 days', declared_at = declared_at - interval '7 days',
      counted_at = counted_at - interval '7 days', driver_confirmed_at = driver_confirmed_at - interval '7 days',
      escalated_at = escalated_at - interval '7 days', resolved_at = resolved_at - interval '7 days',
      closed_at = closed_at - interval '7 days' where id = '$id'; $changed
    update gestion.cash_entries set collected_at = collected_at - interval '7 days', accounting_on = accounting_on - 7
      where session_id = '$id'; $changed" ;;
  invoice-draft)
    body="update core.orders set ended_at = ended_at - interval '1 month'
      where id in (select order_id from gestion.invoice_draft_lines where draft_id = '$id'); $changed
    update gestion.invoice_drafts set period = to_char((period || '-01')::date - interval '1 month', 'YYYY-MM')
      where id = '$id' and status = 'open'; $changed" ;;
  claim)
    body="update core.ticket_messages set created_at = created_at - interval '31 days'
      where ticket_id = (select id from core.tickets where ref = '$id'); $changed
    update core.tickets set created_at = created_at - interval '31 days', updated_at = updated_at - interval '31 days',
      closed_at = closed_at - interval '31 days', first_closed_at = first_closed_at - interval '31 days',
      waiting_since = waiting_since - interval '31 days' where ref = '$id'; $changed" ;;
esac
# The password goes through the environment of the docker client (a bare `-e PGPASSWORD`), never through the arguments.
PGPASSWORD="$pw" dc run --rm -T --no-deps -e PGPASSWORD --entrypoint psql db-setup \
  -h postgres -p 5432 -U postgres -d fastgo -v ON_ERROR_STOP=1 -qAtc \
  "begin; set local session_replication_role = replica; do \$\$ declare n bigint; begin $body end \$\$; commit;" >/dev/null \
  || { echo "days-ago: $kind $id was not moved" >&2; exit 1; }
