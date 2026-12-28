#!/usr/bin/env bash
# shellcheck disable=SC2016  # the single-quoted sed programs and grep pattern contain a literal $ on purpose
# Tests for .github/scripts/changes.sh (#114). Shell only, no dependencies: run `bash .github/scripts/changes.test.sh`.
# RV-12: a table of file lists with the three expected outputs, every rule and every pattern in a list has a case,
# and the suite is also run against broken copies of the script ("twins"). Each twin MUST make it fail.
# Fake file names only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="${CHANGES_SH:-$HERE/changes.sh}"
case "$REAL" in /*) ;; *) REAL="$PWD/$REAL" ;; esac # the tier cases run from another folder
# The tier reads BASE_SHA and a git repository: nothing inherited may change a result.
unset BASE_SHA GIT_DIR GIT_WORK_TREE
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
nl=$'\n'

fail=0; pass=0; FIRST_FAIL=0
# expect <script> <name> <expected "code api web smoke"> <file list, one per line>. Counts into pass/fail.
# A fifth line high=true|false must follow, and nothing after it; its value is checked by tier (below).
expect() {
  local script="$1" name="$2" want="$3" files="$4" got
  got=$(printf '%s' "$files" | bash "$script" 2> /dev/null | tr '\n' ' ')
  got=${got% }
  # The output is exactly five lines, in this order: code=, api=, web=, smoke=, high=.
  local c=${want%% *} rest=${want#* }; local a=${rest%% *}; rest=${rest#* }; local w=${rest%% *} sm=${rest#* }
  local exp="code=$c api=$a web=$w smoke=$sm"
  if [ "$got" = "$exp high=true" ] || [ "$got" = "$exp high=false" ]; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL $name: want [$exp] got [$got]"; fi
  return 0
}

# A small repository for the tier: the base commit holds the "existing" tests.
REPO="$TMP/repo"
OLD_TESTS=(
  apps/web/src/components/help/a.test.tsx apps/web/src/components/help/a.spec.tsx apps/web/src/components/help/e2e/a.ts
  apps/web/src/components/help/test/a.ts apps/web/src/components/help/tests/a.ts
  apps/backoffice/src/components/zones/a.test.tsx 'apps/web/src/app/[locale]/(site)/aide/a.test.tsx'
)
g() { git -C "$REPO" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null "$@"; }
git init -q "$REPO"
for t in "${OLD_TESTS[@]}"; do mkdir -p "$REPO/$(dirname "$t")"; echo x > "$REPO/$t"; done
g add -A; g commit -qm base
BASE=$(g rev-parse HEAD) || { echo "FAIL: no temp git repository"; exit 1; }
g rm -q apps/web/src/components/help/a.test.tsx; g commit -qm "delete a test" # deleted since the base

# tier <script> <name> <expected high> <file list> [BASE_SHA, default the temp repo's base]
tier() {
  local script="$1" name="$2" want="$3" files="$4" base="${5-$BASE}" got
  [ "$FIRST_FAIL" = 1 ] && [ "$fail" -gt 0 ] && return 0 # a twin only has to fail once
  got=$(cd "$REPO" && printf '%s' "$files" | BASE_SHA="$base" bash "$script" 2> /dev/null)
  got=${got#code=*"$nl"api=*"$nl"web=*"$nl"smoke=*"$nl"} # what follows the first four lines
  if [ "$got" = "high=$want" ]; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   tier: $name"
  else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL tier: $name: want [high=$want] got [$got]"; fi
  return 0
}

tier_cases() {
  local s="$1" T=true F=false p t
  local low='apps/web/src/components/help/x.tsx'
  tier "$s" "empty list"                 $T ""
  tier "$s" "quoted path"                $T "\"docs/caf\\303\\251.png\"$nl"
  tier "$s" "docs/spec/recette.md"       $F "docs/spec/recette.md$nl"
  tier "$s" "docs/spec is binding"       $T "docs/spec/regles.md$nl"
  # One case per low pattern.
  for p in docs/status.md README.md packages/i18n/AR-REVIEW.md \
    packages/i18n/src/messages/fr.json packages/i18n/src/messages/ar.json packages/i18n/src/messages/en.json \
    packages/ui/src/icons/x.tsx packages/ui/src/styles/x.css \
    'apps/web/src/app/[locale]/(site)/aide/page.tsx' 'apps/web/src/app/[locale]/(site)/installer/page.tsx' \
    'apps/web/src/app/[locale]/(site)/dev/ui/page.tsx' \
    apps/web/src/components/help/x.tsx apps/web/src/components/install/x.tsx \
    apps/backoffice/src/components/map/x.tsx; do
    tier "$s" "low: $p" $F "$p$nl"
  done
  # Near misses and everything else.
  for p in 'apps/backoffice/src/app/[locale]/(app)/zones/page.tsx' apps/backoffice/src/components/zones/x.tsx \
    apps/driver/src/x.tsx packages/domain/src/x.ts infra/servers/x.sh apps/backoffice/src/components/invoices/x.tsx 'apps/web/src/app/[locale]/(site)/legal/page.tsx' \
    'apps/web/src/app/l/(site)/aide/page.tsx' 'apps/web/src/app/[locale]/site/aide/page.tsx' \
    packages/ui/src/components/x.tsx packages/i18n/src/messages/de.json \
    apps/web/README.md REVIEW.md CLAUDE.md .github/CODEOWNERS .github/workflows/ci.yml .github/scripts/changes.sh \
    apps/api/src/x.ts packages/contract/openapi.yaml something.txt; do
    tier "$s" "high: $p" $T "$p$nl"
  done
  # OR over the files; a rename is listed as two paths.
  tier "$s" "low then high"              $T "$low${nl}apps/api/src/x.ts$nl"
  tier "$s" "high then low"              $T "apps/api/src/x.ts${nl}$low$nl"
  tier "$s" "low + low"                  $F "$low${nl}docs/status.md$nl"
  tier "$s" "rename out of a high path"  $T "apps/api/src/x.ts${nl}docs/x.ts$nl"
  # Tests that exist on the base: edited or deleted is high.
  for t in "${OLD_TESTS[@]}"; do tier "$s" "existing or deleted test: $t" $T "$t$nl"; done
  # New tests: nothing in the web and back-office apps, high anywhere else.
  for p in apps/web/src/new.test.ts apps/web/src/new.test.tsx apps/web/src/new.spec.ts apps/web/src/new.spec.tsx apps/web/e2e/new.ts \
    apps/backoffice/src/new.test.ts apps/backoffice/src/new.test.tsx apps/backoffice/src/new.spec.ts apps/backoffice/src/new.spec.tsx apps/backoffice/e2e/new.ts; do
    tier "$s" "new test: $p" $F "$p$nl"
  done
  for p in apps/api/test/new.int.test.ts apps/driver/e2e/new.spec.ts packages/domain/src/new.test.ts \
    packages/ui/src/icons/new.test.tsx docs/new.test.md \
    'apps/web/src/app/[locale]/(site)/legal/test/page.tsx' apps/backoffice/src/components/invoices/tests/x.tsx \
    apps/web/src/lib/session.test.d/auth.ts apps/web/src/middleware.spec.helpers.ts \
    apps/web/src/components/help/__tests__/x.tsx apps/web/src/components/help/__snapshots__/x.snap; do
    tier "$s" "new test: $p" $T "$p$nl"
  done
  # Without a usable base, a test cannot be called new.
  tier "$s" "BASE_SHA empty"             $T "apps/web/src/new.test.ts$nl" ""
  tier "$s" "BASE_SHA bogus"             $T "apps/web/src/new.test.ts$nl" 0000000000000000000000000000000000000000
}

suite() { # script -> sets pass/fail
  local s="$1"; pass=0; fail=0
  local T=true F=false
  if [ "$PART" = tier ]; then tier_cases "$s"; return; fi

  # --- The cases named in #114.
  expect "$s" "deploy.yml alone: nothing"                     "$F $F $F $F" ".github/workflows/deploy.yml$nl"
  expect "$s" "deploy.yml + ci.yml: everything"               "$T $T $T $T" ".github/workflows/deploy.yml${nl}.github/workflows/ci.yml$nl"
  expect "$s" "apps/api alone: no web"                        "$T $T $F $T" "apps/api/src/main.ts$nl"
  expect "$s" "apps/api + packages/domain: web too"           "$T $T $T $T" "apps/api/src/main.ts${nl}packages/domain/src/x.ts$nl"
  expect "$s" "apps/web alone: no api"                        "$T $F $T $T" "apps/web/src/app/page.tsx$nl"
  expect "$s" "docs alone: nothing"                           "$F $F $F $F" "docs/status.md$nl"
  expect "$s" "push event (no file list): everything"        "$T $T $T $T" ""

  # --- Rule 1, each pattern on a file no other rule would catch (docs/* and infra/* use non-Markdown files).
  expect "$s" "docs/* (non-md file)"                          "$F $F $F $F" "docs/ui/screen.png$nl"
  expect "$s" "infra/* (non-md file)"                         "$F $F $F $F" "infra/servers/deploy.sh$nl"
  expect "$s" "*.md at the root"                              "$F $F $F $F" "README.md$nl"
  expect "$s" "*.md inside an app"                            "$F $F $F $F" "apps/web/CLAUDE.md$nl"
  expect "$s" "Markdown inside apps/api follows the api rule" "$T $T $F $T" "apps/api/README.md$nl"
  expect "$s" "Markdown inside packages follows its rule"     "$T $T $T $T" "packages/i18n/AR-REVIEW.md$nl"

  # --- Rule 3, apps/api (never web), and the files next to it that are not under apps/api.
  expect "$s" "apps/api/package.json is api, not shared"      "$T $T $F $T" "apps/api/package.json$nl"
  expect "$s" "apps/api test file"                            "$T $T $F $T" "apps/api/test/x.int.test.ts$nl"

  # --- Rule 4, one case per pattern of the shared list (RV-12: loop over the list, not one sample).
  expect "$s" "shared: packages/*"                            "$T $T $T $T" "packages/ui/src/x.ts$nl"
  expect "$s" "shared: turbo.json"                            "$T $T $T $T" "turbo.json$nl"
  expect "$s" "shared: package.json"                          "$T $T $T $T" "package.json$nl"
  expect "$s" "shared: pnpm-lock.yaml"                        "$T $T $T $T" "pnpm-lock.yaml$nl"
  expect "$s" "shared: pnpm-workspace.yaml"                   "$T $T $T $T" "pnpm-workspace.yaml$nl"
  expect "$s" "shared: .node-version"                         "$T $T $T $T" ".node-version$nl"
  expect "$s" "shared: .github/workflows/ci.yml"              "$T $T $T $T" ".github/workflows/ci.yml$nl"
  expect "$s" "shared: .github/scripts/changes.sh"            "$T $T $T $T" ".github/scripts/changes.sh$nl"
  expect "$s" "shared: another workflow is not deploy.yml"    "$T $T $T $T" ".github/workflows/other.yml$nl"
  expect "$s" "package.json inside apps/web is not the root"  "$T $F $T $T" "apps/web/package.json$nl"

  # --- Rule 5, everything else is web code only.
  expect "$s" "apps/backoffice"                               "$T $F $F $T" "apps/backoffice/src/x.ts$nl"
  expect "$s" "apps/backoffice + apps/web: web too"           "$T $F $T $T" "apps/backoffice/src/x.ts${nl}apps/web/src/a.ts$nl"
  expect "$s" "Markdown inside apps/backoffice follows its rule" "$T $F $F $F" "apps/backoffice/README.md$nl"
  expect "$s" "apps/driver"                                   "$T $F $F $T" "apps/driver/src/x.ts$nl"
  expect "$s" "apps/driver + apps/web: web too"               "$T $F $T $T" "apps/driver/src/x.ts${nl}apps/web/src/a.ts$nl"
  expect "$s" "Markdown inside apps/driver follows its rule"  "$T $F $F $F" "apps/driver/CLAUDE.md$nl"
  expect "$s" "apps/client"                                   "$T $F $F $F" "apps/client/src/x.ts$nl"
  expect "$s" "apps/client + apps/web: web too"               "$T $F $T $T" "apps/client/src/x.ts${nl}apps/web/src/a.ts$nl"
  expect "$s" "Markdown inside apps/client follows its rule"  "$T $F $F $F" "apps/client/CLAUDE.md$nl"
  # packages/native is a package like the others: code=true, so the driver and the client e2e run.
  expect "$s" "packages/native"                               "$T $T $T $T" "packages/native/src/x.ts$nl"
  expect "$s" "unknown root file"                             "$T $F $T $F" "something.txt$nl"

  # --- OR across files (the strongest result per output wins, nothing is lost).
  expect "$s" "api + docs: docs add nothing"                  "$T $T $F $T" "docs/x.png${nl}apps/api/src/a.ts$nl"
  expect "$s" "deploy.yml + docs: still nothing"              "$F $F $F $F" ".github/workflows/deploy.yml${nl}docs/x.png$nl"
  expect "$s" "deploy.yml + apps/api: api only"               "$T $T $F $T" ".github/workflows/deploy.yml${nl}apps/api/src/a.ts$nl"
  expect "$s" "deploy.yml + apps/web: web only"               "$T $F $T $T" ".github/workflows/deploy.yml${nl}apps/web/src/a.ts$nl"
  expect "$s" "api + web: both"                               "$T $T $T $T" "apps/api/src/a.ts${nl}apps/web/src/a.ts$nl"
  expect "$s" "order does not matter (shared last)"           "$T $T $T $T" "docs/x.png${nl}apps/api/src/a.ts${nl}turbo.json$nl"
  expect "$s" "last line without a newline is read"           "$T $T $T $T" "docs/x.png${nl}turbo.json"
  expect "$s" "blank lines are ignored"                       "$F $F $F $F" "${nl}docs/x.png${nl}${nl}"
  # A path git quotes (spaces or non-ASCII) starts with a double quote and cannot be read: run everything (RV-26).
  expect "$s" "a quoted path runs everything"                 "$T $T $T $T" "\"docs/caf\\303\\251.png\"$nl"
  expect "$s" "a quoted path under apps/api keeps api"        "$T $T $T $T" "\"apps/api/\\303\\251.ts\"$nl"

  # --- Files that tests read are not "skip" files (#114 round 1, RV-26).
  expect "$s" "docs/spec is read by a unit test"              "$T $F $F $F" "docs/spec/technique-api.md$nl"
  expect "$s" "recette is read by the api int test"          "$T $T $F $F" "docs/spec/recette.md$nl"
  expect "$s" "CLAUDE.md is read by a unit test"              "$T $F $F $F" "CLAUDE.md$nl"
  expect "$s" "infra/data is read by an api int test"         "$T $T $F $F" "infra/data/zones/ATTRIBUTION.md$nl"
  expect "$s" "infra/data non-md file"                        "$T $T $F $F" "infra/data/zones/delegations.geojson$nl"
  expect "$s" "docs/ui stays skip"                            "$F $F $F $F" "docs/ui/README.md$nl"
  expect "$s" "infra/proof stays skip"                        "$F $F $F $F" "infra/proof/backup/backup.sh$nl"
  expect "$s" "a rename lists both paths: old api path counts" "$T $T $F $T" "docs/a.ts${nl}apps/api/a.ts$nl"


  # --- The full-stack smoke job (GH-183): apps/api, apps/web, the packages the web and api are built from, infra/compose
  # apps/backoffice, apps/driver and infra/docker. The client app, docs and the rest of infra do not start the stack.
  expect "$s" "smoke: apps/web file"                          "$T $F $T $T" "apps/web/src/app/page.tsx$nl"
  expect "$s" "smoke: Markdown in apps/web stays skip"        "$F $F $F $F" "apps/web/README.md$nl"
  expect "$s" "smoke: packages/contract"                      "$T $T $T $T" "packages/contract/openapi.yaml$nl"
  expect "$s" "smoke: packages/domain"                        "$T $T $T $T" "packages/domain/src/x.ts$nl"
  expect "$s" "smoke: infra/compose/compose.yaml"             "$F $F $F $T" "infra/compose/compose.yaml$nl"
  expect "$s" "smoke: the Caddyfile is read by a unit test"   "$T $F $F $T" "infra/compose/Caddyfile$nl"
  expect "$s" "smoke: infra/docker/web.Dockerfile"            "$F $F $F $T" "infra/docker/web.Dockerfile$nl"
  expect "$s" "smoke: infra/compose/README.md"                "$F $F $F $T" "infra/compose/README.md$nl"
  expect "$s" "smoke: infra/compose/smoke/ is read by a test" "$T $F $F $T" "infra/compose/smoke/sms-code.sh$nl"
  expect "$s" "smoke: infra/servers does not start it"        "$F $F $F $F" "infra/servers/deploy.sh$nl"
  expect "$s" "smoke: infra/servers/db-setup.sql is mounted by compose, read by an API test" "$T $T $F $T" "infra/servers/db-setup.sql$nl"
  for p in vpn.sh setup.sh offboard.sh test/vpn-net.test.sh; do
    expect "$s" "smoke: infra/servers/$p is rehearsed by the smoke job" "$F $F $F $T" "infra/servers/$p$nl"
  done
  expect "$s" "smoke: the VPN unit test does not start it"    "$F $F $F $F" "infra/servers/test/vpn.test.sh$nl"
  expect "$s" "smoke: root .dockerignore filters the build"   "$T $F $T $T" ".dockerignore$nl"
  expect "$s" "smoke: apps/backoffice starts it, no web shards" "$T $F $F $T" "apps/backoffice/src/x.ts$nl"
  expect "$s" "smoke: apps/driver starts it, no web shards" "$T $F $F $T" "apps/driver/src/x.ts$nl"
  expect "$s" "smoke: apps/client does not start it"         "$T $F $F $F" "apps/client/src/x.ts$nl"
  expect "$s" "smoke: docs does not start it"                 "$F $F $F $F" "docs/status.md$nl"
  expect "$s" "smoke: infra/compose + docs: infra decides"   "$F $F $F $T" "docs/status.md${nl}infra/compose/compose.yaml$nl"

  [ "$PART" = paths ] || tier_cases "$s"
  tripwire "$s"
}

# RV-26 tripwire: every file a test (or script) in apps/ or packages/ reads from docs/, infra/ or as Markdown must give
# code=true. The paths come from the source itself, so a new test that reads a skipped file fails here.
ROOT=$(cd "$HERE/../.." && pwd)
SQ=$'\''
LIT="[\"${SQ}\`][^\"${SQ}\`]*(\\.md|docs/|infra/)[^\"${SQ}\`]*[\"${SQ}\`]"
norm() { # normalise a/b/../c to a/c
  local IFS=/ seg out=() p=$1
  for seg in $p; do
    case "$seg" in
      "" | .) ;;
      ..) [ "${#out[@]}" -gt 0 ] && unset 'out[${#out[@]}-1]' ;;
      *) out+=("$seg") ;;
    esac
  done
  printf '%s' "${out[*]}"
}
read_paths() { # prints every repo-relative path a source file reads that the old filter would skip
  local f lit dir res
  while IFS= read -r f; do
    dir=$(dirname "${f#"$ROOT"/}")
    # String literals that mention ../, docs/, infra/ or end in .md; no spaces, no ${...}, no URLs.
    while IFS= read -r lit; do
      lit=${lit:1:${#lit}-2}
      case "$lit" in *" "* | *'${'* | *://* | "") continue ;; esac
      case "$lit" in docs/* | infra/*) res=$(norm "$lit") ;; *..*) res=$(norm "$dir/$lit") ;; *) continue ;; esac
      case "$res" in docs/* | infra/* | *.md) printf '%s|%s\n' "$res" "${f#"$ROOT"/}" ;; esac
    done < <(grep -vE '^[[:space:]]*(//|\*|/\*)' "$f" 2> /dev/null | grep -oE "$LIT") # comment lines are not reads
  done < <(find "$ROOT/apps" "$ROOT/packages" \( -name node_modules -o -name dist -o -name .next -o -name test-results \) -prune -o \
    -type f \( -name '*.ts' -o -name '*.tsx' -o -name '*.mjs' -o -name '*.js' \) -print)
}
TRIP_PATHS=$(read_paths | sort -u)
tripwire() {
  local s="$1" p reader out need
  # The tripwire must see the real reads (else it proves nothing): these two are known today.
  case "$TRIP_PATHS" in *docs/spec/technique-api.md*) ;; *) fail=$((fail + 1)); echo "  FAIL tripwire found no docs/spec read" ;; esac
  case "$TRIP_PATHS" in *infra/data/zones*) ;; *) fail=$((fail + 1)); echo "  FAIL tripwire found no infra/data read" ;; esac
  while IFS='|' read -r p reader; do
    [ -n "$p" ] || continue
    # The flag of the job that runs the reader: code for everything, and api for a reader under apps/api (api-int job).
    need="code=true"; case "$reader" in apps/api/*) need="code=true api=true" ;; esac
    # S5: the smoke tests run in the e2e-smoke job, so what they read must start it too.
    smokeneed=""; case "$reader" in apps/web/e2e-smoke/*) smokeneed=true ;; esac
    out=$(printf '%s\n' "$p" | bash "$s" 2> /dev/null | head -n 2 | tr '\n' ' ')
    out=${out% }
    if [ -n "$smokeneed" ]; then # the smoke flag too
      sm=$(printf '%s\n' "$p" | bash "$s" 2> /dev/null | grep '^smoke=') || sm=""
      [ "$sm" = "smoke=true" ] || out="$out ${sm:-smoke=missing}"
    fi
    case "$reader" in apps/api/*) ;; *) out=${out%% *} ;; esac
    if [ "$out" = "$need" ]; then pass=$((pass + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  ok   tripwire: $p (read by $reader)"
    else fail=$((fail + 1)); [ "${VERBOSE:-0}" = 1 ] && echo "  FAIL tripwire: $reader reads $p, needs [$need], the filter gives [$out]"; fi
  done <<< "$TRIP_PATHS"
}

echo "== changes.sh: the table"
PART=all
VERBOSE=1 suite "$REAL"
real_pass=$pass; real_fail=$fail
echo "   $real_pass ok, $real_fail failed"
[ "$real_fail" = 0 ] || { echo "FAIL: the real script does not pass its own table"; exit 1; }

echo "== twins (each broken copy must fail the table)"
# A twin is the real script with one marked line deleted ("drop") or with that line's action widened ("web").
twin() { # name, mode (drop|web), marker
  local name="$1" mode="$2" mark="$3" f="$TMP/twin-$1.sh"
  case "$mode" in
    drop) sed "/# MUT-$mark\$/d" "$REAL" > "$f" ;;
    web) sed "/# MUT-$mark\$/s/code=true; api=true; smoke=true ;;/code=true; api=true; web=true; smoke=true ;;/" "$REAL" > "$f" ;;
  esac
  if cmp -s "$f" "$REAL"; then echo "  BROKEN TWIN $name: the marker MUT-$mark was not found"; twins_bad=$((twins_bad + 1)); return; fi
  suite "$f"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $name fails ($fail cases)"
  else echo "  FAIL twin $name still passes"; twins_bad=$((twins_bad + 1)); fi
}
twins_bad=0
PART=paths # these twins break the CI rules: the tier cases add nothing to them
twin apis-back-in-web web  api       # apps/api/* put back into the web rule (the #114 twin)
twin no-deploy-line   drop deploy    # the deploy.yml line dropped (the #114 twin)
twin no-docs          drop docs
twin no-infra         drop infra
twin no-md            drop md
twin no-api           drop api
twin no-backoffice    drop backoffice
twin no-driver        drop driver
twin no-backoffice-md drop backofficemd
twin no-driver-md     drop drivermd
twin no-client        drop client
twin no-packages      drop packages
twin no-turbo         drop turbo
twin no-package-json  drop pkgjson
twin no-lock          drop lock
twin no-workspace     drop workspace
twin no-node-version  drop nodever
twin no-github        drop github
twin no-other         drop other
twin no-push          drop empty
# GH-183: the smoke rules. A dropped rule falls to infra/* (skip) or to the web-only fallback.
twin no-compose-smoke drop composesmoke
twin no-compose       drop compose
twin no-caddyfile     drop caddyfile
twin no-docker        drop docker
twin no-db-setup      drop dbsetup
twin no-dockerignore  drop dockerignore
twin no-web-app       drop webapp
twin no-vpn           drop vpn

# Twins for the round 1 holes (RV-26). The sed puts a skip rule back in front of the others / removes the quoted-path rule.
twin_sed() { # name, sed expression
  local f="$TMP/twin-$1.sh"
  sed "$2" "$REAL" > "$f"
  if cmp -s "$f" "$REAL"; then echo "  BROKEN TWIN $1: the sed did not change the script"; twins_bad=$((twins_bad + 1)); return; fi
  suite "$f"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 fails ($fail cases)"
  else echo "  FAIL twin $1 still passes"; twins_bad=$((twins_bad + 1)); fi
}
twin_sed docs-first-again   '/^  case "\$f" in$/a\    docs/*) ;;'
twin_sed infra-first-again  '/^  case "\$f" in$/a\    infra/*) ;;'
twin_sed md-first-again     '/^  case "\$f" in$/a\    *.md) ;;'
# GH-183: every rule that starts the smoke job, with the smoke output taken away (a rule that forgets it must fail).
for mark in quoted api backoffice driver packages composesmoke caddyfile compose docker dbsetup vpn dockerignore webapp turbo pkgjson lock workspace nodever github; do
  twin_sed "no-smoke-$mark" "/# MUT-$mark\$/s/ smoke=true//"
done
twin_sed no-smoke-on-empty '/# MUT-empty$/s/ smoke=true;//'

# ZC3: each file of that rule.
twin_sed no-vpn-script  '/# MUT-vpn$/s#infra/servers/vpn\.sh | ##'
twin_sed no-vpn-setup   '/# MUT-vpn$/s#infra/servers/setup\.sh | ##'
twin_sed no-vpn-offboard '/# MUT-vpn$/s#infra/servers/offboard\.sh | ##'
twin_sed no-vpn-nettest '/# MUT-vpn$/s# | infra/servers/test/vpn-net\.test\.sh##'
twin no-quoted-rule drop quoted
twin no-docs-spec   drop docsspec
twin no-claude-md   drop claudemd
twin no-infra-data  drop infradata
twin no-recette     drop recette
# S1 (round 2): the tripwire checks the job that runs the reader. infra/data without api would skip api-int.
twin_sed infra-data-without-api '/# MUT-infradata$/s/; api=true//'
twin_sed recette-without-api '/# MUT-recette$/s/; api=true//'
# The tier. A dropped low line falls to `*` (high); a high rule is also weakened to do nothing, since `*` would hide
# a dropped one.
PART=tier; FIRST_FAIL=1
for mark in tier-empty tier-tests tier-recette tier-spec tier-docs tier-readme tier-arreview tier-fr tier-ar tier-en tier-icons tier-styles tier-aide tier-installer tier-dev tier-help tier-install  tier-bomap tier-newweb tier-newbackoffice; do
  twin "no-$mark" drop "$mark"
done
for mark in tier-quoted tier-spec tier-nobase tier-oldtest tier-newother tier-other; do
  twin_sed "weak-$mark" "/# MUT-$mark\$/s/high=true/:/"
done
# Each pattern of the tests rule.
twin_sed tier-no-dot-test   '/# MUT-tier-tests$/s/\*\.test\.\* | //'
twin_sed tier-no-dot-spec   '/# MUT-tier-tests$/s/\*\.spec\.\* | //'
twin_sed tier-no-e2e        '/# MUT-tier-tests$/s/ \*\/e2e\/\* |//'
twin_sed tier-no-test-dir   '/# MUT-tier-tests$/s/ \*\/test\/\* |//'
twin_sed tier-no-tests-dir  '/# MUT-tier-tests$/s/ | \*\/tests\/\*//'
twin_sed tier-no-tests-dunder    '/# MUT-tier-tests$/s/ | \*\/__tests__\/\*//'
twin_sed tier-no-snapshots       '/# MUT-tier-tests$/s/ | \*\/__snapshots__\/\*//'
# Each pattern of the two new-test rules.
for app in web backoffice; do
  twin_sed "tier-new-$app-e2e"  "/# MUT-tier-new$app\$/s#apps/$app/e2e/\* | ##"
  for ext in test.ts test.tsx spec.ts spec.tsx; do
    twin_sed "tier-new-$app-$ext" "/# MUT-tier-new$app\$/s# | apps/$app/\*\.${ext/./\\.}\([ )]\)#\1#"
  done
