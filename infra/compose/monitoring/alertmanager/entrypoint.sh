#!/bin/sh
# WC8: writes Alertmanager's configuration from the environment, then starts it. The mail password goes to a file of the container's
# memory (/tmp), never to an argument. infra/servers/deploy.sh checks the settings first; this refuses what would break the YAML.
set -eu
umask 077
conf=/tmp/alertmanager.yml
bad() { echo "alertmanager: $1" >&2; exit 1; }
nl='
'
for v in "${ALERT_EMAIL_TO:-}" "${ALERT_EMAIL_FROM:-}" "${ALERT_SMTP_HOST:-}" "${ALERT_SMTP_USER:-}"; do
  case "$v" in *"'"* | *"$nl"*) bad "an ALERT_* setting holds a quote or a new line" ;; esac
done
mail=""
[ -z "${ALERT_EMAIL_TO:-}" ] || mail=1
if [ -n "$mail" ]; then
  [ -n "${ALERT_EMAIL_FROM:-}" ] && [ -n "${ALERT_SMTP_HOST:-}" ] && [ -n "${ALERT_SMTP_USER:-}" ] && [ -n "${ALERT_SMTP_PASSWORD:-}" ] ||
    bad "the five ALERT_* e-mail settings go together"
  printf '%s' "$ALERT_SMTP_PASSWORD" > /tmp/smtp-password
fi
[ -z "${ALERT_WATCHDOG_URL:-}" ] || printf '%s' "$ALERT_WATCHDOG_URL" > /tmp/watchdog-url
mailto() { # true|false: whether the end of an alert is told too
  [ -z "$mail" ] || cat << EOF
    email_configs:
      - to: '$ALERT_EMAIL_TO'
        send_resolved: $1
        headers: { Subject: '{{ template "gofast.subject" . }}' }
        html: '{{ template "gofast.html" . }}'
        text: '{{ template "gofast.text" . }}'
EOF
}
{
  echo "templates: ['/etc/gofast/mail.tmpl']"
  # The encryption of the connection stays required (Alertmanager's default): the password never travels in clear.
  [ -z "$mail" ] || cat << EOF
global:
  smtp_smarthost: '$ALERT_SMTP_HOST'
  smtp_from: '$ALERT_EMAIL_FROM'
  smtp_auth_username: '$ALERT_SMTP_USER'
  smtp_auth_password_file: /tmp/smtp-password
EOF
  # PROVISIONAL: 30 s to gather what falls together, a reminder every 12 h while it lasts, the watchdog's call every 5 min (in practice 6: groups are looked at once a minute).
  cat << EOF
route:
  receiver: team
  group_by: [alertname, service]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 12h
  routes:
    - receiver: watchdog
      matchers: ['alertname = "Watchdog"']
      group_wait: 0s
      group_interval: 1m
      repeat_interval: 5m
    # The error tracker (#32): one e-mail per new error, none again while it lasts and none when it is forgotten.
    - receiver: errors
      matchers: ['alertname = "NewError"']
      group_by: [alertname, error]
      repeat_interval: 336h
inhibit_rules:
  - source_matchers: ['alertname = "DiskAlmostFull"']
    target_matchers: ['alertname = "DiskFilling"']
receivers:
  - name: watchdog
EOF
  [ -z "${ALERT_WATCHDOG_URL:-}" ] || cat << EOF
    webhook_configs:
      - url_file: /tmp/watchdog-url
        send_resolved: false
EOF
  echo "  - name: team"
  mailto true
  echo "  - name: errors"
  mailto false
} > "$conf"
# Alertmanager forgets what it has sent after data.retention (5 days unless said), whatever repeat_interval says: it must be the longer one.
exec /bin/alertmanager --config.file="$conf" --storage.path=/alertmanager --data.retention=720h --cluster.listen-address= --log.level=warn "$@"
