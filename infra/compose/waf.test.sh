#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2016  # ${jndi:...} is an attack text, not a variable. ok and bad always succeed, so A && ok || bad is a safe if-then-else here.
# Tests the WAF block of ./Caddyfile (H1, GH-235, T58 local part): Caddy with the Coraza module, OWASP CRS, stub upstreams, the four sites (ZC3: the VPN's gate and the door header; WA1: the staging wall).
# No Docker. Needs python3, curl, and a Caddy binary BUILT WITH coraza-caddy: CADDY_BIN=/path/to/caddy, or Go + xcaddy
# (the versions are the ones in infra/docker/caddy.Dockerfile; the build takes about 2 minutes the first time).
# Run: bash infra/compose/waf.test.sh
# This is a DEV test. It never touches staging; T58 evidence comes from infra/proof/waf/t58.sh.
# Twin: the same checks against a Caddy without the module (CADDY_BIN=<stock caddy>) must fail.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
DOCKERFILE="$HERE/../docker/caddy.Dockerfile"
ENTRY="$HERE/../docker/caddy-entrypoint.sh"
fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
tmp=$(mktemp -d)
pids=()
# shellcheck disable=SC2329  # called by the trap
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null; done; rm -rf "$tmp"; }
trap cleanup EXIT
command -v python3 >/dev/null && command -v curl >/dev/null || { echo "need python3 and curl"; exit 1; }

# --- the Caddy binary --------------------------------------------------------------------------------------------
if [ -z "${CADDY_BIN:-}" ]; then
  # Versions come from the Dockerfile (one place): ARG XCADDY_VERSION, CADDY_VERSION, CORAZA_CADDY_VERSION, GO_NET_VERSION, GO_COMPRESS_VERSION.
  arg() { sed -n "s/^ARG $1=//p" "$DOCKERFILE" | head -n 1; }
  XV=$(arg XCADDY_VERSION); CV=$(arg CADDY_VERSION); ZV=$(arg CORAZA_CADDY_VERSION); NV=$(arg GO_NET_VERSION); PV=$(arg GO_COMPRESS_VERSION)
  [ -n "$XV" ] && [ -n "$CV" ] && [ -n "$ZV" ] && [ -n "$NV" ] && [ -n "$PV" ] || { echo "cannot read the versions from $DOCKERFILE"; exit 1; }
  command -v go >/dev/null || { echo "no CADDY_BIN and no go on PATH"; exit 1; }
  export GOBIN="$tmp/gobin"
  go install "github.com/caddyserver/xcaddy/cmd/xcaddy@$XV" > "$tmp/xcaddy-install.log" 2>&1 || { cat "$tmp/xcaddy-install.log"; echo "xcaddy install failed"; exit 1; }
  "$tmp/gobin/xcaddy" build "$CV" --with "github.com/corazawaf/coraza-caddy/v2@$ZV" \
    --with "golang.org/x/net/http2@$NV" --with "github.com/klauspost/compress@$PV" --output "$tmp/caddy" > "$tmp/xcaddy-build.log" 2>&1 || { tail -n 20 "$tmp/xcaddy-build.log"; echo "xcaddy build failed"; exit 1; }
  CADDY_BIN="$tmp/caddy"
fi

# SEC7: the driver image builds its own plain Caddy, from the same versions.
for a in CADDY_VERSION GO_NET_VERSION GO_COMPRESS_VERSION; do
  v=$(sed -n "s/^ARG $a=//p" "$DOCKERFILE"); w=$(sed -n "s/^ARG $a=//p" "$HERE/../docker/driver.Dockerfile")
  { [ -n "$v" ] && [ "$v" = "$w" ]; } && ok "SEC7: $a is the same in caddy.Dockerfile and driver.Dockerfile" || bad "SEC7: $a is '$v' in caddy.Dockerfile, '$w' in driver.Dockerfile"
done

# five different free ports (all sockets are held until all numbers are known): sets PORT (website), DPORT (driver), BPORT (back office, tunnel),
# VPORT (back office, VPN) and ADM. The stubs already listen on their own ports by then, so they are never one of them (#505).
freeports() {
  read -r PORT DPORT BPORT VPORT ADM < <(python3 -c 'import socket; s=[socket.socket() for _ in range(5)]; [x.bind(("127.0.0.1",0)) for x in s]; print(*[x.getsockname()[1] for x in s])')
}

# --- stub upstreams (they also say which X-Gofast-Door they got): 200 (404 on /v1/auth/reset, 500 on /v1/boom), 101 for an upgrade; say their name, which path they saw and how many body bytes ---
cat > "$tmp/stub.py" <<'PY'
import os, sys, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def handle_any(self):
        n = int(self.headers.get("Content-Length") or 0)
        got = 0
        while got < n:
            chunk = self.rfile.read(min(65536, n - got))
            if not chunk: break
            got += len(chunk)
        if self.headers.get("Upgrade", "").lower() == "websocket":
            self.send_response(101); self.send_header("Upgrade", "websocket"); self.send_header("Connection", "Upgrade")
            self.send_header("X-Stub-Path", self.path); self.send_header("X-Stub-Name", self.server.name); self.door(); self.end_headers(); self.wfile.flush(); return
        if self.path == "/v1/dies": # the copy breaks on this call: no answer, the connection closes
            with open(os.path.join(os.path.dirname(sys.argv[1]), "dies"), "a") as f: f.write(self.server.server_address[0] + "\n")
            self.close_connection = True; return
        body = b"stub"
        code = 404 if self.path.startswith("/v1/auth/reset") else 500 if self.path.startswith("/v1/boom") else 200
        self.send_response(code); self.send_header("X-Stub-Name", self.server.name); self.send_header("X-Stub-Path", self.path); self.send_header("X-Stub-Bytes", str(got)); self.send_header("X-Stub-Copy", self.server.server_address[0]); self.door()
        if self.path.startswith("/own-policy"): self.send_header("Content-Security-Policy", "frame-ancestors https://admin.shopify.com")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def door(self):
        self.send_header("X-Stub-Door", ",".join(self.headers.get_all("X-Gofast-Door") or ["none"]))
        self.send_header("X-Stub-Host", ",".join(self.headers.get_all("Host") or ["none"]))
        # WA9: which of these headers arrived, never their values (the debug log would hold them)
        self.send_header("X-Stub-Has", "+".join(n for n, h in (("pass", "X-Gofast-Staging-Pass"), ("auth", "Authorization"), ("cookie", "Cookie")) if self.headers.get(h)) or "none")
    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any
    def log_message(self, *a): pass
# One server per upstream of the Caddyfile; they listen from here on, and the ports go to the file given, in one move.
# `name` listens on 127.0.0.1 and a free port, `name@address:port` where it says.
servers = []
for arg in sys.argv[2:]:
    name, _, at = arg.partition("@")
    host, _, port = at.partition(":")
    s = ThreadingHTTPServer((host or "127.0.0.1", int(port or 0)), H); s.name = name; servers.append(s)
with open(sys.argv[1] + ".new", "w") as f: f.write(" ".join(str(s.server_address[1]) for s in servers))
os.replace(sys.argv[1] + ".new", sys.argv[1])
for s in servers[1:]: threading.Thread(target=s.serve_forever, daemon=True).start()
servers[0].serve_forever()
PY
# A name server in place of Docker's: `api` has the address of each copy, every other name none. T59: two copies of the api.
cat > "$tmp/dns.py" <<'PY'
import os, socket, struct, sys
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind(("127.0.0.1", 0))
with open(sys.argv[1] + ".new", "w") as f: f.write(str(u.getsockname()[1]))
os.replace(sys.argv[1] + ".new", sys.argv[1])
while True:
    q, who = u.recvfrom(2048)
    end = q.index(b"\0", 12)
    known = q[12:end] == b"\x03api"
    ips = open(sys.argv[2]).read().split() if known and q[end + 1:end + 3] == b"\0\x01" else []
    answers = b"".join(b"\xc0\x0c\0\x01\0\x01\0\0\0\x01\0\x04" + socket.inet_aton(ip) for ip in ips)
    u.sendto(q[:2] + (b"\x81\x80" if known else b"\x81\x83") + struct.pack(">HHHH", 1, len(ips), 0, 0) + q[12:end + 5] + answers, who)
PY
listening() { for _ in $(seq 1 100); do [ -s "$1" ] && return 0; sleep 0.1; done; echo "a stub did not start: $1"; exit 1; }
API1=127.0.0.11 API2=127.0.0.12
python3 "$tmp/stub.py" "$tmp/stub.port" "api@$API1:0" ws web driver backoffice & pids+=($!)
echo "$API1 $API2" > "$tmp/api.ips"
python3 "$tmp/dns.py" "$tmp/dns.port" "$tmp/api.ips" & pids+=($!)
listening "$tmp/stub.port"; listening "$tmp/dns.port"
read -r S_API S_WS S_WEB S_DRIVER S_BO < "$tmp/stub.port"; S_DNS=$(cat "$tmp/dns.port")
# the second copy: the same port on another address, in its own process, so that a test can stop it
api2() { rm -f "$tmp/stub2.port"; python3 "$tmp/stub.py" "$tmp/stub2.port" "api@$API2:$S_API" & API2PID=$!; pids+=("$API2PID"); listening "$tmp/stub2.port"; }
api2
# a repo Caddyfile copy: upstreams -> the stub, admin -> a free port (the real file keeps 127.0.0.1:2019)
sed -e "s/dynamic a api 4000 {/&\nresolvers 127.0.0.1:$S_DNS/" -e "s/a api 4000 {/a api $S_API {/" -e "s/ws:4001/127.0.0.1:$S_WS/" -e "s/web:3000/127.0.0.1:$S_WEB/" -e "s/driver:8080/127.0.0.1:$S_DRIVER/" \
  -e "s/backoffice:3000/127.0.0.1:$S_BO/" -e "s#root \* /srv#root * $tmp/srv#" "$HERE/Caddyfile" > "$tmp/Caddyfile.in"
mkdir -p "$tmp/srv/tiles"; printf 'PMTiles-fake-map-file' > "$tmp/srv/tiles/tunisia.pmtiles"; printf 'not public' > "$tmp/srv/tiles/other.txt"

# The four sites on free ports, plain HTTP: never 80, 443 or 8443, and no certificate asked for. VPN_SUBNET: the loopback address
# 127.0.0.2 stands for a VPN device (curl --interface), 127.0.0.1 for anyone else; the entrypoint, which takes a /24 only, is not in
# the way here. VPN=unset leaves VPN_SUBNET out.
VPN=127.0.0.2/32
# The mode, and on staging the password's hash, STAGING_DRIVER_APP and STAGING_CLIENT_PASS (unset leaves one out): set by the staging
# walls' sections.
CMODE=open DOOR=unset CPASS=unset PWHASH=unset PW=""
sites() {
  SITES=(SITE_ADDRESS="http://localhost:$PORT" DRIVER_ADDRESS="http://driver.localhost:$DPORT" BACKOFFICE_ADDRESS="http://localhost:$BPORT" BACKOFFICE_VPN_ADDRESS="http://localhost:$VPORT" CADDY_TLS=acme BACKOFFICE_TLS=acme CADDY_MODE="$CMODE")
  [ "$PWHASH" = unset ] || SITES+=(STAGING_PASSWORD_HASH="$PWHASH")
  [ "$DOOR" = unset ] || SITES+=(STAGING_DRIVER_APP="$DOOR")
  [ "$CPASS" = unset ] || SITES+=(STAGING_CLIENT_PASS="$CPASS")
  [ "$VPN" = unset ] || SITES+=(VPN_SUBNET="$VPN")
}
# Between freeports and Caddy's own bind another program can take a port: then, and only then, again with new ones.
start() {
  local _; for _ in 1 2 3 4 5; do
    try_start "$1" && return 0
    grep -q 'address already in use' "$tmp/err.log" || return 1
  done
  return 1
}
try_start() { # engine -> sets PORT, DPORT, BPORT, CPID; stdout of caddy (audit log) in $tmp/out.log, stderr in $tmp/err.log
  freeports; sites
  sed "s/admin 127.0.0.1:2019/admin 127.0.0.1:$ADM/" "$tmp/Caddyfile.in" > "$tmp/Caddyfile"
  : > "$tmp/out.log"; : > "$tmp/err.log"
  env WAF_ENGINE="$1" "${SITES[@]}" \
    XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" \
    "$CADDY_BIN" run --config "$tmp/Caddyfile" --adapter caddyfile > "$tmp/out.log" 2> "$tmp/err.log" & CPID=$!
  pids+=("$CPID")
  local auth=(); [ "$CMODE" = open ] || auth=(-u "gofast:$PW")
  for _ in $(seq 1 100); do
    # Caddy itself answers, not something else on that port (#505): only Caddy removes the /ws prefix before the stub sees the path
    curl -s -o /dev/null -D - --max-time 2 ${auth[@]+"${auth[@]}"} "http://localhost:$PORT/ws/ready-probe" | tr -d '\r' | grep -i '^x-stub-path: /ready-probe$' > /dev/null && return 0
    kill -0 "$CPID" 2>/dev/null || return 1
    sleep 0.2
  done
  return 1
}
stop() { kill "$CPID" 2>/dev/null; wait "$CPID" 2>/dev/null; }
# localhost, not 127.0.0.1: CRS 920350 scores a numeric Host header, which no browser on the real site sends
U() { printf 'http://localhost:%s%s' "$PORT" "$1"; }
# -H 'Expect:': curl adds `Expect: 100-continue` above 1 MB, CRS 920 restricts it, and browsers never send it
code() { curl -s -H 'Expect:' -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }

# 5 MB (5 * 1024 * 1024) and 6 MB "photos": a JPEG header, then zeros
mkphoto() { { printf '\377\330\377\340\000\020JFIF\000'; head -c "$(($1 - 11))" /dev/zero; } > "$2"; }
mkphoto 5242880 "$tmp/photo5.jpg"; mkphoto 6291456 "$tmp/photo6.jpg"; mkphoto 1048576 "$tmp/photo1.jpg"