done
# Order, OR over the files, and the shape of the output.
twin_sed tier-low-before-tests '/# MUT-tier-quoted$/a\    apps/web/src/components/help/*) ;;'
twin_sed tier-last-file-wins   '/# MUT-tier-help$/s/) ;;/) high=false ;;/'
twin_sed tier-no-fifth-line    "s/\\\\nhigh=%s//; s/ \"\$high\"\$//"
twin_sed tier-sixth-line       '$a\echo extra'

# B1: the diff in ci.yml must list a renamed file under both paths. The checker is run on the real ci.yml and on a copy
# without the flag, which must fail.
CI="${CI_YML:-$HERE/../workflows/ci.yml}"
ci_has_no_renames() { grep -qE 'git diff --name-only --no-renames "\$BASE_SHA" HEAD' "$1"; }
echo "== ci.yml lists renames as two paths"
if ci_has_no_renames "$CI"; then echo "  ok   ci.yml diff uses --no-renames"; else echo "  FAIL ci.yml diff has no --no-renames"; exit 1; fi
sed 's/ --no-renames//' "$CI" > "$TMP/ci-twin.yml"
if ci_has_no_renames "$TMP/ci-twin.yml"; then echo "  FAIL twin ci-without-no-renames still passes"; twins_bad=$((twins_bad + 1))
else echo "  ok   twin ci-without-no-renames fails"; fi

if [ "$twins_bad" != 0 ]; then echo "FAIL: $twins_bad twin(s) did not fail"; exit 1; fi
echo "all good: $real_pass cases, every twin failed as required"
