#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2329  # ok and bad always succeed; some functions are called by name or by the trap
# T60 rehearsal (ZC3): the back office behind the real vpn.sh, WireGuard and the raw-table rules, and the SSH tunnel when the VPN is
# down. For a throwaway machine (a GitHub ubuntu-24.04 runner): it changes its firewall, two kernel settings and its users, and puts
# everything back. Needs root, the smoke stack already up, wireguard-tools, openssh, iptables, ip, curl, python3.
#   sudo bash infra/servers/test/vpn-net.test.sh
# Two network namespaces stand for two other machines: `laptop` (a staff device) and `stranger` (a neighbour on the network).
# Only ufw, systemctl and apt-get are faked on PATH (they would change the machine's firewall policy or services); wg-quick, wg,
# iptables, sysctl and sshd are real. No check reads a clock: waiting is a bounded number of tries.
# COMPOSE_DIR, ENV_FILE, COMPOSE_FILE_NAMES (space separated) choose another stack. WG_QUICK_USERSPACE_IMPLEMENTATION=<wireguard-go>
# runs it on a kernel without WireGuard.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
SERVERS=$(cd "$HERE/.." && pwd)
COMPOSE_DIR="${COMPOSE_DIR:-$SERVERS/../compose}"
ENV_FILE="${ENV_FILE:-smoke/smoke.env}"
COMPOSE_FILE_NAMES="${COMPOSE_FILE_NAMES:-compose.yaml}"

VADDR=10.201.77.1; VSUBNET=10.201.77.0/24
BO_NAME=backoffice.example.invalid; BO_PORT=18444; WEB_PORT=18443; SSH_PORT=2222; OTHER_PORT=8765; WG_PORT=51820
L_HOST=192.168.231.1; L_NS=192.168.231.2; S_HOST=192.168.232.1; S_NS=192.168.232.2
TUSER=gofast-t60; GROUP=gofast-admins
STAFF_BODY='{"identifier":"x@example.invalid","password":"x","code":"000000"}'
# A proxy set for this shell would answer for the machines below.
unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY

fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
for t in wg wg-quick ip iptables curl python3 ssh ssh-keygen docker ping; do command -v "$t" > /dev/null || die "missing $t"; done
[ -x /usr/sbin/sshd ] || die "missing /usr/sbin/sshd"
# Never on a server, nor over anything that is already there.
for p in /opt/gofast /etc/wireguard/gofast-vpn.env /etc/wireguard/wg0.conf /etc/wireguard/server.key /sys/class/net/wg0 /run/netns/laptop /run/netns/stranger; do
  [ ! -e "$p" ] || die "$p exists: this test only runs on a throwaway machine"
done
! id "$TUSER" > /dev/null 2>&1 || die "user $TUSER exists"

tmp=$(mktemp -d); chmod 755 "$tmp"
sshd_pid=""; http_pid=""; ssh_pid=""; made_group=0; caddy_changed=0
nonlocal_was=$(cat /proc/sys/net/ipv4/ip_nonlocal_bind); reserved_was=$(cat /proc/sys/net/ipv4/ip_local_reserved_ports)

dc() { # extra -f files via DC_VPN=1
  local f files=()
  for f in $COMPOSE_FILE_NAMES; do files+=(-f "$f"); done
  [ "${DC_VPN:-0}" = 0 ] || files+=(-f "$SERVERS/../compose/compose.vpn.yaml")
  (cd "$COMPOSE_DIR" && VPN_ADDRESS="$VADDR" VPN_SUBNET="$VSUBNET" BACKOFFICE_DOMAIN="$BO_NAME:$BO_PORT" docker compose --env-file "$ENV_FILE" "${files[@]}" "$@")
}

