#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --omit=dev --ignore-scripts --no-audit
case "${RID:-}" in
  "") target=() ;;
  linux-x64) target=(--target x86_64-unknown-linux-gnu) ;;
  linux-musl-x64) target=(--target x86_64-unknown-linux-musl) ;;
  linux-arm64) target=(--target aarch64-unknown-linux-gnu) ;;
  *) echo "Unsupported RID: $RID" >&2; exit 2 ;;
esac
cargo build --release --locked --manifest-path server/Cargo.toml --target-dir server/target "${target[@]}"
mkdir -p build/publish
cp "server/target/${target[1]:-}/release/mychat" build/publish/mychat
