#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2015  # the single quotes hold a literal $ on purpose; `result` always succeeds, so A && ok || bad is safe
# Tests for .github/scripts/images-private.sh and for the way deploy.yml uses it. A fake curl plays GHCR; nothing goes to the network.
# Run: bash .github/scripts/images-private.test.sh. RV-12: a table, plus broken copies ("twins") that MUST fail it. Fake values only.
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
REAL="$HERE/images-private.sh"
FLOW="$HERE/../workflows/deploy.yml"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/bin"
pass=0; fail=0; VERBOSE=1
result() { # ok|bad, name
  if [ "$1" = ok ]; then pass=$((pass + 1)); [ "$VERBOSE" = 1 ] && echo "  ok   $2"
  else fail=$((fail + 1)); [ "$VERBOSE" = 1 ] && echo "  FAIL $2"; fi
  return 0
}

# GHCR as seen on 29 Dec 2026: a visitor gets a token for a public package only. The refusal is UNAUTHORIZED for a private package
# that exists, DENIED for a missing one (on 28 Dec only DENIED had been seen: no private package existed yet).
# PUBLIC and OWN are the packages anyone, or only the workflow, can read. DOWN=1: no answer. ODD=1: a token, then a 500.
# LIMIT=1: no token, for a reason that says nothing about who can read the package.
cat > "$TMP/bin/curl" <<'F'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$CALLS"
[ "${DOWN:-}" != 1 ] || exit 28
in=""; case " $* " in *" -K - "*) in=$(cat) ;; esac
url="${*: -1}"
name=${url##*owner-x/}; name=${name%%[:/]*}
case "$url" in
  */token*)
    case "$in" in
      'user = "bot:tok-hidden"') ok=" $PUBLIC $OWN " ;;
      "") ok=" $PUBLIC " ;;
      *) ok="" ;;
    esac
    code=DENIED
    case " $OWN " in *" $name "*) code=UNAUTHORIZED ;; esac
    [ "${LIMIT:-}" != 1 ] || { ok=""; code=TOOMANYREQUESTS; }
    case "$ok" in *" $name "*) echo '{"token":"t"}' ;; *) echo '{"errors":[{"code":"'"$code"'"}]}' ;; esac ;;
  */v2/*/tags/list*) [ "$in" = 'header = "Authorization: Bearer t"' ] && { [ "${ODD:-}" = 1 ] && printf 500 || printf 200; } || printf 401 ;;
esac
F
chmod +x "$TMP/bin/curl"
export CALLS="$TMP/calls"

FIVE="p-x-api p-x-web p-x-caddy p-x-backoffice p-x-driver"
run() { # script, mode, prefix -> RC, OUT
  : > "$CALLS"; RC=0
  OUT=$(PATH="$TMP/bin:$PATH" PUBLIC="${PUBLIC:-}" OWN="${OWN:-}" IMAGES_USER=bot IMAGES_TOKEN=tok-hidden bash "$1" "$2" owner-x "$3" 2>&1) || RC=$?
}
want() { # name, exit code, lines of output
  [ "$RC" = "$2" ] && [ "$(grep -c . <<< "$OUT")" = "$3" ] && result ok "$1" || result bad "$1: exit $RC, output: $OUT"
  grep -q tok-hidden "$CALLS" <(echo "$OUT") && result bad "$1: the token is in an argument or in the output" || true
}
suite() { # script
  pass=0; fail=0
  OWN="$FIVE" run "$1" exist p-x; want "all five exist" 0 0
  OWN="" run "$1" exist p-x; want "none exists" 1 5
  OWN="${FIVE/ p-x-caddy/}" run "$1" exist p-x; want "one is missing" 1 1
  DOWN=1 OWN="$FIVE" run "$1" exist p-x; want "no answer is not 'exists'" 1 5
  OWN="$FIVE" run "$1" private p-x; want "all five private" 0 0
  OWN="" run "$1" private p-x; want "a missing package is not public" 0 0
  PUBLIC="$FIVE" run "$1" private p-x; want "all five public" 1 5
  PUBLIC=p-x-backoffice OWN="$FIVE" run "$1" private p-x; want "one is public" 1 1
  DOWN=1 OWN="$FIVE" run "$1" private p-x; want "no answer is not 'private'" 1 5
  ODD=1 PUBLIC="$FIVE" run "$1" private p-x; want "an odd answer is not 'private'" 1 5
  LIMIT=1 OWN="$FIVE" run "$1" private p-x; want "a refusal for another reason is not 'private'" 1 5
  local p
  for p in "" P-x p--x "p x" p/x -p; do run "$1" private "$p"; want "prefix '$p'" 1 1; [ -s "$CALLS" ] && result bad "prefix '$p': GHCR was asked"; done
}
echo "== images-private.sh: the table"
suite "$REAL"

echo "== deploy.yml"
line() { grep -nF -- "$1" "$FLOW" | head -n 1 | cut -d: -f1; }
before() { [ "$(line "$1")" -lt "$(line "$2")" ] && result ok "'$1' comes before '$2'" || result bad "'$1' must come before '$2'"; }
before 'name: Check that the packages exist and are private' 'name: Build and push api'
before 'name: Build and push api' 'name: Check that the images are private'
before 'name: Refuse public images' 'name: Deploy over SSH'
for w in 'private: ${{ steps.private.outputs.private }}' 'PRIVATE: ${{ needs.build.outputs.private }}' 'images-private.sh private' \
  "IMAGE_PREFIX: \${{ vars.IMAGE_PREFIX || 'gofast' }}"; do
  grep -qF -- "$w" "$FLOW" && result ok "deploy.yml has: $w" || result bad "deploy.yml lacks: $w"
done
sed -n '/name: Refuse public images/,/name: Deploy over SSH/p' "$FLOW" | sed -n '/run: |/,$p' | sed '1d;$d;s/^          //' > "$TMP/refuse.sh"
sed -n '/name: Check that the packages exist and are private/,/name: Log in to GHCR/p' "$FLOW" | sed -n '/run: |/,$p' | sed '1d;$d;s/^          //' > "$TMP/pre.sh"
pre() { # name, exit code
  local rc=0
  (cd "$HERE/../.." && PATH="$TMP/bin:$PATH" PUBLIC="${PUBLIC:-}" OWN="${OWN:-}" GITHUB_REPOSITORY_OWNER=Owner-X IMAGE_PREFIX=p-x IMAGES_USER=bot \
    IMAGES_TOKEN=tok-hidden bash -e "$TMP/pre.sh") > /dev/null 2>&1 || rc=$?
  [ "$rc" = "$2" ] && result ok "before the push, $1: exit $rc" || result bad "before the push, $1: exit $rc"
}
OWN="$FIVE" pre "five private packages" 0
OWN="" pre "no package" 1
PUBLIC=p-x-web OWN="$FIVE" pre "one is public already" 1
for v in true false ""; do
  rc=0; PRIVATE="$v" bash -e "$TMP/refuse.sh" > /dev/null 2>&1 || rc=$?
  [ "$rc" = "$([ "$v" = true ] && echo 0 || echo 1)" ] && result ok "private='$v': exit $rc" || result bad "private='$v': exit $rc"
done
[ "$fail" = 0 ] || { echo "FAIL: $fail check(s) failed"; exit 1; }

echo "== twins (each broken copy must fail the table)"
VERBOSE=0; bad_twins=0
twin() { # name, sed expression
  sed "$2" "$REAL" > "$TMP/$1.sh"
  if cmp -s "$TMP/$1.sh" "$REAL"; then echo "  BROKEN TWIN $1: the sed changed nothing"; bad_twins=$((bad_twins + 1)); return; fi
  suite "$TMP/$1.sh"
  if [ "$fail" -gt 0 ]; then echo "  ok   twin $1 fails ($fail cases)"; else echo "  FAIL twin $1 still passes"; bad_twins=$((bad_twins + 1)); fi
}
twin prefix-unchecked '/# MUT-prefix$/d'
twin missing-accepted '/# MUT-exist$/d'
twin public-accepted 's/bad=1 ;; # MUT-public$/;;/'
twin unclear-accepted 's/bad=1 ;; # MUT-unclear$/;;/'
twin only-denied 's/ or \. == "UNAUTHORIZED"//'
twin only-unauthorized 's/\. == "DENIED" or //'
twin any-refusal 's/if jq -e .* # MUT-refusal$/if true; then printf 403; else printf 000; fi/'
twin token-in-argument 's/| curl -sS --max-time 20 --retry 3 -K -/| curl -u "$IMAGES_USER:$IMAGES_TOKEN" -K -/'
twin always-green 's/^exit "\$bad"$/exit 0/'
[ "$bad_twins" = 0 ] || { echo "FAIL: $bad_twins twin(s) did not fail"; exit 1; }
echo "all good"
