#!/bin/sh
# Caddy image entrypoint (H1, GH-235). Refuses to start unless WAF_ENGINE is exactly Off, DetectionOnly or On, so a
# typo ("on", an empty value, a missing line in the env file) never starts a Caddy with the WAF silently off.
# Then hands over to the command (the image's CMD: caddy run ...).
case "${WAF_ENGINE-}" in
  Off | DetectionOnly | On) ;;
  *)
    echo "caddy: WAF_ENGINE must be Off, DetectionOnly or On (got: '${WAF_ENGINE-}'): refusing to start" >&2
    exit 64
    ;;
esac
# ZC3: VPN_SUBNET is who the back office answers on the VPN site. Set at all (even empty), it must be one WireGuard /24: a typo must
# not open the site to a wider range. The line count refuses a value with a newline, which grep would check line by line.
if [ "${VPN_SUBNET+set}" = set ]; then
  o='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  if [ "$(printf '%s\n' "$VPN_SUBNET" | wc -l)" -ne 1 ] || ! printf '%s\n' "$VPN_SUBNET" | grep -Eqx "10\.$o\.$o\.0/24"; then
    echo "caddy: VPN_SUBNET must be 10.x.y.0/24 (got: '$VPN_SUBNET'): refusing to start" >&2
    exit 64
  fi
fi
# LIV-01: STAGING_DRIVER_APP chooses the staging wall of the driver host. Set at all (even empty), it must be closed or open.
if [ "${STAGING_DRIVER_APP+set}" = set ]; then
  case "$STAGING_DRIVER_APP" in
    closed | open) ;;
    *)
      echo "caddy: STAGING_DRIVER_APP must be closed or open (got: '$STAGING_DRIVER_APP'): refusing to start" >&2
      exit 64
      ;;
  esac
fi
# APP-01: STAGING_CLIENT_PASS opens the staging wall of the website host to the customer app. Empty or unset is closed; else exactly
# 64 lowercase hex characters on one line. The value is a secret: the message never holds it.
if [ -n "${STAGING_CLIENT_PASS-}" ]; then
  if [ "$(printf '%s\n' "$STAGING_CLIENT_PASS" | wc -l)" -ne 1 ] || ! printf '%s\n' "$STAGING_CLIENT_PASS" | grep -Eqx '[0-9a-f]{64}'; then
    echo "caddy: STAGING_CLIENT_PASS must be empty or 64 lowercase hex characters (openssl rand -hex 32): refusing to start" >&2
    exit 64
  fi
fi
exec "$@"
