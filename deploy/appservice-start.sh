#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
: "${MYCHAT_HOST:?Set MYCHAT_HOST to the production hostname}"
: "${MYCHAT_DATA:?Set MYCHAT_DATA to the existing persistent data directory}"
data=$(realpath -e "$MYCHAT_DATA")
if [[ "$data" != /home/* || "$data" == /home/site/wwwroot* ]] ||
   [[ ! -s "$data/mychat.sqlite" && ! -s "$data/chat.json" ]]; then
  echo 'Refusing to start without an existing MyChat database outside wwwroot.' >&2
  exit 1
fi
export MYCHAT_BIND_ALL=1 MYCHAT_DOWNLOADS="$PWD/downloads"
# A read-only ZIP mount may not preserve the executable bit.
binary=$(mktemp)
install -m 700 mychat "$binary"
exec "$binary" -data "$data"
