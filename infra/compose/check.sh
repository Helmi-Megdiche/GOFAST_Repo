#!/usr/bin/env bash
# Checks the stack. Fake values from the env example files only.
#   Laptop:  cd infra/compose && docker compose --env-file .env.example up -d --build --wait && ./check.sh
#   Staging override on a laptop (fake domain, Caddy's internal certificate): see README, then ./check.sh staging
# Every check has a "must fail" twin: a check that cannot fail proves nothing (RV-12).
# Exit code 0 only when every line is OK.
set -uo pipefail
export MSYS_NO_PATHCONV=1  # Git Bash on Windows would rewrite container paths such as /app
cd "$(dirname "$0")"
MODE=${1:-laptop}
case "$MODE" in
  laptop) ENVFILE=.env.example; DC=(docker compose --env-file .env.example) ;;
  staging) ENVFILE=.env.staging.example; DC=(docker compose -f compose.yaml -f compose.staging.yaml --env-file .env.staging.example) ;;
  *) echo "usage: ./check.sh [laptop|staging]" >&2; exit 2 ;;
esac
set -a; . "./$ENVFILE"; set +a

fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }

# --- helpers for the Caddy checks (PR 3) ------------------------------------------------------------
BASE="https://localhost:${HTTPS_PORT}"
DRIVER_BASE="https://$DRIVER_DOMAIN:$HTTPS_PORT"                    # the driver app's host, the same public port
BO_BASE="https://localhost:${BACKOFFICE_PORT:-18444}"               # the back office, on 127.0.0.1 only
D=(--resolve "$DRIVER_DOMAIN:$HTTPS_PORT:127.0.0.1")
code() { curl -sk -o /dev/null -w '%{http_code}' "$@"; }
hdrs() { curl -sk -o /dev/null -D - "$@" | tr -d '\r'; }            # response headers
has_hdr() { local h=$1; shift; hdrs "$@" | grep -qi "^$h:"; }
# a "header must be absent" check needs an answer first: no answer proves nothing
no_hdr() { local h=$1; shift; local out; out=$(hdrs "$@"); [ -n "$out" ] && ! printf '%s\n' "$out" | grep -qi "^$h:"; }
# Reads `docker compose config --format json`; prints api, ws, web, worker, backoffice and driver entries that publish a port.
app_ports() {
  node -e '
    const svc=JSON.parse(require("fs").readFileSync(0,"utf8")).services, bad=[];
    for (const n of ["api","ws","web","worker","backoffice","driver"]) for (const p of (svc[n]||{}).ports||[]) bad.push(n+":"+p.target);
    console.log(bad.join(" "))' || echo "config unreadable"
}
# Is something accepting TCP connections on 127.0.0.1:$1? (a refused connection means nothing listens)
listens() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# Reads `docker compose config --format json`; prints every published port that breaks the rule: only
# caddy may publish outside 127.0.0.1 (and only 80 and 443), and its 8443 (the back office) on 127.0.0.1 only; caddy must publish exactly
# those three.
port_offenders() {
  node -e '
    const svc=JSON.parse(require("fs").readFileSync(0,"utf8")).services, bad=[];
    for (const [n,s] of Object.entries(svc)) for (const p of s.ports||[]) {
      const open = n==="caddy" && [80,443].includes(Number(p.target));
      const local = p.host_ip==="127.0.0.1" && (n!=="caddy" || Number(p.target)===8443);
      if (!open && !local) bad.push(n+":"+p.target);
    }
    const c=(svc.caddy&&svc.caddy.ports||[]).map(p=>Number(p.target)).sort().join();
    if (c!=="443,80,8443") bad.push("caddy publishes "+c);
    console.log(bad.join(" "))' || echo "config unreadable"
}
# Fake sign-in from a forged address. Each call uses its own identifier, so only the per-IP limit
# (20 per 15 minutes, auth.service.ts LIMITS.signInPerIp) can ever answer 429.
signin() { # base forged-address n
  curl -sk -o /dev/null -w '%{http_code}' -H 'content-type: application/json'     -H "X-Forwarded-For: $2" -H "X-Real-IP: $2"     -d "$(printf '{"identifier":"+216200%05d","password":"x"}' "$3")" "$1/v1/sessions"
}
reset_login_limits() {
  "${DC[@]}" exec -T redis redis-cli eval "for _,k in ipairs(redis.call('keys','rl:login-*')) do redis.call('del',k) end return 1" 0 >/dev/null
}
# Spends the per-IP limit with 20 calls, each claiming another address; prints the 429 count of those 20,
# then the answer of a 21st call that claims yet another address.
spend_limit() { # base
  local i early=0 c
  for i in $(seq 1 20); do c=$(signin "$1" "1.2.3.$i" "$i"); [ "$c" = 429 ] && early=$((early+1)); done
  echo "$early $(signin "$1" 9.9.9.9 99)"
}

# psql as a given login, from inside the compose network, against a given host
psql_as() { # user password host port sql
  "${DC[@]}" run --rm -T --no-deps -e PGPASSWORD="$2" --entrypoint psql db-setup \
    -h "$3" -p "$4" -U "$1" -d fastgo -Atc "$5" 2>&1 | tail -1
}

# 1. services healthy
for s in postgres pgbouncer redis s3 clamav api ws worker web backoffice driver caddy; do
  st=$("${DC[@]}" ps --format '{{.Health}}' "$s")
  [ "$st" = healthy ] && ok "$s healthy" || bad "$s is '$st', expected healthy"
