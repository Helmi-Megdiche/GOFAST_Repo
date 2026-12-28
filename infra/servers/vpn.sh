#!/usr/bin/env bash
# The WireGuard VPN in front of the back office (ZC3). Run as root on the server (Ubuntu 24.04), after setup.sh.
#   sudo VPN_ADDRESS=10.x.y.1 VPN_ENDPOINT=<public name or IPv4> [VPN_PORT=51820] [BACKOFFICE_PORT=18444] bash vpn.sh setup
#   sudo bash vpn.sh add <name> <public-key>     one per device; <name> is <login>-<device>, so offboard.sh finds it
#   sudo bash vpn.sh remove <name>
#   sudo bash vpn.sh list
#   sudo bash vpn.sh check
# Safe to run again. The person makes the key pair in the WireGuard app on their own device and gives only the PUBLIC key:
# no private key of a device ever reaches this server or a chat. The server's own private key stays in server.key, is never
# printed and is in no config file.
# A device reaches the back office's port and a ping on the VPN address, nothing else: not SSH, not a container, not the internet.
# `VPN_ROOT` is a path prefix for the tests (files only; iptables, ufw and the services are the real ones on PATH).
set -euo pipefail
umask 077

ROOT="${VPN_ROOT:-}"
WG="$ROOT/etc/wireguard"
SETTINGS="$WG/gofast-vpn.env"
CONF="$WG/wg0.conf"
KEY="$WG/server.key"
PUB="$WG/server.pub"
DEVICES="$WG/devices"
REMOVED="$WG/removed"
SYSCTL="$ROOT/etc/sysctl.d/60-gofast-vpn.conf"
NONLOCAL="$ROOT/proc/sys/net/ipv4/ip_nonlocal_bind"
RESERVED="$ROOT/proc/sys/net/ipv4/ip_local_reserved_ports"
IFACE_DIR="$ROOT/sys/class/net/wg0"
CHAIN=GOFAST-VPN

say() { printf '%s\n' "$*"; }
log() { printf '\n== %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
usage() {
  printf '%s\n' "usage: vpn.sh setup | add <name> <public-key> | remove <name> | list | check" >&2
  exit 2
}

# 0-255 and 1-65535, no leading zero: bash would read one as octal.
OCTET='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
re_address="^10\\.$OCTET\\.$OCTET\\.1\$"
re_ipv4="^$OCTET\\.$OCTET\\.$OCTET\\.$OCTET\$"
re_host='^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?$'
re_port='^[1-9][0-9]{0,4}$'
re_name='^[a-z0-9][a-z0-9-]{0,39}$'
# A WireGuard public key is 32 bytes: 43 base64 characters and `=`, and the last character carries only 4 bits.
re_key='^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'

valid_port() { [[ "$1" =~ $re_port ]] && [ "$1" -le 65535 ]; }
up() { [ -e "$IFACE_DIR" ]; }

need_root() {
  [ -n "$ROOT" ] || [ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
}

# The settings file is read as data, never sourced.
S_ADDRESS=""; S_ENDPOINT=""; S_PORT=""; S_BO_PORT=""
read_settings() {
  local k v
  [ -r "$SETTINGS" ] || return 1
  while IFS='=' read -r k v; do
    case "$k" in VPN_ADDRESS) S_ADDRESS=$v ;; VPN_ENDPOINT) S_ENDPOINT=$v ;; VPN_PORT) S_PORT=$v ;; BACKOFFICE_PORT) S_BO_PORT=$v ;; *) ;; esac
  done < "$SETTINGS"
}
need_settings() {
  read_settings || die "no VPN yet: run vpn.sh setup first"
  # A cut or edited file: `check` puts these values in commands, and wg-quick would refuse the file made from them.
  if ! [[ "$S_ADDRESS" =~ $re_address ]] || ! [[ "$S_ENDPOINT" =~ $re_ipv4 || "$S_ENDPOINT" =~ $re_host ]] || ! valid_port "$S_PORT" || ! valid_port "$S_BO_PORT"; then
    die "$SETTINGS is damaged: run vpn.sh setup again" # MUT-settings
  fi
}

