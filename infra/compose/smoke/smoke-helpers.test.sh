#!/usr/bin/env bash
# shellcheck disable=SC2015  # ok and bad always succeed, so A && ok || bad is a safe if-then-else here.
# Tests sms-code.sh (GH-183) with a stub docker: the shapes it lets into SQL, the production refusals, the output.
# Also: recipient-link.sh and days-ago.sh (the same stub), seed.mjs (seed.test.mjs, a stub api) and smoke.env agreeing with .env.example.
# Twin: the same script without its phone check must fail the injection test, or that test proves nothing.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/bin" "$tmp/compose/smoke"
cp sms-code.sh "$tmp/compose/smoke/"
printf 'APP_ENV=development\nFASTGO_WORKER_PASSWORD=fake-worker\nPOSTGRES_PASSWORD=fake-postgres\nSITE_URL=https://localhost:18443\nCOMPOSE_PROFILES=setup\n' > "$tmp/compose/dev.env"
printf 'APP_ENV=production\n' > "$tmp/compose/prod.env"
# stub docker: the api container holds NODE_ENV only (compose passes APP_ENV under that name), so `exec ... printenv NODE_ENV`
# answers $STUB_ENV and any other name gets nothing; `run ... psql` logs its SQL and answers $STUB_CODE
cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"printenv NODE_ENV") printf '%s\n' "${STUB_ENV:-development}" ;;
  *printenv*) exit 1 ;;
  *psql*) printf '%s\n' "${@: -1}" >> "$STUB_LOG"; printf '%s\n' "${STUB_CODE:-}"; exit "${STUB_PSQL_EXIT:-0}" ;;
esac
STUB
chmod +x "$tmp/bin/docker"
export PATH="$tmp/bin:$PATH" STUB_LOG="$tmp/sql.log"
run() { (cd "$tmp/compose" && bash smoke/sms-code.sh "$@" 2>/dev/null); }

check() { # label script
  local l=$1 s=$2 out rc
  cp "$s" "$tmp/compose/smoke/sms-code.sh"; : > "$STUB_LOG"
  out=$(STUB_CODE=123456 run +21621000090 signUp dev.env); rc=$?
  [ $rc = 0 ] && [ "$out" = 123456 ] && ok "$l: prints the code" || bad "$l: no code printed ($rc)"
  grep -q "payload->>'purpose'='signUp'" "$STUB_LOG" && ok "$l: filters on the purpose" || bad "$l: purpose not in the query"
  STUB_CODE='' run +21621000090 "" dev.env >/dev/null; [ $? = 1 ] && ok "$l: exit 1 when no code waits" || bad "$l: no-code exit"
  : > "$STUB_LOG"; run "+21621000090' or ''='" "" dev.env >/dev/null; rc=$?
  [ $rc = 2 ] && [ ! -s "$STUB_LOG" ] && ok "$l: a phone with SQL in it never reaches psql" || bad "$l: injected phone reached psql"
  run +21621000090 "x' or 1=1--" dev.env >/dev/null; [ $? = 2 ] && ok "$l: a purpose with SQL in it is refused" || bad "$l: injected purpose"
  run +21621000090 "" prod.env >/dev/null; [ $? = 3 ] && ok "$l: refused with APP_ENV=production in the env file" || bad "$l: ran with a production env file"
  STUB_ENV=production run +21621000090 "" dev.env >/dev/null; [ $? = 3 ] && ok "$l: refused when the running api is production" || bad "$l: ran against a production api"
}

