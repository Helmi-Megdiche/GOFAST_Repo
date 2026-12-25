#!/usr/bin/env bash
# The decision behind the "E2E (Playwright, axe-core)" check (#114). Inputs, as environment variables:
#   CODE, WEB    outputs of the `changes` job (.github/scripts/changes.sh)
#   SHARDS, API, BACKOFFICE, DRIVER, CLIENT  results of the `e2e-shard`, `e2e-api`, `e2e-backoffice` (GH-25), `e2e-driver` (GH-49) and
#                `e2e-client` (APP-01) jobs (success, failure, cancelled, skipped)
#   PRIOR        "true" when this tree already passed e2e on its pull request (push to main)
#   GITHUB_OUTPUT  gets `record=true` when all five jobs really ran and passed, else `record=false` (#179). Only then may ci.yml keep the
#                tree as "passed e2e", which lets the push to main skip them all. A skipped job, whatever the reason, is not a pass.
# Exit 0 = green, 1 = red. A job counts as fine only when it succeeded, or was skipped for a reason that is
# written here; every other status (failure, cancelled, an unexpected skip, an empty value) is red.
# Tested, with broken copies that must fail, by .github/scripts/e2e-verdict.test.sh.
set -uo pipefail

CODE="${CODE-}"; WEB="${WEB-}"; SHARDS="${SHARDS-}"; API="${API-}"; BACKOFFICE="${BACKOFFICE-}"; DRIVER="${DRIVER-}"; CLIENT="${CLIENT-}"; PRIOR="${PRIOR-}"
echo "code=$CODE web=$WEB shards=$SHARDS api=$API backoffice=$BACKOFFICE driver=$DRIVER client=$CLIENT prior=$PRIOR"

record=true
for result in "$SHARDS" "$API" "$BACKOFFICE" "$DRIVER" "$CLIENT"; do # MUT-recordlist
  [ "$result" = success ] || record=false # MUT-recordall
done
echo "record=$record" >> "${GITHUB_OUTPUT:-/dev/null}"

shards_ok=false
[ "$SHARDS" = success ] && shards_ok=true # MUT-shardsuccess
# Skipped on purpose: no web code changed (an API-only change), or the same tree already passed on its PR.
[ "$SHARDS" = skipped ] && [ "$WEB" = false ] && shards_ok=true # MUT-webskip
[ "$SHARDS" = skipped ] && [ "$PRIOR" = true ] && shards_ok=true # MUT-prior

api_ok=false
[ "$API" = success ] && api_ok=true # MUT-apisuccess
# Skipped on purpose: only docs, Markdown, infra or deploy.yml changed, or the same tree already passed on its PR.
[ "$API" = skipped ] && [ "$CODE" = false ] && api_ok=true # MUT-apiskip
[ "$API" = skipped ] && [ "$PRIOR" = true ] && api_ok=true # MUT-priorapi

backoffice_ok=false
[ "$BACKOFFICE" = success ] && backoffice_ok=true # MUT-bosuccess
# Same reasons as the api-mode job: it runs whenever code changed (see its `if` in ci.yml).
[ "$BACKOFFICE" = skipped ] && [ "$CODE" = false ] && backoffice_ok=true # MUT-boskip
[ "$BACKOFFICE" = skipped ] && [ "$PRIOR" = true ] && backoffice_ok=true # MUT-priorbo

driver_ok=false
[ "$DRIVER" = success ] && driver_ok=true # MUT-drsuccess
# Same reasons as the back-office job: it runs whenever code changed (see its `if` in ci.yml).
[ "$DRIVER" = skipped ] && [ "$CODE" = false ] && driver_ok=true # MUT-drskip
[ "$DRIVER" = skipped ] && [ "$PRIOR" = true ] && driver_ok=true # MUT-priordr

client_ok=false
[ "$CLIENT" = success ] && client_ok=true # MUT-clsuccess
[ "$CLIENT" = skipped ] && [ "$CODE" = false ] && client_ok=true # MUT-clskip
[ "$CLIENT" = skipped ] && [ "$PRIOR" = true ] && client_ok=true # MUT-priorcl

if [ "$shards_ok" = true ] && [ "$api_ok" = true ] && [ "$backoffice_ok" = true ] && [ "$driver_ok" = true ] && [ "$client_ok" = true ]; then
  echo "e2e passed, or was not needed for this change."
  exit 0
fi
[ "$shards_ok" = true ] || echo "The web e2e shards did not pass (or did not run although they should have)."
[ "$api_ok" = true ] || echo "The api-mode e2e did not pass (or did not run although it should have)."
[ "$backoffice_ok" = true ] || echo "The back-office e2e did not pass (or did not run although it should have)."
[ "$driver_ok" = true ] || echo "The driver app e2e did not pass (or did not run although it should have)."
[ "$client_ok" = true ] || echo "The client app e2e did not pass (or did not run although it should have)."
exit 1