# One value of a device file, read as data.
field() { sed -n "s/^$1=//p" "$2" | head -n 1; }
# Every device file, current and removed.
records() { local f; for f in "$DEVICES"/* "$REMOVED"/*; do [ -f "$f" ] && printf '%s\n' "$f"; done; return 0; }

lock() {
  exec 9> "$WG/gofast-vpn.lock" || die "cannot open the lock"
  flock -w 30 9 || die "another vpn.sh is running"
}

# wg0.conf from the settings and the device files. The firewall sits in raw PREROUTING: it runs before Docker rewrites the
# address of a published port, and exists at boot even before Docker's own chains.
render() {
  local f key address
  say "# Written by vpn.sh: do not edit. No private key here: PostUp loads it from its own file."
  say "[Interface]"
  say "Address = $S_ADDRESS/24"
  say "ListenPort = $S_PORT"
  say "PostUp = wg set %i private-key $KEY"
  say "PostUp = iptables -t raw -N $CHAIN 2>/dev/null || iptables -t raw -F $CHAIN"
  # From the VPN: the back office's port and a ping, then nothing.
  say "PostUp = iptables -t raw -A $CHAIN -i %i -d $S_ADDRESS -p tcp --dport $S_BO_PORT -j RETURN" # MUT-allowbo
  say "PostUp = iptables -t raw -A $CHAIN -i %i -d $S_ADDRESS -p icmp --icmp-type echo-request -j RETURN"
  say "PostUp = iptables -t raw -A $CHAIN -i %i -j DROP" # MUT-dropwg
  # A container's answer to the server itself comes in on a Docker bridge with the VPN address as its destination (the
  # deploy's probe of that address): without these two lines the next one would eat it.
  say "PostUp = iptables -t raw -A $CHAIN -i br-+ -d $S_ADDRESS -j RETURN" # MUT-bridge
  say "PostUp = iptables -t raw -A $CHAIN -i docker0 -d $S_ADDRESS -j RETURN"
  # From anywhere else but the server itself, the VPN address does not exist: a neighbour on the hoster's network gets nothing.
  say "PostUp = iptables -t raw -A $CHAIN ! -i lo -d $S_ADDRESS -j DROP" # MUT-dropother
  say "PostUp = iptables -t raw -C PREROUTING -j $CHAIN 2>/dev/null || iptables -t raw -I PREROUTING -j $CHAIN" # MUT-hook
  say "PostDown = iptables -t raw -D PREROUTING -j $CHAIN 2>/dev/null || true"
  say "PostDown = iptables -t raw -F $CHAIN 2>/dev/null && iptables -t raw -X $CHAIN 2>/dev/null || true"
  for f in "$DEVICES"/*; do
    [ -f "$f" ] || continue
    key=$(field PUBLIC_KEY "$f"); address=$(field ADDRESS "$f")
    # One damaged file would stop the interface for everyone at the next start.
    if ! [[ "$key" =~ $re_key && "$address" =~ $re_ipv4 ]]; then
      printf '%s\n' "!! $f is damaged: run vpn.sh remove ${f##*/} (it also cuts the device if it is connected), then add the device again with a new key" >&2
      return 1 # MUT-devicefile
    fi
    say ""
    say "[Peer]"
    say "# ${f##*/}"
    say "PublicKey = $key"
    say "AllowedIPs = $address/32"
  done
}
# Replaces wg0.conf in one move. Returns 0 when its content changed, 1 when it is the same, 2 when it could not be written (the old
# file is kept). Every step is checked by hand: `set -e` is off in a function whose result is tested.
write_conf() {
  local text
  text=$(render) || return 2
  if [ -f "$CONF" ] && [ "$(cat "$CONF")" = "$text" ]; then return 1; fi
  { printf '%s\n' "$text" > "$CONF.new" && chmod 600 "$CONF.new" && mv "$CONF.new" "$CONF"; } || { rm -f "$CONF.new"; return 2; }
}
# The same, for callers that only need to know whether the file is right now.
save_conf() { local rc=0; write_conf || rc=$?; [ "$rc" != 2 ]; } # MUT-saveconf