check sms-code.sh sms-code.sh
sed '/phone must be +216/d' sms-code.sh > "$tmp/twin.sh"
out=$(check twin "$tmp/twin.sh")
printf '%s\n' "$out" | grep -q 'FAIL  twin: injected phone' && ok "twin: without the phone check the injection test fails" || bad "twin: the injection test passed without the check"
# recipient-link.sh (the delivery day): the same guards as sms-code.sh, a token for a UUID, only its hash in the SQL.
cp recipient-link.sh "$tmp/compose/smoke/"
link() { (cd "$tmp/compose" && bash smoke/recipient-link.sh "$@" 2>/dev/null); }
order=00000000-0000-4000-8000-000000000001
: > "$STUB_LOG"
token=$(link "$order" dev.env); rc=$?
[ $rc = 0 ] && [[ $token =~ ^[A-Za-z0-9_-]{22}$ ]] && ok "recipient-link.sh: prints a token" || bad "recipient-link.sh: no token ($rc)"
hash=$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)
grep -q "mint_recipient_link('$order'::uuid, '$hash'" "$STUB_LOG" && ! grep -qF -- "$token" "$STUB_LOG" \
  && ok "recipient-link.sh: the database gets the hash, never the token" || bad "recipient-link.sh: wrong SQL"
: > "$STUB_LOG"; link "$order' or ''='" dev.env >/dev/null; rc=$?
[ $rc = 2 ] && [ ! -s "$STUB_LOG" ] && ok "recipient-link.sh: an id with SQL in it never reaches psql" || bad "recipient-link.sh: injected id"
link "$order" prod.env >/dev/null; [ $? = 3 ] && ok "recipient-link.sh: refused with APP_ENV=production in the env file" || bad "recipient-link.sh: ran with a production env file"
STUB_ENV=production link "$order" dev.env >/dev/null; [ $? = 3 ] && ok "recipient-link.sh: refused when the running api is production" || bad "recipient-link.sh: ran against a production api"
days=$(sed -n 's/^ *recipientLinkDays: *\([0-9]*\).*/\1/p' ../../../apps/api/src/provisional.ts)
grep -q "interval '$days days'" recipient-link.sh && ok "recipient-link.sh: the life of the link is the api's" || bad "recipient-link.sh: not recipientLinkDays ($days)"
# days-ago.sh (the money rehearsal): the same guards, three kinds, one id shape each, and a move that changes nothing fails.
cp days-ago.sh "$tmp/compose/smoke/"
ago() { (cd "$tmp/compose" && bash smoke/days-ago.sh "$@" 2>/dev/null); }
for pair in "cash-session $order gestion.cash_entries" "invoice-draft $order gestion.invoice_drafts" "claim T-0001 core.tickets"; do
  read -r kind id table <<< "$pair"
  : > "$STUB_LOG"; ago "$kind" "$id" dev.env; rc=$?
  [ $rc = 0 ] && grep -qF "set local session_replication_role = replica" "$STUB_LOG" && grep -qF "$table" "$STUB_LOG" \
    && grep -qF "'$id'" "$STUB_LOG" && grep -qF "no row changed" "$STUB_LOG" \
    && ok "days-ago.sh $kind: moves it in one transaction" || bad "days-ago.sh $kind: wrong SQL ($rc)"
  : > "$STUB_LOG"; ago "$kind" "$id' or ''='" dev.env; rc=$?
  [ $rc = 2 ] && [ ! -s "$STUB_LOG" ] && ok "days-ago.sh $kind: an id with SQL in it never reaches psql" || bad "days-ago.sh $kind: injected id"
  ago "$kind" "$id" prod.env; [ $? = 3 ] && ok "days-ago.sh $kind: refused with APP_ENV=production in the env file" || bad "days-ago.sh $kind: ran with a production env file"
  STUB_ENV=production ago "$kind" "$id" dev.env; [ $? = 3 ] && ok "days-ago.sh $kind: refused when the running api is production" || bad "days-ago.sh $kind: ran against a production api"
  STUB_PSQL_EXIT=3 ago "$kind" "$id" dev.env; [ $? = 1 ] && ok "days-ago.sh $kind: fails when the database changed nothing" || bad "days-ago.sh $kind: a failed move passed"
done
# Staging says APP_ENV=development: only its SITE_URL and its profiles tell it from the smoke stack, and each stops the script.
cp ../.env.staging.example "$tmp/compose/staging.env"
sed 's#^SITE_URL=.*#SITE_URL=https://staging.example#' "$tmp/compose/dev.env" > "$tmp/compose/site.env"
sed '/^COMPOSE_PROFILES=/d' "$tmp/compose/dev.env" > "$tmp/compose/profile.env"
for envf in staging.env site.env profile.env; do
  : > "$STUB_LOG"; ago claim T-0001 "$envf"; rc=$?
  [ $rc = 3 ] && [ ! -s "$STUB_LOG" ] && ok "days-ago.sh: refused with $envf (not the smoke stack)" || bad "days-ago.sh: ran with $envf ($rc)"