# --- On: attacks blocked ---------------------------------------------------------------------------------------------
if start On; then
  ok "On: caddy starts"
  c=$(code "$(U "/?q=%27%20OR%201%3D1--")");           [ "$c" = 403 ] && ok "On: SQL injection in the query -> 403" || bad "On: SQLi gave $c"
  c=$(code "$(U "/?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E")"); [ "$c" = 403 ] && ok "On: XSS in the query -> 403" || bad "On: XSS gave $c"
  c=$(code --path-as-is "$(U "/../../etc/passwd")"); { [ "$c" = 403 ] || [ "$c" = 400 ]; } && ok "On: path traversal -> $c" || bad "On: traversal gave $c"
  c=$(code -A sqlmap "$(U "/")");                      [ "$c" = 403 ] && ok "On: scanner user agent (sqlmap) -> 403" || bad "On: sqlmap UA gave $c"
  c=$(code -X POST -H 'Content-Type: application/json' -d '{"note":"1 UNION SELECT password FROM users--"}' "$(U "/v1/orders")")
  [ "$c" = 403 ] && ok "On: SQL injection in a JSON body -> 403" || bad "On: JSON SQLi gave $c"

  # --- On: normal use passes ---------------------------------------------------------------------------------------
  c=$(code -X POST -H 'Content-Type: application/json; charset=utf-8' --data-binary '{"note":"التوصيل غدا صباحا","phone":"+216 20 123 456"}' "$(U "/v1/orders")")
  [ "$c" = 200 ] && ok "On: Arabic note and +216 phone in a JSON body pass" || bad "On: Arabic JSON gave $c"
  c=$(code -X POST -H 'Content-Type: application/json; charset=utf-8' --data-binary '{"adresse":"12 rue de l'"'"'Indépendance, Tunis","note":"Merci d'"'"'appeler à l'"'"'arrivée : colis fragile (verre)"}' "$(U "/v1/orders")")
  [ "$c" = 200 ] && ok "On: French text with apostrophes and accents passes" || bad "On: French JSON gave $c"
  c=$(code -X POST -H 'Content-Type: application/json' -d '{"phone":"+21620123456","purpose":"signIn"}' "$(U "/v1/auth/otp")")
  [ "$c" = 200 ] && ok "On: sign-in with a +216 phone passes" || bad "On: sign-in gave $c"
  c=$(code -X POST -H 'Content-Type: application/json' -d '{"code":"123456","challenge":"abc123DEF_-","totp":"654321"}' "$(U "/v1/staff/totp")")
  [ "$c" = 200 ] && ok "On: staff TOTP code passes" || bad "On: TOTP gave $c"
  # #697: a session token with two hyphens in a row reads as an SQL comment (CRS 942100), so the api never makes one (auth/random-token.ts).
  c=$(code -H 'Cookie: session=8-Wjp-ofZ0Te4bJ4s4lyv7v-yBoPPVLk-70O9jlcik0' "$(U "/v1/me")")
  [ "$c" = 200 ] && ok "On: a session token with single hyphens passes" || bad "On: session token gave $c"
  c=$(code -H 'Cookie: session=8-Wjp--ofZ0Te4bJ4s4lyv7v-yBoPPVLk-70O9jlcik' "$(U "/v1/me")")
  [ "$c" = 403 ] && ok "On: a session token with two hyphens in a row -> 403, why the api makes none" || bad "On: session token with -- gave $c: the rule of random-token.ts may no longer be needed"
  # #32: a report of a browser error quotes code. Rule 10060 of the Caddyfile leaves its two fields out, on this path only.
  sent() { code -X POST -H 'Content-Type: application/json' -d "$(jq -cn --arg m "$2" --arg f "${3:-a@b.js:1:2}" --arg w "${4:-/x}" '{app:"web",name:"TypeError",message:$m,where:$w,frames:["a@b.js:1:2",$f]}')" "$(U "$1")"; }
  n=0; while IFS= read -r m; do
    c=$(sent /v1/client-errors "$m"); n=$((n + 1)); [ "$c" = 200 ] || bad "On: the error report '$m' gave $c"
  done <<'MESSAGES'