# --- check --------------------------------------------------------------------------------------------------------------------
fail=0
check() { if eval "$2" > /dev/null 2>&1; then echo "  ok   $1"; else echo "  FAIL $1"; fail=1; fi; }
rule() { iptables -t raw -C "$CHAIN" "$@"; }
run_check() {
  need_settings
  log "Check"
  fail=0
  check "server key only root can read" "[ \"\$(stat -c %a '$KEY')\" = 600 ]"
  check "wg0.conf only root can read, no private key in it" "[ \"\$(stat -c %a '$CONF')\" = 600 ] && ! grep -qi '^PrivateKey' '$CONF'"
  check "ip_nonlocal_bind is 1 (Docker can publish while the VPN is down)" "[ \"\$(cat '$NONLOCAL')\" = 1 ]"
  check "port $S_PORT is reserved for WireGuard" "tr ',' '\\n' < '$RESERVED' | awk -F- -v p='$S_PORT' '\$1 <= p + 0 && p + 0 <= (NF > 1 ? \$2 : \$1) { f = 1 } END { exit !f }'" # MUT-reservecheck
  check "wg-quick@wg0 starts at boot" "systemctl is-enabled wg-quick@wg0"
  check "wg0 is up with the server's key" "[ \"\$(wg show wg0 public-key)\" = \"\$(cat '$PUB')\" ]"
  check "firewall allows $S_PORT/udp" "ufw status | grep -E '^$S_PORT/udp +ALLOW'"
  check "firewall chain is in raw PREROUTING" "iptables -t raw -C PREROUTING -j $CHAIN"
  check "from the VPN, the back office's port is open" "rule -i wg0 -d $S_ADDRESS -p tcp --dport $S_BO_PORT -j RETURN"
  check "from the VPN, everything else is dropped" "rule -i wg0 -j DROP"
  check "the VPN address is closed to other networks" "rule ! -i lo -d $S_ADDRESS -j DROP"
  [ "$fail" -eq 0 ]
}

