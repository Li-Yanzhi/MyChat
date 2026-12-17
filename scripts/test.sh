#!/bin/bash
# These checks use temporary data directories and IPv4 loopback listeners only.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p build
export GOCACHE="$PWD/build/go-cache"
go vet .
MYCHAT_LIVE=1 go test -count=1 -race -v .
if [[ "${1:-}" == "--ui" ]]; then
  for source in web/*.js tests/*.cjs; do node --check "$source"; done
  CGO_ENABLED=0 go build -o build/cloud-local .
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
