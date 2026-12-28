#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2016  # ok and bad always succeed; the sed programs of the twins hold a literal $ on purpose
# Tests what compose makes of the staging files with and without compose.vpn.yaml (ZC3): `docker compose config` only, nothing
# is pulled, built or started. Fake values: .env.staging.example and the addresses below.
# Run: bash infra/compose/vpn-config.test.sh        (needs docker compose and node)
# RV-12: broken copies of the two override files ("twins") must each make the suite fail.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
fail=0; VERBOSE=1
ok()  { [ "$VERBOSE" = 1 ] && printf 'OK    %s\n' "$1"; return 0; }
bad() { [ "$VERBOSE" = 1 ] && printf 'FAIL  %s\n' "$1"; fail=1; return 0; }

ENVFILE="$PWD/.env.staging.example"
VPN=(VPN_ADDRESS=10.20.30.1 VPN_SUBNET=10.20.30.0/24 BACKOFFICE_DOMAIN=backoffice.example.invalid:18444)
# config <dir> <vpn|novpn> [VAR=value...] -> JSON on stdout. An empty environment, so nothing of the machine's gets in.
config() {
  local dir=$1 mode=$2; shift 2
  local files=(-f "$dir/compose.yaml" -f "$dir/compose.staging.yaml")
  [ "$mode" = novpn ] || files+=(-f "$dir/compose.vpn.yaml")
  env -i PATH="$PATH" HOME="${HOME:-/tmp}" "$@" docker compose "${files[@]}" --env-file "$ENVFILE" config --format json 2> "$tmp/err"
}
# Reads the JSON and prints what a small expression says about it.
q() { node -e 'const c=JSON.parse(require("fs").readFileSync(0,"utf8")).services;console.log(eval(process.argv[1]))' "$1"; }
PORTS='c.caddy.ports.map(p=>[p.host_ip,p.published,p.target].join(":")).sort().join(" ")'

suite() { # dir
  local d=$1 base vpn r s v
  fail=0
  base=$(config "$d" novpn) && vpn=$(config "$d" vpn "${VPN[@]}") || { bad "compose config: $(tail -n 3 "$tmp/err")"; return; }

  r=$(q "$PORTS" <<< "$base")
  [ "$r" = "127.0.0.1:18080:80 127.0.0.1:18443:443 127.0.0.1:18444:8443" ] && ok "without compose.vpn.yaml: the three ports, none for the VPN" || bad "ports without the VPN: $r"
  r=$(q "$PORTS" <<< "$vpn")
  [ "$r" = "10.20.30.1:18444:18444 127.0.0.1:18080:80 127.0.0.1:18443:443 127.0.0.1:18444:8443" ] && ok "with it: one more port, on the VPN address; the 127.0.0.1 one stays" || bad "ports with the VPN: $r"
  r=$(q 'Object.entries(c).filter(([n,s])=>n!=="caddy"&&(s.ports||[]).some(p=>p.host_ip!=="127.0.0.1")).map(([n])=>n).join()' <<< "$vpn")
  [ -z "$r" ] && ok "no other service publishes outside 127.0.0.1" || bad "published: $r"
  r=$(q '[c.caddy.environment.BACKOFFICE_VPN_ADDRESS,c.caddy.environment.VPN_SUBNET,c.caddy.environment.BACKOFFICE_ADDRESS].join(" ")' <<< "$vpn")
  [ "$r" = "backoffice.example.invalid:18444 10.20.30.0/24 localhost:8443" ] && ok "caddy gets the VPN name and subnet; the tunnel's site stays" || bad "caddy environment: $r"
  r=$(q '"VPN_SUBNET" in c.caddy.environment || "BACKOFFICE_VPN_ADDRESS" in c.caddy.environment' <<< "$base")
  [ "$r" = false ] && ok "without it: caddy has neither" || bad "caddy has VPN settings without compose.vpn.yaml"

  for v in VPN_ADDRESS VPN_SUBNET; do
    local rest=()
    for s in "${VPN[@]}"; do [ "${s%%=*}" = "$v" ] || rest+=("$s"); done
    config "$d" vpn "${rest[@]}" > /dev/null && bad "config passes without $v" || { grep -q "$v" "$tmp/err" && ok "without $v: config fails and names it" || bad "without $v: $(tail -n 2 "$tmp/err")"; }
  done

  for s in api ws; do
    r=$(q "c.$s.environment.STAFF_ACCESS" <<< "$vpn")
    [ "$r" = backoffice ] && ok "$s: STAFF_ACCESS is backoffice by default on staging" || bad "$s STAFF_ACCESS: $r"
    r=$(config "$d" novpn STAFF_ACCESS=any | q "c.$s.environment.STAFF_ACCESS")
    [ "$r" = any ] && ok "$s: the env file can say any" || bad "$s STAFF_ACCESS=any gave $r"
    r=$(q "c.$s.environment.ALLOWED_ORIGINS" <<< "$vpn")
    [ "$r" = "https://staging.gofast.test,https://backoffice.example.invalid:18444,https://localhost:18444,https://driver.staging.gofast.test" ] &&
      ok "$s: origins hold the site, the VPN name, the tunnel and the driver app" || bad "$s ALLOWED_ORIGINS: $r"
  done
  r=$(q 'c.caddy.environment.STAGING_DRIVER_APP' <<< "$base")
  [ "$r" = closed ] && ok "caddy: STAGING_DRIVER_APP is closed by default on staging" || bad "caddy STAGING_DRIVER_APP: $r"
  r=$(config "$d" novpn STAGING_DRIVER_APP=open | q 'c.caddy.environment.STAGING_DRIVER_APP')
  [ "$r" = open ] && ok "caddy: the env file can say open" || bad "caddy STAGING_DRIVER_APP=open gave $r"
  r=$(q 'c.caddy.environment.STAGING_CLIENT_PASS === ""' <<< "$base")
  [ "$r" = true ] && ok "caddy: STAGING_CLIENT_PASS is empty (closed) by default on staging" || bad "caddy: STAGING_CLIENT_PASS is not empty by default"
  s=$(printf 'a%.0s' $(seq 64)) # fake
  r=$(config "$d" novpn STAGING_CLIENT_PASS="$s" | q 'c.caddy.environment.STAGING_CLIENT_PASS')
  [ "$r" = "$s" ] && ok "caddy: the env file's STAGING_CLIENT_PASS goes through" || bad "caddy STAGING_CLIENT_PASS did not go through"
  r=$(config "$d" novpn STAGING_CLIENT_PASS="$s" | q 'Object.entries(c).filter(([n,x])=>n!=="caddy"&&JSON.stringify(x).includes("STAGING_CLIENT_PASS")).map(([n])=>n).join()')
  [ -z "$r" ] && ok "no other service gets STAGING_CLIENT_PASS" || bad "STAGING_CLIENT_PASS also in: $r"
  r=$(q 'c.worker.environment.PUBLIC_BACKOFFICE_URL' <<< "$vpn")
  [ "$r" = "https://backoffice.example.invalid:18444" ] && ok "worker: the invitation link uses the VPN name" || bad "worker: $r"
}

