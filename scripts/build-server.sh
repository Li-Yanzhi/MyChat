#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/build-qr.sh
CGO_ENABLED=0 go build -trimpath -buildvcs=false -o build/mychat .