cleanup() {
  local p
  for p in "$ssh_pid" "$sshd_pid" "$http_pid"; do [ -z "$p" ] || kill "$p" 2> /dev/null; done
  [ "$caddy_changed" = 0 ] || dc up -d --no-build --no-deps --wait caddy > /dev/null 2>&1
  [ ! -e /sys/class/net/wg0 ] || wg-quick down wg0 > /dev/null 2>&1
  iptables -t raw -D PREROUTING -j GOFAST-VPN 2> /dev/null
  iptables -t raw -F GOFAST-VPN 2> /dev/null && iptables -t raw -X GOFAST-VPN 2> /dev/null
  for p in $(ip netns pids laptop 2> /dev/null); do kill "$p"; done # a userspace WireGuard outlives its namespace
  ip netns del laptop 2> /dev/null; ip netns del stranger 2> /dev/null
  ip link del gfl0 2> /dev/null; ip link del gfs0 2> /dev/null
  command rm -rf /etc/wireguard/wg0.conf /etc/wireguard/gofast-vpn.env /etc/wireguard/gofast-vpn.lock /etc/wireguard/server.key \
    /etc/wireguard/server.pub /etc/wireguard/devices /etc/wireguard/removed /etc/sysctl.d/60-gofast-vpn.conf
  echo "$nonlocal_was" > /proc/sys/net/ipv4/ip_nonlocal_bind; echo "$reserved_was" > /proc/sys/net/ipv4/ip_local_reserved_ports
  ! id "$TUSER" > /dev/null 2>&1 || { pkill -KILL -u "$TUSER" 2> /dev/null; userdel --remove "$TUSER" > /dev/null 2>&1; }
  [ "$made_group" = 0 ] || groupdel "$GROUP" 2> /dev/null
  command rm -rf "$tmp"
}
trap cleanup EXIT

# --- the fakes ------------------------------------------------------------------------------------------------------------------
mkdir "$tmp/bin"
cat > "$tmp/bin/ufw" <<EOF
#!/usr/bin/env bash
case "\$1" in
  allow) echo "\$2" >> "$tmp/ufw" ;;
  status) sed 's/\$/    ALLOW    Anywhere/' "$tmp/ufw" ;;
esac
EOF
cat > "$tmp/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  enable) [ -e /sys/class/net/wg0 ] || wg-quick up wg0 ;;
  restart) [ ! -e /sys/class/net/wg0 ] || wg-quick down wg0; wg-quick up wg0 ;;
