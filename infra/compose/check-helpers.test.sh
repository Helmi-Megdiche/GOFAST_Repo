#!/usr/bin/env bash
# Tests the header helpers of check.sh (hdrs, has_hdr, no_hdr) with a stub curl (GH-162). The helpers are read
# from check.sh itself, so a damaged line there fails here. Twin: the same helpers with the old damage
# (`tr -d '\n'` glued every header into one line) must fail the same tests.
set -uo pipefail
cd "$(dirname "$0")"
fail=0
ok()  { printf 'OK    %s\n' "$1"; }
bad() { printf 'FAIL  %s\n' "$1"; fail=1; }

# a real answer: CRLF line ends, several headers, X-Content-Type-Options is NOT the first
curl() { printf 'HTTP/2 200\r\ncontent-type: text/html\r\nx-content-type-options: nosniff\r\nreferrer-policy: no-referrer\r\n\r\n'; }
# no answer at all
curl_silent() { :; }

load() { # sed expression applied to the helper lines
  eval "$(grep -E '^(hdrs|has_hdr|no_hdr)\(\)' check.sh | sed "$1")"
}

run_checks() { # label
  local l=$1
  has_hdr x-content-type-options http://x && ok "$l: has_hdr finds a header that is not the first line" || bad "$l: has_hdr missed the 3rd header"
  has_hdr referrer-policy http://x && ok "$l: has_hdr finds the last header" || bad "$l: has_hdr missed the last header"
  has_hdr x-robots-tag http://x && bad "$l: has_hdr found a header that is absent" || ok "$l: has_hdr refuses an absent header"
  no_hdr x-content-type-options http://x && bad "$l: no_hdr says a present (3rd) header is absent" || ok "$l: no_hdr is false for a present header that is not first"
  no_hdr x-robots-tag http://x && ok "$l: no_hdr is true for an absent header when there is an answer" || bad "$l: no_hdr false for an absent header"
  [ "$(hdrs http://x | grep -c $'\r')" = 0 ] && ok "$l: no carriage return is left" || bad "$l: carriage returns left in the headers"
  [ "$(hdrs http://x | wc -l)" -ge 3 ] && ok "$l: headers stay on separate lines" || bad "$l: headers glued into one line"
}

load ''
run_checks "check.sh"
curl() { curl_silent; }
no_hdr server http://x && bad "no_hdr is true with no answer at all" || ok "no_hdr is false when there is no answer"

# twin: the damaged helper must fail, or the tests above prove nothing
curl() { printf 'HTTP/2 200\r\ncontent-type: text/html\r\nx-content-type-options: nosniff\r\nreferrer-policy: no-referrer\r\n\r\n'; }
load "s/tr -d '\\\\r'/tr -d '\\\\n'/"
out=$(run_checks damaged)
printf '%s\n' "$out" | grep -q '^FAIL' && ok "twin: with tr -d '\\n' the same tests fail" || bad "twin: the damaged helper passed the tests"
exit $fail
