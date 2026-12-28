#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted bash -c bodies are meant to expand in the child shell
# Tests for infra/servers/vpn.sh (ZC3). Shell only: fake apt-get, ufw, systemctl, sysctl, logger, wg and iptables on PATH
# record every call, and VPN_ROOT keeps every file in a temporary folder. No root, no network, no clock.
# The real WireGuard and firewall are rehearsed by vpn-net.test.sh.
# Run: bash infra/servers/test/vpn.test.sh        (needs bash and flock)
# RV-12: the suite is also run against broken copies of vpn.sh ("twins"); each broken copy MUST make it fail.
# Fake values only: no real host, address or key appears here.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${VPN_SH:-$HERE/../vpn.sh}"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; VERBOSE=1

# Public keys made here, so that none is written in the file.
fkey() { printf "$1%.0s" $(seq 42); printf 'A='; }
K1=$(fkey b); K2=$(fkey c); K3=$(fkey d); K4=$(fkey e); ZERO=$(fkey A)
# What the fake `wg genkey` prints starts with this: it must show up nowhere but in server.key.
PRIV=FAKEPRIVATE

check() { # name, then a command that must succeed
  local name="$1"; shift
  if "$@" > /dev/null 2>&1; then pass=$((pass + 1)); [ "$VERBOSE" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $name"; fi
  return 0
}

# A PATH with the fakes and these tools only, so that a wg or iptables of the machine is never found.
TOOLS="$TMP/tools"; mkdir "$TOOLS"
for t in bash sh cat cmp cp ls rm mv mkdir chmod sed awk grep head stat flock id date cut tr seq; do
  ln -s "$(PATH=/usr/bin:/bin; type -P "$t")" "$TOOLS/$t" || { echo "FAIL: missing tool $t"; exit 1; }
done

new_env() { # fresh root, fake bin, empty call log
  T=$(mktemp -d "$TMP/t.XXXX"); ROOT="$T/root"; BIN="$T/bin"; CALLS="$T/calls"; : > "$CALLS"
  WG="$ROOT/etc/wireguard"
  mkdir -p "$BIN" "$ROOT"
  cat > "$T/wg" <<'EOF'
#!/usr/bin/env bash
echo "wg $*" >> "$CALLS"
case "$1" in
  genkey) n=$(cat "$FAKE/genkeys" 2>/dev/null || echo 0); echo $((n + 1)) > "$FAKE/genkeys"; printf 'FAKEPRIVATE%032d=\n' "$n" ;;
  pubkey) read -r k; printf 'S%.0s' $(seq 41); printf '%sA=\n' "${k: -2:1}" ;;
  show) case "$3" in
      public-key) cat "$VPN_ROOT/etc/wireguard/server.pub" ;;
      latest-handshakes) cat "$FAKE/shakes" 2>/dev/null ;;
    esac ;;
  set) [ -z "${FAKE_WG_SET_FAIL:-}" ] || exit 1 ;;
esac
exit 0
EOF
  cp "$T/wg" "$BIN/wg"
  printf '#!/bin/sh\nexit 0\n' > "$BIN/wg-quick"
  cat > "$BIN/apt-get" <<'EOF'
#!/usr/bin/env bash
echo "apt-get $*" >> "$CALLS"
# What the package brings.
case "$*" in *"install"*wireguard-tools*) cp "$FAKE/wg" "$FAKE/bin/wg"; printf '#!/bin/sh\nexit 0\n' > "$FAKE/bin/wg-quick"; chmod +x "$FAKE/bin/wg" "$FAKE/bin/wg-quick" ;; esac
EOF
  cat > "$BIN/ufw" <<'EOF'
#!/usr/bin/env bash
echo "ufw $*" >> "$CALLS"
case "$1" in
  allow) echo "$2" >> "$FAKE/ufw" ;;
  status) [ -f "$FAKE/ufw" ] && sed 's/$/    ALLOW    Anywhere/' "$FAKE/ufw" ;;
esac
exit 0
EOF
  cat > "$BIN/systemctl" <<'EOF'
#!/usr/bin/env bash
echo "systemctl $*" >> "$CALLS"
case "$1" in
  enable)
    # FAKE_PORT_TAKEN=<n>: another program holds the port for the first n starts.
    n=$(cat "$FAKE/starts" 2> /dev/null || echo 0); echo $((n + 1)) > "$FAKE/starts"
    [ "$n" -ge "${FAKE_PORT_TAKEN:-0}" ] || exit 1
    mkdir -p "$VPN_ROOT/sys/class/net/wg0" ;;
  restart) [ -z "${FAKE_RESTART_FAIL:-}" ] || exit 1 ;;
