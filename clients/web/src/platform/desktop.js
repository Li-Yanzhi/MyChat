'use strict';

// A fragment carries only the conversation ID. Each window authenticates and
// loads its own state; the existing IndexedDB/Web Locks outbox stays shared.
const chatWindowId=/^#chat=(c_[\w-]{32})$/.exec(location.hash)?.[1];
const chatWindows=new Map();
function openChatWindow(){
  const id=current()?.id;
  if(!active()||!/^c_[\w-]{32}$/.test(id)||!$('#shade').hidden)return toast(tr('请先打开聊天窗口'));
  if(id===chatWindowId)return $compose.focus();
  if(platform&&newerVersion('1.7.0',appVersion))return toast(tr('请升级客户端后使用独立窗口'));
  if(native)return host('openChatWindow',{id});
  if(platform==='windows'&&window.chrome?.webview)return window.chrome.webview.postMessage('openChatWindow:'+id);
  let child=chatWindows.get(id);
  if(!child||child.closed){
    child=window.open('/#chat='+id,'_blank','popup,width=690,height=720');
    if(!child)return toast(tr('无法打开独立窗口，请允许本站弹出窗口'));
    child.opener=null;
    chatWindows.set(id,child);
  }else{
    child.postMessage('focusChatWindow',location.origin);
  }
  child.focus();
}
actionMap.openChatWindow=openChatWindow;
actionMap.focusChat=()=>{
  if(!$('#shade').hidden||!current())return;
  if(!active())openChat(selected);
  $compose.focus();
};
if(chatWindowId){
  // Select before setup's first markSeen, without replacing the main
  // window's saved last conversation or marking a different chat read.
  const setupWindow=window.setup;
  window.setup=state=>{
    if(state.deleteAfter)return setupWindow(state);
    if(!state.chats.some(c=>c.id===chatWindowId)){
      setupWindow(state);
      return toast(tr('会话已不可用'));
    }
    document.body.classList.add('detail');
    setupWindow({...state,prefs:{...state.prefs,last:chatWindowId}});
    p.last=prefsBase.last=state.prefs?.last;
    actionMap.focusChat();
  };
  actionMap.focusChatWindow=()=>{
    if(!db||!$('#shade').hidden||!chatBy(chatWindowId))return;
    if(!active()||selected!==chatWindowId)openChat(chatWindowId);
    $compose.focus();
  };
  window.addEventListener('message',ev=>{
    if(ev.origin===location.origin&&ev.data==='focusChatWindow')actionMap.focusChatWindow();
  });
  new MutationObserver(()=>{
    document.title=active()&&current()?chatName(current())+' · MyChat':'MyChat';
  }).observe($('#heading'),{childList:true});
}

// One receiver per account. Other windows still need non-invite signals
// for calls they initiated. Closing the receiver hands the lock to a waiter.
{
  const receive=window.handleSignals;
  let receiver=!chatWindowId;
  const claim=()=>{
    if(!navigator.locks)return;
    receiver=false;
    const controller=new AbortController(),{signal}=controller;
    window.addEventListener('pagehide',()=>{receiver=false;controller.abort()},{once:true});
    navigator.locks.request('mychat-incoming-'+db.me,{signal},()=>{
      receiver=true;
      return new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    }).catch(()=>{if(!signal.aborted)receiver=!chatWindowId});
  };
  window.addEventListener('pageshow',ev=>{if(ev.persisted&&db)claim()});
  window.handleSignals=(signals,initial)=>{
    if(initial)claim();
    if(initial||receiver)return receive(signals,initial);
    // Advance the sequence even for skipped invites so taking over the lock
    // cannot replay an old incoming call from a repeated snapshot.
    for(const signal of signals)receive([signal],signal.type==='invite');
  };
}