# --- setup --------------------------------------------------------------------------------------------------------------------
setup() {
  local address endpoint port bo_port marked=0 rc=0 pending="$WG/gofast-vpn.restart" f had reserved tries=1
  need_root
  # Every value is checked before anything changes. A port not given keeps the stored one.
  read_settings || true
  address="${VPN_ADDRESS:-}"
  endpoint="${VPN_ENDPOINT:-}"
  port="${VPN_PORT:-${S_PORT:-51820}}"
  bo_port="${BACKOFFICE_PORT:-${S_BO_PORT:-18444}}"
  [[ "$address" =~ $re_address ]] || die "VPN_ADDRESS is required: the server's WireGuard address, 10.x.y.1" # MUT-address
  [[ "$endpoint" =~ $re_ipv4 || "$endpoint" =~ $re_host ]] || die "VPN_ENDPOINT is required: the server's public host name or IPv4, no scheme, no port" # MUT-endpoint
  valid_port "$port" || die "VPN_PORT must be a port number"
  valid_port "$bo_port" || die "BACKOFFICE_PORT must be a port number"
  case "$bo_port" in 80 | 443 | 8443 | 8444) die "BACKOFFICE_PORT cannot be 80, 443, 8443 or 8444" ;; esac # MUT-boport
  # Read from the devices themselves: the stored settings may be the damaged file this run repairs.
  for f in "$DEVICES"/*; do
    [ -f "$f" ] || continue
    had=$(field ADDRESS "$f")
    # A damaged address is not a change of address: render names that file.
    if [[ "$had" =~ $re_ipv4 && "${had%.*}" != "${address%.1}" ]]; then
      die "VPN_ADDRESS cannot change while devices exist (vpn.sh list): remove them first" # MUT-change
    fi
  done

  log "Packages"
  if ! command -v wg > /dev/null 2>&1 || ! command -v wg-quick > /dev/null 2>&1 || ! command -v iptables > /dev/null 2>&1; then
    DEBIAN_FRONTEND=noninteractive apt-get update -q
    DEBIAN_FRONTEND=noninteractive apt-get install -y -q wireguard-tools iptables
  fi

  log "Server key and settings"
  mkdir -p "$WG" "$DEVICES" "$REMOVED" "${SYSCTL%/*}"
  chmod 700 "$WG" "$DEVICES" "$REMOVED"
  lock
  if [ ! -s "$KEY" ]; then # MUT-keepkey
    wg genkey > "$KEY.new"
    chmod 600 "$KEY.new"
    mv "$KEY.new" "$KEY"
  fi
  chmod 600 "$KEY"
  wg pubkey < "$KEY" > "$PUB"
  chmod 644 "$PUB"
  # An interface that runs the old file needs a restart. The mark is set before the settings or wg0.conf change and goes only after the restart, so
  # a run that stops anywhere in between is made good by the next one.
  if [ -f "$CONF" ] && [ ! -e "$pending" ]; then
    marked=1
    : > "$pending" # MUT-restart
  fi
  printf 'VPN_ADDRESS=%s\nVPN_ENDPOINT=%s\nVPN_PORT=%s\nBACKOFFICE_PORT=%s\n' "$address" "$endpoint" "$port" "$bo_port" > "$SETTINGS.new"
  mv "$SETTINGS.new" "$SETTINGS"
  S_ADDRESS=$address S_ENDPOINT=$endpoint S_PORT=$port S_BO_PORT=$bo_port

  log "Docker may publish on the VPN address while WireGuard is down; no program is given the WireGuard port by chance"
  say "net.ipv4.ip_nonlocal_bind = 1" > "$SYSCTL" # MUT-sysctl
  # The kernel lends ports 32768 to 60999 to any program that asks for one: one that holds $port would keep wg0 down, also after a restart.
  # What the machine already reserves is kept.
  reserved=$(cat "$RESERVED" 2> /dev/null || true)
  case ",$reserved," in *",$port,"*) ;; *) reserved="${reserved:+$reserved,}$port" ;; esac # MUT-reservekeep
  say "net.ipv4.ip_local_reserved_ports = $reserved" >> "$SYSCTL" # MUT-reserve
  chmod 644 "$SYSCTL"
  sysctl -q -p "$SYSCTL"

  log "WireGuard interface wg0"
  write_conf || rc=$?
  [ "$rc" != 2 ] || die "cannot write $CONF" # the mark stays: the next command that writes the file may not be a setup
  if [ "$rc" = 1 ] && [ "$marked" = 1 ]; then rm -f "$pending"; fi # nothing changed
  log "Firewall: the WireGuard port only (the back office's port is never opened)"
  ufw allow "$port/udp"
  # 9 is the lock: nothing that starts here may keep it. A program that was given the port before it was reserved soon gives it back.
  until systemctl enable --now wg-quick@wg0 9>&-; do
    [ "$tries" -lt 5 ] || die "wg0 does not start: see journalctl -u wg-quick@wg0, and ss -lunp for who holds port $port" # MUT-tries
    tries=$((tries + 1))
    sleep 2
  done
  if [ -e "$pending" ]; then
    systemctl restart wg-quick@wg0 9>&-
    rm -f "$pending"
  fi
  run_check || die "a check failed, see above"

  f=${address%.1}
  say ""
  say "Put these lines in staging.env (BACKOFFICE_DOMAIN: a name that resolves to $address, in DNS or the hosts file), then deploy:"
  say "VPN_ADDRESS=$address"
  say "VPN_SUBNET=$f.0/24"
  say "BACKOFFICE_DOMAIN=<the back office's name>:$bo_port"
  say "BACKOFFICE_PORT=$bo_port"
}

# --- devices ------------------------------------------------------------------------------------------------------------------
add() { # name public-key
  local name=$1 key=$2 f n max=1 address
  need_root
  need_settings
  [[ "$name" =~ $re_name ]] || die "name: lowercase letters, digits and -, 40 at most (<login>-<device>)" # MUT-name
  [[ "$key" =~ $re_key ]] || die "not a WireGuard public key (44 characters ending in =)" # MUT-key
  [ "$key" != "$(cat "$PUB")" ] || die "that is the server's own public key: paste the device's" # MUT-serverkey
  [ "$key" != "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" ] || die "an all-zero key is not a key" # MUT-zerokey
  lock
  [ ! -e "$DEVICES/$name" ] || die "there is already a device named $name (remove it first)" # MUT-samename
  while IFS= read -r f; do
    [ "$(field PUBLIC_KEY "$f")" != "$key" ] || die "that key is or was already used (${f##*/}): make a new one on the device" # MUT-samekey
    # The highest address ever given, removed devices included, so an old log line names one device.
    n=$(field ADDRESS "$f"); n=${n##*.} # MUT-reuse
    [[ "$n" =~ ^[0-9]+$ ]] || continue
    if [ "$n" -gt "$max" ]; then max=$n; fi
  done < <(records)
  [ "$max" -lt 254 ] || die "no address left in ${S_ADDRESS%.1}.0/24"
  address="${S_ADDRESS%.1}.$((max + 1))"
  printf 'PUBLIC_KEY=%s\nADDRESS=%s\n' "$key" "$address" > "$WG/device.new" || die "cannot write the device file: nothing added"
  mv "$WG/device.new" "$DEVICES/$name"
  save_conf || { rm -f "$DEVICES/$name"; die "cannot write $CONF: nothing added"; } # MUT-addconf
  trace "add name=$name address=$address key=$key"
  if up; then
    # Never `wg syncconf`: a config without PrivateKey would clear the server's key.
    wg set wg0 peer "$key" allowed-ips "$address/32" || die "$name is recorded but NOT active: run systemctl restart wg-quick@wg0" # MUT-addlive
  fi
  say "Added $name. In the WireGuard app on the device, keep the PrivateKey line already there and add:"
  say ""
  say "[Interface]"
  say "Address = $address/32"
  say ""
  say "[Peer]"
  say "PublicKey = $(cat "$PUB")"
  say "Endpoint = $S_ENDPOINT:$S_PORT"
  say "AllowedIPs = $S_ADDRESS/32"
}

