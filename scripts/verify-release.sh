#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
base="https://${MYCHAT_HOST:?Missing production hostname}"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
python3 -m zipfile -e build/mychat.zip "$tmp"
get() {
  curl --fail --silent --show-error --max-time 45 -H 'Cache-Control: no-cache' "$base/$1" -o "$2"
}
version=$(jq -er .server build/versions.json)
for attempt in {1..18}; do
  if get healthz "$tmp/health" &&
     jq -e --arg version "$version" '.status=="ok" and .version==$version' "$tmp/health" >/dev/null &&
     get downloads/SHA256SUMS "$tmp/SHA256SUMS" &&
     cmp -s "$tmp/downloads/SHA256SUMS" "$tmp/SHA256SUMS"; then
    break
  fi
  if [[ $attempt == 18 ]]; then
    echo 'Production did not serve the expected version and download manifest.' >&2
    exit 1
  fi
  sleep 10
done
get api/version "$tmp/versions"
jq -e --slurpfile expected build/versions.json '. == $expected[0]' "$tmp/versions"
check_page() {
  get "$1" "$tmp/page"
  grep -Fq "$2" "$tmp/page" || { echo "Unexpected page: /$1" >&2; exit 1; }
}
check_page '' 'class="hero"'
check_page login 'src="/app.js"'
check_page download 'id="packages"'
check_page deploy 'class="guide"'
get i18n.js "$tmp/i18n.js"
cmp clients/web/src/shell/i18n.js "$tmp/i18n.js"
for file in "$tmp"/downloads/*; do
  name=${file##*/}
  get "downloads/$name" "$tmp/$name"
  cmp "$file" "$tmp/$name"
done
echo "Verified $base, server $version and all desktop downloads."