suite "$PWD"
real=$fail
# The laptop file alone keeps staff open.
r=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" docker compose -f compose.yaml --env-file .env.example config --format json | q '[c.api.environment.STAFF_ACCESS,c.ws.environment.STAFF_ACCESS].join()')
[ "$r" = any,any ] && ok "laptop: STAFF_ACCESS=any" || { bad "laptop STAFF_ACCESS: $r"; real=1; }

twins=0
twin() { # name file sed-expression
  mkdir -p "$tmp/$1"; cp compose.yaml compose.staging.yaml compose.vpn.yaml "$tmp/$1/"
  sed -i "$3" "$tmp/$1/$2"
  if cmp -s "$2" "$tmp/$1/$2"; then printf 'FAIL  twin %s: the sed changed nothing\n' "$1"; twins=1; return; fi
  VERBOSE=0; suite "$tmp/$1"; VERBOSE=1
  if [ "$fail" = 1 ]; then printf 'OK    twin %s fails the suite\n' "$1"
  else printf 'FAIL  twin %s: the suite still passes\n' "$1"; twins=1; fi
}
twin every-address compose.vpn.yaml 's/"${VPN_ADDRESS:?[^}]*}:/"/'
twin no-address-needed compose.vpn.yaml 's/${VPN_ADDRESS:?[^}]*}/${VPN_ADDRESS:-10.20.30.1}/'
twin no-subnet-needed compose.vpn.yaml 's/VPN_SUBNET: ${VPN_SUBNET:?.*}$/VPN_SUBNET: ${VPN_SUBNET:-10.20.30.0\/24}/'
twin staff-open compose.staging.yaml 's/STAFF_ACCESS:-backoffice/STAFF_ACCESS:-any/'
twin driver-app-open compose.staging.yaml 's/STAGING_DRIVER_APP:-closed/STAGING_DRIVER_APP:-open/'
twin client-pass-default compose.staging.yaml "s/STAGING_CLIENT_PASS:-}/STAGING_CLIENT_PASS:-$(printf 'b%.0s' $(seq 64))}/"
twin client-pass-dropped compose.staging.yaml '/STAGING_CLIENT_PASS:/d'
twin no-tunnel-origin compose.staging.yaml 's/,https:\/\/localhost:${BACKOFFICE_PORT:-18444}//'

[ "$real" = 0 ] && [ "$twins" = 0 ]
