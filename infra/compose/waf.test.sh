#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2016  # ${jndi:...} is an attack text, not a variable. ok and bad always succeed, so A && ok || bad is a safe if-then-else here.
# Tests the WAF block of ./Caddyfile (H1, GH-235, T58 local part): Caddy with the Coraza module, OWASP CRS, stub upstreams, the four sites (ZC3: the VPN's gate and the door header).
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
  # Versions come from the Dockerfile (one place): ARG XCADDY_VERSION, CADDY_VERSION, CORAZA_CADDY_VERSION.
  arg() { sed -n "s/^ARG $1=//p" "$DOCKERFILE" | head -n 1; }
  XV=$(arg XCADDY_VERSION); CV=$(arg CADDY_VERSION); ZV=$(arg CORAZA_CADDY_VERSION)
  [ -n "$XV" ] && [ -n "$CV" ] && [ -n "$ZV" ] || { echo "cannot read the versions from $DOCKERFILE"; exit 1; }
  command -v go >/dev/null || { echo "no CADDY_BIN and no go on PATH"; exit 1; }
  export GOBIN="$tmp/gobin"
  go install "github.com/caddyserver/xcaddy/cmd/xcaddy@$XV" > "$tmp/xcaddy-install.log" 2>&1 || { cat "$tmp/xcaddy-install.log"; echo "xcaddy install failed"; exit 1; }
  "$tmp/gobin/xcaddy" build "$CV" --with "github.com/corazawaf/coraza-caddy/v2@$ZV" --output "$tmp/caddy" > "$tmp/xcaddy-build.log" 2>&1 || { tail -n 20 "$tmp/xcaddy-build.log"; echo "xcaddy build failed"; exit 1; }
  CADDY_BIN="$tmp/caddy"
fi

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
        body = b"stub"
        code = 404 if self.path.startswith("/v1/auth/reset") else 500 if self.path.startswith("/v1/boom") else 200
        self.send_response(code); self.send_header("X-Stub-Name", self.server.name); self.send_header("X-Stub-Path", self.path); self.send_header("X-Stub-Bytes", str(got)); self.door()
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def door(self): self.send_header("X-Stub-Door", ",".join(self.headers.get_all("X-Gofast-Door") or ["none"]))
    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = do_HEAD = handle_any
    def log_message(self, *a): pass
# one server per upstream of the Caddyfile; they listen from here on, and the ports go to the file given, in one move
servers = []
for name in sys.argv[2:]:
    s = ThreadingHTTPServer(("127.0.0.1", 0), H); s.name = name; servers.append(s)
with open(sys.argv[1] + ".new", "w") as f: f.write(" ".join(str(s.server_address[1]) for s in servers))
os.replace(sys.argv[1] + ".new", sys.argv[1])
for s in servers[1:]: threading.Thread(target=s.serve_forever, daemon=True).start()
servers[0].serve_forever()
PY
python3 "$tmp/stub.py" "$tmp/stub.port" api ws web driver backoffice & pids+=($!)
for _ in $(seq 1 100); do [ -s "$tmp/stub.port" ] && break; sleep 0.1; done
[ -s "$tmp/stub.port" ] || { echo "the stub did not start"; exit 1; }
read -r S_API S_WS S_WEB S_DRIVER S_BO < "$tmp/stub.port"
# a repo Caddyfile copy: upstreams -> the stub, admin -> a free port (the real file keeps 127.0.0.1:2019)
sed -e "s/api:4000/127.0.0.1:$S_API/" -e "s/ws:4001/127.0.0.1:$S_WS/" -e "s/web:3000/127.0.0.1:$S_WEB/" -e "s/driver:8080/127.0.0.1:$S_DRIVER/" \
  -e "s/backoffice:3000/127.0.0.1:$S_BO/" -e "s#root \* /srv#root * $tmp/srv#" "$HERE/Caddyfile" > "$tmp/Caddyfile.in"