done
# the api answers inside its own container on 4000, the port its healthcheck uses (no host port on staging).
# TOTP_KEY must reach the container: the api refuses to boot in production without it (GH-25, RV-27).
r=$("${DC[@]}" exec -T api node -e "fetch('http://127.0.0.1:4000/v1/health').then(r=>{console.log(r.status);process.exit(r.ok?0:1)},e=>{console.log(String(e));process.exit(1)})" 2>&1 | tail -1)
[ "$r" = 200 ] && ok "api answers GET /v1/health with 200 inside its container" || bad "api /v1/health inside the container: '$r', expected 200"
r=$("${DC[@]}" exec -T api printenv TOTP_KEY | wc -c)
[ "${r:-0}" -gt 1 ] && ok "api has TOTP_KEY in its environment" || bad "api has no TOTP_KEY"
# GH-27 (RV-27): the api does not start without the captcha key and the file store of the contact form.
for v in ALTCHA_HMAC_KEY S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY S3_SECRET_KEY; do
  r=$("${DC[@]}" exec -T api printenv "$v" | wc -c)
  [ "${r:-0}" -gt 1 ] && ok "api has $v in its environment" || bad "api has no $v"
done
# CLX8 (RV-27): without the file store the worker only warns and never erases the old proof images (D9).
for v in S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY S3_SECRET_KEY; do
  r=$("${DC[@]}" exec -T worker printenv "$v" | wc -c)
  [ "${r:-0}" -gt 1 ] && ok "worker has $v in its environment" || bad "worker has no $v"
done
# PUBLIC_WEB_URL must reach api and worker as an origin (GH-162). Without it the worker leaves sms.tracking rows
# pending; with a trailing slash the api refuses to boot (config.ts: new URL(v).origin must equal v).
is_origin() { node -e 'let u;try{u=new URL(process.argv[1])}catch{process.exit(1)};process.exit(u.origin===process.argv[1]?0:1)' "$1"; }
for s in api worker; do
  r=$("${DC[@]}" exec -T "$s" printenv PUBLIC_WEB_URL | tr -d '\r')
  is_origin "$r" && ok "$s has PUBLIC_WEB_URL as an origin ($r)" || bad "$s PUBLIC_WEB_URL is '$r', expected an origin (scheme, host, port, no slash)"
