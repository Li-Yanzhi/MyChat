#!/bin/bash
# Mount the shipping image read-only, reproduce the Finder copy in a new temp folder,
# and verify that the client has no embedded server.
set -euo pipefail
cd "$(dirname "$0")/.."
(cd dist && shasum -a 256 -c SHA256SUMS)
mkdir -p build
tmp=$(mktemp -d "$PWD/build/mac-verify.XXXXXXXX")
mount="$tmp/mounted"
mkdir "$mount"
mounted=0
finish(){
  if [[ "$mounted" == 1 ]]; then
    hdiutil detach -quiet "$mount" || { echo "Could not detach $mount" >&2; return 1; }
  fi
  rm -rf "$tmp"
}
trap finish EXIT
hdiutil attach -quiet -readonly -nobrowse -noautoopen -mountpoint "$mount" dist/MyChat-macOS-arm64.dmg
mounted=1
test "$(readlink "$mount/Applications")" = /Applications
test -s "$mount/快速上手.txt"
codesign --verify --deep --strict --verbose=2 "$mount/MyChat.app"
ditto "$mount/MyChat.app" "$tmp/MyChat.app"
hdiutil detach -quiet "$mount"
mounted=0
ditto -xk dist/MyChat-macOS-arm64.zip "$tmp/archive"
version=$(plutil -extract CFBundleShortVersionString raw clients/desktop/macos/Info.plist)
for app in "$tmp/MyChat.app" "$tmp/archive/MyChat.app"; do
  codesign --verify --deep --strict --verbose=2 "$app"
  test ! -e "$app/Contents/Resources/MyChatServer"
  test "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version"
  cmp "$app/Contents/MacOS/MyChat" dist/MyChat.app/Contents/MacOS/MyChat
done
echo "PASS cloud-only disk image, Applications link, ZIP, signatures and version"