mkdir -p "$tmp/srv/tiles"; printf 'PMTiles-fake-map-file' > "$tmp/srv/tiles/tunisia.pmtiles"; printf 'not public' > "$tmp/srv/tiles/other.txt"

# The four sites on free ports, plain HTTP: never 80, 443 or 8443, and no certificate asked for. VPN_SUBNET: the loopback address
# 127.0.0.2 stands for a VPN device (curl --interface), 127.0.0.1 for anyone else; the entrypoint, which takes a /24 only, is not in
# the way here. VPN=unset leaves VPN_SUBNET out.
VPN=127.0.0.2/32
sites() {
  SITES=(SITE_ADDRESS="http://localhost:$PORT" DRIVER_ADDRESS="http://driver.localhost:$DPORT" BACKOFFICE_ADDRESS="http://localhost:$BPORT" BACKOFFICE_VPN_ADDRESS="http://localhost:$VPORT" CADDY_TLS=acme BACKOFFICE_TLS=acme CADDY_MODE=open)
  [ "$VPN" = unset ] || SITES+=(VPN_SUBNET="$VPN")
}
start() { # engine -> sets PORT, DPORT, BPORT, CPID; stdout of caddy (audit log) in $tmp/out.log, stderr in $tmp/err.log
  freeports; sites
  sed "s/admin 127.0.0.1:2019/admin 127.0.0.1:$ADM/" "$tmp/Caddyfile.in" > "$tmp/Caddyfile"
  : > "$tmp/out.log"; : > "$tmp/err.log"
  env WAF_ENGINE="$1" "${SITES[@]}" \
    XDG_DATA_HOME="$tmp/data" XDG_CONFIG_HOME="$tmp/cfg" \
    "$CADDY_BIN" run --config "$tmp/Caddyfile" --adapter caddyfile > "$tmp/out.log" 2> "$tmp/err.log" & CPID=$!
  pids+=("$CPID")
  for _ in $(seq 1 100); do
    # Caddy itself answers, not something else on that port (#505): only Caddy removes the /ws prefix before the stub sees the path
    curl -s -o /dev/null -D - --max-time 2 "http://localhost:$PORT/ws/ready-probe" | tr -d '\r' | grep -i '^x-stub-path: /ready-probe$' > /dev/null && return 0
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
    for p in /ws/x /tiles/tunisia.pmtiles /stats/matomo.js; do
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

# --- On: an app 404 or 500 is not an audit line (the query string of a normal request must not reach the logs) ----------
if start On; then
  c=$(code "$(U "/v1/auth/reset?token=fake-reset-token-789&phone=%2B21620123456")"); [ "$c" = 404 ] && ok "On: upstream 404 reaches the client" || bad "On: upstream 404 gave $c"
  c=$(code "$(U "/v1/boom?token=fake-reset-token-789")"); [ "$c" = 500 ] && ok "On: upstream 500 reaches the client" || bad "On: upstream 500 gave $c"
  sleep 1
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" = 0 ] && ok "On: an app 404 and 500 leave no audit line" || bad "On: $n audit lines for an app 404/500"
  grep -q -e fake-reset-token-789 -e 21620123456 "$tmp/out.log" "$tmp/err.log" && bad "On: a query string of a normal request is in the logs" || ok "On: no query string of a normal request in the logs"
  stop
else bad "On (404/500): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

# --- On: a method outside the allowed list stays blocked, with an audit line -----------------------------------------------
if start On; then
  c=$(code -X TRACE "$(U "/")"); { [ "$c" = 403 ] || [ "$c" = 405 ]; } && ok "On: TRACE -> $c" || bad "On: TRACE gave $c"
  sleep 1
  n=$(grep -c '^{' "$tmp/out.log"); [ "$n" -ge 1 ] && ok "On: TRACE leaves an audit line ($n)" || bad "On: TRACE left no audit line"
  stop
else bad "On (TRACE): caddy did not start"; tail -n 5 "$tmp/err.log"; stop; fi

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
exit $fail
