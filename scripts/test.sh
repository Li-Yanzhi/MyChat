#!/bin/bash
# These checks use temporary data directories and local network interfaces only.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --ignore-scripts --no-audit
dotnet build server/MyChat.csproj -c Release -o build -p:AssemblyName=cloud-local
node --test tests/api/server.cjs
if [[ "${1:-}" == "--ui" ]]; then
  find clients/web/src clients/web/public clients/admin/public tests/api tests/e2e -type f \( -name '*.js' -o -name '*.cjs' \) \
    -exec bash -e -c 'for source; do node --check "$source"; done' bash {} +
  for suite in cloud cloud-desktop cloud-calls points social offline memes privacy meeting; do
    node "tests/e2e/$suite.cjs"
  done
fi