done
# ADM5: the worker builds the staff invitation link from the back-office origin.
r=$("${DC[@]}" exec -T worker printenv PUBLIC_BACKOFFICE_URL | tr -d '\r')
is_origin "$r" && ok "worker has PUBLIC_BACKOFFICE_URL as an origin ($r)" || bad "worker PUBLIC_BACKOFFICE_URL is '$r', expected an origin"
# #215, GH-230: the worker and the api (it scans a driver's photo, INSTREAM) reach clamd at CLAMAV_HOST:CLAMAV_PORT; PING proves the path.
# clamping <host> <port> [service]: the probe runs inside that service's container (default worker).
clamping() { "${DC[@]}" exec -T "${3:-worker}" node -e '
  const s=require("net").connect(Number(process.argv[2]),process.argv[1]);let d="";
  s.setTimeout(5000,()=>{console.log("timeout");process.exit(1)});
  s.on("connect",()=>s.write("zPING\0"));s.on("data",b=>{d+=b;if(d.includes("\0")){console.log(d.replace(/\0/g,""));process.exit(0)}});
  s.on("error",e=>{console.log(e.code);process.exit(1)});' "$1" "$2" 2>&1 | tail -1 | tr -d '\r'; }
r=$(clamping "$("${DC[@]}" exec -T worker printenv CLAMAV_HOST | tr -d '\r')" "$("${DC[@]}" exec -T worker printenv CLAMAV_PORT | tr -d '\r')")
[ "$r" = PONG ] && ok "worker reaches clamd at CLAMAV_HOST:CLAMAV_PORT (PONG)" || bad "worker cannot reach clamd: '$r', expected PONG"
r=$(clamping "$("${DC[@]}" exec -T api printenv CLAMAV_HOST | tr -d '\r')" "$("${DC[@]}" exec -T api printenv CLAMAV_PORT | tr -d '\r')" api)
[ "$r" = PONG ] && ok "api reaches clamd at CLAMAV_HOST:CLAMAV_PORT (PONG)" || bad "api cannot reach clamd: '$r', expected PONG"
# twin: the same probe on a port nobody serves must not answer PONG
r=$(clamping clamav 3999 api)
[ "$r" != PONG ] && ok "twin: the clamd probe fails on a closed port ($r)" || bad "twin: the clamd probe answered PONG on a closed port"
is_origin "http://localhost:13000/" && bad "twin: a trailing slash passed the origin check" || ok "twin: the origin check refuses a trailing slash"
# twin: the same probe on a port nobody serves must fail, so the probe above can fail
r=$("${DC[@]}" exec -T api node -e "fetch('http://127.0.0.1:4999/v1/health').then(r=>process.exit(0),()=>process.exit(1))" >/dev/null 2>&1; echo $?)
[ "$r" = 1 ] && ok "twin: the probe fails on a closed port" || bad "twin: the probe did not fail on a closed port ($r)"
# GH-164: the web server reads the catalog straight from the api container, at API_ORIGIN.
r=$("${DC[@]}" exec -T web node -e "fetch(process.env.API_ORIGIN+'/v1/services').then(r=>{console.log(r.status);process.exit(r.ok?0:1)},e=>{console.log(String(e));process.exit(1)})" 2>&1 | tail -1)
[ "$r" = 200 ] && ok "web reads GET /v1/services from the api at API_ORIGIN" || bad "web cannot read the catalog at API_ORIGIN: '$r', expected 200"


# ======================= staging override (./check.sh staging) =======================
if [ "$MODE" = staging ]; then
  FAKE_PW=fake-staging-password   # the plain value behind STAGING_PASSWORD_HASH in .env.staging.example (fake)
  S=(--resolve "$STAGING_DOMAIN:$HTTPS_PORT:127.0.0.1")
  SB="https://$STAGING_DOMAIN:$HTTPS_PORT"
  sc()  { code "${S[@]}" "$@"; }
  sh_() { hdrs "${S[@]}" "$@"; }
  # SEC5: a write is judged on the address asked for, and ALLOWED_ORIGINS holds the hosts without a port, as on the server (443). So the
  # sign-ins below ask for that address, and curl connects to the port published here.
  P443=(--connect-to "$STAGING_DOMAIN:443:127.0.0.1:$HTTPS_PORT" --connect-to "$DRIVER_DOMAIN:443:127.0.0.1:$HTTPS_PORT")
  AUTH=(-u "$STAGING_USER:$FAKE_PW")
  BADAUTH=(-u "$STAGING_USER:wrong-password")

  for p in /fr /v1/health /ws/health; do
    c=$(sc "$SB$p");              [ "$c" = 401 ] && ok "staging $p without credentials: 401" || bad "staging $p without credentials: $c, expected 401"
    c=$(sc "${BADAUTH[@]}" "$SB$p"); [ "$c" = 401 ] && ok "staging $p with a wrong password: 401" || bad "staging $p with a wrong password: $c, expected 401"
    want=200; [ "$p" != /ws/health ] || want=404 # SEC5: never served by a public host
    c=$(sc "${AUTH[@]}" "$SB$p"); [ "$c" = "$want" ] && ok "staging $p with the right credentials: $want" || bad "staging $p with the right credentials: $c, expected $want"
  done
  # WA9 (APP-01): the Android customer app sends its staging pass in place of the password, on the website host only. The wall's 401 asks
  # for the password (WWW-Authenticate).
  wall_401() { local r; r=$(sh_ "$@"); [[ $(head -n 1 <<< "$r") == *' 401'* ]] && grep -qi '^www-authenticate: *basic' <<< "$r"; }
  if [ -n "${STAGING_CLIENT_PASS:-}" ]; then
    PASS=(-H "X-Gofast-Staging-Pass: $STAGING_CLIENT_PASS")
    c=$(sc "${PASS[@]}" "$SB/v1/services"); [ "$c" = 200 ] && ok "staging customer app: the pass reaches /v1/services without the password" || bad "staging customer app: /v1/services with the pass: $c, expected 200"
    wall_401 "${PASS[@]}" "$SB/fr" && ok "staging customer app: the pass opens no page (/fr is the wall's 401)" || bad "staging customer app: /fr with the pass is not the wall's 401"
  else
    wall_401 -H "X-Gofast-Staging-Pass: $(printf '0%.0s' $(seq 64))" "$SB/v1/services" && ok "staging customer app closed: a made-up pass is the wall's 401" || bad "staging customer app closed: a made-up pass on /v1/services is not the wall's 401"
  fi
  # the driver app's host: behind the same password, its own app and the same api
  for p in / /v1/health; do
    c=$(code "${D[@]}" "$DRIVER_BASE$p");               [ "$c" = 401 ] && ok "staging driver host $p without credentials: 401" || bad "staging driver host $p without credentials: $c, expected 401"
    c=$(code "${D[@]}" "${BADAUTH[@]}" "$DRIVER_BASE$p"); [ "$c" = 401 ] && ok "staging driver host $p with a wrong password: 401" || bad "staging driver host $p with a wrong password: $c, expected 401"
    c=$(code "${D[@]}" "${AUTH[@]}" "$DRIVER_BASE$p");  [ "$c" = 200 ] && ok "staging driver host $p with the right credentials: 200" || bad "staging driver host $p with the right credentials: $c, expected 200"
  done
  c=$(code "${D[@]}" "${AUTH[@]}" "$DRIVER_BASE/assets/none.js"); [ "$c" = 404 ] && ok "staging driver host: a missing asset is 404" || bad "staging driver host /assets/none.js: $c, expected 404"
  has_hdr x-robots-tag "${D[@]}" "$DRIVER_BASE/" && ok "staging driver host: the 401 carries X-Robots-Tag" || bad "staging driver host: no X-Robots-Tag on the 401"
  # WA1 (LIV-01): the Android driver app sends no password. STAGING_DRIVER_APP closed (the default): the wall answers its calls; open: the
  # api does. The wall's 401 asks for the password (WWW-Authenticate), the api's does not and carries a JSON code.
  DOOR=${STAGING_DRIVER_APP:-closed}
  APP=(-H 'Authorization: Bearer fake-driver-token')
  DEVICE=/v1/driver/devices/00000000-0000-4000-8000-000000000000 # a phone nobody enrolled
  ans() { curl -sk -D - "${D[@]}" "$@" | tr -d '\r'; }
  from_wall() { local r; r=$(ans "$@"); [[ $(head -n 1 <<< "$r") == *' 401'* ]] && grep -qi '^www-authenticate: *basic' <<< "$r"; }
  from_api() { local want=$1 r; shift; r=$(ans "$@"); [[ $(head -n 1 <<< "$r") == *" $want"* ]] && ! grep -qi '^www-authenticate:' <<< "$r" && grep -q '"code"' <<< "$r"; }
  if [ "$DOOR" = open ]; then
    from_api 401 "${APP[@]}" "$DRIVER_BASE/v1/missions" && ok "staging driver app open: a bearer reaches the api without the password" || bad "staging driver app open: GET /v1/missions with a bearer is not the api's 401"
    from_api 404 "$DRIVER_BASE$DEVICE" && ok "staging driver app open: the device check reaches the api without the password" || bad "staging driver app open: the device check is not the api's 404"
  else
    from_wall "${APP[@]}" "$DRIVER_BASE/v1/missions" && ok "staging driver app closed: a bearer without the password is the wall's 401" || bad "staging driver app closed: GET /v1/missions with a bearer is not the wall's 401"
    from_wall "$DRIVER_BASE$DEVICE" && ok "staging driver app closed: the device check without the password is the wall's 401" || bad "staging driver app closed: the device check is not the wall's 401"
  fi
  r=$(ans "${AUTH[@]}" "$DRIVER_BASE/v1/missions")
  from_api 401 "${AUTH[@]}" "$DRIVER_BASE/v1/missions" && grep -q AUTH_REQUIRED <<< "$r" && ok "staging driver host: the password and no session is the api's own 401 (AUTH_REQUIRED)" || bad "staging driver host: GET /v1/missions with the password and no session"
  from_api 404 "${AUTH[@]}" "$DRIVER_BASE$DEVICE" && ok "staging driver host: the device check with the password is the api's 404" || bad "staging driver host: the device check with the password"

  # A driver signs in and reads the missions through Caddy with the password: the browser sends Basic with the session cookie, and the
  # api must count the cookie. The phone is enrolled by the staging command (driver:enrol, GH-205); the database setting it needs is
  # switched on for it, then off again, unless it was on already. Fake driver, a new number each run.
  sql() { "${DC[@]}" exec -T postgres psql -U postgres -d fastgo -qc "$1" > /dev/null; }
  jar=$(mktemp); pin=1357
  was=$("${DC[@]}" exec -T postgres psql -U postgres -d fastgo -Atqc "select split_part(c, '=', 2) from pg_db_role_setting, unnest(setconfig) c where setrole = 0 and setdatabase = (select oid from pg_database where datname = 'fastgo') and c like 'fastgo.staging_enrol=%'" | tr -d '\r')
  enrol_back() { [ "$was" = on ] || sql 'alter database fastgo reset fastgo.staging_enrol'; }
  trap 'enrol_back; rm -f "$jar"' EXIT # also when the run is cut here
  sql 'alter database fastgo set fastgo.staging_enrol = on'
  r=$("${DC[@]}" exec -T -e DRIVER_PIN="$pin" -e DATABASE_MIGRATOR_URL="postgres://fastgo_migrator:$FASTGO_MIGRATOR_PASSWORD@postgres:5432/fastgo" \
    api node dist/driver-enrol.js --name "Chauffeur Check" --phone "+216217$(printf '%05d' $(($(date +%s) % 100000)))" | tr -d '\r' | tail -n 1)
  enrol_back
  c=$(code "${P443[@]}" "${AUTH[@]}" -c "$jar" -H 'content-type: application/json' -H "Origin: https://$DRIVER_DOMAIN" \
    -d "{\"device_id\":\"$r\",\"pin\":\"$pin\"}" "https://$DRIVER_DOMAIN/v1/driver/sessions")
  [ "$c" = 201 ] && ok "staging driver host: a driver signs in with the password on the wall" || bad "staging driver sign-in: $c, expected 201"
  c=$(code "${D[@]}" "${AUTH[@]}" -b "$jar" "$DRIVER_BASE/v1/missions")
  [ "$c" = 200 ] && ok "staging driver host: the driver reads the missions with the cookie and the password (200)" || bad "staging driver missions with the cookie and the password: $c, expected 200"
  # the back office: no password (the SSH tunnel and the staff sign-in), and never on the public port
  c=$(code "$BO_BASE/fr"); [ "$c" = 200 ] && ok "staging back office /fr on 127.0.0.1: 200" || bad "staging back office /fr: $c, expected 200"
  c=$(code "$BO_BASE/v1/health"); [ "$c" = 200 ] && ok "staging back office /v1/health: 200" || bad "staging back office /v1/health: $c, expected 200"
  r=$(curl -sk "$BO_BASE/fr")
  case "$r" in *'<html'*) ok "twin: the back office's own port answers its page" ;; *) bad "twin: no HTML from the back office port" ;; esac
  r=$(curl -sk --resolve "localhost:$HTTPS_PORT:127.0.0.1" "https://localhost:$HTTPS_PORT/fr")
  case "$r" in *'<html'*) bad "staging: the public port answers a page to the name localhost" ;; *) ok "staging: the public port does not serve the back office (name localhost)" ;; esac
  r=$(curl -sk "${S[@]}" "${AUTH[@]}" -H "Host: localhost:${BACKOFFICE_PORT:-18444}" "$SB/fr")
  case "$r" in *'<html'*) bad "staging: the public port answers a page to a Host of localhost" ;; *) ok "staging: the public port does not serve the back office (Host header)" ;; esac
  # a route that does not exist is refused too (basic_auth runs before routing, not per route)
  c=$(sc "$SB/v1/no-such-route"); [ "$c" = 401 ] && ok "staging unknown /v1 route without credentials: 401, not 404" || bad "staging unknown route: $c, expected 401"
  c=$(sc -X POST -H 'content-type: application/json' -d '{}' "$SB/v1/sessions"); [ "$c" = 401 ] && ok "staging POST /v1/sessions without credentials: 401" || bad "staging POST /v1/sessions: $c, expected 401"

  # X-Robots-Tag on every answer: 401, 200 and 404 alike
  for spec in "401 $SB/fr" "401 $SB/v1/health" "401 $SB/ws/health" "200 $SB/fr -u $STAGING_USER:$FAKE_PW" "200 $SB/v1/health -u $STAGING_USER:$FAKE_PW" "404 $SB/v1/no-such-route -u $STAGING_USER:$FAKE_PW" "404 $SB/fr/no-such-page -u $STAGING_USER:$FAKE_PW"; do
    set -- $spec; want=$1; shift
    h=$(sh_ "$@"); st=$(printf '%s' "$h" | head -1 | cut -d' ' -f2)
    if [ "$st" = "$want" ] && printf '%s\n' "$h" | grep -qi '^x-robots-tag: noindex, nofollow$'; then ok "staging answer $want $1 carries X-Robots-Tag: noindex, nofollow"
    else bad "staging answer (want $want, got $st) $1: X-Robots-Tag missing or wrong"; fi
  done
  r=$(curl -sk "${S[@]}" "${AUTH[@]}" "$SB/robots.txt")
  case "$r" in *"Disallow: /"*) ok "staging robots.txt disallows all" ;; *) bad "staging robots.txt: $r" ;; esac
  c=$(sc "$SB/robots.txt"); [ "$c" = 401 ] && ok "staging robots.txt is behind basic_auth too" || bad "staging robots.txt without credentials: $c"
  sh_ "${AUTH[@]}" "$SB/fr" | grep -qi '^strict-transport-security:' && ok "staging sends HSTS" || bad "staging: no HSTS"
  no_hdr server "${S[@]}" "$SB/fr" && ok "staging sends no Server header (also on the 401)" || bad "staging leaks a Server header (or gave no answer)"
  # twin of the 401 and noindex checks: the open (laptop) mode must answer 200 with no header. Ran once by hand
  # against the laptop stack in this PR; here, the wrong-password 401 and the 200 with the right one are each other's twin.

  # staging does not run db-setup, and Caddy is the only public port
  svcs=$("${DC[@]}" config --services)
  printf '%s\n' "$svcs" | grep -qx caddy && ! printf '%s\n' "$svcs" | grep -qx db-setup && ok "staging: db-setup is not part of the stack (setup profile off)" || bad "staging: db-setup is in the stack, or config unreadable"
  r=$("${DC[@]}" ps -a --format '{{.Service}}' | grep -cx db-setup); [ "$r" = 0 ] && ok "staging: db-setup container was never started" || bad "staging: db-setup ran"
  printf '%s\n' "$(COMPOSE_PROFILES=setup "${DC[@]}" config --services)" | grep -qx db-setup && ok "twin: with the setup profile on, db-setup does appear (so the check above can fail)" || bad "twin: setup profile did not add db-setup"
  r=$(CADDY_BIND=0.0.0.0 "${DC[@]}" config --format json | port_offenders)
  [ -z "$r" ] && ok "staging compose: only caddy publishes outside 127.0.0.1 (80 and 443; 8443 on 127.0.0.1)" || bad "staging compose: ports to fix: $r"
  # api, ws, web, worker, backoffice and driver publish nothing on staging: with TRUST_PROXY=1 a direct caller of the api could
  # claim any address. Read the config, then try the connection. Twins: the base (laptop) config does publish
  # api and web, and the probe does see Caddy's own listener.
  r=$("${DC[@]}" config --format json | app_ports); [ -z "$r" ] && ok "staging compose: api, ws, web, worker, backoffice and driver publish no host port" || bad "staging compose: app ports published: $r"
  r=$(docker compose -f compose.yaml --env-file "$ENVFILE" config --format json | app_ports)
  [ -n "$r" ] && ok "twin: the base config does publish app ports ($r), so the check above can fail" || bad "twin: app_ports found nothing in the base config"
  for p in "${API_PORT:-14000}" "${WEB_PORT:-13000}"; do
    listens "$p" && bad "staging: something listens on 127.0.0.1:$p (the api or web is reachable without Caddy)" || ok "staging: nothing listens on 127.0.0.1:$p"
  done
  listens "$HTTPS_PORT" && ok "twin: the probe sees Caddy's listener on $HTTPS_PORT, so 'nothing listens' can fail" || bad "twin: listens() cannot see the Caddy port $HTTPS_PORT"
  # the browser only opens its login box when the 401 asks for it: handle_errors must not drop WWW-Authenticate
  sh_ "$SB/fr" | grep -qi '^www-authenticate: *basic' && ok "staging 401 carries WWW-Authenticate: Basic (the browser opens the login box)" || bad "staging 401 has no WWW-Authenticate: Basic"
  sh_ "${AUTH[@]}" "$SB/fr" | grep -qi '^www-authenticate:' && bad "staging 200 carries WWW-Authenticate" || ok "twin: the 200 with credentials has no WWW-Authenticate (header check can tell the two apart)"
  r=$("${DC[@]}" exec -T api printenv PUBLIC_WEB_URL | tr -d '\r'); [ "$r" = "https://$STAGING_DOMAIN" ] && ok "staging api: PUBLIC_WEB_URL is the staging origin" || bad "staging api PUBLIC_WEB_URL is '$r', expected https://$STAGING_DOMAIN"
  r=$("${DC[@]}" exec -T api printenv TRUST_PROXY); [ "$r" = 1 ] && ok "staging api: TRUST_PROXY=1 (one hop: Caddy)" || bad "staging api TRUST_PROXY is '$r', expected 1"
  origins="https://$STAGING_DOMAIN,https://$BACKOFFICE_DOMAIN,https://localhost:${BACKOFFICE_PORT:-18444},https://$DRIVER_DOMAIN"
  o=$("${DC[@]}" exec -T api printenv ALLOWED_ORIGINS | tr -d '\r'); [ "$o" = "$origins" ] && ok "staging api: ALLOWED_ORIGINS has the site, the back-office (GH-192), the tunnel (ZC3) and the driver app" || bad "staging api ALLOWED_ORIGINS is '$o', expected $origins"
  r=$("${DC[@]}" exec -T worker printenv PUBLIC_BACKOFFICE_URL | tr -d '\r'); [ "$r" = "https://$BACKOFFICE_DOMAIN" ] && ok "staging worker: the invitation link uses the back-office host (ADM5)" || bad "staging worker PUBLIC_BACKOFFICE_URL is '$r', expected https://$BACKOFFICE_DOMAIN"
  r=$("${DC[@]}" exec -T backoffice printenv PUBLIC_WEB_URL | tr -d '\r'); [ "$r" = "https://$STAGING_DOMAIN" ] && ok "staging backoffice: PUBLIC_WEB_URL is the staging origin" || bad "staging backoffice PUBLIC_WEB_URL is '$r', expected https://$STAGING_DOMAIN"
  w=$("${DC[@]}" exec -T ws printenv ALLOWED_ORIGINS | tr -d '\r'); [ "$w" = "$o" ] && ok "staging ws: ALLOWED_ORIGINS is the api's (LIVE1)" || bad "staging ws ALLOWED_ORIGINS is '$w', expected the api's '$o'"
  # ZC3: staff come in through the back office's doors only. The same fake sign-in: refused outright (403) on the public host, judged
  # like any sign-in (401) through the tunnel's port.
  for s in api ws; do
    r=$("${DC[@]}" exec -T "$s" printenv STAFF_ACCESS | tr -d '\r'); [ "$r" = backoffice ] && ok "staging $s: STAFF_ACCESS=backoffice" || bad "staging $s STAFF_ACCESS is '$r', expected backoffice"
  done
  STAFF_BODY='{"identifier":"x@example.invalid","password":"x","code":"000000"}'
  # a customer's sign-in with the same address and Origin is judged (401), so the 403 is the staff door's, not the Origin's
  c=$(code "${P443[@]}" "${AUTH[@]}" -H 'content-type: application/json' -H "Origin: https://$STAGING_DOMAIN" -d '{"identifier":"x@example.invalid","password":"x"}' "https://$STAGING_DOMAIN/v1/sessions")
  [ "$c" = 401 ] && ok "twin: a customer's sign-in through the public host is judged (401)" || bad "twin: a customer's sign-in on the public host: $c, expected 401"
  c=$(code "${P443[@]}" "${AUTH[@]}" -H 'content-type: application/json' -H "Origin: https://$STAGING_DOMAIN" -d "$STAFF_BODY" "https://$STAGING_DOMAIN/v1/staff/sessions")
  [ "$c" = 403 ] && ok "staging: a staff sign-in through the public host is refused (403)" || bad "staging: staff sign-in on the public host: $c, expected 403"
  c=$(code -H 'content-type: application/json' -H "Origin: https://localhost:${BACKOFFICE_PORT:-18444}" -d "$STAFF_BODY" "$BO_BASE/v1/staff/sessions")
  [ "$c" = 401 ] && ok "staging: the same sign-in through the tunnel is judged (401)" || bad "staging: staff sign-in through the tunnel: $c, expected 401"
  r=$("${DC[@]}" ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' | grep '^migrate '); [ "$r" = "migrate exited 0" ] && ok "staging: migrate exited 0" || bad "staging migrate: $r"
  exit $fail
fi

# 2. roles exist, none is superuser
n=$(psql_as postgres "$POSTGRES_PASSWORD" postgres 5432 \
  "select count(*) from pg_roles where rolname in ('fastgo_migrator','fastgo_app','fastgo_readonly','fastgo_worker','pgbouncer_auth','fastgo_public_reader')")
[ "$n" = 6 ] && ok "6 roles exist" || bad "roles found: $n, expected 6"
n=$(psql_as postgres "$POSTGRES_PASSWORD" postgres 5432 \
  "select count(*) from pg_roles where rolname like 'fastgo\\_%' and rolsuper")
[ "$n" = 0 ] && ok "no fastgo role is superuser" || bad "$n fastgo role(s) are superuser"

# 3. app logins work through PgBouncer; wrong password is refused (twin)
for pair in "fastgo_app:$FASTGO_APP_PASSWORD" "fastgo_readonly:$FASTGO_READONLY_PASSWORD" "fastgo_worker:$FASTGO_WORKER_PASSWORD"; do
  u=${pair%%:*}; p=${pair#*:}
  r=$(psql_as "$u" "$p" pgbouncer 5432 'select current_user')
  [ "$r" = "$u" ] && ok "$u logs in through PgBouncer" || bad "$u through PgBouncer: $r"
  r=$(psql_as "$u" "wrong-password" pgbouncer 5432 'select 1')
  case "$r" in *"authentication failed"*) ok "$u refused with a wrong password" ;; *) bad "$u with a wrong password: $r" ;; esac