esac
EOF
printf '#!/bin/sh\necho "apt-get must not be needed here: $*" >&2\nexit 1\n' > "$tmp/bin/apt-get"
chmod +x "$tmp/bin"/*
vpn() { PATH="$tmp/bin:$PATH" bash "$SERVERS/vpn.sh" "$@"; }

# --- asking -------------------------------------------------------------------------------------------------------------------
# code <namespace or ""> curl-args... -> the status, 000 when nothing answers
code() {
  local ns=$1; shift
  local run=(); [ -z "$ns" ] || run=(ip netns exec "$ns")
  "${run[@]}" curl -sk -o /dev/null -w '%{http_code}' --connect-timeout 3 --max-time 10 "$@" 2> /dev/null
}
BO=(--resolve "$BO_NAME:$BO_PORT:$VADDR" "https://$BO_NAME:$BO_PORT/fr")
staff() { # namespace url origin [curl-args...] -> status of a fake staff sign-in
  local ns=$1 url=$2 origin=$3; shift 3
  code "$ns" "$@" -H 'content-type: application/json' -H "Origin: $origin" -d "$STAFF_BODY" "$url"
}
# Tries until the command succeeds; at most $1 tries.
wait_for() {
  local tries=$1 i; shift
  for ((i = 0; i < tries; i++)); do "$@" > /dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
is() { [ "$1" = "$("${@:2}")" ]; }
listening() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }
healthy_caddy() { [ "$(dc ps --format '{{.Health}}' caddy)" = healthy ]; }
dropped() { iptables -t raw -L GOFAST-VPN -v -x -n | awk -v r="$1" '$3 == "DROP" && ((r == "wg" && $6 == "wg0") || (r == "other" && $6 == "!lo")) { print $1 }'; }
web() { code "" "https://localhost:$WEB_PORT/fr"; }

# --- the two machines and the things to reach -----------------------------------------------------------------------------------
for spec in "laptop gfl $L_HOST $L_NS" "stranger gfs $S_HOST $S_NS"; do
  read -r ns dev host peer <<< "$spec"
  ip netns add "$ns" && ip link add "${dev}0" type veth peer name "${dev}1" && ip link set "${dev}1" netns "$ns" &&
    ip addr add "$host/30" dev "${dev}0" && ip link set "${dev}0" up &&
    ip -n "$ns" addr add "$peer/30" dev "${dev}1" && ip -n "$ns" link set "${dev}1" up && ip -n "$ns" link set lo up || die "cannot make the namespace $ns"
done
mkdir "$tmp/www"
python3 -m http.server "$OTHER_PORT" --bind 0.0.0.0 --directory "$tmp/www" > "$tmp/http.log" 2>&1 & http_pid=$!
wait_for 20 listening "$OTHER_PORT" || die "the test listener did not start"

# An SSH server with setup.sh's own settings, read from the file.
getent group "$GROUP" > /dev/null || { groupadd "$GROUP" && made_group=1; }
useradd --create-home --shell /bin/bash --groups "$GROUP" "$TUSER" && passwd -l "$TUSER" > /dev/null || die "cannot create $TUSER"
ssh-keygen -q -t ed25519 -N '' -C t60 -f "$tmp/id" && ssh-keygen -q -t ed25519 -N '' -f "$tmp/hostkey" || die "ssh-keygen failed"
thome=$(getent passwd "$TUSER" | cut -d: -f6)
install -d -m 700 -o "$TUSER" -g "$TUSER" "$thome/.ssh"
install -m 600 -o "$TUSER" -g "$TUSER" "$tmp/id.pub" "$thome/.ssh/authorized_keys"
awk '/^cat > \/etc\/ssh\/sshd_config.d\/10-gofast.conf <<EOF$/ { f = 1; next } f && /^EOF$/ { exit } f' "$SERVERS/setup.sh" | sed "s/\$GROUP/$GROUP/g" > "$tmp/sshd_config"
grep -qx 'PasswordAuthentication no' "$tmp/sshd_config" || die "cannot read the SSH settings from setup.sh"
printf 'Port %s\nHostKey %s\nPidFile %s\nUsePAM yes\n' "$SSH_PORT" "$tmp/hostkey" "$tmp/sshd.pid" >> "$tmp/sshd_config"
mkdir -p /run/sshd
/usr/sbin/sshd -D -f "$tmp/sshd_config" -E "$tmp/sshd.log" & sshd_pid=$!
wait_for 20 listening "$SSH_PORT" || die "sshd did not start: $(cat "$tmp/sshd.log")"

# --- the VPN --------------------------------------------------------------------------------------------------------------------
if VPN_ADDRESS="$VADDR" VPN_ENDPOINT="$L_HOST" VPN_PORT="$WG_PORT" BACKOFFICE_PORT="$BO_PORT" vpn setup > "$tmp/setup.log" 2>&1; then ok "vpn.sh setup, every line of its check list ok"
else cat "$tmp/setup.log"; die "vpn.sh setup failed"; fi

# The device's key pair is made on the device.
(umask 077; wg genkey > "$tmp/laptop.key")
vpn add smoke-laptop "$(wg pubkey < "$tmp/laptop.key")" > "$tmp/add.log" 2>&1 || { cat "$tmp/add.log"; die "vpn.sh add failed"; }
app() { sed -n "s/^$1 = //p" "$tmp/add.log"; }
c_address=$(app Address); c_server=$(app PublicKey); c_endpoint=$(app Endpoint); c_allowed=$(app AllowedIPs)
if [ -n "${WG_QUICK_USERSPACE_IMPLEMENTATION:-}" ]; then ip netns exec laptop "$WG_QUICK_USERSPACE_IMPLEMENTATION" wgc > /dev/null 2>&1
else ip -n laptop link add wgc type wireguard; fi
ip netns exec laptop wg set wgc private-key "$tmp/laptop.key" peer "$c_server" endpoint "$c_endpoint" allowed-ips "$c_allowed" &&
  ip -n laptop addr add "$c_address" dev wgc && ip -n laptop link set wgc up && ip -n laptop route add "$c_allowed" dev wgc ||
  die "the laptop's tunnel could not be set from what vpn.sh add printed: $(cat "$tmp/add.log")"

caddy_changed=1
DC_VPN=1 dc up -d --no-build --no-deps --wait caddy > "$tmp/up.log" 2>&1 || { cat "$tmp/up.log"; die "caddy did not start with compose.vpn.yaml"; }

# --- through the VPN --------------------------------------------------------------------------------------------------------------
wait_for 30 is 200 code laptop "${BO[@]}" && ok "laptop through the VPN: the back office, 200" || bad "laptop through the VPN: $(code laptop "${BO[@]}")"
r=$(ip netns exec laptop curl -sk --max-time 10 "${BO[@]}"); case "$r" in *'<html'*) ok "laptop: it is a page" ;; *) bad "laptop: no page" ;; esac
# SEC5: from its own origin, which the env file lists in ALLOWED_ORIGINS; the tunnel's, listed too, is not this door's.
r=$(staff laptop "https://$BO_NAME:$BO_PORT/v1/staff/sessions" "https://$BO_NAME:$BO_PORT" --resolve "$BO_NAME:$BO_PORT:$VADDR")
[ "$r" = 401 ] && ok "laptop: a staff sign-in is judged (401): the staff door is open" || bad "laptop: staff sign-in $r, expected 401"
r=$(staff laptop "https://$BO_NAME:$BO_PORT/v1/staff/sessions" "https://localhost:$BO_PORT" --resolve "$BO_NAME:$BO_PORT:$VADDR")
[ "$r" = 403 ] && ok "SEC5 laptop: the same sign-in with the tunnel's origin: 403" || bad "SEC5 laptop: the tunnel's origin at the VPN gave $r, expected 403"
r=$(vpn list); case "$r" in "smoke-laptop  ${c_address%/32}  last handshake: 2"*) ok "vpn.sh list shows the handshake" ;; *) bad "vpn.sh list: $r" ;; esac
r=$(code "" "${BO[@]}"); [ "$r" = 200 ] && ok "the server itself reaches the VPN address (the deploy's probe)" || bad "server to the VPN address: $r, expected 200"
ip netns exec laptop ping -c 1 -W 5 "$VADDR" > /dev/null 2>&1 && ok "laptop: the VPN address answers a ping" || bad "laptop: no ping"

# Only the back office: not SSH, not another port, not a container.
before=$(dropped wg)
for p in 22 "$SSH_PORT" "$OTHER_PORT"; do
  r=$(code laptop "http://$VADDR:$p/"); [ "$r" = 000 ] && ok "laptop: nothing on port $p of the VPN address" || bad "laptop reached port $p: $r"
done
r=$(code "" "http://$VADDR:$OTHER_PORT/"); [ "$r" = 200 ] && ok "control: port $OTHER_PORT does listen on that address" || bad "control: port $OTHER_PORT gave $r"
cip=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(dc ps -q backoffice)")
# A device that widens its own AllowedIPs: the server still says no.
ip netns exec laptop wg set wgc peer "$c_server" allowed-ips "$c_allowed,$cip/32" && ip -n laptop route add "$cip/32" dev wgc || die "cannot widen the laptop's routes"
r=$(code "" "http://$cip:3000/fr"); [ "$r" = 200 ] && ok "control: the back office's container answers on its own address" || bad "control: container $cip gave $r"
r=$(code laptop "http://$cip:3000/fr"); [ "$r" = 000 ] && ok "laptop: a container's address does not answer" || bad "laptop reached a container: $r"
[ "$(dropped wg)" -gt "$before" ] && ok "the VPN's drop rule counted those packets" || bad "the drop rule for wg0 counted nothing"

# Not from the neighbours.
ip -n stranger route add "$VADDR/32" via "$S_HOST" || die "cannot route the stranger"
ip netns exec stranger ping -c 1 -W 5 "$S_HOST" > /dev/null 2>&1 && ok "control: the stranger reaches the server's own network address" || bad "control: the stranger reaches nothing"
before=$(dropped other)
r=$(code stranger "${BO[@]}"); [ "$r" = 000 ] && ok "stranger to the VPN address: no answer" || bad "stranger got $r"
[ "$(dropped other)" -gt "$before" ] && ok "the rule for other networks counted those packets" || bad "the rule for other networks counted nothing"
r=$(code "" --interface "$L_HOST" "${BO[@]}"); [ "$r" = 403 ] && ok "a source outside the VPN subnet is refused by Caddy (403)" || bad "outside source: $r, expected 403"

# Not from the public door.
for host in "$BO_NAME" localhost; do
  r=$(curl -sk --max-time 10 --resolve "$host:$WEB_PORT:127.0.0.1" -H "Host: $BO_NAME:$BO_PORT" "https://$host:$WEB_PORT/fr")
  case "$r" in *'<html'*) bad "the public port serves a page for the back office's name (SNI $host)" ;; *) ok "the public port serves no back office page (SNI $host)" ;; esac
done
r=$(staff "" "https://localhost:$WEB_PORT/v1/staff/sessions" "https://localhost:$WEB_PORT")
[ "$r" = 403 ] && ok "the same staff sign-in on the public website: 403" || bad "public staff sign-in: $r, expected 403"

# --- the VPN down ------------------------------------------------------------------------------------------------------------------
wg-quick down wg0 > /dev/null 2>&1 || die "wg-quick down failed"
r=$(code laptop "${BO[@]}"); [ "$r" = 000 ] && ok "VPN down: the laptop gets nothing" || bad "VPN down: the laptop got $r"
r=$(web); [ "$r" = 200 ] && ok "VPN down: the website answers" || bad "VPN down: website $r"
dc restart caddy > "$tmp/restart.log" 2>&1 && wait_for 60 healthy_caddy && ok "VPN down: caddy restarts and is healthy (ip_nonlocal_bind)" || { bad "VPN down: caddy did not come back"; cat "$tmp/restart.log"; }
wait_for 30 is 200 web && ok "VPN down, caddy restarted: the website answers" || bad "VPN down after restart: website $(web)"

# The second way in: the SSH tunnel.
ip netns exec laptop ssh -N -i "$tmp/id" -p "$SSH_PORT" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes \
  -o ExitOnForwardFailure=yes -L "127.0.0.1:$BO_PORT:127.0.0.1:$BO_PORT" "$TUSER@$L_HOST" > "$tmp/ssh.log" 2>&1 & ssh_pid=$!
wait_for 30 is 200 code laptop "https://localhost:$BO_PORT/fr" && ok "SSH tunnel: the back office, 200" || { bad "SSH tunnel: no page"; cat "$tmp/ssh.log" "$tmp/sshd.log"; }
r=$(staff laptop "https://localhost:$BO_PORT/v1/staff/sessions" "https://localhost:$BO_PORT")
[ "$r" = 401 ] && ok "SSH tunnel: a staff sign-in is judged (401)" || bad "SSH tunnel: staff sign-in $r, expected 401"
fp=$(ssh-keygen -lf "$tmp/id.pub" | awk '{print $2}')
grep -F "Accepted publickey for $TUSER " "$tmp/sshd.log" | grep -qF "$fp" && ok "sshd's log names the person's account and key ($fp)" || bad "sshd's log does not name the account and key"
kill "$ssh_pid" 2> /dev/null; ssh_pid=""

# --- the VPN up again, then the device removed ------------------------------------------------------------------------------------
wg-quick up wg0 > /dev/null 2>&1 || die "wg-quick up failed"
wait_for 60 is 200 code laptop "${BO[@]}" && ok "VPN up again: the laptop is back, 200" || bad "VPN up again: $(code laptop "${BO[@]}")"
r=$(DRY_RUN=1 bash "$SERVERS/offboard.sh" smoke 2>&1); case "$r" in *"vpn.sh remove smoke-laptop"*) ok "offboard.sh lists the person's VPN device" ;; *) bad "offboard.sh does not list the device" ;; esac
vpn remove smoke-laptop > "$tmp/remove.log" 2>&1 && ok "vpn.sh remove" || { bad "vpn.sh remove failed"; cat "$tmp/remove.log"; }
r=$(code laptop "${BO[@]}"); [ "$r" = 000 ] && ok "removed device: the laptop gets nothing" || bad "removed device still gets $r"

[ "$fail" = 0 ] && echo "T60 rehearsal: all ok" || echo "T60 rehearsal: FAILED"
exit "$fail"
