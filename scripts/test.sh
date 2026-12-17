#!/bin/bash
# These checks use temporary data directories and IPv4 loopback listeners only.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --ignore-scripts --no-audit
dotnet build server/MyChat.csproj -c Release -o build -p:AssemblyName=cloud-local
node --test tests/server.cjs
if [[ "${1:-}" == "--ui" ]]; then
  for source in web/*.js tests/*.cjs; do node --check "$source"; done
  node tests/cloud.cjs
  node tests/cloud-desktop.cjs
  node tests/cloud-calls.cjs
  node tests/points.cjs
  node tests/social.cjs
  node tests/offline.cjs
  node tests/memes.cjs
  node tests/privacy.cjs
  node tests/meeting.cjs
fi