done

# 4. the migrator must NOT go through PgBouncer (advisory lock, one transaction per file)
r=$(psql_as fastgo_migrator "$FASTGO_MIGRATOR_PASSWORD" pgbouncer 5432 'select 1')
case "$r" in *"no such user"*) ok "migrator refused by PgBouncer" ;; *) bad "migrator reached PgBouncer: $r" ;; esac
r=$(psql_as fastgo_migrator "$FASTGO_MIGRATOR_PASSWORD" postgres 5432 'select current_user')
[ "$r" = fastgo_migrator ] && ok "migrator logs in direct to PostgreSQL" || bad "migrator direct: $r"

# 5. auth_query leaks nothing: pgbouncer_auth cannot read pg_authid, and get_auth hides the migrator
r=$(psql_as pgbouncer_auth "$PGBOUNCER_AUTH_PASSWORD" postgres 5432 'select count(*) from pg_authid')
case "$r" in *"permission denied"*) ok "pgbouncer_auth cannot read pg_authid" ;; *) bad "pgbouncer_auth read pg_authid: $r" ;; esac
r=$(psql_as pgbouncer_auth "$PGBOUNCER_AUTH_PASSWORD" postgres 5432 "select count(*) from pgbouncer.get_auth('fastgo_migrator')")
[ "$r" = 0 ] && ok "get_auth hides the migrator" || bad "get_auth('fastgo_migrator') returned $r row(s)"
r=$(psql_as pgbouncer_auth "$PGBOUNCER_AUTH_PASSWORD" postgres 5432 "select count(*) from pgbouncer.get_auth('fastgo_app')")
[ "$r" = 1 ] && ok "get_auth returns fastgo_app" || bad "get_auth('fastgo_app') returned $r row(s)"

