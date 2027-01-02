#!/bin/bash
# These checks use temporary data directories and local network interfaces only.
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci --ignore-scripts --no-audit
cargo test --release --locked --manifest-path server/Cargo.toml --target-dir server/target
cargo build --release --locked --manifest-path server/Cargo.toml --target-dir server/target
mkdir -p build
cp server/target/release/mychat build/cloud-local
node --test tests/api/*.cjs
if [[ "${1:-}" == "--ui" ]]; then
  find clients/web/src clients/web/public clients/admin/public tests/api tests/e2e -type f \( -name '*.js' -o -name '*.cjs' \) \
    -exec bash -e -c 'for source; do node --check "$source"; done' bash {} +
  for suite in cloud cloud-desktop cloud-calls points social moments offline memes privacy account-security meeting files; do
    node "tests/e2e/$suite.cjs"
  done
fi
