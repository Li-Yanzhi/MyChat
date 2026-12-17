#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --omit=dev --ignore-scripts --no-audit
target=()
if [[ -n "${RID:-}" ]]; then target=(-r "$RID"); fi
dotnet publish server/MyChat.csproj -c Release "${target[@]}" --self-contained true \
  -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true \
  -p:DebugType=None -o build/publish
