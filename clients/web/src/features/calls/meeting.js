'use strict';
// One capture pipeline, one fresh ECDH keypair per join. The server routes
// a frame by its leading slot byte without decoding the media.
let conference;
actionMap.meeting=()=>{
 const chat=current();
 if(conference||activeCall)return toast(tr('已有通话进行中'));
 modal(chat.meeting?tr('加入群会议'):tr('发起群会议'),`<p class="description">${e(chatName(chat))} · ${tr('最多 9 人。群成员可从聊天窗口加入。加入后将打开麦克风。')}</p><label class="checkRow"><input id="withCamera" type="checkbox">${tr('同时打开摄像头')}</label>`,tr('加入'),()=>{
   const video=$('#withCamera').checked;return ()=>joinRoom(chat,video);
 });
};
async function joinRoom(chat,video){
 const panel=document.createElement('section');panel.id='conference';
 panel.innerHTML=`<header><b class="label">${e(chatName(chat))}</b><span id="headcount">${tr('连接中')}</span></header>
 <div id="gallery"><div id="mine" class="tile"><video muted playsinline autoplay></video><span>${tr('我')}</span></div></div>
 <footer><button id="roomMic">${tr('静音')}</button><button id="roomCam">${video?tr('关闭摄像头'):tr('开启摄像头')}</button>
 ${navigator.mediaDevices?.getDisplayMedia?`<button id="shareScreen">${tr('共享屏幕')}</button>`:''}
 ${chat.leader===db.me?`<button id="endRoom">${tr('结束全体')}</button>`:''}<button id="leaveRoom">${tr('离开')}</button></footer>`;
 document.body.append(panel);
 const peers=new Map(),local=panel.querySelector('video');
 let stream,socket,screen,camera,closed=false,capture;
 const ctx=new AudioContext();
 function leave(){
   if(closed)return;closed=true;conference=null;socket?.close();
   for(const p of peers.values())p.closed=true;
   clearInterval(capture?.frames);capture?.mic?.port.close();ctx.close().catch(()=>{});
   stream?.getTracks().forEach(t=>t.stop());screen?.stop();camera?.stop();panel.remove();
 }
 conference={leave};$('#leaveRoom').onclick=leave;
 try{
   await ctx.resume();
   stream=await navigator.mediaDevices.getUserMedia({audio:true,video:video?{width:480,height:320}:false});
   if(closed){stream.getTracks().forEach(t=>t.stop());return}
   const audio=stream.getAudioTracks()[0];camera=stream.getVideoTracks()[0];
   const call={audio,video:true,local,playback:{},panel,connected(){}};
   const show=()=>{
     const track=screen||camera;
     local.srcObject=track?new MediaStream([track]):null;
     local.hidden=!track||!track.enabled;call.camera=track||{enabled:false};
   };show();
   $('#roomMic').onclick=ev=>{audio.enabled=!audio.enabled;ev.currentTarget.textContent=audio.enabled?tr('静音'):tr('取消静音')};
   $('#roomCam').onclick=async()=>{
     try{
       if(camera)camera.enabled=!camera.enabled;
       else camera=(await navigator.mediaDevices.getUserMedia({video:true})).getVideoTracks()[0];
       if(closed){camera.stop();return}
       $('#roomCam').textContent=camera.enabled?tr('关闭摄像头'):tr('开启摄像头');show();
     }catch{toast(tr('无法打开摄像头'))}
   };
   if($('#shareScreen'))$('#shareScreen').onclick=async()=>{
     if(screen){screen.stop();screen.onended();return}
     try{
       screen=(await navigator.mediaDevices.getDisplayMedia({video:true})).getVideoTracks()[0];
       if(closed){screen.stop();return}
       $('#shareScreen').textContent=tr('停止共享');
       screen.onended=()=>{screen=null;if(!closed){$('#shareScreen').textContent=tr('共享屏幕');show()}};show();
     }catch{toast(tr('尚未共享屏幕'))}
   };
   const pair=await crypto.subtle.generateKey(curve,false,['deriveKey']);
   const key=JSON.stringify(await crypto.subtle.exportKey('jwk',pair.publicKey));
   await ctx.audioWorklet.addModule('/capture.js');
   if(closed)return;
   socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/meeting?chat='+encodeURIComponent(chat.id));
   socket.binaryType='arraybuffer';
   socket.onopen=()=>socket.send(JSON.stringify({key}));
   socket.onclose=()=>{if(!closed){leave();toast(tr('会议已结束或连接断开，请检查是否已在其他设备加入'))}};
   if($('#endRoom'))$('#endRoom').onclick=()=>socket.send(JSON.stringify({End:true}));
   async function roster(list){
     if(closed)return;
     const me=list.find(p=>p.uid===db.me);
     $('#headcount').textContent=list.length+' / 9';
     for(const [id,p] of peers)if(!list.some(x=>x.id===id&&x.key===p.peerKey)){
       p.closed=true;p.call.panel.remove();peers.delete(id);
     }
     for(const remote of list){
       if(remote===me||peers.has(remote.id))continue;
       const pub=await crypto.subtle.importKey('jwk',JSON.parse(remote.key),curve,false,[]);
       const secret=await crypto.subtle.deriveKey({name:'ECDH',public:pub},pair.privateKey,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
       if(closed)return;
       const tile=document.createElement('div');tile.className='tile';
       tile.innerHTML=`<canvas></canvas><span>${e(display(remote.uid))}</span>${chat.leader===db.me?`<button>${tr('移出')}</button>`:''}`;
       if(tile.querySelector('button'))tile.querySelector('button').onclick=()=>socket.send(JSON.stringify({Remove:remote.id}));
       $('#gallery').append(tile);
       const wire={get bufferedAmount(){return socket.bufferedAmount},get readyState(){return socket.readyState},send(frame){
         const b=new Uint8Array(frame.length+1);b[0]=remote.id;b.set(frame,1);socket.send(b);
       }};
       const p=Object.assign(Object.create(CallRelay.prototype),{socket:wire,ctx,ready:true,tx:0,rx:0,sendSide:me.id<remote.id?1:2,
         key:secret,peerKey:remote.key,screen:tile.querySelector('canvas'),context:new TextEncoder().encode('meeting/'+chat.id),call:{...call,panel:tile},fail:leave});
       peers.set(remote.id,p);
     }
     if(!capture){
       capture=Object.assign(Object.create(CallRelay.prototype),{call,ctx,socket,send(kind,body){for(const p of peers.values())p.send(kind,body)}});
       capture.capture();capture.screen.remove();
     }
   }
   let tasks=Promise.resolve();
   socket.onmessage=ev=>{tasks=tasks.then(()=>{
     if(closed)return;
     if(typeof ev.data==='string')return roster(JSON.parse(ev.data));
     const id=new Uint8Array(ev.data)[0];return peers.get(id)?.receive(ev.data.slice(1));
   }).catch(()=>{leave();toast(tr('会议媒体校验失败'))})};
 }catch(err){leave();throw err}
}
window.addEventListener('pagehide',()=>conference?.leave());
