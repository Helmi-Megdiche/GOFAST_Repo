#!/usr/bin/env bash
# Shared by backup.sh and restore-test.sh (H1, #235). Sourced, never run. Needs ROOT (GOFAST_ROOT, default /opt/gofast).

ROOT="${GOFAST_ROOT:-/opt/gofast}"
SEC="$ROOT/secrets"
REPO="$ROOT/repo"
PROJECT="gofast" # the running staging project (name: in compose.yaml); the restore test must never use it

# Read restic.env as data (never sourced). Only these keys are taken. Refuses unless root-owned (the caller's uid) and mode 600.
load_restic_env() {
  local f="$SEC/restic.env" line k v
  # The environment of the caller (a shell, a unit, a CI job) never decides where this runs: the three guard values
  # come from restic.env only.
  unset GOFAST_ENV STAGING_HOST STAGING_DOMAIN # MUT-inherit
  [ -f "$f" ] || { echo "refused: $f is missing" >&2; return 1; }
  [ "$(stat -c '%a' "$f")" = 600 ] || { echo "refused: $f must be mode 600" >&2; return 1; } # MUT-mode
  [ "$(stat -c '%u' "$f")" = "$(id -u)" ] || { echo "refused: $f must belong to the user running this script (root)" >&2; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    k=${line%%=*}; v=${line#*=}
    case "$k" in
      RESTIC_REPOSITORY|RESTIC_PASSWORD_COMMAND|GOFAST_ENV|STAGING_HOST|STAGING_DOMAIN) export "$k=$v" ;;
    esac
  done < "$f"
  [ -n "${RESTIC_REPOSITORY:-}" ] || { echo "refused: RESTIC_REPOSITORY is not set in restic.env" >&2; return 1; }
  [ -n "${RESTIC_PASSWORD_COMMAND:-}" ] || { echo "refused: RESTIC_PASSWORD_COMMAND is not set in restic.env" >&2; return 1; }
  return 0
}

# docker compose against the running staging stack (same files and env file as deploy.sh). No host port is used.
# -p is explicit: an exported COMPOSE_PROJECT_NAME must not aim these scripts at another project.
gcompose() {
  docker compose -p "$PROJECT" --project-directory "$REPO/infra/compose" \
    -f "$REPO/infra/compose/compose.yaml" -f "$REPO/infra/compose/compose.staging.yaml" \
    --env-file "$SEC/staging.env" "$@"
}

# One line per base table of the schemas core and gestion: "<schema>.<table><TAB><exact row count>", sorted.
# shellcheck disable=SC2034  # used by backup.sh and restore-test.sh, which source this file
COUNTS_SQL="select t.table_schema || '.' || t.table_name,
  (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', t.table_schema, t.table_name), false, true, '')))[1]::text
  from information_schema.tables t
  where t.table_schema in ('core', 'gestion') and t.table_type = 'BASE TABLE' order by 1"