document.addEventListener('keydown',ev=>{
  if(!db||ev.isComposing||ev.keyCode===229||ev.shiftKey||!$('#shade').hidden)return;
  // Compact desktop windows use the mobile layout but still have a keyboard.
  if(chatWindowId&&small()&&ev.key==='Enter'&&ev.target===$compose&&!ev.altKey&&
    (p.sendKey==='enter'||ev.ctrlKey||ev.metaKey)){
    ev.preventDefault();ev.stopPropagation();
    if(!ev.repeat)run('send');
    return;
  }
  if(!ev.altKey||ev.ctrlKey===ev.metaKey||ev.getModifierState('AltGraph'))return;
  const action=({KeyM:'focusChat',KeyF:'search',KeyJ:'capture',KeyO:'openChatWindow'})[ev.code];
  if(!action)return;
  ev.preventDefault();ev.stopPropagation();
  if(!ev.repeat)run(action);
},true);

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
    if(manual)toast(tr('正在后台下载并验证更新…'));
    return;
  }
  clearTimeout(pendingRelease?.timer);
  $('#updatePrompt')?.remove();
  const job=pendingRelease={version,manual,snooze};
  job.timer=setTimeout(()=>{
    if(pendingRelease!==job)return;
    pendingRelease=null;
    if(job.manual)toast(tr('更新下载超时，将自动重试'));
  },150000);
  updateCommand('prepareUpdate',version);
  if(manual)toast(tr('正在后台下载并验证更新…'));
}
window.addEventListener('mychat-update',({detail})=>{
  const job=pendingRelease;
  if(!job||detail?.version!==job.version)return;
  clearTimeout(job.timer);
  pendingRelease=null;
  const {version,snooze}=job;
  if(detail.state==='windowsOpen')return toast(tr('请先关闭独立聊天窗口，再检查更新并重启'),5000);
  if(detail.state!=='ready'){
    if(detail.state==='installError')toast(tr('安装失败，请检查安装目录权限并重试'),5000);
    else if(job.manual)toast(tr('更新下载或签名验证失败，将自动重试'),5000);
    return;
  }
  if(!job.manual&&Number(localStorage.getItem(snooze))>Date.now())return;
  const card=document.createElement('aside');
  card.id='updatePrompt';card.setAttribute('role','status');
  card.innerHTML=`<div class="updateTitle">${icon('download',19)}${tr('客户端 {0} 已就绪',e(version))}</div>
    <p>${tr('更新已下载并验证，重启 MyChat 即可完成安装。')}</p>
    <div><button class="later">${tr('稍后提醒')}</button><button class="primary">${tr('重启并更新')}</button></div>`;
  card.querySelector('.later').onclick=()=>{
    localStorage.setItem(snooze,String(Date.now()+86400000));card.remove();
  };
  card.querySelector('.primary').onclick=async ev=>{
    if(updateBusy())return toast(tr('请先完成当前操作，再重启应用'));
    const button=ev.currentTarget;
    button.disabled=true;
    try{
      if(db)await save(0);
      if(updateBusy())return toast(tr('请先完成当前操作，再重启应用'));
      pendingRelease={version,manual:true,snooze,timer:setTimeout(()=>{
        pendingRelease=null;toast(tr('更新未完成，请重新检查更新'));
      },60000)};
      updateCommand('installUpdate',version);
      card.remove();
    }catch{toast(tr('无法完成更新，请稍后重试'))}
    finally{button.disabled=false}
  };
  $('#updatePrompt')?.remove();document.body.append(card);
});
let checking,checkedAt=0;
async function checkUpdates(manual=false){
  if(chatWindowId){
    if(manual)toast(tr('请在主窗口检查更新'));
    return;
  }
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
      if(manual)toast(tr('已是最新版本 · ')+(appVersion||pageVersion));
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
    card.innerHTML=`<div class="updateTitle">${icon('download',19)}${upgrade?tr('客户端有新版本 · {0}',e(version)):tr('云端有新版本 · {0}',e(version))}</div>
      <p>${upgrade?tr('当前客户端 {0}。请先手动安装一次，新版将自动下载后续更新。',e(appVersion)):tr('刷新页面即可使用最新功能。')}</p>
      <div><button class="later">${tr('稍后提醒')}</button>${upgrade?`<a class="primary" href="/downloads/${file}" download>${tr('下载更新')}</a>`:`<button class="primary">${tr('立即刷新')}</button>`}</div>`;
    card.querySelector('.later').onclick=()=>{
      localStorage.setItem(snooze,String(Date.now()+86400000));card.remove();
    };
    card.querySelector('.primary').onclick=async()=>{
      if(upgrade){setTimeout(()=>card.remove(),250);return}
      if(updateBusy())
        return toast(tr('请先完成当前操作，再刷新页面'));
      if(db)await save(0);
      location.reload();
    };
    $('#updatePrompt')?.remove();document.body.append(card);
  }catch{if(manual)toast(tr('暂时无法检查更新，请稍后重试'))}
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
    return toast(tr('会话已切换，截图已取消'));
  if(blob.size>10*1048576)return toast(tr('截图超过 10 MB，请缩小选区后重试'));
  confirmFiles([new File([blob],tr('截图-')+Date.now()+'.png',{type:'image/png'})]);
}
window.addEventListener('mychat-capture',async({detail})=>{
  const request=capturing;
  if(!request||request.id!==detail?.id)return;
  try{
    if(detail.error)toast(tr('截图失败，请检查屏幕录制权限或缩小选区'));
    const blob=detail.dataURL?.startsWith('data:image/png;base64,')?await (await fetch(detail.dataURL)).blob():null;
    previewCapture(request,blob);
  }catch{capturing=null;toast(tr('无法读取截图，请重试'))}
});

actionMap.capture=async()=>{
  if(!db||!active()||!current()||!$('#shade').hidden||activeCall)return toast(tr('请先打开聊天窗口'));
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
    if(err.name!=='NotAllowedError'&&err.name!=='AbortError')toast(tr('无法截图，请检查屏幕共享权限'));
  }
};

function cropCapture(request,source){
  let rect,anchor,done=false;
  const point=ev=>{
    const bounds=source.getBoundingClientRect();
    return ['X','Y'].map((a,i)=>Math.min(1,Math.max(0,(ev['client'+a]-(i?bounds.top:bounds.left))/(i?bounds.height:bounds.width))));
  };
  modal(tr('截图'),`<p class="description">${tr('拖动选取区域，或直接使用整张截图。')}</p>
    <div class="cropStage"><div><i hidden></i></div></div>`,tr('预览'),async()=>{
    const [x,y,w,h]=rect||[0,0,1,1];
    const result=document.createElement('canvas');
    result.width=Math.round(w*source.width);result.height=Math.round(h*source.height);
    if(result.width<2||result.height<2)throw new Error(tr('请重新选择更大的区域'));
    result.getContext('2d').drawImage(source,Math.round(x*source.width),Math.round(y*source.height),result.width,result.height,0,0,result.width,result.height);
    const blob=await new Promise(resolve=>result.toBlob(resolve,'image/png'));
    if(!blob)throw new Error(tr('无法生成截图'));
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