trace() { logger -t gofast-vpn "$1 by=${SUDO_USER:-root}" || say "warning: not written to the system log: $1"; }

peer_line() { # name field: that device's value in wg0.conf
  sed -n "/^# $1\$/,/^AllowedIPs = /s/^$2 = //p" "$CONF" 2> /dev/null || true # no wg0.conf: nothing to read, the removal goes on # MUT-noconf
}

cut_live() { # public key
  wg set wg0 peer "$1" remove
}

remove() { # name
  local name=$1 f key address found=0 bad=0 kept=0
  need_root
  need_settings
  [[ "$name" =~ $re_name ]] || die "invalid name: $name"
  lock
  if [ -f "$DEVICES/$name" ]; then
    key=$(field PUBLIC_KEY "$DEVICES/$name")
    address=$(field ADDRESS "$DEVICES/$name")
    # A damaged file: wg0.conf still holds what the interface runs. The record is repaired, so its address is not given again.
    if ! [[ "$key" =~ $re_key && "$address" =~ $re_ipv4 ]]; then
      [[ "$key" =~ $re_key ]] || key=$(peer_line "$name" PublicKey) # MUT-recover
      [[ "$address" =~ $re_ipv4 ]] || address=$(peer_line "$name" AllowedIPs) # MUT-recoveraddress
      address=${address%/32}
      { printf 'PUBLIC_KEY=%s\nADDRESS=%s\n' "$key" "$address" > "$WG/device.new" && mv "$WG/device.new" "$DEVICES/$name"; } || kept=1
    fi
    # The connection first: nothing that fails below may keep it alive.
    if up; then
      cut_live "$key" || bad=1
    fi
    # A record that could not be repaired stays where it is: moved, its address would be lost and given again.
    if [ "$kept" = 0 ]; then # MUT-keptrecord
      mkdir -p "$REMOVED" || kept=1
      mv "$DEVICES/$name" "$REMOVED/$name.${address##*.}" || kept=1 # MUT-keeprecord
    fi
    save_conf || kept=1 # MUT-rerender
    trace "remove name=$name address=$address key=$key"
  else
    # Run again after a failure: cut the removed keys of that name once more.
    for f in "$REMOVED/$name".*; do
      [ -f "$f" ] || continue
      found=1
      if up; then cut_live "$(field PUBLIC_KEY "$f")" || bad=1; fi
    done
    [ "$found" = 1 ] || die "no device named $name (vpn.sh list)"
    save_conf || kept=1
  fi
  if [ "$kept" != 0 ]; then
    printf '%s\n' "!! $name is still in $CONF and WOULD COME BACK at the next start: correct the cause shown above (a damaged device file, a full disk), then run vpn.sh remove $name again" >&2
    [ "$bad" != 0 ] || exit 1 # MUT-kept
  fi
  if [ "$bad" != 0 ]; then
    printf '%s\n' "!! $name IS STILL CONNECTED: wg could not remove it. Run now: systemctl restart wg-quick@wg0" >&2
    exit 1 # MUT-failclosed
  fi
  say "Removed $name: its key no longer connects."
}

list() {
  local f name key shakes="" t
  need_root
  need_settings
  if up; then shakes=$(wg show wg0 latest-handshakes) || die "cannot read wg0"; fi
  for f in "$DEVICES"/*; do
    [ -f "$f" ] || continue
    name=${f##*/}
    key=$(field PUBLIC_KEY "$f")
    if ! up; then t="interface down"
    else
      t=$(printf '%s\n' "$shakes" | awk -v k="$key" '$1 == k { print $2 }')
      if [ -z "$t" ] || [ "$t" = 0 ]; then t=never; else t=$(date -u -d "@$t" '+%Y-%m-%d %H:%M UTC'); fi
    fi
    say "$name  $(field ADDRESS "$f")  last handshake: $t"
  done
}

case "${1:-}" in
  setup) [ $# -eq 1 ] || usage; setup ;;
  add) [ $# -eq 3 ] || usage; add "$2" "$3" ;;
  remove) [ $# -eq 2 ] || usage; remove "$2" ;;
  list) [ $# -eq 1 ] || usage; list ;;
  check) [ $# -eq 1 ] || usage; need_root; run_check || exit 1 ;;
  *) usage ;;
esac