# 6. Redis needs its password
r=$("${DC[@]}" exec -T redis sh -c 'redis-cli ping' 2>&1 | tail -1)
[ "$r" = PONG ] && ok "redis answers with its password" || bad "redis ping with password: $r"
r=$("${DC[@]}" exec -T redis sh -c 'unset REDISCLI_AUTH; redis-cli ping' 2>&1)
case "$r" in *NOAUTH*|*"Authentication required"*) ok "redis refuses no password" ;; *) bad "redis without password: $r" ;; esac

# 7. S3 checks the keys: anonymous requests are refused, the env keys work, a wrong key is refused
AWSCLI=amazon/aws-cli@sha256:c5d442efed03350a3c3d7a42b23f42a8e7b76acf5dbb4b021f2641bcd36680ea # 2.41.0
NET="$("${DC[@]}" ps -q s3 | xargs docker inspect --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}')"
s3cli() { # secret args...
  local secret=$1; shift
  docker run --rm --network "$NET" -e AWS_ACCESS_KEY_ID="$S3_ACCESS_KEY" -e AWS_SECRET_ACCESS_KEY="$secret" \
    -e AWS_EC2_METADATA_DISABLED=true "$AWSCLI" --endpoint-url http://s3:8333 --region us-east-1 "$@" 2>&1
}
c=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${S3_PORT}/")
[ "$c" = 403 ] && ok "s3 refuses an unsigned GET (403)" || bad "s3 unsigned GET returned $c, expected 403"
c=$(curl -s -o /dev/null -w '%{http_code}' -X PUT "http://127.0.0.1:${S3_PORT}/anon-check")
[ "$c" = 403 ] && ok "s3 refuses an unsigned bucket create (403)" || bad "s3 unsigned PUT returned $c, expected 403"
bucket="check-$$"
r=$(s3cli "$S3_SECRET_KEY" s3 mb "s3://$bucket" | tail -1)
case "$r" in "make_bucket: $bucket") ok "s3 signed bucket create works" ;; *) bad "s3 signed create: $r" ;; esac
r=$(s3cli "$S3_SECRET_KEY" s3 ls | grep -c " $bucket\$")
[ "$r" = 1 ] && ok "s3 signed list shows the bucket" || bad "s3 signed list: bucket not found"
r=$(s3cli "wrong-key" s3 ls)
case "$r" in *SignatureDoesNotMatch*|*InvalidAccessKeyId*|*AccessDenied*) ok "s3 refuses a wrong key" ;; *) bad "s3 with a wrong key: $r" ;; esac
s3cli "$S3_SECRET_KEY" s3 rb "s3://$bucket" >/dev/null

