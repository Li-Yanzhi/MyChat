'use strict';
const fs=require('node:fs');
const path=require('node:path');

// A source checkout need not contain signed desktop builds.
module.exports=function downloads(tmp){
  if(fs.existsSync('dist'))return 'dist';
  const dir=path.join(tmp,'downloads');
  fs.mkdirSync(dir);
  for(const name of ['MyChat-macOS-arm64.dmg','MyChat-macOS-arm64.zip','MyChat-Setup-x64.exe','MyChat-Windows-x64.zip','SHA256SUMS'])
    fs.writeFileSync(path.join(dir,name),'Test download: '+name);
  return dir;
};
