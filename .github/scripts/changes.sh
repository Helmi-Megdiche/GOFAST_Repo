#!/usr/bin/env bash
# Which parts of CI a pull request needs (#114). Reads the changed file names on stdin, one per line, and prints
#   code=<true|false>   any job that builds or tests code (lint, typecheck, unit tests, build, api-mode e2e)
#   api=<true|false>    the API integration tests
#   web=<true|false>    the 3 web e2e shards
#   smoke=<true|false>  the full-stack smoke job (GH-183): the real stack from infra/compose, the web, the back office and
#                       the driver app driven against the real API.
#                       True when apps/api, apps/web, apps/backoffice, apps/driver, any package (the apps and the api are built
#                       from them), infra/compose or infra/docker changed, or when the build or CI itself did (root files,
#                       .github), or the VPN scripts (ZC3). Not for the client app, docs, Markdown, deploy.yml or the rest of infra.
#                       infra/compose/Caddyfile also makes code=true: a unit test of packages/contract reads it.
# Per file the FIRST matching rule applies; the result is the OR over all files. An empty list (a push to main, or a
# diff that could not be read) means everything is true. Plain bash, no dependencies: .github/scripts/changes.test.sh
# tests every rule, and every pattern of a list, with a broken copy that must fail (the `# MUT-` markers below).
# A fifth line, `high=<true|false>`, is the risk tier from the file paths: true as soon as one file is high, and for an
# unknown path, a quoted path or an empty list. It is information for the reviewer, not a required check: no job depends
# on it. A back-office screen goes on the low list only when it shows no money and no personal data and
# holds no role check. Editing the list is
# itself high (this script is under .github).
# RV-26: the diff must list a rename as both paths (git diff --no-renames, see ci.yml); a path git quotes (spaces,
# non-ASCII) starts with a double quote and runs everything; and a file a test reads is never a "skip" file.
set -uo pipefail

code=false; api=false; web=false; smoke=false; high=false; seen=0