# 8. migrations applied (run from the host: pnpm --filter @fastgo/api db:migrate)
r=$(psql_as postgres "$POSTGRES_PASSWORD" postgres 5432 "select count(*) from information_schema.tables where table_schema in ('core','gestion')")
[ "${r:-0}" -gt 0 ] 2>/dev/null && ok "migrations applied ($r tables in core and gestion)" || bad "no table in core/gestion: run db:migrate (got '$r')"

# 9. the app images (PR 2): answers, runs as non-root, migrations are idempotent
c=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${API_PORT}/v1/health")
[ "$c" = 200 ] && ok "api /v1/health answers 200" || bad "api /v1/health returned $c, expected 200"
c=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${API_PORT}/v1/no-such-route")
[ "$c" = 404 ] && ok "api answers 404 on an unknown route" || bad "api unknown route returned $c, expected 404"
c=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${WEB_PORT}/fr")
[ "$c" = 200 ] && ok "web /fr answers 200" || bad "web /fr returned $c, expected 200"
c=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${WEB_PORT}/fr/no-such-page")
[ "$c" = 404 ] && ok "web answers 404 on an unknown page" || bad "web unknown page returned $c, expected 404"
for s in api ws worker web backoffice driver; do
  r=$("${DC[@]}" exec -T "$s" id -u)
  [ "$r" != 0 ] && ok "$s runs as a non-root user (uid $r)" || bad "$s runs as root"