Cannot read properties of undefined (reading 'price')
Cannot read properties of null (reading 'select')
Cannot read properties of null (reading 'or')
null is not an object (evaluating 'document.cookie.split')
undefined is not an object (evaluating 'a.parentNode.insertBefore')
undefined is not an object (evaluating 'window.location.href')
undefined is not an object (evaluating 'e.history')
undefined is not an object (evaluating 'e.profile')
null is not an object (evaluating 'process.env')
MESSAGES
  [ "$n" = 9 ] && ok "On: $n sentences of the engines pass in an error report"
  c=$(sent /v1/client-errors x "a@document.cookie.js:1:2"); [ "$c" = 200 ] && ok "On: a frame that reads as code passes" || bad "On: a frame gave $c"
  xss='<script>alert(document.cookie)</script>'
  c=$(sent /v1/client-errors x a@b.js:1:2 "$xss");     [ "$c" = 403 ] && ok "On: another field of a report is still checked -> 403" || bad "On: an attack in 'where' gave $c"
  c=$(sent "/v1/client-errors?json.message=%3Cscript%3Ealert(1)%3C%2Fscript%3E" x); [ "$c" = 403 ] && ok "On: nor in its query -> 403" || bad "On: an attack in the query gave $c"
  c=$(sent /v1/orders "$xss");                         [ "$c" = 403 ] && ok "On: the same message on another path -> 403" || bad "On: an attack in 'message' of /v1/orders gave $c"
  c=$(sent /v1/client-errors/x "$xss");                [ "$c" = 403 ] && ok "On: nor on a longer path -> 403" || bad "On: /v1/client-errors/x gave $c"
  # the API contract (packages/contract/paths) uses PUT, PATCH and DELETE: CRS 911100 must let them through
  c=$(code -X PATCH -H 'Content-Type: application/json' -d '{"name":"Test Fake"}' "$(U "/v1/me")")
  [ "$c" = 200 ] && ok "On: PATCH /v1/me (JSON) passes" || bad "On: PATCH /v1/me gave $c"
  c=$(code -X PUT -H 'Content-Type: application/json' -d '{"name":"Test Fake"}' "$(U "/v1/me")")
  [ "$c" = 200 ] && ok "On: PUT /v1/me (JSON) passes" || bad "On: PUT /v1/me gave $c"
  c=$(code -X DELETE "$(U "/v1/me")")
  [ "$c" = 200 ] && ok "On: DELETE /v1/me passes" || bad "On: DELETE /v1/me gave $c"
  c=$(code "$(U "/v1/pricing?from=%D8%AA%D9%88%D9%86%D8%B3&to=Sfax&weight=2")"); [ "$c" = 200 ] && ok "On: Arabic place name in a query passes" || bad "On: Arabic query gave $c"
  c=$(code "$(U "/fr/suivi?code=GF-ABCD-1234")");      [ "$c" = 200 ] && ok "On: tracking page passes" || bad "On: tracking gave $c"
  c=$(code -F "file=@$tmp/photo1.jpg;type=image/jpeg" -F 'kind=photo' "$(U "/v1/uploads")")
  [ "$c" = 200 ] && ok "On: 1 MB photo (multipart) passes" || bad "On: 1 MB photo gave $c"
  c=$(code -F "file=@$tmp/photo5.jpg;type=image/jpeg" -F 'kind=photo' "$(U "/v1/uploads")")
  [ "$c" = 200 ] && ok "On: 5 MB photo (the attachment edge) passes" || bad "On: 5 MB photo gave $c"
  c=$(code -F "file=@$tmp/photo6.jpg;type=image/jpeg" -F 'kind=photo' "$(U "/v1/uploads")")
  [ "$c" = 413 ] && ok "On: 6 MB photo -> 413" || bad "On: 6 MB photo gave $c"
  printf 'nom,telephone,adresse\nSté Délice,+21620123456,"Rue de Marseille, Tunis"\nمطعم,+21650123456,صفاقس\n' > "$tmp/import.csv"
  c=$(code -F "file=@$tmp/import.csv;type=text/csv" "$(U "/v1/imports")")
  [ "$c" = 200 ] && ok "On: a CSV import (French and Arabic rows) passes" || bad "On: CSV import gave $c"

  # PRO-02: only the order import takes more than the attachment limit, up to a 10 MB file
  mkcsv() { { printf 'nom;telephone;adresse;ville;contenu\n'; yes 'Sté Délice;20123456;Rue de Marseille;Tunis;Documents' | head -c "$(($1 - 37))"; } > "$2"; }
  mkcsv 10485760 "$tmp/import10.csv"; mkcsv 12582912 "$tmp/import12.csv"
  hdr=$(curl -s -H 'Expect:' -D - -o /dev/null --max-time 30 -F "file=@$tmp/import10.csv;type=text/csv" -F 'dry_run=true' "$(U "/v1/order-imports")" | tr -d '\r')
  n=$(printf '%s\n' "$hdr" | sed -n 's/^[Xx]-[Ss]tub-[Bb]ytes: //p')
  [ "${n:-0}" -gt 10485760 ] && ok "On: a 10 MB order import reaches the api whole" || bad "On: 10 MB import: $(printf '%s' "$hdr" | head -n 1), $n bytes"
  c=$(code -F "file=@$tmp/import12.csv;type=text/csv" "$(U "/v1/order-imports")")
  [ "$c" = 413 ] && ok "On: a 12 MB order import -> 413" || bad "On: 12 MB import gave $c"
  c=$(code -X POST -H 'Content-Type: application/json' -d '{"note":"1 UNION SELECT password FROM users--"}' "$(U "/v1/order-imports")")
  [ "$c" = 403 ] && ok "On: SQL injection on the import route -> 403" || bad "On: SQLi on the import route gave $c"
  for p in /v1/orders /v1/order-imports/x /v1/order-importsx; do
    c=$(code -F "file=@$tmp/import10.csv;type=text/csv" "$(U "$p")")
    [ "$c" = 413 ] && ok "On: 10 MB on $p -> 413" || bad "On: 10 MB on $p gave $c"
  done

  # CMD-02: the street map file, read in ranges; nothing else of its folder
  hdr=$(curl -s -D - -o "$tmp/part" -H 'Range: bytes=0-6' "$(U "/tiles/tunisia.pmtiles")" | tr -d '\r')
  { head -n 1 <<< "$hdr" | grep -q ' 206' && [ "$(cat "$tmp/part")" = PMTiles ]; } && ok "On: a range of the map file -> 206" || bad "On: map file: $(head -n 1 <<< "$hdr")"
  # APP-03: the Android app reads the map file from https://localhost: cross-origin, for this one file only
  hdr=$(curl -s -D - -o /dev/null -H 'Origin: https://localhost' -H 'Range: bytes=0-6' "$(U "/tiles/tunisia.pmtiles")" | tr -d '\r')
  { grep -qix 'access-control-allow-origin: \*' <<< "$hdr" && grep -qix 'access-control-expose-headers: ETag, Content-Range, Content-Length' <<< "$hdr"; } &&
    ok "On: the app may read the map file and its range headers" || bad "On: map file without CORS headers"
  hdr=$(curl -s -D - -o /dev/null -X OPTIONS -H 'Origin: https://localhost' -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: range' "$(U "/tiles/tunisia.pmtiles")" | tr -d '\r')
  { head -n 1 <<< "$hdr" | grep -q ' 204' && grep -qix 'access-control-allow-origin: \*' <<< "$hdr" && grep -qix 'access-control-allow-headers: Range' <<< "$hdr"; } &&
    ok "On: preflight for a range of the map file -> 204" || bad "On: map file preflight: $(head -n 1 <<< "$hdr")"
  hdr=$(curl -s -D - -o /dev/null -H 'Origin: https://localhost' "$(U "/v1/me")" | tr -d '\r')
  grep -qi '^access-control-' <<< "$hdr" && bad "On: CORS headers outside the map file" || ok "On: no CORS header outside the map file"
  r=$(curl -s "$(U "/tiles/other.txt")"); [ "$r" = stub ] && ok "On: another name under /tiles is not read from the folder" || bad "On: /tiles/other.txt gave $r"
  rm "$tmp/srv/tiles/tunisia.pmtiles"
  c=$(code "$(U "/tiles/tunisia.pmtiles")"); [ "$c" = 404 ] && ok "On: no map file -> 404" || bad "On: no map file gave $c"

  # --- /ws upgrade -----------------------------------------------------------------------------------------------------
  hdr=$(curl -s -D - -o /dev/null --max-time 3 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$(U "/ws/orders/42")" | tr -d '\r')
  head -n 1 <<< "$hdr" | grep ' 101' > /dev/null && ok "On: /ws upgrade reaches the upstream (101)" || bad "On: /ws upgrade: $(printf '%s' "$hdr" | head -n 1)"
  grep -qi '^x-stub-path: /orders/42$' <<< "$hdr" && ok "On: /ws prefix still removed" || bad "On: /ws path not as before"

  # --- secrets in the log: a blocked request with Authorization and a cookie -------------------------------------------
  curl -s -o /dev/null -H 'Authorization: Bearer fake-token-123' -H 'Cookie: session_token=fake-cookie-456' "$(U "/?q=%27%20OR%201%3D1--")"
  sleep 1; stop
  if grep -q -e fake-token-123 -e fake-cookie-456 "$tmp/out.log" "$tmp/err.log"; then bad "On: Authorization or cookie value found in the logs"; else ok "On: no Authorization or cookie value in the logs"; fi
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" -ge 1 ] && ok "On: blocked requests leave JSON audit lines on stdout ($n)" || bad "On: no audit line"
  python3 -c 'import json,sys; [json.loads(l) for l in open(sys.argv[1]) if l.strip()]' "$tmp/out.log" 2>/dev/null && ok "On: every stdout line is valid JSON" || bad "On: stdout holds a line that is not JSON"
else
  bad "On: caddy did not start"; tail -n 5 "$tmp/err.log"; stop
fi

# --- #703: secrets made elsewhere (a browser, Firebase, Google, a person): random values pass, an attack in the same field does not ------------
# Fixed seeds, so a red run is red again. The values are drawn close to what trips a rule (two hyphens in a row, a signature that starts with a letter
# of a listed file name): purely random ones would need about 13,000 calls for one refusal. Prints "<field> <refused> <sent>".
cat > "$tmp/secrets.py" <<'PY'
import base64, http.client, json, random, string, sys
url = string.ascii_letters + string.digits + "-_"
def text(r, n, alphabet=url): return "".join(r.choice(alphabet) for _ in range(n))
def hyphens(r, value, start=0):
    i = r.randrange(start, len(value) - 1); return value[:i] + "--" + value[i + 2:]
def part(o): return base64.urlsafe_b64encode(json.dumps(o, ensure_ascii=False).encode()).rstrip(b"=").decode()
def google(r):
    head = part({"alg": "RS256", "kid": text(r, 40, "0123456789abcdef"), "typ": "JWT"})
    body = part({"iss": "https://accounts.google.com", "sub": text(r, 21, string.digits), "email": "test@example.com", "name": r.choice(["Test Fake", "سلمى", "Éléonore"]), "iat": r.randrange(2**31)})
    return head + "." + body + "." + r.choice(["nsr", "NsR", "CVS", "cVs", text(r, 3)]) + hyphens(r, text(r, 339))
def password(r): return text(r, 16, string.ascii_letters + string.digits + "!@#$%^&*-_=+;:,.?'\"<>()|`~/\\ ")
key = lambda r: "B" + r.choice("ABCDEFGHIJKLMNOP") + hyphens(r, text(r, 85))
FIELDS = {
    "push-auth": ("/v1/me/push-subscriptions", lambda r: {"endpoint": "https://fcm.googleapis.com/fcm/send/" + hyphens(r, text(r, 152)), "keys": {"p256dh": key(r), "auth": hyphens(r, text(r, 22))}}),
    "push-token": ("/v1/me/push-devices", lambda r: {"token": hyphens(r, text(r, 22))}),
    "push-token-long": ("/v1/me/push-devices", lambda r: {"token": hyphens(r, text(r, 22)) + ":APA91b" + text(r, 134)}),
    "google": ("/v1/sessions/google", lambda r: {"credential": google(r), "locale": "fr"}),
    "password-sign-in": ("/v1/sessions", lambda r: {"identifier": "+21620123456", "password": password(r)}),
    "password-staff": ("/v1/staff/sessions", lambda r: {"identifier": "test@example.com", "password": password(r), "code": "123456"}),
    "password-sign-up": ("/v1/accounts", lambda r: {"name": "Test Fake", "password": password(r)}),
    "password-reset": ("/v1/password-resets", lambda r: {"phone": "+21620123456", "new_password": password(r)}),
    "password-invited": ("/v1/staff/invitations/accept", lambda r: {"password": password(r), "code": "123456"}),
    "password-team-join": ("/v1/team-invitations/accept", lambda r: {"phone": "+21620123456", "password": password(r), "locale": "fr", "terms_accepted": True}),
}
c = http.client.HTTPConnection("localhost", int(sys.argv[1]), timeout=20)
for name, (path, make) in FIELDS.items():
    r = random.Random("703 " + name); refused = 0; n = int(sys.argv[2])
    for _ in range(n):
        c.request("POST", path, json.dumps(make(r)), {"Content-Type": "application/json", "User-Agent": "Mozilla/5.0"})
        a = c.getresponse(); a.read(); refused += a.status != 200
    print(name, refused, n)
# PRO-08: what the Shopify admin sends. Its ID token is in the address of the page (and so in the Referer of what the page loads
# from here) and in the Authorization header of the page's calls.
def shopify(r):
    head = part({"alg": "HS256", "typ": "JWT"})
    body = part({"iss": "https://demo.myshopify.com/admin", "dest": "https://demo.myshopify.com", "aud": text(r, 32, "0123456789abcdef"), "sub": "42", "jti": text(r, 36, "0123456789abcdef-"), "sid": text(r, 64, "0123456789abcdef"), "iat": r.randrange(2**31)})
    return head + "." + body + "." + r.choice(["nsr", "NsR", "CVS", "cVs", text(r, 3)]) + hyphens(r, text(r, 40))
def opened(r):
    host = base64.b64encode(b"admin.shopify.com/store/demo-" + text(r, r.randrange(1, 12), string.ascii_lowercase).encode()).decode().rstrip("=")
    return "?embedded=1&hmac=%s&host=%s&id_token=%s&locale=fr&session=%s&shop=demo.myshopify.com&timestamp=1798000000" % (text(r, 64, "0123456789abcdef"), host, shopify(r), text(r, 64, "0123456789abcdef"))
SHOPIFY = {
    "next-rsc": lambda r: ("/ar/mot-de-passe?_rsc=" + hyphens(r, text(r, 16)), {}),
    "shopify-page": lambda r: ("/fr/shopify" + opened(r), {}),
    "shopify-entry": lambda r: ("/shopify" + opened(r), {}),
    "shopify-referer": lambda r: ("/_next/static/chunks/app.js", {"Referer": "https://example.com/fr/shopify" + opened(r)}),
    "shopify-call": lambda r: ("/v1/shopify/shop", {"Authorization": "Bearer " + shopify(r), "Referer": "https://example.com/fr/shopify" + opened(r)}),
}
for name, make in SHOPIFY.items():
    r = random.Random("PRO-08 " + name); refused = 0; n = int(sys.argv[2])
    for _ in range(n):
        path, headers = make(r)
        c.request("GET", path, headers={"User-Agent": "Mozilla/5.0", **headers})
        a = c.getresponse(); a.read(); refused += a.status != 200
    print(name, refused, n)
PY
if start On; then
  while read -r f refused n; do
    [ "$refused" = 0 ] && [ "$n" -gt 0 ] && ok "On: $f: $n random values pass" || bad "On: $f: $refused of $n random values refused"
  done < <(python3 "$tmp/secrets.py" "$PORT" 400 || echo "secrets.py 1 0")
  sleep 1
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" = 0 ] && ! grep -q '\[id \\"9' "$tmp/err.log" && ok "On: none of these secrets is in the logs" || bad "On: $n audit lines for normal secrets"
  # Each refusal below is what a wider exclusion would let through: another route, field, method, form of body, shape, count or rule.
  # A: the value of a real refusal. SQL trips 942100 alone in the push fields, FILE trips 930120 alone in Google's, XSS another family.
  A='8--AkCAGeniWMF4UZm-KNA'; SQL="1' OR 1=1--"; FILE=/home/x/.ssh/id_rsa; XSS='<script>alert(1)</script>'
  G=eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.NsRabc-_d; Q=1%27%20OR%201%3D1--
  sent() { code -X "${3:-POST}" -H "Content-Type: ${4:-application/json}" -d "$2" "$(U "$1")"; }
  want() { local c; c=$(sent "${@:3}"); [ "$c" = "$1" ] && ok "On: $2 -> $1" || bad "On: $2 gave $c"; }
  P=/v1/me/push-subscriptions
  want 200 "a push secret with two hyphens" "$P" '{"keys":{"auth":"'"$A"'"}}'
  want 403 "the same value in another field" "$P" '{"keys":{"auth":"x","other":"'"$A"'"}}'
  want 403 "a push secret on another route" /v1/orders '{"keys":{"auth":"'"$A"'"}}'
  want 403 "a push secret under the route" "$P/x" '{"keys":{"auth":"'"$A"'"}}'
  want 403 "a push secret with another method" "$P" '{"keys":{"auth":"'"$A"'"}}' PUT
  want 403 "a push secret in a form" "$P" "json.keys.auth=$A" POST application/x-www-form-urlencoded
  want 403 "a push secret of 23 characters" "$P" '{"keys":{"auth":"'"${A}x"'"}}'
  want 403 "SQL as a push secret" "$P" '{"keys":{"auth":"'"$SQL"'"}}'
  want 403 "SQL on the second line of a push secret" "$P" '{"keys":{"auth":"'"AAAAAAAAAAAAAAAAAAAAAA\\n$SQL"'"}}'
  want 403 "a script as a push secret" "$P" '{"keys":{"auth":"'"$XSS"'"}}'
  want 403 "SQL as the endpoint, beside a push secret" "$P" '{"endpoint":"'"$SQL"'","keys":{"auth":"'"$A"'"}}'
  want 403 "a push secret, and the field in the address" "$P?json.keys.auth=$Q" '{"keys":{"auth":"'"$A"'"}}'
  # The page loaded in advance: `_rsc`, 16 characters, on any page.
  page() { local c; c=$(code "${@:3}"); [ "$c" = "$1" ] && ok "On: $2 -> $1" || bad "On: $2 gave $c"; }
  R=8--AkCAGeniWMF4U
  page 200 "a page loaded in advance, two hyphens" "$(U "/ar/connexion?_rsc=$R")"
  page 200 "the same with another field" "$(U "/fr/suivi?n=FG-ABCD-1234&_rsc=$R")"
  page 403 "the same value in another field" "$(U "/ar/connexion?q=$R")"
  page 403 "17 characters" "$(U "/ar/connexion?_rsc=${R}x")"
  page 403 "the field twice" "$(U "/ar/connexion?_rsc=$R&_rsc=$Q")"
  page 403 "SQL in the field" "$(U "/ar/connexion?_rsc=$Q")"
  page 403 "SQL beside the field" "$(U "/ar/connexion?_rsc=$R&q=$Q")"
  page 403 "the field with another method" -X POST "$(U "/ar/connexion?_rsc=$R")"
  # PRO-07: the api, not the firewall, answers for an address it does not accept.
  P=/v1/me/webhooks
  for u in https://127.0.0.1/x https://10.0.0.5/x https://169.254.169.254/latest/meta-data/ https://boutique.example/x; do
    want 200 "the webhook address $u" "$P" '{"url":"'"$u"'","mode":"live"}'
  done
  want 200 "the same from a shop's program" /v1/partner/webhooks '{"url":"https://127.0.0.1/x"}'
  want 403 "a webhook address on another route" /v1/orders '{"url":"https://127.0.0.1/x"}'
  want 403 "a webhook address in another field" "$P" '{"other":"https://127.0.0.1/x"}'
  want 403 "a webhook address with another method" "$P" '{"url":"https://127.0.0.1/x"}' PUT
  want 403 "SQL as a webhook address" "$P" '{"url":"'"$SQL"'"}'
  want 403 "a script as a webhook address" "$P" '{"url":"'"$XSS"'"}'
  want 403 "a file as a webhook address" "$P" '{"url":"'"$FILE"'"}'
  P=/v1/me/push-devices
  want 200 "an app's push token with two hyphens" "$P" '{"token":"'"$A"'"}'
  want 200 "the same token when notifications are turned off" "$P" '{"token":"'"$A"'"}' DELETE
  want 403 "a push token on another route" /v1/devices '{"token":"'"$A"'"}'
  want 403 "a push token under the route" "$P/x" '{"token":"'"$A"'"}'
  want 403 "a push token with another method" "$P" '{"token":"'"$A"'"}' PUT
  want 403 "a push token in a form" "$P" "json.token=$A" POST application/x-www-form-urlencoded
  want 403 "SQL as a push token" "$P" '{"token":"'"$SQL"'"}'
  want 403 "SQL with percent signs as a push token" "$P" '{"token":"'"$Q"'"}'
  want 403 "SQL on the second line of a push token" "$P" '{"token":"'"AAAAAAAAAAAAAAAAAAAAAA\\n$SQL"'"}'
  want 403 "a file name of another rule as a push token" "$P" '{"token":"a.htaccess"}'
  want 403 "SQL in another field, beside a push token" "$P" '{"token":"'"$A"'","other":"'"$SQL"'"}'
  want 403 "a push token, and the field in the address" "$P?json.token=$Q" '{"token":"'"$A"'"}'
  P=/v1/sessions/google
  want 200 "a Google token whose signature starts with NsR" "$P" '{"credential":"'"$G"'"}'
  want 403 "a Google token on another route" /v1/sessions '{"credential":"'"$G"'"}'
  want 403 "a Google token under the route" "$P/x" '{"credential":"'"$G"'"}'
  want 403 "a Google token with another method" "$P" '{"credential":"'"$G"'"}' PUT
  want 403 "a Google token in a form" "$P" "json.credential=$G" POST application/x-www-form-urlencoded
  want 403 "a file path as a Google token" "$P" '{"credential":"'"$FILE"'"}'
  want 403 "a file name as a Google token" "$P" '{"credential":".htaccess"}'
  want 403 "a file path on the first line of a Google token" "$P" '{"credential":"'"$FILE\\na.b.c"'"}'
  want 403 "a file path on the second line of a Google token" "$P" '{"credential":"'"a.b.c\\n$FILE"'"}'
  want 403 "a file path as the first part of a Google token" "$P" '{"credential":"/apache/conf.b.c"}'
  want 403 "a value of another rule, in the shape of a Google token" "$P" '{"credential":"1--a.b.c"}'
  want 403 "a file path in another field, beside a Google token" "$P" '{"credential":"'"$G"'","other":"'"$FILE"'"}'
  want 403 "a Google token, and the field in the address" "$P?json.credential=.htaccess" '{"credential":"'"$G"'"}'
  # PRO-08: the page's ID token, with a signature that reads as a listed file name, on the page only
  T=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.NsRabc-_d
  for p in /fr/shopify /ar/shopify /en/shopify /shopify; do
    want 200 "a Shopify ID token in the address of $p" "$p?embedded=1&id_token=$T" '' GET
  done
  want 403 "a Shopify ID token on another page" "/fr/suivi?id_token=$T" '' GET
  want 403 "a Shopify ID token under the page" "/fr/shopify/x?id_token=$T" '' GET
  want 403 "a Shopify ID token with another method" "/fr/shopify?id_token=$T" '' POST
  want 403 "a file path as a Shopify ID token" "/fr/shopify?id_token=$FILE" '' GET
  want 403 "a file name as a Shopify ID token" "/fr/shopify?id_token=.htaccess" '' GET
  want 403 "a file path in another field, beside a Shopify ID token" "/fr/shopify?id_token=$T&x=$FILE" '' GET
  want 403 "SQL beside a Shopify ID token" "/fr/shopify?id_token=$T&shop=$Q" '' GET
  curl -s -D - -o /dev/null "$(U "/fr/shopify?shop=demo.myshopify.com&id_token=$T")" | grep -qi '^x-frame-options' && bad "On: Caddy sets X-Frame-Options on the Shopify page" || ok "On: no X-Frame-Options from Caddy on the Shopify page"
  want 403 "a second Shopify ID token" "/fr/shopify?id_token=$T&id_token=.htaccess" '' GET
  # its events: an order as include_fields leaves it, and the privacy ones
  P=/v1/shopify/webhooks
  want 200 "a Shopify order event" "$P" '{"id":5551234567,"admin_graphql_api_id":"gid://shopify/Order/5551234567"}'
  want 200 "a Shopify uninstall event" "$P" '{"id":548380009}'
  want 200 "a Shopify buyer's data request" "$P" '{"shop_id":1,"shop_domain":"demo.myshopify.com","orders_requested":[1],"customer":{"id":2,"email":"test@example.com","phone":"+21620123456"},"data_request":{"id":3}}'
  want 200 "the shop's choices with Shopify's name for cash on delivery" /v1/shopify/settings '{"automatic":true,"pickup_address":"12 rue de Test","cod_payment_name":"Cash on Delivery (COD)","pickup_from":"09:00"}' PUT
  # a password: whatever it holds, on its seven routes only
  pass() { # method, field, routes...
    local m="$1" f="$2" p v; shift 2
    for p in "$@"; do
      for v in "$SQL" "$FILE" "$XSS" 'Zq7%00abc' 'Ab7)(k=9xQ' ';Su $iN && cat /etc/passwd' '%uff41' '<?php x' 'ftp://10.0.0.1/x' 'http://[::1]/' '.cookie;domain=' "$SQL$(printf 'a%.0s' $(seq 300))"; do
        want 200 "a password on $p (${v:0:20})" "$p" '{"'"$f"'":"'"$v"'"}' "$m"
      done
      want 403 "SQL in another field, beside a password on $p" "$p" '{"identifier":"'"$SQL"'","'"$f"'":"'"$SQL"'"}' "$m"
      want 403 "a password on $p, and the field in the address" "$p?json.$f=$Q" '{"'"$f"'":"x"}' "$m"
      want 403 "a password of $p only in the address" "$p?json.$f=$Q" '{}' "$m"
      want 403 "a password under $p" "$p/x" '{"'"$f"'":"'"$SQL"'"}' "$m"
      want 403 "a password on $p with another method" "$p" '{"'"$f"'":"'"$SQL"'"}' PUT
      want 403 "a password on $p in a form" "$p" "json.$f=$Q" "$m" application/x-www-form-urlencoded
    done
  }
  pass POST password /v1/sessions /v1/staff/sessions /v1/accounts /v1/staff/invitations/accept /v1/team-invitations/accept
  pass POST new_password /v1/password-resets
  # ESP-02, R105: closing an account carries its password
  pass DELETE password /v1/me
  want 403 "a password field on another route" /v1/orders '{"password":"'"$SQL"'"}'
  want 403 "a password field on the app's sign-in, which has none" /v1/app/sessions '{"password":"'"$SQL"'"}'
  want 403 "a password field beside a Google token" /v1/sessions/google '{"password":"'"$SQL"'"}'
  want 403 "new_password outside the reset" /v1/sessions '{"new_password":"'"$SQL"'"}'
  want 403 "password on the reset" /v1/password-resets '{"password":"'"$SQL"'"}'
  stop
else bad "On (#703): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# --- a secret in a path (#185): the driver phone's device id, the recipient link's token, the way out of a campaign (BO-18) --------------------------------------
# The app gets the whole address, the WAF blocks there like anywhere else, and no log line holds the secret: not Coraza's (many rules
# log on their own), not the audit log, not Caddy's own.
ID=11111111-2222-4333-8444-555555555555
SECRET_PATHS=("/v1/driver/devices/$ID" "/v1/recipient-links/fake_link-$ID" "/v1/recipient-links/fake_link-$ID/driver" "/v1/offer-opt-outs/fake_link-$ID" "/fr/d/fake_link-$ID" "/ar/d/fake_link-$ID" "/en/d/fake_link-$ID" "/d/fake_link-$ID" "/fr/stop/fake_link-$ID" "/ar/stop/fake_link-$ID" "/en/stop/fake_link-$ID" "/stop/fake_link-$ID")
# the same paths written another way: the app would answer 404, but the secret is as real
ODD_PATHS=("/v1//recipient-links/fake_link-$ID" "/v1/Recipient-Links/fake_link-$ID" "/v1/%72ecipient-links/fake_link-$ID" "/v1/order-imports/../recipient-links/fake_link-$ID")
for m in On DetectionOnly; do
  if start "$m"; then
    want() { [ "$m" = On ] && echo "$1" || echo 200; } # the answer in blocking mode
    for p in "${SECRET_PATHS[@]}"; do
      for q in "" "?a=%2Fb%26c&d=hidden"; do
        got=$(curl -s -D - -o /dev/null "$(U "$p$q")" | tr -d '\r' | sed -n 's/^X-Stub-Path: //p')
        [ "$got" = "$p$q" ] && ok "$m: ${p%"$ID"*}...$q reaches the app whole" || bad "$m: $p$q reached the app as '$got'"
      done
      c=$(code "$(U "$p?q=%27%20OR%201%3D1--")"); [ "$c" = "$(want 403)" ] && ok "$m: SQL injection on ${p%"$ID"*}... -> $c" || bad "$m: SQLi on $p gave $c"
    done
    for p in "${SECRET_PATHS[@]}" "${ODD_PATHS[@]}"; do
      c=$(code --path-as-is -A sqlmap "$(U "$p")"); [ "$c" = "$(want 403)" ] && ok "$m: a scanner on ${p%"$ID"*}... -> $c" || bad "$m: a scanner on $p gave $c"
    done
    # rules that log on their own: a broken JSON body (200002), a broken multipart body (200003), Log4Shell (944150)
    for p in "/v1/recipient-links/fake_link-$ID" "/v1/driver/devices/$ID"; do
      c=$(code -X POST -H 'Content-Type: application/json' -d '{"a":' "$(U "$p")"); [ "$c" = "$(want 400)" ] && ok "$m: broken JSON on ${p%"$ID"*}... -> $c" || bad "$m: broken JSON on $p gave $c"
      c=$(code -X POST -H 'Content-Type: multipart/form-data; boundary=x' -d '--x broken' "$(U "$p")"); [ "$c" = "$(want 400)" ] && ok "$m: broken multipart on ${p%"$ID"*}... -> $c" || bad "$m: broken multipart on $p gave $c"
      c=$(code -X PATCH -H 'Content-Type: application/json' -d '{"landmark":"${jndi:ldap://x}"}' "$(U "$p")"); [ "$c" = "$(want 403)" ] && ok "$m: Log4Shell on ${p%"$ID"*}... -> $c" || bad "$m: Log4Shell on $p gave $c"
      c=$(code -F "file=@$tmp/photo6.jpg;type=image/jpeg" "$(U "$p")"); [ "$c" = 413 ] && ok "$m: 6 MB on ${p%"$ID"*}... -> 413" || bad "$m: 6 MB on $p gave $c"
    done
    # an attack in the place of the secret is read whole
    c=$(code "$(U "/v1/driver/devices/%3Cscript%3Ealert(1)%3C%2Fscript%3E")"); [ "$c" = "$(want 403)" ] && ok "$m: XSS in the place of the id -> $c" || bad "$m: XSS in the place of the id gave $c"
    sleep 1; stop
    grep -q "$ID" "$tmp/out.log" "$tmp/err.log" && bad "$m: a device id or a link token is in the logs" || ok "$m: no device id and no link token in the logs"
    n=$(grep -c -e '"uri":"[^"]*/\(devices\|recipient-links\|Recipient-Links\|offer-opt-outs\|d\|stop\)/hidden' "$tmp/out.log")
    [ "$n" -ge "${#SECRET_PATHS[@]}" ] && ok "$m: the flagged requests are in the audit log, the secret replaced ($n)" || bad "$m: $n audit lines with the secret replaced"
  else bad "$m (secret paths): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done

# --- On: the driver app and the back office, their own sites ---------------------------------------------------------------
DID=99999999-8888-4777-8666-555555555555
if start On; then
  for site in "driver driver.localhost $DPORT" "backoffice localhost $BPORT"; do
    read -r app h port <<< "$site"
    at() { printf 'http://%s:%s%s' "$h" "$port" "$1"; }
    # "<upstream> <path it saw>" of an answer
    seen() { curl -s -D - -o /dev/null --max-time 5 "$@" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-stub-name"{n=$2} tolower($1)=="x-stub-path"{p=$2} END{print n, p}'; }
    r=$(seen "$(at /)");                [ "$r" = "$app /" ] && ok "$app host: / reaches $app" || bad "$app host: / reached '$r'"
    r=$(seen "$(at /fr/x?a=1)");        [ "$r" = "$app /fr/x?a=1" ] && ok "$app host: a page reaches $app" || bad "$app host: /fr/x reached '$r'"
    r=$(seen "$(at /v1/x/y?a=1)");      [ "$r" = "api /v1/x/y?a=1" ] && ok "$app host: /v1 reaches the api with the whole path" || bad "$app host: /v1/x/y reached '$r'"
    r=$(seen "$(at /v1/live)");         [ "$r" = "ws /v1/live" ] && ok "$app host: /v1/live reaches ws" || bad "$app host: /v1/live reached '$r'"
    # CMD-02: the back office reads the map file too (A04); the driver app has no map.
    paths=(/ws/x /tiles/other.txt /stats/matomo.js); [ "$app" = driver ] && paths+=(/tiles/tunisia.pmtiles)
    for p in "${paths[@]}"; do
      r=$(seen "$(at "$p")");           [ "$r" = "$app $p" ] && ok "$app host: $p is the app's, not the website's route" || bad "$app host: $p reached '$r'"
    done
    c=$(code "$(at "/?q=%27%20OR%201%3D1--")"); [ "$c" = 403 ] && ok "$app host: SQL injection -> 403" || bad "$app host: SQLi gave $c"
    c=$(code -X POST -H 'Content-Type: application/json' -d '{"note":"1 UNION SELECT password FROM users--"}' "$(at /v1/sessions)")
    [ "$c" = 403 ] && ok "$app host: SQL injection in a JSON body -> 403" || bad "$app host: JSON SQLi gave $c"
    c=$(code -F "file=@$tmp/photo5.jpg;type=image/jpeg" "$(at /v1/uploads)"); [ "$c" = 200 ] && ok "$app host: a 5 MB photo passes" || bad "$app host: 5 MB gave $c"
    c=$(code -F "file=@$tmp/import10.csv;type=text/csv" "$(at /v1/order-imports)")
    [ "$c" = 413 ] && ok "$app host: a 10 MB order import -> 413 (the website only)" || bad "$app host: 10 MB import gave $c"
    r=$(seen "$(at "/v1/driver/devices/$DID")"); [ "$r" = "api /v1/driver/devices/$DID" ] && ok "$app host: the device id arrives whole" || bad "$app host: device path reached '$r'"
    c=$(code -A sqlmap "$(at "/v1/driver/devices/$DID")"); [ "$c" = 403 ] && ok "$app host: a scanner on the device path -> 403" || bad "$app host: scanner on the device path gave $c"
  done
  printf 'PMTiles-fake-map-file' > "$tmp/srv/tiles/tunisia.pmtiles"
  hdr=$(curl -s -D - -o "$tmp/part" -H 'Range: bytes=0-6' "http://localhost:$BPORT/tiles/tunisia.pmtiles" | tr -d '\r')
  { grep -q '^HTTP/1.1 206' <<< "$hdr" && [ "$(cat "$tmp/part")" = PMTiles ] && ! grep -qi '^access-control' <<< "$hdr"; } && ok "back office: a part of the map file -> 206, no CORS" || bad "back office: the map file gave $(head -n 1 <<< "$hdr")"
  rm "$tmp/srv/tiles/tunisia.pmtiles"
  c=$(code "http://localhost:$BPORT/tiles/tunisia.pmtiles"); [ "$c" = 404 ] && ok "back office: no map file -> 404" || bad "back office: no map file gave $c"
  hdr=$(curl -s -D - -o /dev/null "http://localhost:$BPORT/fr" | tr -d '\r')
  grep -qix 'x-robots-tag: noindex, nofollow' <<< "$hdr" && ok "back office: X-Robots-Tag noindex" || bad "back office: no X-Robots-Tag"
  { grep -qi '^x-content-type-options: nosniff' <<< "$hdr" && ! grep -qi '^strict-transport-security:' <<< "$hdr"; } && ok "back office: the common headers, no HSTS" || bad "back office: common headers or HSTS wrong"
  sleep 1; stop
  grep -q "$DID" "$tmp/out.log" "$tmp/err.log" && bad "new hosts: the device id is in the logs" || ok "new hosts: no device id in the logs"
  n=$(grep -c '"uri":"/v1/driver/devices/hidden"' "$tmp/out.log"); [ "$n" -ge 2 ] && ok "new hosts: the flagged requests are in the audit log, the id replaced ($n)" || bad "new hosts: $n audit lines with the id replaced"
else bad "On (new hosts): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
# an empty driver address, or the website's own, stops Caddy: it never becomes a second or a catch-all site
for d in "" "http://localhost:18999"; do
  env WAF_ENGINE=On SITE_ADDRESS="http://localhost:18999" DRIVER_ADDRESS="$d" CADDY_TLS=acme CADDY_MODE=open BACKOFFICE_TLS=acme BACKOFFICE_ADDRESS="http://localhost:18998" \
    XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" "$CADDY_BIN" validate --config "$HERE/Caddyfile" --adapter caddyfile > "$tmp/validate.log" 2>&1 \
    && bad "caddy accepted DRIVER_ADDRESS='$d'" || ok "caddy refuses DRIVER_ADDRESS='$d'"
done

# --- ZC3: the door header, written by Caddy over whatever the client sent; the VPN site answers its subnet only ---------------------
# "<status> <upstream> <door the upstream saw>"; from 127.0.0.1 unless the arguments say otherwise
door() { curl -4 -s -D - -o /dev/null --max-time 5 -H 'X-Gofast-Door: vpn' "$@" | tr -d '\r' | awk -F': ' 'NR==1{split($0,a," "); c=a[2]} tolower($1)=="x-stub-name"{n=$2} tolower($1)=="x-stub-door"{d=$2} END{print c, n, d}'; }
upgrade=(-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: $(printf 'the sample nonce' | base64)")
if start On; then
  for spec in "/ web" "/v1/me api" "/v1/live ws" "/v1/order-imports api" "/ws/orders/1 ws"; do
    read -r p up <<< "$spec"
    r=$(door "$(U "$p")"); [ "$r" = "200 $up public" ] && ok "website $p: the upstream sees door public, not the client's" || bad "website $p: $r"
  done
  r=$(door "${upgrade[@]}" --max-time 3 "$(U /v1/live)"); [ "$r" = "101 ws public" ] && ok "website /v1/live upgrade: door public" || bad "website /v1/live upgrade: $r"
  for spec in "/ driver" "/v1/me api" "/v1/live ws"; do
    read -r p up <<< "$spec"
    r=$(door "http://driver.localhost:$DPORT$p"); [ "$r" = "200 $up public" ] && ok "driver host $p: door public" || bad "driver host $p: $r"
  done
  for spec in "/fr backoffice" "/v1/me api" "/v1/live ws"; do
    read -r p up <<< "$spec"
    r=$(door "http://localhost:$BPORT$p"); [ "$r" = "200 $up tunnel" ] && ok "tunnel site $p: door tunnel" || bad "tunnel site $p: $r"
    r=$(door --interface 127.0.0.2 -H 'X-Gofast-Door: public' "http://localhost:$VPORT$p")
    [ "$r" = "200 $up vpn" ] && ok "VPN site $p from the subnet: reaches $up, door vpn" || bad "VPN site $p from the subnet: $r"
    r=$(door --interface 127.0.0.1 "http://localhost:$VPORT$p"); [ "$r" = "403  " ] && ok "VPN site $p from outside the subnet: 403, no upstream" || bad "VPN site $p from outside: $r"
  done
  r=$(door --interface 127.0.0.1 -H 'X-Forwarded-For: 127.0.0.2' "http://localhost:$VPORT/fr"); [ "$r" = "403  " ] && ok "VPN site: a claimed address does not open it" || bad "VPN site with X-Forwarded-For: $r"
  r=$(door --interface 127.0.0.1 "${upgrade[@]}" "http://localhost:$VPORT/v1/live"); [ "$r" = "403  " ] && ok "VPN site: an upgrade from outside is 403" || bad "VPN site upgrade from outside: $r"
  # the gate comes before the WAF: an attack from outside is refused without being read, from inside the WAF blocks it
  : > "$tmp/out.log"
  c=$(code -4 --interface 127.0.0.1 "http://localhost:$VPORT/?q=%27%20OR%201%3D1--"); sleep 1
  { [ "$c" = 403 ] && ! grep -q '"transaction"' "$tmp/out.log"; } && ok "VPN site: outside is refused before the WAF" || bad "VPN site: an outside attack gave $c or reached the WAF"
  c=$(code -4 --interface 127.0.0.2 "http://localhost:$VPORT/?q=%27%20OR%201%3D1--"); [ "$c" = 403 ] && ok "VPN site: the WAF blocks an attack from the subnet" || bad "VPN site: SQLi from the subnet gave $c"
  hdr=$(curl -4 -s -D - -o /dev/null --interface 127.0.0.2 "http://localhost:$VPORT/fr" | tr -d '\r')
  { grep -qix 'x-robots-tag: noindex, nofollow' <<< "$hdr" && ! grep -qi '^strict-transport-security:' <<< "$hdr" && ! grep -qi '^www-authenticate:' <<< "$hdr"; } &&
    ok "VPN site: noindex, no HSTS, no password" || bad "VPN site: headers wrong"
  stop
else bad "On (ZC3): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# No VPN_SUBNET, or an empty one: the VPN site answers nobody (or Caddy does not start). The tunnel's site still answers.
for VPN in unset ""; do
  if start On; then
    for from in 127.0.0.1 127.0.0.2; do
      r=$(door --interface "$from" "http://localhost:$VPORT/fr"); [ "$r" = "403  " ] && ok "VPN_SUBNET '$VPN': refused from $from" || bad "VPN_SUBNET '$VPN' from $from: $r"
    done
    r=$(door "http://localhost:$BPORT/fr"); [ "$r" = "200 backoffice tunnel" ] && ok "VPN_SUBNET '$VPN': the tunnel site still answers" || bad "VPN_SUBNET '$VPN': tunnel site $r"
    stop
  else ok "VPN_SUBNET '$VPN': caddy does not start"; stop; fi
done
VPN=127.0.0.2/32

# twin: without the gate's line, an outside address gets in, so the 403 checks above can fail
cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i '/# MUT-vpngate$/d' "$tmp/Caddyfile.in"
if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start On; then
  r=$(door "http://localhost:$VPORT/fr"); [ "$r" = "200 backoffice vpn" ] && ok "twin: without the gate, the outside address is served" || bad "twin: without the gate: $r"
  stop
else bad "twin: no MUT-vpngate line, or caddy did not start"; stop; fi
mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"

# --- T59: two copies of the api share the calls, and a copy that goes away is not seen by the caller ----------------------
# "<calls each copy took> <answers that are not 200>" for 20 calls to a path; the route of the order import is a route of its own
share() { local _; for _ in $(seq 1 20); do curl -s -D - -o /dev/null --max-time 10 "$@"; done | tr -d '\r' \
  | awk -F': ' -v a="$API1" -v b="$API2" '/^HTTP/{split($0,s," "); if(s[2]!=200) f++} tolower($1)=="x-stub-copy"{n[$2]++} END{print n[a]+0, n[b]+0, f+0}'; }
# a read that breaks the copy it reaches: "<answer> <copies it reached> <1 when sent at most twice>". Twice: Caddy's own http client sends a
# read again, once and to the same copy, when a connection it had kept open closes.
dies() { local c; : > "$tmp/dies"; c=$(code "$(U /v1/dies)"); DIES="$c $(sort -u "$tmp/dies" | grep -c .) $(($(grep -c . "$tmp/dies") <= 2))"; }
gone() { kill "$API2PID"; wait "$API2PID" 2>/dev/null; }
if start On; then
  for call in "GET $(U /v1/x)" "POST $(U /v1/x)" "POST $(U /v1/order-imports)" "POST http://driver.localhost:$DPORT/v1/x"; do
    read -r m url <<< "$call"
    r=$(share -X "$m" "$url"); [ "$r" = "10 10 0" ] && ok "two api copies: $m ${url#http://} is shared" || bad "two api copies: $m ${url#http://} gave '$r', not 10 10 0"
  done
  gone
  r=$(share -X POST -H 'Content-Type: application/json' -d '{"a":1}' "$(U /v1/x)"); [ "$r" = "20 0 0" ] && ok "one api copy gone: the other takes every call" || bad "one api copy gone: '$r', not 20 0 0"
  dies; [ "$DIES" = "502 1 1" ] && ok "a read that breaks a copy is not handed to the other" || bad "a read that breaks a copy: '$DIES', not 502 1 1"
  stop; api2
else bad "two api copies: caddy did not start"; stop; fi
# a deploy of the only copy: the new container has another address, and Caddy still holds the old one
moved() { local c; echo "$API2" > "$tmp/api.ips"; code "$(U /v1/x)" > /dev/null; gone; echo "$API1" > "$tmp/api.ips"
  c=$(code -X POST "$(U /v1/x)"); echo "$API1 $API2" > "$tmp/api.ips"; stop; api2; MOVED=$c; }
if start On; then moved; [ "$MOVED" = 200 ] && ok "the only api copy moved to a new address: a write waits and passes" || bad "the only api copy moved: the write got $MOVED"
else bad "a moved api copy: caddy did not start"; stop; fi
# twins: with a policy that keeps to the first copy, and without the second try, the checks above can fail
api_twin() { # mark, sed program, "gone" or "both", the good answer
  cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i "$2" "$tmp/Caddyfile.in"
  if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start On; then
    [ "$3" = both ] || gone
    r=$(share "$(U /v1/x)"); [ "$r" != "$4" ] && ok "twin $1: gives '$r'" || bad "twin $1: still '$4'"
    stop; [ "$3" = both ] || api2
  else bad "twin $1: no such line, or caddy did not start"; stop; fi
  mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
}
api_twin MUT-turns 's/round_robin # MUT-turns$/first/' both "10 10 0"
cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i 's/7s # MUT-try$/3s/' "$tmp/Caddyfile.in"
if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start On; then moved; [ "$MOVED" = 502 ] && ok "twin: tries shorter than the list's 5 s lose that write" || bad "twin: 3 s of tries gave $MOVED"
else bad "twin: no 7s # MUT-try line, or caddy did not start"; stop; fi
mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i 's/expression false # MUT-once$/method GET/' "$tmp/Caddyfile.in"
if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start On; then dies; [ "$DIES" = "502 2 0" ] && ok "twin: reads tried again reach both copies" || bad "twin: reads tried again: '$DIES'"; stop
else bad "twin: no MUT-once line, or caddy did not start"; stop; fi
mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
api_twin MUT-try '/# MUT-try$/d' gone "20 0 0"

# --- On: an app 404 or 500 is not an audit line (the query string of a normal request must not reach the logs) ----------
if start On; then
  c=$(code "$(U "/v1/auth/reset?token=fake-reset-token-789&phone=%2B21620123456")"); [ "$c" = 404 ] && ok "On: upstream 404 reaches the client" || bad "On: upstream 404 gave $c"
  c=$(code "$(U "/v1/boom?token=fake-reset-token-789")"); [ "$c" = 500 ] && ok "On: upstream 500 reaches the client" || bad "On: upstream 500 gave $c"
  sleep 1
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" = 0 ] && ok "On: an app 404 and 500 leave no audit line" || bad "On: $n audit lines for an app 404/500"
  grep -q -e fake-reset-token-789 -e 21620123456 "$tmp/out.log" "$tmp/err.log" && bad "On: a query string of a normal request is in the logs" || ok "On: no query string of a normal request in the logs"
  stop
else bad "On (404/500): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# --- SEC5: methods, the default policy, the ws process's health and the Host each site passes on --------------------------------------
# On and Off: the four are Caddy's own, whatever the WAF does.
NONE="default-src 'none'; frame-ancestors 'none'"
heads() { curl -4 -s -D - -o /dev/null --max-time 5 "$@" | tr -d '\r'; }
values() { awk -F': ' -v n="$1" 'tolower($1)==n{printf "%s|", $2}'; } # every value of a header, so that a second one shows
status() { head -n 1 | cut -d' ' -f2; }
for engine in On Off; do
  if start "$engine"; then
    for site in "website localhost:$PORT" "driver driver.localhost:$DPORT" "tunnel localhost:$BPORT" "VPN localhost:$VPORT --interface 127.0.0.2"; do
      read -r name at from <<< "$site"; read -ra from <<< "$from"
      for m in TRACE CONNECT PROPFIND get; do
        h=$(heads "${from[@]}" -X "$m" "http://$at/fr")
        { [ "$(status <<< "$h")" = 405 ] && [ -z "$(values x-stub-name <<< "$h")" ] && [ "$(values allow <<< "$h")" = "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS|" ]; } \
          && ok "SEC5 $engine, $name: $m -> 405 with the methods allowed, no upstream" || bad "SEC5 $engine, $name: $m: $(head -n 1 <<< "$h")"
      done
      for m in GET POST PUT PATCH DELETE; do
        h=$(heads "${from[@]}" -X "$m" "http://$at/v1/x"); [ "$(status <<< "$h")" = 200 ] || bad "SEC5 $engine, $name: $m gave $(head -n 1 <<< "$h")"
      done
      # the api compares this with the Origin: it is the address the client asked for, port included, on the api and on ws
      for p in /v1/me /v1/live; do
        r=$(heads "${from[@]}" -H 'X-Forwarded-Host: other.example' "http://$at$p" | values x-stub-host)
        [ "$r" = "$at|" ] && ok "SEC5 $engine, $name $p: the upstream sees the Host asked for" || bad "SEC5 $engine, $name $p: Host '$r'"
      done
      # an upstream without a policy (a file, a 404, a 500) gets the default, one with its own keeps it, alone
      for p in /robots.txt /missing.txt /v1/auth/reset /v1/boom; do
        h=$(heads "${from[@]}" "http://$at$p")
        { [ "$(values content-security-policy <<< "$h")" = "$NONE|" ] && [ "$(values x-content-type-options <<< "$h")" = "nosniff|" ]; } \
          && ok "SEC5 $engine, $name $p: the default policy and nosniff" || bad "SEC5 $engine, $name $p: '$(values content-security-policy <<< "$h")'"
      done
      r=$(heads "${from[@]}" "http://$at/own-policy" | values content-security-policy)
      [ "$r" = "frame-ancestors https://admin.shopify.com|" ] && ok "SEC5 $engine, $name: the app's own policy stays, alone" || bad "SEC5 $engine, $name: own policy became '$r'"
      # Caddy's own answers: an error (405 here), and on the website a 404 of its own
      h=$(heads "${from[@]}" -X TRACE "http://$at/fr")
      [ "$(values content-security-policy <<< "$h")$(values x-content-type-options <<< "$h")" = "$NONE|nosniff|" ] && ok "SEC5 $engine, $name: an error of Caddy has them too" || bad "SEC5 $engine, $name: an error of Caddy without them"
    done
    [ "$(heads "$(U /stats)" | values content-security-policy)" = "$NONE|" ] && ok "SEC5 $engine: Caddy's own 404 has the default policy" || bad "SEC5 $engine: no policy on Caddy's 404"
    for p in /ws/health '/ws/health?a=1' /ws/%68ealth /ws/./health /ws/x/../health /ws//health /WS/health /ws/HEALTH /ws/health/; do
      h=$(heads --path-as-is "$(U "$p")")
      case "$(values x-stub-path <<< "$h")" in "/health|" | "/health?"*) bad "SEC5 $engine: $p reaches the ws process's health" ;; *) ok "SEC5 $engine: $p does not reach the ws process's health ($(status <<< "$h"))" ;; esac
    done
    c=$(code "$(U /ws/health)"); [ "$c" = 404 ] && ok "SEC5 $engine: /ws/health -> 404" || bad "SEC5 $engine: /ws/health gave $c"
    stop
  else bad "SEC5 $engine: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done
# from outside the VPN the gate still answers first
if start On; then
  c=$(code -4 --interface 127.0.0.1 -X TRACE "http://localhost:$VPORT/fr"); [ "$c" = 403 ] && ok "SEC5 VPN site: outside the subnet, TRACE is the gate's 403" || bad "SEC5 VPN site: TRACE from outside gave $c"
  stop
else bad "SEC5 (VPN gate): caddy did not start"; stop; fi
# twins: without its line each check above can fail
sec5_twin() { # mark, what the answer must show without it (an egrep on the headers), curl arguments
  local mark=$1 want=$2; shift 2
  cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i "/# $mark\$/d" "$tmp/Caddyfile.in"
  if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start Off; then
    heads "${@/#\//http://localhost:$PORT/}" | grep -qiE "$want" && ok "SEC5 twin: without $mark" || bad "SEC5 twin: without $mark the check still passes"
    stop
  else bad "SEC5 twin: no $mark line, or caddy did not start"; stop; fi
  mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
}
sec5_twin MUT-methods '^HTTP/1.1 (501|200)' -X PROPFIND /fr
sec5_twin MUT-wshealth '^HTTP/1.1 200' /ws/health
cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i 's/?Content-Security-Policy \(.*\) # MUT-policy$/Content-Security-Policy \1/' "$tmp/Caddyfile.in"
if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start Off; then
  [ "$(heads "$(U /own-policy)" | values content-security-policy)" != "frame-ancestors https://admin.shopify.com|" ] && ok "SEC5 twin: a policy that is no default replaces the app's own" || bad "SEC5 twin: the app's own policy stayed"
  stop
else bad "SEC5 twin: no MUT-policy line, or caddy did not start"; stop; fi
mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"

# --- DetectionOnly: nothing blocked, the attack is logged ---------------------------------------------------------------
if start DetectionOnly; then
  c=$(code -H 'Authorization: Bearer fake-token-123' -H 'Cookie: session_token=fake-cookie-456' "$(U "/?q=%27%20OR%201%3D1--")")
  [ "$c" = 200 ] && ok "DetectionOnly: SQLi passes (200)" || bad "DetectionOnly: SQLi gave $c"
  sleep 1
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" = 1 ] && ok "DetectionOnly: one JSON audit line on stdout" || bad "DetectionOnly: $n audit lines (expected 1)"
  python3 -c 'import json,sys; [json.loads(l) for l in open(sys.argv[1]) if l.strip()]' "$tmp/out.log" 2>/dev/null && ok "DetectionOnly: the audit line is valid JSON" || bad "DetectionOnly: the audit line is not JSON"
  grep -q -e fake-token-123 -e fake-cookie-456 "$tmp/out.log" "$tmp/err.log" && bad "DetectionOnly: a secret is in the logs" || ok "DetectionOnly: no Authorization or cookie value in the logs"
  c=$(code -A sqlmap "$(U "/")"); [ "$c" = 200 ] && ok "DetectionOnly: scanner UA passes (200)" || bad "DetectionOnly: sqlmap UA gave $c"
  stop
else bad "DetectionOnly: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# --- Off: nothing inspected -------------------------------------------------------------------------------------------------
if start Off; then
  c=$(code "$(U "/?q=%27%20OR%201%3D1--")"); [ "$c" = 200 ] && ok "Off: SQLi passes (200)" || bad "Off: SQLi gave $c"
  sleep 1; n=$(grep -c '^{' "$tmp/out.log"); [ "$n" = 0 ] && ok "Off: no audit line" || bad "Off: $n audit lines"
  stop
else bad "Off: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# --- a mode typo never starts a WAF-less Caddy --------------------------------------------------------------------------
refused() { # label, then the env assignments to give to the entrypoint
  local l=$1; shift
  env -i PATH="$PATH" "$@" sh "$ENTRY" true > /dev/null 2>&1; local rc=$?
  [ "$rc" != 0 ] && ok "entrypoint refuses $l" || bad "entrypoint accepted $l"
}
refused "WAF_ENGINE=on (lowercase)" WAF_ENGINE=on
refused "WAF_ENGINE=bogus" WAF_ENGINE=bogus
refused "WAF_ENGINE empty" WAF_ENGINE=
refused "WAF_ENGINE unset" X=1
refused "WAF_ENGINE=On (trailing space)" "WAF_ENGINE=On "
for m in Off DetectionOnly On; do
  env -i PATH="$PATH" WAF_ENGINE=$m sh "$ENTRY" true > /dev/null 2>&1 && ok "entrypoint accepts $m" || bad "entrypoint refused $m"
done
# the entrypoint hands over to its command (exec "$@"): it must run it, with its arguments
out=$(env -i PATH="$PATH" WAF_ENGINE=On sh "$ENTRY" echo handed over 2>&1); [ "$out" = "handed over" ] && ok "entrypoint execs its command" || bad "entrypoint did not run its command ($out)"
# ZC3: VPN_SUBNET, when set at all, is one 10.x.y.0/24
for v in "" 10.8.0.0/16 10.8.0.1/24 10.8.0.0 0.0.0.0/0 192.168.1.0/24 10.256.0.0/24 10.08.0.0/24 "10.8.0.0/24 0.0.0.0/0" " 10.8.0.0/24" $'10.8.0.0/24\n0.0.0.0/0'; do
  env -i PATH="$PATH" WAF_ENGINE=On VPN_SUBNET="$v" sh "$ENTRY" true > /dev/null 2>&1; rc=$?
  [ "$rc" = 64 ] && ok "entrypoint refuses VPN_SUBNET=$(printf '%q' "$v")" || bad "entrypoint: VPN_SUBNET=$(printf '%q' "$v") gave $rc"
done
for v in 10.8.0.0/24 10.0.0.0/24 10.255.255.0/24; do
  env -i PATH="$PATH" WAF_ENGINE=On VPN_SUBNET="$v" sh "$ENTRY" true > /dev/null 2>&1 && ok "entrypoint accepts VPN_SUBNET=$v" || bad "entrypoint refused VPN_SUBNET=$v"
done
# Caddy itself, without the entrypoint, also refuses the typos (second line of defence)
for v in bogus ""; do
  freeports; sites; sed "s/admin 127.0.0.1:2019/admin 127.0.0.1:$ADM/" "$tmp/Caddyfile.in" > "$tmp/Caddyfile"
  env WAF_ENGINE="$v" "${SITES[@]}" XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" \
    timeout 20 "$CADDY_BIN" run --config "$tmp/Caddyfile" --adapter caddyfile > /dev/null 2>&1; rc=$?
  { [ "$rc" != 0 ] && [ "$rc" != 124 ]; } && ok "caddy exits non-zero with WAF_ENGINE='$v'" || bad "caddy kept running or exited 0 with WAF_ENGINE='$v' ($rc)"
done
# caddy validate for each mode
for m in Off DetectionOnly On; do
  env WAF_ENGINE=$m XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" "$CADDY_BIN" validate --config "$HERE/Caddyfile" --adapter caddyfile > "$tmp/validate.log" 2>&1 \
    && ok "caddy validate: the repo Caddyfile, WAF_ENGINE=$m" || { bad "caddy validate WAF_ENGINE=$m"; tail -n 5 "$tmp/validate.log"; }
done
# --- the driver app's session token in the WebSocket subprotocol (live.md) never reaches Caddy's logs, even with debug on ----
sed -i 's/^\tadmin .*/&\n\tdebug/' "$tmp/Caddyfile.in"
if start Off; then
  live() { code -H 'Sec-WebSocket-Protocol: fastgo.live.v1, fastgo.bearer.fake-token-789' "$@" "$(U /v1/live)"; }
  # an upgrade is logged with the header spelled Sec-WebSocket-Protocol, a plain request with Sec-Websocket-Protocol
  c=$(live -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: $(printf 'the sample nonce' | base64)")
  [ "$c" = 101 ] && ok "debug: /v1/live upgrade -> 101" || bad "debug: the /v1/live upgrade gave $c"
  c=$(live); [ "$c" = 200 ] && ok "debug: /v1/live without an upgrade -> 200" || bad "debug: /v1/live gave $c"
  # Next sends the page's address again in two headers
  for p in "${SECRET_PATHS[@]}"; do
    c=$(code -H "Next-Url: $p" -H "Next-Router-State-Tree: %5B%22$ID%22%5D" "$(U "$p")"); [ "$c" = 200 ] || bad "debug: $p gave $c"
  done
  sleep 0.5; stop
  n=$(grep -c '"uri":"/[^"]*/\*\*\*' "$tmp/err.log")
  [ "$n" -ge "${#SECRET_PATHS[@]}" ] && ok "debug: the paths that hold a secret are masked" || bad "debug: $n masked paths, nothing was checked"
  # the stub sends the path back in its own header, which no real upstream does
  sed -E 's/"X-Stub-Path":\["[^"]*"\]//g' "$tmp/err.log" > "$tmp/debug.log"
  grep -q "$ID" "$tmp/out.log" "$tmp/debug.log" && bad "debug: a device id or a link token is in the logs" || ok "debug: no device id and no link token in the logs"
  if ! grep -q '"uri":"/v1/live"' "$tmp/err.log"; then bad "debug: the /v1/live request is not in the logs, nothing was checked"
  elif grep -q fake-token-789 "$tmp/out.log" "$tmp/err.log"; then bad "debug: the live channel token is in the logs"
  else ok "debug: no live channel token in the logs"; fi
else bad "debug: caddy did not start"; tail -n 5 "$tmp/err.log"; fi
# --- WA1 (LIV-01): the staging wall, and the Android driver app's calls through it (STAGING_DRIVER_APP, driver host only) -----------
# Debug is still on from here to the end, so the log checks below read Caddy's debug lines too.
unset STAGING_DRIVER_APP
CMODE=staging
PW="wall-$RANDOM$RANDOM$RANDOM"; WRONG="wrong-$RANDOM$RANDOM"; TOK="fake-bearer-$RANDOM$RANDOM" # made at run time, never a real secret
PWHASH=$("$CADDY_BIN" hash-password --plaintext "$PW" --bcrypt-cost 4)
B=(-H "Authorization: Bearer $TOK")
UP=(-H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H "Sec-WebSocket-Key: $(printf 'the sample nonce' | base64)" --max-time 2)
ORIGIN=(-H 'Origin: https://localhost')
PROTO=(-H "Sec-WebSocket-Protocol: fastgo.live.v1, fastgo.bearer.$TOK")
MID=22222222-3333-4444-8555-666666666666
D() { printf 'http://driver.localhost:%s%s' "$DPORT" "$1"; }
# "<status> <upstream>"; the upstream is empty when Caddy answered itself
hit() { curl -s --path-as-is -D - -o /dev/null --max-time 5 "$@" | tr -d '\r' | awk -F': ' 'NR==1{split($0,a," "); c=a[2]} tolower($1)=="x-stub-name"{n=$2} END{print c, n}'; }

# The app's calls, each given to "$1" as: label, the upstream's answer when it passes, path, curl arguments.
app_calls() {
  "$1" "GET /v1/driver/session" "200 api" /v1/driver/session "${B[@]}"
  "$1" "GET /v1/missions" "200 api" /v1/missions "${B[@]}"
  "$1" "POST a chat message" "200 api" "/v1/missions/$MID/chat/messages" "${B[@]}" -H 'Content-Type: application/json' -d '{"body":"fake"}'
  "$1" "POST a masked call" "200 api" "/v1/missions/$MID/calls" "${B[@]}" -X POST
  "$1" "POST /v1/positions" "200 api" /v1/positions "${B[@]}" -H 'Content-Type: application/json' -d '{"positions":[]}'
  "$1" "PUT /v1/driver/pin" "200 api" /v1/driver/pin "${B[@]}" -X PUT -H 'Content-Type: application/json' -d '{"a":"b"}'
  "$1" "DELETE /v1/sessions" "200 api" /v1/sessions "${B[@]}" -X DELETE
  "$1" "GET a device, no token" "200 api" "/v1/driver/devices/$ID"
  "$1" "POST /v1/driver/sessions, no token" "200 api" /v1/driver/sessions -H 'Content-Type: application/json' -d '{"a":"b"}'
  "$1" "POST /v1/driver/registrations, no token" "200 api" /v1/driver/registrations -H 'Content-Type: application/json' -d '{"a":"b"}'
  "$1" "POST /v1/driver/registrations/code, no token" "200 api" /v1/driver/registrations/code -H 'Content-Type: application/json' -d '{"a":"b"}'
  "$1" "POST /v1/client-errors, no token" "200 api" /v1/client-errors -H 'Content-Type: application/json' -d '{"a":"b"}'
  "$1" "the live channel" "101 ws" /v1/live "${UP[@]}" "${ORIGIN[@]}" "${PROTO[@]}"
}
# shellcheck disable=SC2329  # the callbacks, called through "$1" of app_calls
{
passes() { local l=$1 want=$2 p=$3 r; shift 3; r=$(hit "$@" "$(D "$p")"); [ "$r" = "$want" ] && ok "$STATE: $l passes" || bad "$STATE: $l: '$r', expected '$want'"; }
# 401 from the wall, or with the WAF on, its own 403; never an upstream
no_entry() { local l=$1 url=$2 r; shift 2; r=$(hit "$@" "$url"); { [ "$r" = "401 " ] || { [ "$ENGINE" = On ] && [ "$r" = "403 " ]; }; } && ok "$STATE: $l is refused ($r)" || bad "$STATE: $l: '$r', expected a refusal"; }
refused_call() { local l=$1 p=$3; shift 3; no_entry "$l" "$(D "$p")" "$@"; }
with_password() { local l=$1 want=$2 p=$3 r a=(); shift 3
  # the right password, in place of the token where the call has one
  while [ $# -gt 0 ]; do if [ "$1" = -H ] && [[ "$2" == Authorization:* ]]; then shift 2; else a+=("$1"); shift; fi; done
  r=$(hit -u "gofast:$PW" ${a[@]+"${a[@]}"} "$(D "$p")"); [ "$r" = "$want" ] && ok "$STATE: $l with the password passes" || bad "$STATE: $l with the password: '$r'"; }
browser_call() { local l=$1 p=$3; shift 3; [ "$p" = /v1/live ] || no_entry "$l from a browser (Sec-Fetch-Site)" "$(D "$p")" "$@" -H 'Sec-Fetch-Site: none'; }
on_website() { local l=$1 p=$3; shift 3; no_entry "$l on the website host" "$(U "$p")" "$@"; }
}

for DOOR in unset closed; do
  ENGINE=On; STATE="wall $DOOR"
  if start On; then
    app_calls refused_call
    app_calls with_password
    stop
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done

DOOR=open
for ENGINE in On Off; do
  STATE="wall open, WAF $ENGINE"
  if start "$ENGINE"; then
    app_calls passes
    app_calls with_password
    r=$(hit -u "gofast:$PW" "$(D /v1/orders)"); [ "$r" = "200 api" ] && ok "$STATE: the password opens everything" || bad "$STATE: password on /v1/orders: $r"
    app_calls browser_call
    app_calls on_website
    for p in / /v1/orders /v1/health /v1/driver-applications /robots.txt; do no_entry "a bearer on $p" "$(D "$p")" "${B[@]}"; done
    no_entry "a bearer on POST /v1/sessions" "$(D /v1/sessions)" "${B[@]}" -H 'Content-Type: application/json' -d '{"a":"b"}'
    no_entry "a wrong password" "$(D /v1/driver/session)" -u "gofast:$WRONG"
    no_entry "a wrong password on the sign-in" "$(D /v1/driver/sessions)" -u "gofast:$WRONG" -X POST -d 'a=b'
    for a in "Bearer " "Bearer a b" "bearer abc"; do no_entry "'$a'" "$(D /v1/driver/session)" -H "Authorization: $a"; done
    no_entry "GET /v1/driver/sessions, no token" "$(D /v1/driver/sessions)"
    no_entry "GET /v1/driver/registrations, no token" "$(D /v1/driver/registrations)"
    no_entry "GET /v1/driver/registrations/code, no token" "$(D /v1/driver/registrations/code)"
    no_entry "POST a device, no token" "$(D "/v1/driver/devices/$ID")" -X POST -d 'a=b'
    no_entry "DELETE a device, no token" "$(D "/v1/driver/devices/$ID")" -X DELETE
    no_entry "a bearer on a device" "$(D "/v1/driver/devices/$ID")" "${B[@]}"
    for p in sessions registrations registrations/code; do no_entry "a bearer on POST /v1/driver/$p" "$(D "/v1/driver/$p")" "${B[@]}" -X POST -d 'a=b'; done
    # two Authorization headers: the api reads the first one, a Basic, and would count the cookie
    for a in "Basic eDp5" "basic eDp5" "Token x" "Bearer other"; do
      no_entry "'$a' then a bearer, with a cookie" "$(D /v1/missions)" -H "Authorization: $a" "${B[@]}" -H 'Cookie: session=fake-cookie-456'
      no_entry "'$a' then a bearer, on the sign-out" "$(D /v1/sessions)" -X DELETE -H "Authorization: $a" "${B[@]}" -H 'Cookie: session=fake-cookie-456'
    done
    no_entry "/v1/live without the upgrade" "$(D /v1/live)" "${ORIGIN[@]}" "${PROTO[@]}"
    no_entry "/v1/live from another origin" "$(D /v1/live)" "${UP[@]}" -H 'Origin: https://evil.test' "${PROTO[@]}"
    no_entry "/v1/live with no origin" "$(D /v1/live)" "${UP[@]}" "${PROTO[@]}"
    no_entry "/v1/live with a second subprotocol header" "$(D /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Sec-WebSocket-Protocol: other' "${PROTO[@]}"
    no_entry "/v1/live without the token" "$(D /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Sec-WebSocket-Protocol: fastgo.live.v1'
    no_entry "/v1/live with a cookie only" "$(D /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Cookie: session_token=fake-cookie-456'
    for p in '/v1/driver/session/../../orders' '/v1/orders/../driver/session' '/v1/driver/session/%2e%2e/%2e%2e/orders' '/v1/driver%2f..%2forders' '/v1//driver/session'; do
      no_entry "the path $p" "$(D "$p")" "${B[@]}"
    done
    # SEC6: a doubled slash opens no other route. On a route whose secret is hidden from the WAF Caddy writes the path again, with single
    # slashes: the api gets the route the wall read. Everywhere else the path stays as sent, and the wall refuses it.
    for p in "//v1/driver/devices/$ID" "/v1//driver/devices/$ID"; do
      r=$(curl -s --path-as-is -D - -o /dev/null --max-time 5 "$(D "$p")" | tr -d '\r' | awk -F': ' 'NR==1{split($0,a," "); c=a[2]} tolower($1)=="x-stub-path"{q=$2} END{print c, q}')
      [ "$r" = "200 /v1/driver/devices/$ID" ] && ok "$STATE: SEC6: ${p%"$ID"}<id> reaches the api as the device route" || bad "$STATE: SEC6: ${p%"$ID"}<id>: $r"
      no_entry "SEC6: ${p%"$ID"}<id> with a bearer" "$(D "$p")" "${B[@]}"
      no_entry "SEC6: ${p%"$ID"}<id> from a browser" "$(D "$p")" -H 'Sec-Fetch-Site: none'
    done
    for p in // //v1/orders //v1/health //v1/missions //v1/driver/session; do
      no_entry "SEC6: $p, no token" "$(D "$p")"
      no_entry "SEC6: $p with a bearer" "$(D "$p")" "${B[@]}"
    done
    hdr=$(curl -s -D - -o /dev/null "$(D /v1/orders)" "${B[@]}" | tr -d '\r')
    { [[ "$hdr" == "HTTP/1.1 401"* ]] && grep -qi '^www-authenticate: *basic' <<< "$hdr" && grep -qix 'x-robots-tag: noindex, nofollow' <<< "$hdr"; } &&
      ok "$STATE: the 401 asks for the password and carries X-Robots-Tag" || bad "$STATE: headers of the 401"
    hdr=$(curl -s -D - -o /dev/null "$(D /v1/missions)" "${B[@]}" | tr -d '\r')
    { [[ "$hdr" == "HTTP/1.1 200"* ]] && grep -qix 'x-robots-tag: noindex, nofollow' <<< "$hdr" && grep -qi '^strict-transport-security:' <<< "$hdr"; } &&
      ok "$STATE: a call let through carries X-Robots-Tag and HSTS" || bad "$STATE: headers of a call let through"
    # the back office's sites have no wall, open or not
    r=$(hit "http://localhost:$BPORT/fr"); [ "$r" = "200 backoffice" ] && ok "$STATE: the tunnel site asks no password" || bad "$STATE: tunnel site: $r"
    r=$(hit -4 --interface 127.0.0.2 "http://localhost:$VPORT/fr"); [ "$r" = "200 backoffice" ] && ok "$STATE: the VPN site asks no password" || bad "$STATE: VPN site: $r"
    r=$(hit -4 --interface 127.0.0.1 "http://localhost:$VPORT/fr"); [ "$r" = "403 " ] && ok "$STATE: the VPN site still refuses an outside address" || bad "$STATE: VPN site from outside: $r"
    sleep 0.5; stop
    # what a client sent in Authorization or in the live subprotocol: in no log line, debug lines included
    leaked=""
    for s in "$TOK" "$PW" "$WRONG" "$(printf 'gofast:%s' "$PW" | base64)" "$(printf 'gofast:%s' "$WRONG" | base64)"; do
      grep -qF -- "$s" "$tmp/out.log" "$tmp/err.log" && leaked="$leaked x"
    done
    if ! grep -q '"uri":"/v1/missions"' "$tmp/err.log"; then bad "$STATE: no debug line of these calls, nothing was checked"
    elif [ -n "$leaked" ]; then bad "$STATE: a token, a password or a Basic value is in the logs"
    else ok "$STATE: no token, password or Basic value in the logs"; fi
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done

# STAGING_DRIVER_APP: the entrypoint takes closed or open, and Caddy itself has no third wall
for v in "" Open yes "open "; do
  env -i PATH="$PATH" WAF_ENGINE=On STAGING_DRIVER_APP="$v" sh "$ENTRY" true > /dev/null 2>&1; rc=$?
  [ "$rc" = 64 ] && ok "entrypoint refuses STAGING_DRIVER_APP='$v'" || bad "entrypoint: STAGING_DRIVER_APP='$v' gave $rc"
done
for v in closed open; do
  env -i PATH="$PATH" WAF_ENGINE=On STAGING_DRIVER_APP="$v" sh "$ENTRY" true > /dev/null 2>&1 && ok "entrypoint accepts STAGING_DRIVER_APP=$v" || bad "entrypoint refused STAGING_DRIVER_APP=$v"
done
DOOR=yes; freeports; sites; sed "s/admin 127.0.0.1:2019/admin 127.0.0.1:$ADM/" "$tmp/Caddyfile.in" > "$tmp/Caddyfile"
env WAF_ENGINE=On "${SITES[@]}" XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" \
  timeout 20 "$CADDY_BIN" run --config "$tmp/Caddyfile" --adapter caddyfile > /dev/null 2>&1; rc=$?
{ [ "$rc" != 0 ] && [ "$rc" != 124 ]; } && ok "caddy exits non-zero with STAGING_DRIVER_APP=yes" || bad "caddy kept running or exited 0 with STAGING_DRIVER_APP=yes ($rc)"

# twins: without its Sec-Fetch-Site lines a browser gets in, and without the Origin line another origin does
DOOR=open
wall_twin() { # name, sed expression, path, curl arguments
  local name=$1 expr=$2 p=$3 r; shift 3
  cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i "$expr" "$tmp/Caddyfile.in"
  if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start Off; then
    r=$(hit "$@" "$(D "$p")"); { [ "$r" = "200 api" ] || [ "$r" = "101 ws" ]; } && ok "twin: without $name it is let through" || bad "twin: without $name: $r"
    stop
  else bad "twin: no $name line, or caddy did not start"; stop; fi
  mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
}
wall_twin "Sec-Fetch-Site" '/^\t\t\theader !Sec-Fetch-Site$/d' /v1/driver/session "${B[@]}" -H 'Sec-Fetch-Site: none'
wall_twin "Origin" '/^\t\t\theader Origin https:\/\/localhost$/d' /v1/live "${UP[@]}" -H 'Origin: https://evil.test' "${PROTO[@]}"

# --- WA9 (APP-01): the Android customer app behind the staging password (STAGING_CLIENT_PASS, website host only) ---------------------
# The same stack, debug still on. The staging pass is made at run time, never a real secret.
unset STAGING_CLIENT_PASS
CP=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
OTHER=$(python3 -c 'import secrets; print(secrets.token_hex(32))')
HDR=(-H "X-Gofast-Staging-Pass: $CP")
JSON=(-H 'Content-Type: application/json' -d '{"a":"b"}')
MAP=/tiles/tunisia.pmtiles
RANGE=(-H 'Range: bytes=0-6')
PREFLIGHT=(-X OPTIONS -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: range')
printf 'PMTiles-fake-map-file' > "$tmp/srv/tiles/tunisia.pmtiles"
# The app's API calls, each given to "$1" as: label, the upstream's answer when it passes, path, curl arguments (no pass among them).
client_calls() {
  "$1" "POST /v1/phone-checks" "200 api" /v1/phone-checks "${JSON[@]}"
  "$1" "POST /v1/phone-checks/verify" "200 api" /v1/phone-checks/verify "${JSON[@]}"
  "$1" "POST /v1/app/sessions" "200 api" /v1/app/sessions "${JSON[@]}"
  "$1" "GET /v1/services" "200 api" /v1/services
  "$1" "POST /v1/quotes" "200 api" /v1/quotes "${JSON[@]}"
  "$1" "POST /v1/orders with a bearer" "200 api" /v1/orders "${B[@]}" "${JSON[@]}"
  "$1" "GET /v1/me/orders with a bearer" "200 api" "/v1/me/orders?page=1" "${B[@]}"
  "$1" "DELETE /v1/sessions" "200 api" /v1/sessions "${B[@]}" -X DELETE
  "$1" "GET a recipient link" "200 api" "/v1/recipient-links/fake_link-$ID"
  "$1" "GET a tracking code" "200 api" /v1/tracking/GF-ABCD-1234
}
# The two calls the WebView makes itself: no header of ours on them.
client_web() {
  "$1" "the live channel" "101 ws" /v1/live "${UP[@]}" "${ORIGIN[@]}" "${PROTO[@]}"
  "$1" "a range of the map file" "206 " "$MAP" "${ORIGIN[@]}" "${RANGE[@]}"
  "$1" "HEAD of the map file" "200 " "$MAP" "${ORIGIN[@]}" -I
  "$1" "the map file's preflight" "204 " "$MAP" "${ORIGIN[@]}" "${PREFLIGHT[@]}"
}
# shellcheck disable=SC2329  # the callbacks, called through "$1" of client_calls and client_web
{
c_passes() { local l=$1 want=$2 p=$3 r; shift 3; r=$(hit "${HDR[@]}" "$@" "$(U "$p")"); [ "$r" = "$want" ] && ok "$STATE: $l passes" || bad "$STATE: $l: '$r', expected '$want'"; }
w_passes() { local l=$1 want=$2 p=$3 r; shift 3; r=$(hit "$@" "$(U "$p")"); [ "$r" = "$want" ] && ok "$STATE: $l passes" || bad "$STATE: $l: '$r', expected '$want'"; }
w_refused() { local l=$1 p=$3; shift 3; no_entry "$l" "$(U "$p")" "$@"; }
# every way of not holding the pass, on every API call
c_refused() { local l=$1 p=$3; shift 3
  no_entry "$l without the pass" "$(U "$p")" "$@"
  no_entry "$l with a wrong pass" "$(U "$p")" "$@" -H "X-Gofast-Staging-Pass: $OTHER"
  no_entry "$l with an empty pass" "$(U "$p")" "$@" -H 'X-Gofast-Staging-Pass;'
  no_entry "$l with the pass twice" "$(U "$p")" "$@" "${HDR[@]}" "${HDR[@]}"
  no_entry "$l with the pass joined to another value" "$(U "$p")" "$@" -H "X-Gofast-Staging-Pass: $CP, x"
  no_entry "$l with the pass in upper case" "$(U "$p")" "$@" -H "X-Gofast-Staging-Pass: ${CP^^}"
  no_entry "$l from a browser (Sec-Fetch-Site)" "$(U "$p")" "$@" "${HDR[@]}" -H 'Sec-Fetch-Site: none'; }
c_password() { local l=$1 want=$2 p=$3 r a=(); shift 3
  while [ $# -gt 0 ]; do if [ "$1" = -H ] && [[ "$2" == Authorization:* ]]; then shift 2; else a+=("$1"); shift; fi; done
  r=$(hit -u "gofast:$PW" ${a[@]+"${a[@]}"} "$(U "$p")"); [ "$r" = "$want" ] && ok "$STATE: $l with the password passes" || bad "$STATE: $l with the password: '$r'"; }
}
# what reached the upstream: "<status> <upstream> <headers that arrived>"
got() { curl -s --path-as-is -D - -o /dev/null --max-time 5 "$@" | tr -d '\r' | awk -F': ' 'NR==1{split($0,a," "); c=a[2]} tolower($1)=="x-stub-name"{n=$2} tolower($1)=="x-stub-has"{h=$2} END{print c, n, h}'; }
leak_check() { # no staging pass in Caddy's lines (debug on) nor in its saved config; the password still in none either
  local f leaked="" files=("$tmp/out.log" "$tmp/err.log")
  while IFS= read -r f; do files+=("$f"); done < <(find "$tmp/cfg" -name autosave.json)
  [ "${#files[@]}" -gt 2 ] || { bad "$STATE: no saved config found, nothing was checked"; return; }
  grep -qiF -e "$CP" -e "$OTHER" "${files[@]}" && leaked=x
  if ! grep -q '"uri":"/v1/services"' "$tmp/err.log"; then bad "$STATE: no debug line of these calls, nothing was checked"
  elif [ -n "$leaked" ]; then bad "$STATE: a staging pass is in the logs or the saved config"
  else ok "$STATE: no staging pass in the logs or the saved config"; fi
}

# closed: unset or empty
DOOR=unset ENGINE=On
for CPASS in unset ""; do
  STATE="client wall, pass '$CPASS'"
  rm -rf "$tmp/cfg"
  if start On; then
    client_calls c_refused
    client_web w_refused
    no_entry "an empty pass on /v1/services" "$(U /v1/services)" -H 'X-Gofast-Staging-Pass;'
    client_calls c_password
    client_web c_password
    stop
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done
# a value the entrypoint would refuse, given to Caddy directly: it opens nothing, not even to whoever sends it
for CPASS in open "${CP^^}" "${CP:1}" "${CP}0" '{env.STAGING_CLIENT_PASS}'; do
  STATE="client wall, malformed pass (${#CPASS} characters)"
  if start On; then
    no_entry "that value on /v1/services" "$(U /v1/services)" -H "X-Gofast-Staging-Pass: $CPASS"
    no_entry "that value on a sign-in" "$(U /v1/app/sessions)" "${JSON[@]}" -H "X-Gofast-Staging-Pass: $CPASS"
    client_web w_refused
    stop
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done

CPASS=$CP
for ENGINE in On Off; do
  STATE="client wall set, WAF $ENGINE"
  rm -rf "$tmp/cfg"
  if start "$ENGINE"; then
    client_calls c_passes
    client_web w_passes
    client_calls c_refused
    client_calls c_password
    client_web c_password
    r=$(hit -u "gofast:$PW" "$(U /fr)"); [ "$r" = "200 web" ] && ok "$STATE: the password opens everything" || bad "$STATE: password on /fr: $r"
    for p in / /fr /robots.txt /ws/health /ws/orders/1 /stats/matomo.js /stats/matomo.php /stats /v1 /v1/ /v1/services/ /tiles/other.txt \
      /v1/staff /v1/staff/sessions /v1/Staff/sessions /v1/STAFF /V1/STAFF/sessions /v1//staff/sessions /v1/x/../staff/sessions \
      /v1/x/%2e%2e/staff/sessions /v1/%73taff/sessions /v1/staf%66 /v1%2Fstaff/sessions /v1/staff%2Fsessions /v1/x%2F..%2Fstaff \
      '/v1/staff;x/sessions' /v1/../fr /v1/%2e%2e/fr /v1/..%2ffr /v1/orders/../../fr /v1//services /v1/services. //v1/services /V1/services; do
      no_entry "the pass on $p" "$(U "$p")" "${HDR[@]}"
    done
    no_entry "a wrong password with a wrong pass" "$(U /v1/services)" -u "gofast:$WRONG" -H "X-Gofast-Staging-Pass: $OTHER"
    no_entry "the placeholder's own text as a pass" "$(U /v1/services)" -H 'X-Gofast-Staging-Pass: {env.STAGING_CLIENT_PASS}'
    # the live channel: WA1's tricks
    no_entry "/v1/live without the upgrade" "$(U /v1/live)" "${ORIGIN[@]}" "${PROTO[@]}"
    no_entry "/v1/live from another origin" "$(U /v1/live)" "${UP[@]}" -H 'Origin: https://evil.test' "${PROTO[@]}"
    no_entry "/v1/live with no origin" "$(U /v1/live)" "${UP[@]}" "${PROTO[@]}"
    no_entry "/v1/live with a second subprotocol header" "$(U /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Sec-WebSocket-Protocol: other' "${PROTO[@]}"
    no_entry "/v1/live without the token" "$(U /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Sec-WebSocket-Protocol: fastgo.live.v1'
    no_entry "/v1/live with a cookie only" "$(U /v1/live)" "${UP[@]}" "${ORIGIN[@]}" -H 'Cookie: session_token=fake-cookie-456'
    # the map file: this file, this origin, these methods
    for p in /tiles//tunisia.pmtiles /tiles/Tunisia.pmtiles /tiles/tunisia.pmtiles/ /tiles/x/../tunisia.pmtiles /tiles/%74unisia.pmtiles /tiles%2Ftunisia.pmtiles "$MAP?x=1" /tiles /tiles/other.txt; do
      no_entry "the map's origin on $p" "$(U "$p")" "${ORIGIN[@]}"
    done
    no_entry "the map file from another origin" "$(U "$MAP")" -H 'Origin: https://evil.test' "${RANGE[@]}"
    no_entry "the map file from http://localhost" "$(U "$MAP")" -H 'Origin: http://localhost' "${RANGE[@]}"
    no_entry "the map file with no origin" "$(U "$MAP")" "${RANGE[@]}"
    no_entry "POST on the map file" "$(U "$MAP")" "${ORIGIN[@]}" -X POST -d 'a=b'
    # the driver host: the pass opens nothing there
    for p in /v1/services /v1/app/sessions /v1/driver/session /v1/live "$MAP" /; do
      no_entry "the pass on the driver host, $p" "$(D "$p")" "${HDR[@]}" "${ORIGIN[@]}"
    done
    # Connection names a header the wall read: the proxy would drop it after
    for c in Authorization authorization 'keep-alive, AUTHORIZATION' 'Authorization , close' Sec-WebSocket-Protocol; do
      no_entry "the pass with 'Connection: $c'" "$(U /v1/me)" "${HDR[@]}" "${B[@]}" -H 'Cookie: session=fake-cookie-456' -H "Connection: $c"
    done
    no_entry "the pass with two Connection headers" "$(U /v1/me)" "${HDR[@]}" "${B[@]}" -H 'Cookie: session=fake-cookie-456' -H 'Connection: keep-alive' -H 'Connection: Authorization'
    for c in sec-websocket-protocol 'Upgrade, Sec-WebSocket-Protocol' Authorization; do
      no_entry "/v1/live with 'Connection: $c'" "$(U /v1/live)" "${UP[@]:2}" "${ORIGIN[@]}" "${PROTO[@]}" -H "Connection: $c"
    done
    for c in Keep-Alive close Upgrade 'keep-alive, Upgrade'; do
      r=$(hit "${HDR[@]}" "${B[@]}" -H "Connection: $c" "$(U /v1/me)"); [ "$r" = "200 api" ] && ok "$STATE: 'Connection: $c' still passes" || bad "$STATE: 'Connection: $c': $r"
    done
    r=$(got "${HDR[@]}" "${B[@]}" -H 'Connection: X-Gofast-Staging-Pass' "$(U /v1/me)")
    [ "$r" = "200 api auth" ] && ok "$STATE: 'Connection: X-Gofast-Staging-Pass' keeps the token and sends no pass" || bad "$STATE: Connection names the pass: $r"
    # the pass goes no further than Caddy, whatever opened the door
    r=$(got "${HDR[@]}" "${B[@]}" "$(U /v1/me)"); [ "$r" = "200 api auth" ] && ok "$STATE: the api gets the token, never the pass" || bad "$STATE: api got: $r"
    for spec in "/fr web" "/ws/orders/1 ws" "/v1/services api" "/v1/live ws" "/v1/order-imports api" "$MAP "; do
      p=${spec%% *} up=${spec#* }; [ -n "$up" ] || continue
      r=$(got -u "gofast:$PW" "${HDR[@]}" "$(U "$p")")
      { [[ "$r" == 200\ *\ auth ]] && [[ -z "$up" || "$r" == "200 $up auth" ]]; } && ok "$STATE: password and pass on $p: the upstream gets no pass" || bad "$STATE: $p got: $r"
    done
    for u in "$(D /v1/services)" "http://localhost:$BPORT/v1/services" "http://localhost:$BPORT/fr"; do
      a=(); [[ "$u" != *"driver.localhost"* ]] || a=(-u "gofast:$PW")
      r=$(got ${a[@]+"${a[@]}"} "${HDR[@]}" "$u"); [[ "$r" == 200\ * && "$r" != *pass* ]] && ok "$STATE: $u: the upstream gets no pass" || bad "$STATE: $u got: $r"
    done
    r=$(hit "http://localhost:$BPORT/fr"); [ "$r" = "200 backoffice" ] && ok "$STATE: the tunnel site asks no password" || bad "$STATE: tunnel site: $r"
    r=$(hit -4 --interface 127.0.0.2 "http://localhost:$VPORT/fr"); [ "$r" = "200 backoffice" ] && ok "$STATE: the VPN site asks no password" || bad "$STATE: VPN site: $r"
    r=$(hit -4 --interface 127.0.0.1 "${HDR[@]}" "http://localhost:$VPORT/v1/services"); [ "$r" = "403 " ] && ok "$STATE: the VPN site refuses an outside address, pass or not" || bad "$STATE: VPN site from outside: $r"
    sleep 0.5; stop
    leak_check
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done
# the pass as a query string (on its own run: a query is in the logs, which is why the app never writes it there)
STATE="client wall set"
if start On; then
  no_entry "the pass in the query" "$(U "/v1/services?X-Gofast-Staging-Pass=$CP")"
  no_entry "the pass in the query of the map file" "$(U "$MAP?X-Gofast-Staging-Pass=$CP")"
  stop
else bad "$STATE: caddy did not start"; stop; fi

# WA1's wall, the same Connection trick (#678 review)
DOOR=open CPASS=unset
for ENGINE in On Off; do
  STATE="wall open, WAF $ENGINE, Connection"
  if start "$ENGINE"; then
    for c in Authorization 'keep-alive, authorization' Sec-WebSocket-Protocol; do
      no_entry "a bearer with 'Connection: $c'" "$(D /v1/missions)" "${B[@]}" -H 'Cookie: session=fake-cookie-456' -H "Connection: $c"
      no_entry "the sign-out with 'Connection: $c'" "$(D /v1/sessions)" -X DELETE "${B[@]}" -H 'Cookie: session=fake-cookie-456' -H "Connection: $c"
    done
    no_entry "a bearer with two Connection headers" "$(D /v1/missions)" "${B[@]}" -H 'Connection: close' -H 'Connection: Authorization'
    for c in Sec-WebSocket-Protocol 'Upgrade, sec-websocket-protocol' Authorization; do
      no_entry "/v1/live with 'Connection: $c'" "$(D /v1/live)" "${UP[@]:2}" "${ORIGIN[@]}" "${PROTO[@]}" -H "Connection: $c"
    done
    for c in Keep-Alive close Upgrade 'keep-alive, Upgrade'; do
      r=$(hit "${B[@]}" -H "Connection: $c" "$(D /v1/missions)"); [ "$r" = "200 api" ] && ok "$STATE: 'Connection: $c' still passes" || bad "$STATE: 'Connection: $c': $r"
    done
    stop
  else bad "$STATE: caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi
done

# STAGING_CLIENT_PASS: the entrypoint takes empty or 64 lowercase hex, and never prints the value
env -i PATH="$PATH" WAF_ENGINE=On sh "$ENTRY" true > /dev/null 2>&1 && ok "entrypoint accepts STAGING_CLIENT_PASS unset" || bad "entrypoint refused STAGING_CLIENT_PASS unset"
for v in "" "$CP"; do
  env -i PATH="$PATH" WAF_ENGINE=On STAGING_CLIENT_PASS="$v" sh "$ENTRY" true > /dev/null 2>&1 && ok "entrypoint accepts a STAGING_CLIENT_PASS of ${#v} characters" || bad "entrypoint refused a STAGING_CLIENT_PASS of ${#v} characters"
done
n=0
for v in "${CP:1}" "${CP}0" "${CP^^}" "$CP"$'\n' "$CP"$'\n'"$OTHER" "x"$'\n'"$CP" open " $CP" "${CP:1}g"; do
  out=$(env -i PATH="$PATH" WAF_ENGINE=On STAGING_CLIENT_PASS="$v" sh "$ENTRY" true 2>&1); rc=$?
  n=$((n + 1))
  [ "$rc" = 64 ] && ok "entrypoint refuses a bad STAGING_CLIENT_PASS (case $n, ${#v} characters)" || bad "entrypoint: bad STAGING_CLIENT_PASS case $n (${#v} characters) gave $rc"
  { [[ "$out" != *"${CP:1:40}"* && "${out,,}" != *"${CP:1:40}"* && "$out" != *"got:"* ]] && [[ "$out" == *STAGING_CLIENT_PASS* ]]; } && ok "entrypoint: the message names the setting, not the value" || bad "entrypoint: the message of a refused pass is wrong"
done

# twins: without its line, what that line keeps out is let through
DOOR=unset CPASS=$CP
client_twin() { # name, sed expression, path, curl arguments
  local name=$1 expr=$2 p=$3 r; shift 3
  cp "$tmp/Caddyfile.in" "$tmp/Caddyfile.real"; sed -i "$expr" "$tmp/Caddyfile.in"
  if ! cmp -s "$tmp/Caddyfile.in" "$tmp/Caddyfile.real" && start Off; then
    r=$(hit "$@" "$(U "$p")"); [[ "$r" == 200\ * || "$r" == "101 ws" || "$r" == 206\ * ]] && ok "twin: without $name it is let through" || bad "twin: without $name: $r"
    stop
  else bad "twin: no $name line, or caddy did not start"; stop; fi
  mv "$tmp/Caddyfile.real" "$tmp/Caddyfile.in"
}
NOCONN='s/ \&\& !{header.Connection}.matches("[^"]*")//'
client_twin "the Connection guard" "$NOCONN" /v1/me "${HDR[@]}" "${B[@]}" -H 'Connection: Authorization'
client_twin "Sec-Fetch-Site" '/^\t\t\theader !Sec-Fetch-Site$/d' /v1/services "${HDR[@]}" -H 'Sec-Fetch-Site: none'
client_twin "the pass comparison" 's/ \&\& {header.X-Gofast-Staging-Pass} == {env.STAGING_CLIENT_PASS}//' /v1/services -H "X-Gofast-Staging-Pass: $OTHER"
client_twin "the staff exclusion" '/^\t\t\tnot path \/v1\/staff /d' /v1/staff/sessions "${HDR[@]}"
client_twin "the map's Origin" '/^\t\t\theader Origin https:\/\/localhost$/d' "$MAP" -H 'Origin: https://evil.test' "${RANGE[@]}"
CPASS=""
client_twin "the pass-is-set test of the map" 's/`{env.STAGING_CLIENT_PASS}\.matches("[^"]*")`$/`true`/' "$MAP" "${ORIGIN[@]}" "${RANGE[@]}"
# the most important one: without it an unset pass equals an absent header, and /v1 is open to anyone
client_twin "the pass-is-set test of the API calls" '/X-Gofast-Staging-Pass} ==/s/{env.STAGING_CLIENT_PASS}\.matches("[^"]*") \&\& //' /v1/services
client_twin "the pass-is-set test of the live channel" '/Sec-WebSocket-Protocol}.matches/s/{env.STAGING_CLIENT_PASS}\.matches("[^"]*") \&\& //' /v1/live "${UP[@]}" "${ORIGIN[@]}" "${PROTO[@]}"
DOOR=open CPASS=unset
wall_twin "the Connection guard of the driver wall" "$NOCONN" /v1/missions "${B[@]}" -H 'Connection: Authorization'

exit $fail
