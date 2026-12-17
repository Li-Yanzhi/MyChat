#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p web/qr build
export GOCACHE="$PWD/build/go-cache"
GOOS=js GOARCH=wasm go build -trimpath -ldflags="-s -w" -o build/qr.wasm ./qrclient
gzip -n -9 -c build/qr.wasm > web/qr/codec.gz
cp -f "$(go env GOROOT)/lib/wasm/wasm_exec.js" web/qr/runtime.js
license="$(go env GOROOT)/LICENSE"
if [[ ! -f "$license" ]]; then license="$(go env GOROOT)/../LICENSE"; fi
cp -f "$license" web/qr/Go-LICENSE.txt
for mod in github.com/makiuchi-d/gozxing golang.org/x/text golang.org/x/xerrors; do
  cp -f "$(go list -m -f '{{.Dir}}' "$mod")/LICENSE" "web/qr/${mod##*/}-LICENSE.txt"
done
