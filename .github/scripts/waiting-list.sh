#!/usr/bin/env bash
# waiting-list.sh: who each open PR is waiting on. Read-only, no model, REST only (gh api + jq).
#
# Usage:
#   bash .github/scripts/waiting-list.sh                # every open PR (draft or not), oldest wait first
#   bash .github/scripts/waiting-list.sh --audit <days> # PRs merged in the last <days> days, flagged for back-review
#   REPO=owner/name bash .github/scripts/waiting-list.sh   # default Helmi-Megdiche/GOFAST_Repo
#
# Default mode, one line per PR, tab separated:
#   #number  draft|ready  @author  head7  hours-since-update  CI:success|failure|pending|none  verdict  waits:who
#   verdict is the last `Verdict: final|changes @<sha>` line found in the PR's comments, with "(head)" or "(stale)",
#   or "none". waits: reviewer (no verdict, or the verdict SHA is not the head), author (verdict `changes`, or CI red),
#   approver/merge (final at the head and CI green), ci (final at the head, CI still running or absent).
# A `Verdict:` line counts only when its commenter is not the PR's author (comment user.login vs PR user.login),
# and only with the full 40-char head SHA.
# Audit mode, one line per merged PR that needs a look: NO-VERDICT or STALE-FINAL (merged head differs from the
# last final verdict SHA), with the number, title and merged head. These feed the back-review list.
set -euo pipefail

REPO="${REPO:-Helmi-Megdiche/GOFAST_Repo}"
mode=list
days=0
if [ "${1:-}" = "--audit" ]; then
  mode=audit
  days="${2:-}"
  [[ "$days" =~ ^[0-9]+$ ]] || { echo "usage: $0 [--audit <days>]" >&2; exit 2; }
elif [ $# -gt 0 ]; then
  echo "usage: $0 [--audit <days>]" >&2
  exit 2
fi

# api_pages <path> <jq filter that yields an array>: every page, 100 per page, one JSON element per line.
api_pages() {
  local path="$1" filter="$2" sep="?" page=1 raw part
  [[ "$path" == *"?"* ]] && sep="&"
  while :; do
    raw=$(gh api "${path}${sep}per_page=100&page=${page}")
    part=$(jq -c "$filter" <<<"$raw")
    jq -c '.[]' <<<"$part"
    [ "$(jq 'length' <<<"$part")" -lt 100 ] && break
    page=$((page + 1))
  done
}

# verdicts <pr> <author>: every `Verdict: final|changes @<full sha>` line of the PR's comments, oldest first, as
# "kind sha". The SHA must be the full 40 hex chars. Comments by the PR's author are ignored.
verdicts() {
  api_pages "repos/$REPO/issues/$1/comments" '.' |
    jq -r --arg a "$2" 'select(.user.login != $a) | (.body // "") | split("\n")[]
           | capture("^Verdict: (?<k>final|changes) @(?<s>[0-9a-f]{40})(?![0-9a-f])")? | "\(.k) \(.s)"'
}

# ci_state <sha>: failure, pending, success or none, from the check runs of that commit.
ci_state() {
  api_pages "repos/$REPO/commits/$1/check-runs" '.check_runs' |
    jq -s -r 'if length == 0 then "none"
              elif any(.[]; .conclusion | IN("failure", "cancelled", "timed_out", "action_required")) then "failure"
              elif any(.[]; .status != "completed") then "pending"
              else "success" end'
}

now=$(date -u +%s)

if [ "$mode" = list ]; then
  api_pages "repos/$REPO/pulls?state=open" '.' |
    jq -s -r 'sort_by(.updated_at)[] | [.number, .draft, .user.login, .head.sha, .updated_at] | @tsv' |
    while IFS=$'\t' read -r num draft author sha updated; do
      ci=$(ci_state "$sha")
      read -r kind vsha <<<"$(verdicts "$num" "$author" | tail -n 1)"
      hours=$(jq -n --arg u "$updated" --argjson n "$now" '(($n - ($u | fromdateiso8601)) / 3600) | floor')
      if [ -z "${kind:-}" ]; then
        verdict=none
        waits=reviewer
      elif [ "$vsha" != "$sha" ]; then
        verdict="$kind @${vsha:0:7} (stale)"
        waits=reviewer
      else
        verdict="$kind @${vsha:0:7} (head)"
        if [ "$kind" = changes ] || [ "$ci" = failure ]; then
          waits=author
        elif [ "$ci" = success ]; then
          waits=approver/merge
        else
          waits=ci
        fi
      fi
      [ "$draft" = true ] && d=draft || d=ready
      printf '#%s\t%s\t@%s\t%s\t%sh\tCI:%s\t%s\twaits:%s\n' "$num" "$d" "$author" "${sha:0:7}" "$hours" "$ci" "$verdict" "$waits"
    done
else
  cutoff=$((now - days * 86400))
  # Closed PRs come sorted by last update, newest first: stop reading pages once one is older than the cutoff.
  page=1
  while :; do
    raw=$(gh api "repos/$REPO/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=$page")
    jq -r --argjson c "$cutoff" '.[] | select(.merged_at != null and (.merged_at | fromdateiso8601) >= $c)
        | [.number, .head.sha, .merged_at, .user.login, .title] | @tsv' <<<"$raw" |
      while IFS=$'\t' read -r num sha merged author title; do
        all=$(verdicts "$num" "$author")
        finals=$(grep '^final ' <<<"$all" | tail -n 1 | cut -d' ' -f2 || true)
        if [ -z "$all" ]; then
          printf 'NO-VERDICT\t#%s\tmerged %s\thead %s\t%s\n' "$num" "${merged%%T*}" "${sha:0:7}" "$title"
        elif [ "$finals" != "$sha" ]; then
          printf 'STALE-FINAL\t#%s\tmerged %s\thead %s\tlast final @%s\t%s\n' "$num" "${merged%%T*}" "${sha:0:7}" "${finals:0:7}" "$title"
        fi
      done
    [ "$(jq 'length' <<<"$raw")" -lt 100 ] && break
    [ "$(jq -r --argjson c "$cutoff" 'last | .updated_at | fromdateiso8601 < $c' <<<"$raw")" = true ] && break
    page=$((page + 1))
  done
fi
