#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${AZURE_WEBAPP_NAME:?Missing production web app name}"
: "${AZURE_RESOURCE_GROUP:?Missing production resource group}"
: "${MYCHAT_HOST:?Missing production hostname}"
app=(--resource-group "$AZURE_RESOURCE_GROUP" --name "$AZURE_WEBAPP_NAME")
az webapp show "${app[@]}" --query '{linux:reserved,hosts:hostNames}' -o json |
  jq -e --arg host "$MYCHAT_HOST" '.linux and (.hosts | index($host) != null)' >/dev/null ||
  { echo 'Check the Linux App Service target and its domain binding.' >&2; exit 1; }
startup=$(az webapp config show "${app[@]}" --query appCommandLine -o tsv)
if [[ "$startup" != 'bash /home/site/wwwroot/start.sh' ]]; then
  echo 'Set the App Service startup command to bash /home/site/wwwroot/start.sh first.' >&2
  exit 1
fi
az webapp config appsettings list "${app[@]}" \
  --query "[?name=='WEBSITE_RUN_FROM_PACKAGE'||name=='MYCHAT_DATA'||name=='MYCHAT_HOST'].{key:name,value:value}" -o json |
  jq -e --arg host "$MYCHAT_HOST" 'from_entries |
    .WEBSITE_RUN_FROM_PACKAGE == "1" and .MYCHAT_HOST == $host and
    (.MYCHAT_DATA | startswith("/home/") and (startswith("/home/site/wwwroot") | not))' >/dev/null ||
  { echo 'Check WEBSITE_RUN_FROM_PACKAGE, MYCHAT_HOST and MYCHAT_DATA before deploying.' >&2; exit 1; }

# An older run can finish testing or receive environment approval after a newer release.
head=$(gh api "repos/$GITHUB_REPOSITORY/commits/main" --jq .sha)
if [[ "$head" != "$GITHUB_SHA" ]]; then
  echo 'Refusing to deploy a superseded main commit.' >&2
  exit 1
fi
az webapp deploy "${app[@]}" --type zip --src-path build/mychat.zip \
  --async false --restart true --track-status true --timeout 600000 --output none