esac
exit 0
EOF
  cat > "$BIN/sysctl" <<'EOF'
#!/usr/bin/env bash
echo "sysctl $*" >> "$CALLS"
mkdir -p "$VPN_ROOT/proc/sys/net/ipv4"
grep -q '^net.ipv4.ip_nonlocal_bind = 1$' "${!#}" && echo 1 > "$VPN_ROOT/proc/sys/net/ipv4/ip_nonlocal_bind"
sed -n 's/^net.ipv4.ip_local_reserved_ports = //p' "${!#}" | grep . > "$VPN_ROOT/proc/sys/net/ipv4/ip_local_reserved_ports"
EOF
  printf '#!/bin/sh\nexit 0\n' > "$BIN/sleep"
  cat > "$BIN/logger" <<'EOF'
#!/usr/bin/env bash
echo "logger $*" >> "$CALLS"
EOF
  cat > "$BIN/iptables" <<'EOF'
#!/usr/bin/env bash
echo "iptables $*" >> "$CALLS"
[ -z "${FAKE_IPT_FAIL:-}" ] || [[ "$*" != *"$FAKE_IPT_FAIL"* ]]
EOF
  # FAKE_MV_FAIL=<name>: that file cannot be put in place (a full or read-only disk).
  cat > "$BIN/mv" <<'EOF'
