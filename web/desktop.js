'use strict';

// Desktop builds advertise their own version. The website can be released
// independently and only needs a reload when the installed shell is current.
function newerVersion(candidate,installed){
  const valid=v=>typeof v==='string'&&/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(v);
  if(!valid(candidate)||!valid(installed))return false;
  const current=installed.split('.').map(Number);
  for(const [i,n] of candidate.split('.').map(Number).entries()){
    if(n!==current[i])return n>current[i];
  }
  return false;
}
let pendingRelease;
function updateCommand(action,version){
  if(native)host(action,{version});
  else window.chrome.webview.postMessage(action+':'+version);
}
function updateBusy(){
  return activeCall||conference||recorder?.state==='recording'||!$('#shade').hidden||sending||capturing;
}
function prepareRelease(version,manual,snooze){
  if(pendingRelease?.version===version){
    pendingRelease.manual||=manual;
    if(manual)toast('正在后台下载并验证更新…');
    return;
  }
  clearTimeout(pendingRelease?.timer);
  $('#updatePrompt')?.remove();
  const job=pendingRelease={version,manual,snooze};
  job.timer=setTimeout(()=>{
    if(pendingRelease!==job)return;
    pendingRelease=null;
    if(job.manual)toast('更新下载超时，将自动重试');
  },150000);
  updateCommand('prepareUpdate',version);
  if(manual)toast('正在后台下载并验证更新…');
}
window.addEventListener('mychat-update',({detail})=>{
  const job=pendingRelease;
  if(!job||detail?.version!==job.version)return;
  clearTimeout(job.timer);
  pendingRelease=null;
  const {version,snooze}=job;
  if(detail.state!=='ready'){
    if(detail.state==='installError')toast('安装失败，请检查安装目录权限并重试',5000);
    else if(job.manual)toast('更新下载或签名验证失败，将自动重试',5000);
    return;
  }
  if(!job.manual&&Number(localStorage.getItem(snooze))>Date.now())return;
  const card=document.createElement('aside');
  card.id='updatePrompt';card.setAttribute('role','status');
  card.innerHTML=`<div class="updateTitle">${icon('download',19)}客户端 ${e(version)} 已就绪</div>
    <p>更新已下载并验证，重启 MyChat 即可完成安装。</p>
    <div><button class="later">稍后提醒</button><button class="primary">重启并更新</button></div>`;
  card.querySelector('.later').onclick=()=>{
    localStorage.setItem(snooze,String(Date.now()+86400000));card.remove();
  };
  card.querySelector('.primary').onclick=async ev=>{
    if(updateBusy())return toast('请先完成当前操作，再重启应用');
    const button=ev.currentTarget;
    button.disabled=true;
    try{
      if(db)await save(0);
      if(updateBusy())return toast('请先完成当前操作，再重启应用');
      pendingRelease={version,manual:true,snooze,timer:setTimeout(()=>{
        pendingRelease=null;toast('更新未完成，请重新检查更新');
      },60000)};
      updateCommand('installUpdate',version);
      card.remove();
    }catch{toast('无法完成更新，请稍后重试')}
    finally{button.disabled=false}
  };
  $('#updatePrompt')?.remove();document.body.append(card);
});
let checking,checkedAt=0;
async function checkUpdates(manual=false){
  if(!checking){
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),12000);
    checking=api('version',null,{signal:controller.signal}).finally(()=>{
      clearTimeout(timer);checking=null;
    });
  }
  try{
    const release=await checking;
    if(!release.server||(platform&&!release[platform]))throw new Error();
    checkedAt=Date.now();
    const upgrade=platform&&newerVersion(release[platform],appVersion);
    if(!upgrade&&!newerVersion(release.server,pageVersion)){
      $('#updatePrompt')?.remove();
      if(manual)toast('已是最新版本 · '+(appVersion||pageVersion));
      return;
    }
    const version=upgrade?release[platform]:release.server;
    const snooze='mychat.snooze.'+(upgrade?platform:'web')+'.'+version;
    // Older desktop shells only support a one-time installer download.
    if(upgrade&&!newerVersion('1.6.0',appVersion)&&(native||window.chrome?.webview))
      return prepareRelease(version,manual,snooze);
    if(!manual&&Number(localStorage.getItem(snooze))>Date.now())return;
    const card=document.createElement('aside');
    card.id='updatePrompt';card.setAttribute('role','status');
    const file=platform==='macOS'?'MyChat-macOS-arm64.dmg':'MyChat-Setup-x64.exe';
    card.innerHTML=`<div class="updateTitle">${icon('download',19)}${upgrade?'客户端':'云端'}有新版本 · ${e(version)}</div>
      <p>${upgrade?'当前客户端 '+e(appVersion)+'。请先手动安装一次，新版将自动下载后续更新。':'刷新页面即可使用最新功能。'}</p>
      <div><button class="later">稍后提醒</button>${upgrade?`<a class="primary" href="/downloads/${file}" download>下载更新</a>`:'<button class="primary">立即刷新</button>'}</div>`;
    card.querySelector('.later').onclick=()=>{
      localStorage.setItem(snooze,String(Date.now()+86400000));card.remove();
    };
    card.querySelector('.primary').onclick=async()=>{
      if(upgrade){setTimeout(()=>card.remove(),250);return}
      if(updateBusy())
        return toast('请先完成当前操作，再刷新页面');
      if(db)await save(0);
      location.reload();
    };
    $('#updatePrompt')?.remove();document.body.append(card);
  }catch{if(manual)toast('暂时无法检查更新，请稍后重试')}
}
actionMap.checkUpdates=()=>{if(!modalBusy)closeModal();return checkUpdates(true)};
checkUpdates();
setInterval(()=>checkUpdates(),30*60*1000);
window.addEventListener('online',()=>checkUpdates());
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&Date.now()-checkedAt>5*60*1000)checkUpdates();
});

