#!/bin/bash
# Build a self-contained Apple Silicon app, a ZIP and a drag-to-Applications DMG.
# Requires Apple Command Line Tools and the production cloud site for the smoke test.
set -euo pipefail
cd "$(dirname "$0")/.."
client=clients/desktop/macos
python3 scripts/desktop-url.py mac
case "$*" in
  "") out=dist ;;
  --check) out=build/mac-check ;;
  --smoke) out=build ;;
  *) echo "Usage: $0 [--check|--smoke]" >&2; exit 2 ;;
esac
mkdir -p "$out" build/mac-cache
tmp=$(mktemp -d "$PWD/build/mac-build.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
image="$tmp/volume"
app="$image/MyChat.app"
resources="$app/Contents/Resources"
macos="$app/Contents/MacOS"
name=MyChat-macOS-arm64
mkdir -p "$resources" "$macos" "$tmp/MyChat.iconset"

echo "Building MyChat for macOS…"
flags=(-target arm64-apple-macosx13.0 -module-cache-path "$PWD/build/mac-cache")
if [[ "$*" == --smoke ]]; then flags+=(-D SMOKE_TEST tests/desktop/macos/SmokeTest.swift); fi
swiftc "${flags[@]}" -O -whole-module-optimization \
  build/ServerUrl.swift "$client/Updater.swift" "$client/Desktop.swift" "$client/Browser.swift" "$client/Menus.swift" -o "$macos/MyChat"
plutil -lint "$client/Info.plist"
plutil -lint "$client"/*.lproj/*.strings
cp -R "$client"/*.lproj "$resources/"
python3 scripts/update-sign.py mac
cp build/update.der "$resources/"
cp "$client/Info.plist" "$app/Contents/"
if [[ "$*" == --smoke ]]; then
  plutil -replace CFBundleIdentifier -string local.mychat.desktop.smoke "$app/Contents/Info.plist"
else
  swiftc "${flags[@]}" "$client/MakeIcon.swift" -o "$tmp/MakeIcon"
  "$tmp/MakeIcon" "$tmp/MyChat.iconset"
  iconutil -c icns -o "$resources/MyChat.icns" "$tmp/MyChat.iconset"
fi
# The app is locally ad-hoc signed. No Developer ID or notarization is implied.
codesign --force --sign - "$app"
codesign --verify --deep --strict --verbose=2 "$app"
if [[ "$*" == --smoke ]]; then
  "$macos/MyChat" --smoke-test
  exit 0
fi

echo "Packaging installer and ZIP…"
cp "$client/快速上手.txt" "$client/Quick Start.txt" "$image/"
ditto -c -k --sequesterRsrc "$image" "$tmp/$name.zip"
unzip -tq "$tmp/$name.zip"
ln -s /Applications "$image/Applications"
hdiutil create -quiet -fs HFS+ -format UDZO -volname MyChat -srcfolder "$image" "$tmp/$name.dmg"
hdiutil verify -quiet "$tmp/$name.dmg"

# Publish only after both artifacts and the signature have passed verification.
if [[ -e "$out/MyChat.app" ]]; then mv "$out/MyChat.app" "$tmp/previous.app"; fi
mv "$app" "$out/MyChat.app"
mv "$tmp/$name.dmg" "$tmp/$name.zip" "$out/"
if [[ "$out" == dist ]]; then
  python3 scripts/update-sign.py sign "$(plutil -extract CFBundleShortVersionString raw "$client/Info.plist")" "$name.zip"
fi
echo "Created $out/MyChat.app"
(cd "$out" && shasum -a 256 "$name.dmg" "$name.zip" > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