done
r=$("${DC[@]}" run --rm -T --no-deps migrate 2>&1 | tail -1)
[ "$r" = "nothing to apply" ] && ok "migrate again: nothing to apply" || bad "second migrate run: $r"

# 10. hardening (round 1 of the review): code is read-only, /tmp is the only writable path
for spec in api:/app web:/app backoffice:/app driver:/srv; do
  s=${spec%%:*}; dir=${spec#*:}   # where its code is
  "${DC[@]}" exec -T "$s" sh -c "touch $dir/write-test" >/dev/null 2>&1 \
    && bad "$s can write in $dir" || ok "$s cannot write in $dir"
  "${DC[@]}" exec -T "$s" sh -c 'touch /tmp/write-test && rm /tmp/write-test' >/dev/null 2>&1 \
    && ok "$s can write in /tmp" || bad "$s cannot write in /tmp"
done
for s in migrate api ws worker web backoffice driver caddy; do
  r=$("${DC[@]}" config --format json | node -e '
    const s=JSON.parse(require("fs").readFileSync(0,"utf8")).services[process.argv[1]];
    const ok=s.read_only===true&&(s.cap_drop||[]).includes("ALL")&&(s.security_opt||[]).includes("no-new-privileges:true")&&s.tmpfs&&s.tmpfs.includes("/tmp");
    console.log(ok?"yes":"no")' "$s")
  [ "$r" = yes ] && ok "$s is hardened in compose (read_only, tmpfs, cap_drop, no-new-privileges)" || bad "$s is missing a hardening setting"
done

# 11. the dev UI is off in the image, and no image carries an env file
c=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${WEB_PORT}/fr/dev/ui")
[ "$c" = 404 ] && ok "web /fr/dev/ui answers 404 (dev UI is off)" || bad "web /fr/dev/ui returned $c, expected 404"
for img in "${API_IMAGE:-gofast-api:local}" "${WEB_IMAGE:-gofast-web:local}" "${BACKOFFICE_IMAGE:-gofast-backoffice:local}" "${DRIVER_IMAGE:-gofast-driver:local}"; do
  r=$(docker run --rm --entrypoint sh "$img" -c 'find / -xdev -name ".env*" -not -name ".env.example" 2>/dev/null')
  [ -z "$r" ] && ok "$img holds no .env file" || bad "$img holds an env file: $r"
done


# 12. through Caddy (PR 3): /v1 reaches the api, /fr reaches web, /ws reaches the ws process, headers
r=$(curl -sk "$BASE/v1/health"); c=$(code "$BASE/v1/health")
{ [ "$c" = 200 ] && case "$r" in *'"status"'*) true ;; *) false ;; esac; } && ok "Caddy: /v1/health reaches the api (200, JSON)" || bad "Caddy /v1/health: $c $r"
r=$(curl -sk "$BASE/v1/no-such-route"); c=$(code "$BASE/v1/no-such-route")   # twin: web would answer an HTML 404
{ [ "$c" = 404 ] && case "$r" in *'"code"'*) true ;; *) false ;; esac; } && ok "Caddy: /v1/* never reaches web (the 404 is the api's JSON)" || bad "Caddy /v1/no-such-route: $c $r"
r=$(curl -sk "$BASE/fr"); c=$(code "$BASE/fr")
{ [ "$c" = 200 ] && case "$r" in *'<html'*) true ;; *) false ;; esac; } && ok "Caddy: /fr reaches web (200, HTML)" || bad "Caddy /fr: $c"
# SEC5: the health of the ws process is for the checks inside the stack (compose), not for the public host.
r=$(curl -sk "$BASE/ws/health"); c=$(code "$BASE/ws/health")
{ [ "$c" = 404 ] && case "$r" in *'"process"'*) false ;; *) true ;; esac; } && ok "Caddy: /ws/health is 404" || bad "Caddy /ws/health: $c $r"
r=$(curl -sk "$BASE/ws/no-such-route"); c=$(code "$BASE/ws/no-such-route")   # the ws process answers its own 404 (JSON), so /ws is not routed to web
{ [ "$c" = 404 ] && [ "$r" = '{"error":"not_found"}' ]; } && ok "Caddy: /ws/* unknown path is the ws process's 404" || bad "Caddy /ws/no-such-route: $c $r"
no_hdr server "$BASE/fr" && ok "Caddy sends no Server header" || bad "Caddy leaks a Server header (or gave no answer)"
has_hdr x-content-type-options "$BASE/fr" && ok "Caddy sets X-Content-Type-Options" || bad "Caddy: no X-Content-Type-Options"
no_hdr x-robots-tag "$BASE/fr" && ok "laptop (open mode) has no X-Robots-Tag: the header check can fail" || bad "laptop answers carry X-Robots-Tag (it is staging only)"