#!/usr/bin/env bash
[ -z "${FAKE_MV_FAIL:-}" ] || [[ "${!#}" != *"$FAKE_MV_FAIL" ]] || exit 1
PATH=/usr/bin:/bin mv "$@" || exit 1
# The script dies right after this move, as in a power cut.
[ -z "${FAKE_MV_KILL:-}" ] || [[ "${!#}" != *"$FAKE_MV_KILL" ]] || kill -9 "$PPID"
EOF
  chmod +x "$BIN"/*
}

# run <args>: sets OUT and RC. Extra env in the EXTRA array.
EXTRA=()
run() {
  OUT=$(env -i PATH="$BIN:$TOOLS" VPN_ROOT="$ROOT" CALLS="$CALLS" FAKE="$T" "${EXTRA[@]}" bash "$S" "$@" 2>&1); RC=$?
  EXTRA=()
}
SETUP=(VPN_ADDRESS=10.20.30.1 VPN_ENDPOINT=vpn.example.invalid)
setup_ok() { EXTRA=("${SETUP[@]}" "$@"); run setup; }
ready() { new_env; setup_ok; : > "$CALLS"; }
called() { grep -qxF -- "$1" "$CALLS"; }
snapshot() { (cd "$ROOT" && find . -type f -exec cksum {} + 2> /dev/null | sort); }
conf_has() { grep -qxF -- "$1" "$WG/wg0.conf"; }
no_key_leak() { ! printf '%s' "$OUT" | grep -q "$PRIV" && ! grep -q "$PRIV" "$CALLS" && ! grep -rq "$PRIV" "$WG/wg0.conf" "$WG/gofast-vpn.env" "$WG/server.pub"; }

expected_conf() { # port bo-port
  cat <<EOF
# Written by vpn.sh: do not edit. No private key here: PostUp loads it from its own file.
[Interface]
Address = 10.20.30.1/24
ListenPort = $1
PostUp = wg set %i private-key $WG/server.key
PostUp = iptables -t raw -N GOFAST-VPN 2>/dev/null || iptables -t raw -F GOFAST-VPN
PostUp = iptables -t raw -A GOFAST-VPN -i %i -d 10.20.30.1 -p tcp --dport $2 -j RETURN
PostUp = iptables -t raw -A GOFAST-VPN -i %i -d 10.20.30.1 -p icmp --icmp-type echo-request -j RETURN
PostUp = iptables -t raw -A GOFAST-VPN -i %i -j DROP
PostUp = iptables -t raw -A GOFAST-VPN -i br-+ -d 10.20.30.1 -j RETURN
PostUp = iptables -t raw -A GOFAST-VPN -i docker0 -d 10.20.30.1 -j RETURN
PostUp = iptables -t raw -A GOFAST-VPN ! -i lo -d 10.20.30.1 -j DROP
PostUp = iptables -t raw -C PREROUTING -j GOFAST-VPN 2>/dev/null || iptables -t raw -I PREROUTING -j GOFAST-VPN
PostDown = iptables -t raw -D PREROUTING -j GOFAST-VPN 2>/dev/null || true
PostDown = iptables -t raw -F GOFAST-VPN 2>/dev/null && iptables -t raw -X GOFAST-VPN 2>/dev/null || true
EOF
}

suite() { # script
  S="$1"
  local v k n before

  # 1. A missing value or a placeholder is refused before any change.
  for v in "VPN_ENDPOINT=vpn.example.invalid" "VPN_ADDRESS=10.20.30.1" \
    "VPN_ADDRESS=10.X.Y.1" "VPN_ADDRESS=10.20.30.2" "VPN_ADDRESS=10.020.30.1" "VPN_ADDRESS=10.20.256.1" "VPN_ADDRESS=192.168.30.1" "VPN_ADDRESS=10.20.30.1/24" \
    "VPN_ENDPOINT=[À FIXER]" "VPN_ENDPOINT=changeme" "VPN_ENDPOINT=https://vpn.example.invalid" "VPN_ENDPOINT=vpn.example.invalid:51820" "VPN_ENDPOINT=999.1.1.1" "VPN_ENDPOINT=" \
    "VPN_PORT=0" "VPN_PORT=70000" "VPN_PORT=abc" "BACKOFFICE_PORT=80" "BACKOFFICE_PORT=443" "BACKOFFICE_PORT=8443" "BACKOFFICE_PORT=8444" "BACKOFFICE_PORT=018444"; do
    new_env
    case "$v" in
      "VPN_ENDPOINT=vpn.example.invalid" | "VPN_ADDRESS=10.20.30.1") EXTRA=("$v") ;; # the other one is missing
      *) EXTRA=("${SETUP[@]}" "$v") ;;
    esac
    run setup
    check "setup with only or a bad '$v': refused, no file, no call" bash -c '[ "$1" != 0 ] && [ ! -e "$2/etc" ] && [ ! -s "$3" ]' _ "$RC" "$ROOT" "$CALLS"
  done

  # 2. First setup.
  new_env; setup_ok
  check "setup: exit 0" test "$RC" = 0
  check "setup: server.key, wg0.conf and settings readable by root only" bash -c '[ "$(stat -c %a "$1/server.key" "$1/wg0.conf" "$1/gofast-vpn.env" | tr "\n" " ")" = "600 600 600 " ] && [ "$(stat -c %a "$1")" = 700 ]' _ "$WG"
  check "setup: the rendered wg0.conf is exactly this" bash -c '[ "$(cat "$1")" = "$2" ]' _ "$WG/wg0.conf" "$(expected_conf 51820 18444)"
  check "setup: the private key is nowhere but in server.key" no_key_leak
  check "setup: ip_nonlocal_bind written and applied" bash -c 'grep -qx "net.ipv4.ip_nonlocal_bind = 1" "$1/etc/sysctl.d/60-gofast-vpn.conf" && grep -qx "sysctl -q -p $1/etc/sysctl.d/60-gofast-vpn.conf" "$2"' _ "$ROOT" "$CALLS"
  check "setup: the WireGuard port is reserved, in the file that is read at boot" grep -qx "net.ipv4.ip_local_reserved_ports = 51820" "$ROOT/etc/sysctl.d/60-gofast-vpn.conf"
  check "setup: one firewall change, the WireGuard port" bash -c '[ "$(grep -E "^ufw " "$1" | grep -v "^ufw status$")" = "ufw allow 51820/udp" ]' _ "$CALLS"
  check "setup: starts wg-quick@wg0, no restart" bash -c 'grep -qx "systemctl enable --now wg-quick@wg0" "$1" && ! grep -q "systemctl restart" "$1"' _ "$CALLS"
  check "setup: the tools were there, nothing installed" bash -c '! grep -q apt-get "$1"' _ "$CALLS"
  check "setup: prints the lines for staging.env" bash -c 'for l in VPN_ADDRESS=10.20.30.1 VPN_SUBNET=10.20.30.0/24 "BACKOFFICE_DOMAIN=<the back office'"'"'s name>:18444" BACKOFFICE_PORT=18444; do grep -qxF "$l" <<< "$1" || exit 1; done' _ "$OUT"
  before=$(cat "$WG/server.key")

  mkdir -p "$ROOT/proc/sys/net/ipv4"; echo "8080,9148-9150" > "$ROOT/proc/sys/net/ipv4/ip_local_reserved_ports"; setup_ok; setup_ok
  check "setup: ports that the machine already reserves are kept, ours once" grep -qx "net.ipv4.ip_local_reserved_ports = 8080,9148-9150,51820" "$ROOT/etc/sysctl.d/60-gofast-vpn.conf"
  new_env; setup_ok FAKE_PORT_TAKEN=2
  check "the port is held by another program at first: tried again, works" bash -c '[ "$1" = 0 ] && [ "$(grep -c "^systemctl enable" "$2")" = 3 ]' _ "$RC" "$CALLS"
  new_env; setup_ok FAKE_PORT_TAKEN=99
  check "the port stays held: gives up after 5 tries and says where to look" bash -c '[ "$1" != 0 ] && [ "$(grep -c "^systemctl enable" "$2")" = 5 ] && grep -q "who holds port 51820" <<< "$3"' _ "$RC" "$CALLS" "$OUT"
  new_env; setup_ok; before=$(cat "$WG/server.key")

  # 3. Again: same key, no restart. A changed config restarts. A port not given is kept.
  : > "$CALLS"; setup_ok
  check "second setup: exit 0, same server key" bash -c '[ "$1" = 0 ] && [ "$(cat "$2")" = "$3" ]' _ "$RC" "$WG/server.key" "$before"
  check "second setup with nothing new: no restart" bash -c '! grep -q "systemctl restart" "$1"' _ "$CALLS"
  : > "$CALLS"; setup_ok VPN_PORT=40000
  check "a changed wg0.conf: restarted" called "systemctl restart wg-quick@wg0"
  : > "$CALLS"; setup_ok
  check "a port not given keeps the stored one" bash -c 'grep -qx "ListenPort = 40000" "$1" && ! grep -q "systemctl restart" "$2"' _ "$WG/wg0.conf" "$CALLS"
  : > "$CALLS"; EXTRA=("${SETUP[@]}" BACKOFFICE_PORT=19000 FAKE_RESTART_FAIL=1); run setup
  check "a failed restart: non-zero" test "$RC" != 0
  : > "$CALLS"; setup_ok
  check "the next run restarts what the failed one did not" called "systemctl restart wg-quick@wg0"

  ready; EXTRA=("${SETUP[@]}" VPN_PORT=40000 FAKE_MV_KILL=wg0.conf); run setup
  check "killed right after wg0.conf changed: the new file is there, no restart yet" bash -c '[ "$1" != 0 ] && grep -qx "ListenPort = 40000" "$2" && ! grep -q "systemctl restart" "$3"' _ "$RC" "$WG/wg0.conf" "$CALLS"
  setup_ok; check "the next run restarts what the killed one did not" called "systemctl restart wg-quick@wg0"

  ready; EXTRA=("${SETUP[@]}" VPN_PORT=40000 FAKE_MV_KILL=gofast-vpn.env); run setup
  run add ali-phone "$K1"; : > "$CALLS"; setup_ok
  check "killed right after the settings changed, then add wrote wg0.conf: the next setup restarts" called "systemctl restart wg-quick@wg0"

  new_env; rm "$BIN/wg" "$BIN/wg-quick"; setup_ok
  check "no WireGuard yet: installs wireguard-tools and iptables, then works" bash -c '[ "$1" = 0 ] && grep -qx "apt-get install -y -q wireguard-tools iptables" "$2"' _ "$RC" "$CALLS"

  # 4. The address cannot move under existing devices.
  ready; run add ali-phone "$K1"; before=$(snapshot); : > "$CALLS"
  EXTRA=(VPN_ADDRESS=10.20.31.1 VPN_ENDPOINT=vpn.example.invalid); run setup
  check "VPN_ADDRESS change with a device: refused, nothing changed" bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ] && [ ! -s "$4" ]' _ "$RC" "$(snapshot)" "$before" "$CALLS"
  echo "VPN_ADDRESS=" > "$WG/gofast-vpn.env"; before=$(snapshot); : > "$CALLS"
  EXTRA=(VPN_ADDRESS=10.20.31.1 VPN_ENDPOINT=vpn.example.invalid); run setup
  check "the same while the stored settings are damaged: refused, nothing changed" bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ] && [ ! -s "$4" ]' _ "$RC" "$(snapshot)" "$before" "$CALLS"
  setup_ok; check "the right address repairs damaged settings" bash -c '[ "$1" = 0 ] && grep -qx "VPN_ADDRESS=10.20.30.1" "$2"' _ "$RC" "$WG/gofast-vpn.env"
  run remove ali-phone; EXTRA=(VPN_ADDRESS=10.20.31.1 VPN_ENDPOINT=vpn.example.invalid); run setup
  check "VPN_ADDRESS change without devices: accepted" test "$RC" = 0

  # 5. add: what is refused changes nothing.
  ready; before=$(snapshot)
  for n in Ali "ali phone" -ali ali_phone ../ali "$(printf 'a%.0s' $(seq 41))" ""; do
    run add "$n" "$K1"; check "add name '$n': refused" test "$RC" = 1
  done
  for k in short "${K1%=}" "${K1%A=}B=" "${K1%A=}A!" "x$K1" "$ZERO" "$(cat "$WG/server.pub")" "$K1 $K2"; do
    run add ali-phone "$k"; check "add key '$k': refused" test "$RC" = 1
  done
  run add ali-phone short; check "a bad key: the message says so" bash -c '[[ "$1" == *"not a WireGuard public key"* ]]' _ "$OUT"
  check "refused adds: no file changed, no wg set, no log line" bash -c '[ "$1" = "$2" ] && ! grep -q -e "^wg set" -e "^logger" "$3"' _ "$(snapshot)" "$before" "$CALLS"
  new_env; run add ali-phone "$K1"
  check "add before setup: refused" bash -c '[ "$1" = 1 ] && [[ "$2" == *"setup first"* ]]' _ "$RC" "$OUT"

  # 6. add, remove, and addresses that are never given twice.
  ready; run add ali-phone "$K1"
  check "add: exit 0, applied live to that address only" called "wg set wg0 peer $K1 allowed-ips 10.20.30.2/32"
  check "add: prints what the app needs" bash -c 'for l in "Address = 10.20.30.2/32" "PublicKey = $2" "Endpoint = vpn.example.invalid:51820" "AllowedIPs = 10.20.30.1/32"; do grep -qxF "$l" <<< "$1" || exit 1; done; [[ "$1" == *"keep the PrivateKey line"* ]]' _ "$OUT" "$(cat "$WG/server.pub")"
  check "add: logged" grep -q "^logger -t gofast-vpn add name=ali-phone address=10.20.30.2 " "$CALLS"
  check "add: the peer is in wg0.conf, mode 600" bash -c 'grep -qxF "PublicKey = $2" "$1" && grep -qx "AllowedIPs = 10.20.30.2/32" "$1" && [ "$(stat -c %a "$1")" = 600 ]' _ "$WG/wg0.conf" "$K1"
  check "add: never wg syncconf" bash -c '! grep -q syncconf "$1"' _ "$CALLS"
  check "add: no private key in the output or the calls" no_key_leak
  run add ali-phone "$K2"; check "add a name in use: refused" test "$RC" = 1
  run add ali-laptop "$K1"; check "add a key in use: refused" test "$RC" = 1
  run add ali-laptop "$K2"; check "second device: .3" conf_has "AllowedIPs = 10.20.30.3/32"
  : > "$CALLS"; run remove ali-laptop
  check "remove: exit 0, cut live" bash -c '[ "$1" = 0 ] && grep -qxF "wg set wg0 peer $2 remove" "$3"' _ "$RC" "$K2" "$CALLS"
  check "remove: gone from wg0.conf, record kept under removed/" bash -c '! grep -qF "$2" "$1/wg0.conf" && [ ! -e "$1/devices/ali-laptop" ] && grep -qx "ADDRESS=10.20.30.3" "$1/removed/ali-laptop.3"' _ "$WG" "$K2"
  check "remove: logged" grep -q "^logger -t gofast-vpn remove name=ali-laptop address=10.20.30.3 " "$CALLS"
  run add ali-laptop "$K2"; check "the removed device's key is refused" test "$RC" = 1
  run add ali-laptop "$K3"; check "after a removal the next address is .4, never .3 again" bash -c '[ "$1" = 0 ] && grep -qx "ADDRESS=10.20.30.4" "$2"' _ "$RC" "$WG/devices/ali-laptop"
  run remove nobody; check "remove an unknown name: non-zero" test "$RC" = 1
  run remove ../ali-phone; check "remove a path: refused, the device stays" bash -c '[ "$1" = 1 ] && [ -f "$2" ]' _ "$RC" "$WG/devices/ali-phone"
  printf 'PUBLIC_KEY=%s\nADDRESS=10.20.30.254\n' "$K4" > "$WG/removed/old.254"
  run add ali-tablet "$(fkey f)"; check "no address left after .254: refused" bash -c '[ "$1" = 1 ] && [ ! -e "$2" ]' _ "$RC" "$WG/devices/ali-tablet"

  # 7. Fail closed: a removal that wg refuses says so, and running it again cuts the key.
  ready; run add ali-phone "$K1"; EXTRA=(FAKE_WG_SET_FAIL=1); run remove ali-phone
  check "wg set fails on remove: non-zero and loud" bash -c '[ "$1" != 0 ] && [[ "$2" == *"STILL CONNECTED"* ]] && [[ "$2" != *"Removed ali-phone"* ]]' _ "$RC" "$OUT"
  check "wg set fails on remove: already out of wg0.conf, so a restart cuts it" bash -c '! grep -qF "$2" "$1"' _ "$WG/wg0.conf" "$K1"
  : > "$CALLS"; EXTRA=(FAKE_WG_SET_FAIL=1); run remove ali-phone
  check "again while wg still fails: non-zero" test "$RC" != 0
  : > "$CALLS"; run remove ali-phone
  check "again: cuts the removed key" bash -c '[ "$1" = 0 ] && grep -qxF "wg set wg0 peer $2 remove" "$3"' _ "$RC" "$K1" "$CALLS"
  EXTRA=(FAKE_WG_SET_FAIL=1); run add ali-phone "$K2"
  check "wg set fails on add: non-zero, says it is not active" bash -c '[ "$1" != 0 ] && [[ "$2" == *"NOT active"* ]]' _ "$RC" "$OUT"

  # A disk that refuses a write: the old wg0.conf stays, the live peer is cut all the same, and nobody is told it went well.
  ready; run add ali-phone "$K1"; before=$(cat "$WG/wg0.conf"); : > "$CALLS"; EXTRA=(FAKE_MV_FAIL=wg0.conf); run remove ali-phone
  check "wg0.conf cannot be written on remove: non-zero, says it would come back" bash -c '[ "$1" != 0 ] && [[ "$2" == *"WOULD COME BACK"* && "$2" != *"Removed ali-phone"* ]]' _ "$RC" "$OUT"
  check "wg0.conf cannot be written on remove: cut live, old file whole" bash -c 'grep -qxF "wg set wg0 peer $1 remove" "$2" && [ "$(cat "$3")" = "$4" ]' _ "$K1" "$CALLS" "$WG/wg0.conf" "$before"
  run remove ali-phone
  check "remove again once the disk takes writes: gone from wg0.conf" bash -c '[ "$1" = 0 ] && ! grep -qF "$2" "$3"' _ "$RC" "$K1" "$WG/wg0.conf"
  ready; run add ali-phone "$K1"; EXTRA=(FAKE_MV_FAIL=/ali-phone.2); run remove ali-phone
  check "the record cannot be moved on remove: non-zero" test "$RC" != 0
  ready; before=$(snapshot); EXTRA=(FAKE_MV_FAIL=wg0.conf); run add ali-phone "$K1"
  check "wg0.conf cannot be written on add: non-zero, nothing added" bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(snapshot)" "$before"
  new_env; setup_ok FAKE_MV_FAIL=wg0.conf
  check "wg0.conf cannot be written on setup: non-zero, not started" bash -c '[ "$1" != 0 ] && ! grep -q "^systemctl" "$2"' _ "$RC" "$CALLS"

  # A damaged file never reaches wg0.conf, which would stop the interface for everyone.
  for v in "" "PUBLIC_KEY=$K2" "ADDRESS=10.20.30.9"; do
    ready; before=$(cat "$WG/wg0.conf"); printf '%s\n' "$v" > "$WG/devices/cut-pc"; run add ali-phone "$K1"
    check "a damaged device file ('${v%%=*}'): refused by name, wg0.conf unchanged" bash -c '[ "$1" != 0 ] && [[ "$2" == *cut-pc* ]] && [ "$(cat "$3")" = "$4" ]' _ "$RC" "$OUT" "$WG/wg0.conf" "$before"
  done
  ready; run add ali-phone "$K1"; printf 'PUBLIC_KEY=%s\n' "$K1" > "$WG/devices/ali-phone"; run add ali-pc "$K2"
  check "a damaged device file: the message sends to remove, which cuts it live" bash -c '[[ "$1" == *"vpn.sh remove ali-phone"* ]]' _ "$OUT"
  : > "$CALLS"; run remove ali-phone
  check "remove a damaged device: its key is cut live and out of wg0.conf" bash -c 'grep -qxF "wg set wg0 peer $1 remove" "$2" && ! grep -qF "$1" "$3"' _ "$K1" "$CALLS" "$WG/wg0.conf"
  for v in "" "PUBLIC_KEY=$K2" "ADDRESS=10.20"; do
    ready; run add ali-phone "$K1"; run add ali-pc "$K2"; printf '%s\n' "$v" > "$WG/devices/ali-pc"; setup_ok VPN_PORT=40000
    check "setup with a damaged device file ('${v%%=*}'): names that file, not a change of address" bash -c '[ "$1" != 0 ] && [[ "$2" == *"vpn.sh remove ali-pc"* && "$2" != *"cannot change"* ]]' _ "$RC" "$OUT"
    : > "$CALLS"; run remove ali-pc
    check "remove it: its key, read from wg0.conf, is cut live" bash -c '[ "$1" = 0 ] && grep -qxF "wg set wg0 peer $2 remove" "$3"' _ "$RC" "$K2" "$CALLS"
    setup_ok; check "the setup after it restarts: the interface still ran the old port" called "systemctl restart wg-quick@wg0"
    run add ali-new "$K3"; check "its address is not given again" conf_has "AllowedIPs = 10.20.30.4/32"
  done
  ready; run add ali-phone "$K1"; rm "$WG/wg0.conf"; printf 'PUBLIC_KEY=%s\n' "$K1" > "$WG/devices/ali-phone"; : > "$CALLS"; run remove ali-phone
  check "damaged device file and no wg0.conf: remove still cuts it live" called "wg set wg0 peer $K1 remove"
  ready; run add ali-phone "$K1"; printf 'PUBLIC_KEY=%s\n' "$K1" > "$WG/devices/ali-phone"; : > "$CALLS"; EXTRA=(FAKE_MV_FAIL=devices/ali-phone); run remove ali-phone
  check "the damaged record cannot be repaired: cut live, non-zero, the record stays" bash -c '[ "$1" != 0 ] && grep -qxF "wg set wg0 peer $2 remove" "$3" && [ -f "$4/devices/ali-phone" ] && [ -z "$(ls "$4/removed")" ]' _ "$RC" "$K1" "$CALLS" "$WG"
  run remove ali-phone; check "remove again once it can: the record keeps its address" bash -c '[ "$1" = 0 ] && grep -qx "ADDRESS=10.20.30.2" "$2"' _ "$RC" "$WG/removed/ali-phone.2"
  for v in 'VPN_ADDRESS=10.20.30.1$(touch "$FAKE/ran")' "VPN_PORT=" "VPN_ENDPOINT=x y" "BACKOFFICE_PORT=18444;id"; do
    ready; printf '%s\n' "$v" >> "$WG/gofast-vpn.env"; before=$(snapshot)
    run check; check "damaged settings '$v': check refuses, runs nothing" bash -c '[ "$1" != 0 ] && [[ "$2" == *damaged* ]] && [ ! -e "$3/ran" ]' _ "$RC" "$OUT" "$T"
    run add ali-phone "$K1"; check "damaged settings '$v': add refuses, changes nothing" bash -c '[ "$1" != 0 ] && [ "$2" = "$3" ]' _ "$RC" "$(snapshot)" "$before"
  done

  # 8. Interface down: files only. list.
  ready; rm -r "$ROOT/sys/class/net/wg0" 2> /dev/null; run add ali-phone "$K1"
  check "add while down: exit 0, no wg set, in wg0.conf" bash -c '[ "$1" = 0 ] && ! grep -q "^wg set" "$2" && grep -qxF "PublicKey = $3" "$4"' _ "$RC" "$CALLS" "$K1" "$WG/wg0.conf"
  run list; check "list while down" bash -c '[ "$1" = 0 ] && [ "$2" = "ali-phone  10.20.30.2  last handshake: interface down" ]' _ "$RC" "$OUT"
  mkdir -p "$ROOT/sys/class/net/wg0"; run add ali-laptop "$K2"
  printf '%s\t0\n%s\t86400\n' "$K1" "$K2" > "$T/shakes"; run list
  check "list: never, and the handshake's date" bash -c '[ "$1" = 0 ] && grep -qx "ali-laptop  10.20.30.3  last handshake: 1970-01-02 00:00 UTC" <<< "$2" && grep -qx "ali-phone  10.20.30.2  last handshake: never" <<< "$2"' _ "$RC" "$OUT"
  run remove ali-laptop; run list; check "list: a removed device is gone" bash -c '[[ "$1" != *ali-laptop* ]]' _ "$OUT"

  # 9. check, and the usage.
  ready; run check
  check "check: every line ok" bash -c '[ "$1" = 0 ] && [[ "$2" != *FAIL* ]]' _ "$RC" "$OUT"
  for v in "-C PREROUTING" "--dport 18444" "-i wg0 -j DROP" "! -i lo"; do
    EXTRA=("FAKE_IPT_FAIL=$v"); run check
    check "check without the rule '$v': non-zero" bash -c '[ "$1" != 0 ] && [[ "$2" == *FAIL* ]]' _ "$RC" "$OUT"
  done
  for v in "" 5182 51821-51830; do
    echo "$v" > "$ROOT/proc/sys/net/ipv4/ip_local_reserved_ports"; run check
    check "check with '$v' reserved: non-zero" test "$RC" != 0
  done
  echo "8080,51800-51900" > "$ROOT/proc/sys/net/ipv4/ip_local_reserved_ports"; run check
  check "check with the port inside a reserved range: ok" test "$RC" = 0
  echo 0 > "$ROOT/proc/sys/net/ipv4/ip_nonlocal_bind"; run check
  check "check with ip_nonlocal_bind at 0: non-zero" test "$RC" != 0
  for v in "" "nothing" "setup extra" "add only-a-name" "remove" "list x" "check x"; do
    ready
    # shellcheck disable=SC2086
    run $v
    check "usage for '$v': exit 2, no call" bash -c '[ "$1" = 2 ] && [ ! -s "$2" ]' _ "$RC" "$CALLS"
  done
}

# ---- twins: broken copies of vpn.sh. Each marker is a comment at the end of the line it breaks.
mutate() { # marker, replacement line, output file
  local marker="$1" repl="$2" out="$3" line n=0
  : > "$out"
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" == *"# MUT-$marker" ]]; then printf '%s\n' "$repl" >> "$out"; n=$((n + 1)); else printf '%s\n' "$line" >> "$out"; fi
  done < "$REAL"
  [ "$n" -ge 1 ]
}

echo "== vpn.sh against the suite"
suite "$REAL"
real_fail=$fail
echo "   $pass ok, $fail failed"

twin_fail=0
echo "== twins: each broken copy of vpn.sh must make the suite fail"
declare -a TWINS=(
  'address|:'
  'endpoint|:'
  'boport|:'
  'change|:'
  'recover|      :'
  'noconf|  sed -n "/^# $1\$/,/^AllowedIPs = /s/^$2 = //p" "$CONF"'
  'keptrecord|    if true; then'
  'recoveraddress|      :'
  'keepkey|  if true; then'
  'sysctl|  : > "$SYSCTL"'
  'reserve|  :'
  'reservekeep|  reserved=$port'
  'reservecheck|  :'
  'tries|    die "wg0 does not start"'
  'restart|    :'
  'allowbo|    :'
  'dropwg|    :'
  'bridge|    :'
  'dropother|    :'
  'hook|    :'
  'name|  :'
  'key|  :'
  'serverkey|  :'
  'zerokey|  :'
  'samename|  :'
  'samekey|    :'
  'reuse|    case "$f" in "$REMOVED"/*) continue ;; esac; n=$(field ADDRESS "$f"); n=${n##*.}'
  'addlive|    :'
  'keeprecord|    rm "$DEVICES/$name"'
  'settings|    :'
  'devicefile|    :'
  'saveconf|save_conf() { write_conf || true; }'
  'addconf|  save_conf || true'
  'kept|    :'
  'rerender|    :'
  'failclosed|    :'
)
# Each twin runs in its own subshell and folders, as many at a time as there are processors.
twin() { # name, replacement line; prints one line, non-zero when the suite did not fail
  local name=$1 copy="$TMP/mut-$1.sh"
  mutate "$name" "$2" "$copy" || { echo "  FAIL twin $name: marker MUT-$name not found in vpn.sh"; return 1; }
  bash -n "$copy" || { echo "  FAIL twin $name: the broken copy does not parse"; return 1; }
  pass=0; fail=0; VERBOSE=0; suite "$copy"
  [ "$fail" -gt 0 ] || { echo "  FAIL twin $name: the suite still passes on the broken copy"; return 1; }
  echo "  ok   twin $name fails the suite as it must ($fail checks failed)"
}
for t in "${TWINS[@]}"; do
  while [ "$(jobs -rp | wc -l)" -ge "$(nproc)" ]; do wait -n; done
  twin "${t%%|*}" "${t#*|}" > "$TMP/twin-${t%%|*}.out" 2>&1 &
done
wait
for t in "${TWINS[@]}"; do
  cat "$TMP/twin-${t%%|*}.out"
  grep -q '^  ok ' "$TMP/twin-${t%%|*}.out" || twin_fail=$((twin_fail + 1))
done

echo "== result: suite failures $real_fail, twins that did not fail $twin_fail"
[ "$real_fail" -eq 0 ] && [ "$twin_fail" -eq 0 ]
