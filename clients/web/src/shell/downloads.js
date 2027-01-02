'use strict';
MyChatI18n.add('en',{'Apple 芯片 · 13+':'Apple silicon · 13+','Windows 便携版':'Portable Windows ZIP','校验值':'Checksums'});
function downloads(){
  return `<div class="downloadList">
    <a href="/downloads/MyChat-Setup-x64.exe" download><svg width="21" height="21" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M1 1h8.4v8.4H1zm9.6 0H19v8.4h-8.4zM1 10.6h8.4V19H1zm9.6 0H19V19h-8.4z"/></svg><span>Windows<small>10 / 11 · x64</small></span>${icon('download',17)}</a>
    <a href="/downloads/MyChat-macOS-arm64.dmg" download>${icon('transfer',24)}<span>macOS<small>${tr('Apple 芯片 · 13+')}</small></span>${icon('download',17)}</a>
    </div><div class="alternates"><a href="/downloads/MyChat-Windows-x64.zip" download>${tr('Windows 便携版')}</a> · <a href="/downloads/MyChat-macOS-arm64.zip" download>Mac ZIP</a> · <a href="/downloads/SHA256SUMS" download>${tr('校验值')}</a></div>`;
}
