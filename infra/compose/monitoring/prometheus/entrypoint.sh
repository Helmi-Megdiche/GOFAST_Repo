#!/bin/sh
# WC8: starts Prometheus. The public addresses are not in the repo, so the file of their probes is written here, at each start: only when
# Caddy asks for real certificates (PUBLIC_TLS=acme). Caddy's own certificate lives a few hours and is not one to watch.
set -eu
out=/tmp/public.json
printf '[]\n' > "$out"
if [ "${PUBLIC_TLS:-}" = acme ]; then
  list=""
  for host in ${PUBLIC_HOSTS:-}; do
    case "$host" in *[!a-z0-9.-]*) echo "a public host name is invalid" >&2; exit 1 ;; esac
    list="$list${list:+,}{\"targets\":[\"https://caddy/\"],\"labels\":{\"host\":\"$host\"}}"
  done
  printf '[%s]\n' "$list" > "$out"
fi
# PROVISIONAL: 15 days or 2 GB of figures, whichever comes first.
exec /bin/prometheus --config.file=/etc/gofast/prometheus.yml --storage.tsdb.path=/prometheus \
  --storage.tsdb.retention.time=15d --storage.tsdb.retention.size=2GB --web.listen-address=0.0.0.0:9090 --log.level=warn "$@"
