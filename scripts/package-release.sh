#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -s build/publish/mychat
python3 - <<'PY'
import json, plistlib, re, tomllib
from pathlib import Path
from xml.etree import ElementTree

server = tomllib.loads(Path("server/Cargo.toml").read_text())["package"]["version"]
desktop = re.search(r'const DESKTOP_VERSION: &str = "(\d+\.\d+\.\d+)";',
                    Path("server/src/main.rs").read_text())
if not desktop:
    raise SystemExit("Missing or invalid DESKTOP_VERSION")
version = desktop[1]
root = Path("clients/desktop")
versions = {
    "macOS": plistlib.loads((root / "macos/Info.plist").read_bytes())["CFBundleShortVersionString"],
    "Windows": ElementTree.parse(root / "windows/MyChat.csproj").findtext(".//Version"),
    "installer": ElementTree.parse(root / "windows/setup/Setup.csproj").findtext(".//Version"),
}
if any(value != version for value in versions.values()):
    raise SystemExit(f"Expected desktop version {version}, found {versions}")
Path("build/versions.json").write_text(json.dumps({"server":server, "windows":version, "macOS":version}))
PY

version=$(jq -er .windows build/versions.json)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
downloads="$stage/downloads"
mkdir "$downloads"
packages=(MyChat-Setup-x64.exe MyChat-Windows-x64.zip MyChat-macOS-arm64.dmg MyChat-macOS-arm64.zip)
for name in "${packages[@]}"; do
  test -s "dist/$name" || { echo "Missing download: $name" >&2; exit 1; }
  cp "dist/$name" "$downloads/"
done
for name in MyChat-Setup-x64.exe MyChat-macOS-arm64.zip; do
  # The native updaters authenticate the version and file name as well as the bytes.
  { printf '%s\n%s\n' "$version" "$name"; cat "$downloads/$name"; } |
    openssl dgst -sha256 -verify dist/update-public.pem -signature "dist/$name.sig"
  cp "dist/$name.sig" "$downloads/"
done
(cd "$downloads" && sha256sum "${packages[@]}" > SHA256SUMS && sha256sum -c SHA256SUMS)
install -m 755 build/publish/mychat "$stage/mychat"
install -m 755 deploy/appservice-start.sh "$stage/start.sh"
archive="$PWD/build/mychat.zip"
(cd "$stage" && python3 -m zipfile -c "$archive" mychat start.sh downloads)
python3 -m zipfile -t "$archive"
