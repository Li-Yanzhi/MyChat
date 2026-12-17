#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
python3 scripts/desktop-url.py windows
mkdir -p build/mac-cache build/win/icon dist
swiftc -module-cache-path build/mac-cache mac/MakeIcon.swift -o build/win/gen
build/win/gen build/win/icon
python3 - <<'PY'
import struct,pathlib
sizes=[16,32,64,128,256]
pics=[pathlib.Path("build/win/icon/icon_"+s+".png").read_bytes() for s in ['16x16','32x32','32x32@2x','128x128','256x256']]
header=struct.pack("<HHH",0,1,len(pics));offset=6+16*len(pics)
for size,pic in zip(sizes,pics):
    header+=struct.pack("<BBBBHHII",size%256,size%256,0,0,1,32,len(pic),offset)
    offset+=len(pic)
pathlib.Path('windows/MyChat.ico').write_bytes(header+b''.join(pics))
PY
python3 scripts/update-sign.py windows
dotnet build windows/MyChat.csproj -c Release -p:NuGetAudit=false
out=windows/bin/Release/net48
sdk="$HOME/.nuget/packages/microsoft.web.webview2/1.0.3650.58"
cp "$sdk/runtimes/win-x64/native/WebView2Loader.dll" "$out/"
cp "$sdk/LICENSE.txt" "$out/WebView2-LICENSE.txt"
cp "$sdk/NOTICE.txt" "$out/WebView2-NOTICE.txt"
(cd "$out" && zip -q -X "$OLDPWD/dist/MyChat-Windows-x64.zip" MyChat.exe MyChat.exe.config Microsoft.Web.WebView2.Core.dll Microsoft.Web.WebView2.WinForms.dll WebView2Loader.dll WebView2-*.txt)
dotnet build windows/setup/Setup.csproj -c Release -p:NuGetAudit=false
cp windows/setup/bin/Release/net48/MyChat-Setup.exe dist/MyChat-Setup-x64.exe
file "$out/MyChat.exe" dist/MyChat-Setup-x64.exe
unzip -tq dist/MyChat-Windows-x64.zip
version=$(python3 -c 'from xml.etree.ElementTree import parse;print(parse("windows/MyChat.csproj").findtext(".//Version"))')
python3 scripts/update-sign.py sign "$version" MyChat-Setup-x64.exe
