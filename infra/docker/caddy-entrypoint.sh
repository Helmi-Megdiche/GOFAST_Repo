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
exec "$@"
