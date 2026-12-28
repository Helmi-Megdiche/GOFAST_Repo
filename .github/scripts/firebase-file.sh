#!/usr/bin/env bash
# APP-04: writes the Firebase file of an Android app from the environment variable GOOGLE_SERVICES_JSON (a repository secret).
# Usage: firebase-file.sh <file to write> <Android app id>
# Empty or unset = nothing is written and the app is built without notifications, as on a fork's pull request.
# The repository and its logs are public: no message here ever holds a part of the value, and jq's own errors are dropped, as some of them quote what they read.
# The values end up inside the APK by Firebase's design, so a file with a server key in it is refused: the APK is downloadable.
set -euo pipefail

file="$1" app="$2"
json="${GOOGLE_SERVICES_JSON:-}"
refuse() { echo "::error title=Firebase file refused::$1"; exit 1; }

if [ -z "${json//[[:space:]]/}" ]; then
  echo "No Firebase file: this build has no notifications."
  exit 0
fi
# On the text itself, before any parsing: a second document or a repeated member would hide the key from jq.
if grep -qiE 'private_key|client_secret|refresh_token' <<< "$json"; then # MUT-key
  refuse "The secret holds a server key, which must never be in an app. Replace it with google-services.json and revoke that key in Google Cloud."
fi
jq -es 'length == 1 and (.[0] | type == "object")' <<< "$json" > /dev/null 2>&1 \
  || refuse "The secret is not one whole JSON object. Paste the content of google-services.json as it is." # MUT-one
jq -e --arg app "$app" '(.project_info.project_number | type == "string") and
  ([.client[]?.client_info.android_client_info.package_name] | index($app) != null)' <<< "$json" > /dev/null 2>&1 \
  || refuse "The file is not the one of the Android app $app."
(umask 077 && printf '%s\n' "$json" > "$file")
echo "Firebase file written: this build has notifications."