# the driver host and the back office, through Caddy
r=$(curl -sk "${D[@]}" "$DRIVER_BASE/"); c=$(code "${D[@]}" "$DRIVER_BASE/")
{ [ "$c" = 200 ] && case "$r" in *'<div id="root">'*) true ;; *) false ;; esac; } && ok "Caddy: the driver host / is the driver app (200, HTML)" || bad "Caddy driver host /: $c"
r=$(curl -sk "${D[@]}" "$DRIVER_BASE/v1/health"); c=$(code "${D[@]}" "$DRIVER_BASE/v1/health")
{ [ "$c" = 200 ] && case "$r" in *'"status"'*) true ;; *) false ;; esac; } && ok "Caddy: the driver host /v1/health reaches the api" || bad "Caddy driver host /v1/health: $c $r"
c=$(code "${D[@]}" "$DRIVER_BASE/assets/none.js"); [ "$c" = 404 ] && ok "Caddy: the driver host answers 404 for a missing asset, not the app" || bad "Caddy driver host /assets/none.js: $c, expected 404"
r=$(curl -sk "$BO_BASE/fr"); c=$(code "$BO_BASE/fr")
{ [ "$c" = 200 ] && case "$r" in *'<html'*) true ;; *) false ;; esac; } && ok "Caddy: the back office /fr (200, HTML)" || bad "Caddy back office /fr: $c"
r=$(curl -sk "$BO_BASE/v1/health"); c=$(code "$BO_BASE/v1/health")
{ [ "$c" = 200 ] && case "$r" in *'"status"'*) true ;; *) false ;; esac; } && ok "Caddy: the back office /v1/health reaches the api" || bad "Caddy back office /v1/health: $c $r"
has_hdr x-robots-tag "$BO_BASE/fr" && ok "Caddy: the back office sends X-Robots-Tag (noindex)" || bad "Caddy back office: no X-Robots-Tag"

# 13. forged address (the main PR 3 check). The api limits sign-ins per IP, 20 per 15 minutes. A client
# that sends its own X-Forwarded-For must not change which address the api counts.
reset_login_limits
read -r early last <<<"$(spend_limit "$BASE")"
[ "$early" = 0 ] && ok "forged address via Caddy: 20 calls with 20 claimed addresses, none refused early" || bad "forged address via Caddy: $early of the first 20 refused"
[ "$last" = 429 ] && ok "forged address via Caddy: a 21st call with a new claimed address is refused (429)" || bad "forged address via Caddy: 21st call answered $last, expected 429"
[ "$(signin "$BASE" 8.8.8.8 98)" = 429 ] && ok "forged address via Caddy: still 429 with another claimed address" || bad "forged address via Caddy: another address got through"
# Twin: the same calls straight to the api (no Caddy), which trusts one hop. The forged value is then the
# address the api counts, so the 21st call with a new value gets through. If this twin ever stops
# passing, the check above proves nothing. (Caddy's header_up is what stands between the two.)
reset_login_limits
read -r early last <<<"$(spend_limit "http://127.0.0.1:${API_PORT}")"
[ "$early" = 0 ] && [ "$last" != 429 ] && ok "twin: straight to the api, the claimed address is trusted (21st call answered $last, not 429)" || bad "twin: straight to the api the forged address did not get through ($early early, 21st $last)"
reset_login_limits

# 14. only Caddy publishes a port outside 127.0.0.1 (read from the resolved compose file)
r=$(CADDY_BIND=0.0.0.0 "${DC[@]}" config --format json | port_offenders)
[ -z "$r" ] && ok "compose: only caddy publishes outside 127.0.0.1 (80 and 443; 8443 on 127.0.0.1), checked with CADDY_BIND=0.0.0.0" || bad "compose: ports to fix: $r"
r=$(CADDY_BIND=0.0.0.0 "${DC[@]}" config --format json | node -e '
  const j=JSON.parse(require("fs").readFileSync(0,"utf8")); delete j.services.postgres.ports[0].host_ip; console.log(JSON.stringify(j))' | port_offenders)
[ "$r" = "postgres:5432" ] && ok "twin: postgres published without 127.0.0.1 is reported" || bad "twin: the port check did not report a public postgres (got '$r')"
r=$(CADDY_BIND=0.0.0.0 "${DC[@]}" config --format json | node -e '
  const j=JSON.parse(require("fs").readFileSync(0,"utf8")); delete j.services.caddy.ports.find(p=>Number(p.target)===8443).host_ip; console.log(JSON.stringify(j))' | port_offenders)
[ "$r" = "caddy:8443" ] && ok "twin: the back office's port published without 127.0.0.1 is reported" || bad "twin: the port check did not report a public 8443 (got '$r')"

exit $fail