# The tier of a test file "$f": editing or deleting one is high. "Exists on the base" needs BASE_SHA (set by ci.yml).
tier_test() {
  # No usable base: a test cannot be called new, so fail closed.
  git cat-file -e "${BASE_SHA:-}^{commit}" 2> /dev/null || { high=true; return; } # MUT-tier-nobase
  git cat-file -e "$BASE_SHA:$f" 2> /dev/null && { high=true; return; } # MUT-tier-oldtest
  case "$f" in # new test
    apps/web/e2e/* | apps/web/*.test.ts | apps/web/*.test.tsx | apps/web/*.spec.ts | apps/web/*.spec.tsx) ;; # MUT-tier-newweb
    apps/backoffice/e2e/* | apps/backoffice/*.test.ts | apps/backoffice/*.test.tsx | apps/backoffice/*.spec.ts | apps/backoffice/*.spec.tsx) ;; # MUT-tier-newbackoffice
    *) high=true ;; # MUT-tier-newother
  esac
}

while IFS= read -r f || [ -n "$f" ]; do
  [ -n "$f" ] || continue
  seen=1
  case "$f" in
    # A path git quotes (spaces, non-ASCII) cannot be read here: run everything.
    \"*) code=true; api=true; web=true; smoke=true ;; # MUT-quoted
    # Files that tests read (RV-26). The tripwire in changes.test.sh finds new ones.
    docs/spec/recette.md) code=true; api=true ;; # MUT-recette
    docs/spec/*) code=true ;; # MUT-docsspec
    CLAUDE.md) code=true ;; # MUT-claudemd
    infra/data/*) code=true; api=true ;; # MUT-infradata
    # A package's own Markdown (AR-REVIEW.md, READMEs) follows the package rule, so these come before *.md.
    apps/api/*) code=true; api=true; smoke=true ;; # MUT-api
    # The back-office has its own e2e job (gated on code) and shares nothing with the web app: its own files never run the web shards.
    # The smoke job builds and drives it, but not for its Markdown.
    apps/backoffice/*.md) code=true ;; # MUT-backofficemd
    apps/backoffice/*) code=true; smoke=true ;; # MUT-backoffice
    # The driver app likewise has its own e2e job (gated on code, GH-49) and shares nothing with the web app.
    apps/driver/*.md) code=true ;; # MUT-drivermd
    apps/driver/*) code=true; smoke=true ;; # MUT-driver
    # The customer's Android app: its own e2e job too (APP-01). packages/native, shared by both apps, follows packages/*.
    apps/client/*) code=true ;; # MUT-client
    packages/*) code=true; api=true; web=true; smoke=true ;; # MUT-packages
    docs/*) ;; # MUT-docs
    # The smoke tests read infra/compose/smoke (sms-code.sh, seed.mjs): code too, like the other files a test reads (RV-26).
    infra/compose/smoke/*) code=true; smoke=true ;; # MUT-composesmoke
    # packages/contract/src/staging-wall.test.ts reads it: the unit tests run too.
    infra/compose/Caddyfile) code=true; smoke=true ;; # MUT-caddyfile
    # The stack itself: the smoke job builds and starts it. Nothing else runs for it.
    infra/compose/*) smoke=true ;; # MUT-compose
    infra/docker/*) smoke=true ;; # MUT-docker
    # compose.yaml mounts it: the roles and grants every process connects with (RV-26). db-upgrade.int.test.ts
    # reads it: the API integration tests run too.
    infra/servers/db-setup.sql) code=true; api=true; smoke=true ;; # MUT-dbsetup
    # ZC3: the smoke job rehearses the VPN (vpn-net.test.sh) with the real vpn.sh and offboard.sh and the SSH settings of setup.sh.
    infra/servers/vpn.sh | infra/servers/setup.sh | infra/servers/offboard.sh | infra/servers/test/vpn-net.test.sh) smoke=true ;; # MUT-vpn
    infra/*) ;; # MUT-infra
    *.md) ;; # MUT-md
    # After *.md: Markdown inside the web app does not start the stack.
    apps/web/*) code=true; web=true; smoke=true ;; # MUT-webapp
    # The images are built from the repo root, filtered by this file (RV-26).
    .dockerignore) code=true; web=true; smoke=true ;; # MUT-dockerignore
    # The shell job, which always runs, lints deploy.yml with actionlint.
    .github/workflows/deploy.yml) ;; # MUT-deploy
    turbo.json) code=true; api=true; web=true; smoke=true ;; # MUT-turbo
    package.json) code=true; api=true; web=true; smoke=true ;; # MUT-pkgjson
    pnpm-lock.yaml) code=true; api=true; web=true; smoke=true ;; # MUT-lock
    pnpm-workspace.yaml) code=true; api=true; web=true; smoke=true ;; # MUT-workspace
    .node-version) code=true; api=true; web=true; smoke=true ;; # MUT-nodever
    # ci.yml, this script and every other workflow.
    .github/*) code=true; api=true; web=true; smoke=true ;; # MUT-github
    *) code=true; web=true ;; # MUT-other
  esac
  case "$f" in # risk tier: first match wins
    \"*) high=true ;; # MUT-tier-quoted
    # Tests, before the low list.
    *.test.* | *.spec.* | */e2e/* | */test/* | */tests/* | */__tests__/* | */__snapshots__/*) tier_test ;; # MUT-tier-tests
    # Low list: nothing set.
    docs/spec/recette.md) ;; # MUT-tier-recette
    # The other specs are binding rules.
    docs/spec/*) high=true ;; # MUT-tier-spec
    docs/*) ;; # MUT-tier-docs
    README.md) ;; # MUT-tier-readme
    packages/i18n/AR-REVIEW.md) ;; # MUT-tier-arreview
    packages/i18n/src/messages/fr.json) ;; # MUT-tier-fr
    packages/i18n/src/messages/ar.json) ;; # MUT-tier-ar
    packages/i18n/src/messages/en.json) ;; # MUT-tier-en
    packages/ui/src/icons/*) ;; # MUT-tier-icons
    packages/ui/src/styles/*) ;; # MUT-tier-styles
    apps/web/src/app/\[locale\]/\(site\)/aide/*) ;; # MUT-tier-aide
    apps/web/src/app/\[locale\]/\(site\)/installer/*) ;; # MUT-tier-installer
    apps/web/src/app/\[locale\]/\(site\)/dev/*) ;; # MUT-tier-dev
    apps/web/src/components/help/*) ;; # MUT-tier-help
    apps/web/src/components/install/*) ;; # MUT-tier-install
    apps/backoffice/src/components/map/*) ;; # MUT-tier-bomap
    *) high=true ;; # MUT-tier-other
  esac
done
if [ "$seen" = 0 ]; then code=true; api=true; web=true; smoke=true; fi # MUT-empty
if [ "$seen" = 0 ]; then high=true; fi # MUT-tier-empty

printf 'code=%s\napi=%s\nweb=%s\nsmoke=%s\nhigh=%s\n' "$code" "$api" "$web" "$smoke" "$high"