let capturing=null;
function previewCapture(request,blob){
  if(capturing!==request)return;
  capturing=null;
  if(!blob)return;
  if(!active()||current()?.id!==request.chat||db.me!==request.me||!$('#shade').hidden)
    return toast('会话已切换，截图已取消');
  if(blob.size>10*1048576)return toast('截图超过 10 MB，请缩小选区后重试');
  confirmFiles([new File([blob],'截图-'+Date.now()+'.png',{type:'image/png'})]);
}
window.addEventListener('mychat-capture',async({detail})=>{
  const request=capturing;
  if(!request||request.id!==detail?.id)return;
  try{
    if(detail.error)toast('截图失败，请检查屏幕录制权限或缩小选区');
    const blob=detail.dataURL?.startsWith('data:image/png;base64,')?await (await fetch(detail.dataURL)).blob():null;
    previewCapture(request,blob);
  }catch{capturing=null;toast('无法读取截图，请重试')}
});

actionMap.capture=async()=>{
  if(!db||!active()||!current()||!$('#shade').hidden||activeCall)return toast('请先打开聊天窗口');
  if(capturing)return;
  const request=capturing={id:crypto.randomUUID(),chat:current().id,me:db.me};
  try{
    if(native){host('capture',{id:request.id});return}
    if(platform==='windows'&&window.chrome?.webview){
      window.chrome.webview.postMessage('capture:'+request.id);
      return;
    }
    if(!navigator.mediaDevices?.getDisplayMedia)throw new Error();
    const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
    const video=document.createElement('video'),canvas=document.createElement('canvas');
    try{
      video.muted=true;video.playsInline=true;video.srcObject=stream;
      await video.play();
      canvas.width=video.videoWidth;canvas.height=video.videoHeight;
      canvas.getContext('2d').drawImage(video,0,0);
    }finally{
      stream.getTracks().forEach(track=>track.stop());
      video.srcObject=null;
    }
    cropCapture(request,canvas);
  }catch(err){
    capturing=null;
    if(err.name!=='NotAllowedError'&&err.name!=='AbortError')toast('无法截图，请检查屏幕共享权限');
  }
};

function cropCapture(request,source){
  let rect,anchor,done=false;
  const point=ev=>{
    const bounds=source.getBoundingClientRect();
    return ['X','Y'].map((a,i)=>Math.min(1,Math.max(0,(ev['client'+a]-(i?bounds.top:bounds.left))/(i?bounds.height:bounds.width))));
  };
  modal('截图',`<p class="description">拖动选取区域，或直接使用整张截图。</p>
    <div class="cropStage"><div><i hidden></i></div></div>`,'预览',async()=>{
    const [x,y,w,h]=rect||[0,0,1,1];
    const result=document.createElement('canvas');
    result.width=Math.round(w*source.width);result.height=Math.round(h*source.height);
    if(result.width<2||result.height<2)throw new Error('请重新选择更大的区域');
    result.getContext('2d').drawImage(source,Math.round(x*source.width),Math.round(y*source.height),result.width,result.height,0,0,result.width,result.height);
    const blob=await new Promise(resolve=>result.toBlob(resolve,'image/png'));
    if(!blob)throw new Error('无法生成截图');
    done=true;
    return ()=>previewCapture(request,blob);
  },'cropDialog');
  onClose=()=>{if(!done)capturing=null};
  const area=$('.cropStage>div'),box=area.querySelector('i');
  area.append(source);
  source.onpointerdown=ev=>{
    source.setPointerCapture(ev.pointerId);
    anchor=point(ev);rect=null;box.hidden=true;
  };
  source.onpointermove=ev=>{
    if(!anchor)return;
    const [x,y]=point(ev),[x0,y0]=anchor;
    rect=[Math.min(x,x0),Math.min(y,y0),Math.abs(x-x0),Math.abs(y-y0)];
    box.hidden=false;
    ['left','top','width','height'].forEach((key,i)=>box.style[key]=rect[i]*100+'%');
  };
  source.onlostpointercapture=()=>{anchor=null};
}
