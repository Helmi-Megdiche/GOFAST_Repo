#!/usr/bin/env bash
# Which parts of CI a pull request needs (#114). Reads the changed file names on stdin, one per line, and prints
#   code=<true|false>   any job that builds or tests code (lint, typecheck, unit tests, build, api-mode e2e)
#   api=<true|false>    the API integration tests
#   web=<true|false>    the 3 web e2e shards
#   smoke=<true|false>  the full-stack smoke job (GH-183): the real stack from infra/compose, the web driven against the real API.
#                       True when apps/api, apps/web, any package (the web and the api are built from them), infra/compose or
#                       infra/docker changed, or when the build or CI itself did (root files, .github). Not for the
#                       back-office, the driver app, docs, Markdown, deploy.yml or the rest of infra.
# Per file the FIRST matching rule applies; the result is the OR over all files. An empty list (a push to main, or a
# diff that could not be read) means everything is true. Plain bash, no dependencies: .github/scripts/changes.test.sh
# tests every rule, and every pattern of a list, with a broken copy that must fail (the `# MUT-` markers below).
# RV-26: the diff must list a rename as both paths (git diff --no-renames, see ci.yml); a path git quotes (spaces,
# non-ASCII) starts with a double quote and runs everything; and a file a test reads is never a "skip" file.
set -uo pipefail

code=false; api=false; web=false; smoke=false; seen=0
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
    apps/backoffice/*) code=true ;; # MUT-backoffice
    # The driver app likewise has its own e2e job (gated on code, GH-49) and shares nothing with the web app.
    apps/driver/*) code=true ;; # MUT-driver
    packages/*) code=true; api=true; web=true; smoke=true ;; # MUT-packages
    docs/*) ;; # MUT-docs
    # The smoke tests read infra/compose/smoke (sms-code.sh, seed.mjs): code too, like the other files a test reads (RV-26).
    infra/compose/smoke/*) code=true; smoke=true ;; # MUT-composesmoke
    # The stack itself: the smoke job builds and starts it. Nothing else runs for it.
    infra/compose/*) smoke=true ;; # MUT-compose
    infra/docker/*) smoke=true ;; # MUT-docker
    # compose.yaml mounts it: the roles and grants every process connects with (RV-26). No other job runs it.
    infra/servers/db-setup.sql) smoke=true ;; # MUT-dbsetup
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
done
if [ "$seen" = 0 ]; then code=true; api=true; web=true; smoke=true; fi # MUT-empty

printf 'code=%s\napi=%s\nweb=%s\nsmoke=%s\n' "$code" "$api" "$web" "$smoke"
