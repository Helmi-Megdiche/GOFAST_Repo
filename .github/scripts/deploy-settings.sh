#!/usr/bin/env bash
# Is the website image of this commit fit for a server (#438 items 5 and 6)? Inputs, as environment variables, the two repository
# variables deploy.yml builds into the image:
#   API_DOMAINS  every data domain of the website, so nothing stays on the mock data (apps/web/src/lib/api/domains.ts)
#   SITE_URL     the public address of the site: https, a real host name, nothing after it
# Exit 0 = fit. Exit 1 = not fit, one line per problem on stdout. deploy.yml then still builds the image (this proves that it builds)
# but does not label it, its deploy job fails if a server exists, and deploy.sh refuses the image on the server.
# Tested, with broken copies that must fail, by .github/scripts/deploy-settings.test.sh.
set -uo pipefail

REQUIRED="auth orders pricing account" # the test compares it with domains.ts
problems=()

# A comma list, spaces around a name allowed, as domains.ts reads it. An unknown name stops the website's build.
names=()
while read -r name; do [ -z "$name" ] || names+=("$name"); done <<< "$(printf '%s' "${API_DOMAINS-}" | tr ',' '\n')"
for domain in $REQUIRED; do
  printf '%s\n' "${names[@]}" | grep -x -- "$domain" > /dev/null || problems+=("API_DOMAINS does not list '$domain': the website would show made-up data.") # MUT-domains
done
for name in "${names[@]}"; do
  [[ " $REQUIRED " == *" $name "* && "$name" != *" "* ]] || problems+=("API_DOMAINS lists '$name', which is no data domain of the website.") # MUT-unknown
done

url="${SITE_URL-}"
if [ -z "$url" ]; then problems+=("SITE_URL is not set: links and search engines would get a false address.") # MUT-empty
elif ! [[ "$url" =~ ^https://([a-z0-9-]+\.)+[a-z][a-z0-9-]*$ ]]; then # MUT-shape
  problems+=("SITE_URL must be https:// and a host name in lowercase, with nothing after it.")
elif [[ "$url" =~ \.(invalid|example|test|localhost|local)$ ]]; then # MUT-reserved
  problems+=("SITE_URL is a reserved name, not a real address.")
fi

[ "${#problems[@]}" = 0 ] && { echo "The website settings are fit for a server."; exit 0; }
printf '%s\n' "${problems[@]}"
exit 1