done
: > "$STUB_LOG"; ago everything "$order" dev.env; rc=$?
[ $rc = 2 ] && [ ! -s "$STUB_LOG" ] && ok "days-ago.sh: an unknown kind is refused" || bad "days-ago.sh: unknown kind"
ago claim "$order" dev.env; [ $? = 2 ] && ok "days-ago.sh claim: a UUID is not a reference" || bad "days-ago.sh claim: took a UUID"
# smoke.env is .env.example plus the smoke values: every other key must have the same value in both, and the three
# smoke values must be there. A key added to .env.example and forgotten here would start the stack without it.
vals() { sed -e 's/[[:space:]]#.*$//' -e '/^[[:space:]]*#/d' -e '/^[[:space:]]*$/d' "$1" | sort; }
drift=$(diff <(vals ../.env.example | grep -v -e '^SITE_URL=' -e '^ALLOWED_ORIGINS=' -e '^WAF_ENGINE=' -e '^STAFF_ACCESS=') <(vals smoke.env | grep -v -e '^SITE_URL=' -e '^API_DOMAINS=' -e '^ALLOWED_ORIGINS=' -e '^WAF_ENGINE=' -e '^STAFF_ACCESS=') || true)
[ -z "$drift" ] && ok "smoke.env agrees with .env.example" || { bad "smoke.env drifted from .env.example:"; printf '%s\n' "$drift"; }
vals smoke.env | grep -qx 'SITE_URL=https://localhost:18443' && vals smoke.env | grep -qx 'ALLOWED_ORIGINS=https://localhost:18443,https://localhost:18444,https://driver.localhost:18443,https://backoffice.example.invalid:18444' \
  && vals smoke.env | grep -qx 'API_DOMAINS=auth,orders,pricing,account' && ok "smoke.env: site, origins and api domains" || bad "smoke.env: site, origins or api domains missing"
# ZC3: the smoke stack closes the public doors to staff, as staging does, so the run exercises it; a laptop keeps them open.
vals smoke.env | grep -qx 'STAFF_ACCESS=backoffice' && vals ../.env.example | grep -qx 'STAFF_ACCESS=any' && ok "smoke.env: STAFF_ACCESS=backoffice, .env.example: any" || bad "smoke.env or .env.example: STAFF_ACCESS not backoffice / any"
# GH-235: the smoke run blocks (On); a laptop starts in DetectionOnly. A smoke run in any other mode proves nothing about false positives.
vals smoke.env | grep -qx 'WAF_ENGINE=On' && vals ../.env.example | grep -qx 'WAF_ENGINE=DetectionOnly' && ok "smoke.env: WAF_ENGINE=On, .env.example: DetectionOnly" || bad "smoke.env or .env.example: WAF_ENGINE not On / DetectionOnly"
! grep -Eq '^[[:space:]]*APP_ENV[[:space:]]*=[[:space:]]*"?production' smoke.env && ok "smoke.env: not production" || bad "smoke.env says APP_ENV=production"

# ZC1, ZC3: the staging back office has no public address, whatever the server's env file says: a fixed value, not a variable.
grep -Eq '^ +BACKOFFICE_ADDRESS: localhost:8443$' ../compose.staging.yaml && ok "staging: the back office's address is fixed" || bad "compose.staging.yaml does not fix BACKOFFICE_ADDRESS to localhost:8443"

if command -v node > /dev/null 2>&1; then
  node --test seed.test.mjs > "$tmp/seed.log" 2>&1 && ok "seed.mjs tests (stub api)" || { bad "seed.mjs tests"; tail -n 40 "$tmp/seed.log"; }
else
  printf 'SKIP  seed.mjs tests: node not found\n'
fi
exit $fail
