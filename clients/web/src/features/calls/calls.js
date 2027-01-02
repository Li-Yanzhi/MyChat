'use strict';

shapes.callAudio='<path d="M5.1 3.1 7.6 3a1 1 0 0 1 1 .65l1.5 4.1a1 1 0 0 1-.24 1.12l-1.8 1.77a14.5 14.5 0 0 0 5.3 5.3l1.77-1.8a1 1 0 0 1 1.12-.24l4.1 1.5a1 1 0 0 1 .65 1l-.1 2.5A2.6 2.6 0 0 1 18.2 21C10.4 20.5 3.5 13.6 3 5.8a2.6 2.6 0 0 1 2.1-2.7Z"/>';
shapes.callVideo='<rect x="2" y="5.2" width="13.5" height="13.6" rx="2.5"/><path d="m15.5 10 5.4-3.3q1.1-.7 1.1.6v9.4q0 1.3-1.1.6L15.5 14"/>';
shapes.callShrink='<path d="M9.5 3v6.5H3M21 14.5h-6.5V21"/>';
shapes.callExpand='<path d="M3.5 10V3.5H10M14 20.5h6.5V14"/>';

function supportsCalls(){
  return !!(window.isSecureContext && window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
}

let activeCall = null, lastSignal = 0;

class PeerCall {
  constructor(peer,id,video,outgoing){
    this.peer=peer;
    this.id=id;
    this.video=video;
    this.outgoing=outgoing;
    this.outbox=Promise.resolve();
    this.inbox=Promise.resolve();
    this.pendingICE=[];
    this.received=new MediaStream();
    this.panel=document.createElement('dialog');
    const panel=this.panel;
    const title=video?tr('视频通话'):tr('语音通话');
    const invitation=video?tr('邀请你进行视频通话'):tr('邀请你进行语音通话');
    panel.id='callPanel';
    panel.setAttribute('aria-label',title);
    panel.classList.toggle('withVideo',video);
    panel.innerHTML=`
      <${video?'video':'audio'} class="remoteFeed" autoplay playsinline></${video?'video':'audio'}>
      <div class="callInfo">
        ${avatar(peer,94)}
        <h2>${e(display(peer))}</h2>
        <div class="callStatus" role="status"></div>
      </div>
      <div class="callTop">
        <button data-call="size" aria-label="${e(tr('缩小通话窗口'))}">${icon('callShrink',18)}</button>
        <span>${icon(video?'callVideo':'callAudio',15)} ${e(title)}</span>
      </div>
      <video class="localFeed" autoplay muted playsinline hidden></video>
      <button class="callPlayback" data-call="play" hidden>${tr('点击播放对方的声音')}</button>
      <div class="callActions"></div>`;
    this.remote=panel.querySelector('.remoteFeed');
    this.remote.srcObject=this.received;
    this.local=panel.querySelector('.localFeed');
    this.local.muted=true;
    this.status=panel.querySelector('.callStatus');
    this.controls=panel.querySelector('.callActions');
    this.playback=panel.querySelector('.callPlayback');
    panel.addEventListener('click',ev=>{
      ev.stopPropagation();
      const button=ev.target.closest('[data-call]');
      if(button)this.press(button.dataset.call);
      else if(panel.classList.contains('mini'))this.press('size');
    });
    panel.addEventListener('cancel',ev=>{ev.preventDefault();this.press('size')});
    panel.addEventListener('keydown',ev=>ev.stopPropagation());
    document.body.append(panel);
    hydrate(panel);
    activeCall=this;
    this.stage(outgoing?'preparing':'incoming',outgoing?tr('正在准备通话…'):invitation,40000);
    panel.showModal();
    this.tick=setInterval(()=>{
      if(this.phase==='connected')this.status.textContent=this.elapsed();
      if(!online){
        this.offlineSince ||= Date.now();
        if(Date.now()-this.offlineSince>8000)this.finish(tr('聊天连接已断开'),'end','network');
      }else this.offlineSince=0;
    },1000);
    if(!outgoing && p.notify && !document.hasFocus())host('notify',{title:display(peer),body:invitation});
  }

  elapsed(){
    const seconds=Math.floor((Date.now()-this.started)/1000);
    const duration=pad(Math.floor(seconds/60))+':'+pad(seconds%60);
    return this.relay?tr('{0} · 云端中继',duration):duration;
  }

  stage(phase,text,timeout=0){
    this.phase=this.panel.dataset.phase=phase;
    this.status.textContent=text;
    clearTimeout(this.timer);
    if(timeout)this.timer=setTimeout(()=>{
      const note=phase==='incoming'?tr('未接来电'):phase==='waiting'?tr('对方未接听'):tr('通话连接超时');
      this.finish(note,phase==='incoming'?'reject':'end',phase==='incoming'||phase==='waiting'?'unanswered':'timeout');
    },timeout);
    this.renderControls();
  }

  renderControls(){
    const button=(id,label,shape,off=false)=>`<button class="${off?'off':''}" data-call="${id}" aria-label="${e(label)}">
      <span>${icon(shape,24)}</span>${e(label)}</button>`;
    if(this.phase==='incoming'){
      this.controls.innerHTML=button('reject',tr('拒绝'),'callAudio')+button('answer',tr('接听'),this.video?'callVideo':'callAudio');
    }else{
      this.controls.innerHTML=
        (this.stream?button('mic',this.audio.enabled?tr('静音'):tr('取消静音'),'mic',!this.audio.enabled):'')+
        button('end',this.started?tr('挂断'):tr('取消'),'callAudio')+
        (this.camera?button('camera',this.camera.enabled?tr('关摄像头'):tr('开摄像头'),'callVideo',!this.camera.enabled):'');
    }
  }

  press(action){
    switch(action){
      case 'size': {
        const mini=this.panel.classList.toggle('mini');
        const button=this.panel.querySelector('[data-call=size]');
        button.innerHTML=icon(mini?'callExpand':'callShrink',18);
        button.setAttribute('aria-label',mini?tr('展开通话窗口'):tr('缩小通话窗口'));
        this.panel.close();
        if(mini)this.panel.show();else this.panel.showModal();
        break;
      }
      case 'answer': if(this.phase==='incoming')this.prepare();break;
      case 'reject': this.finish(tr('已拒绝'),'reject');break;
      case 'end': this.finish(this.started?tr('通话已结束'):tr('已取消'),'end',this.started?'hangup':'cancel');break;
      case 'mic': this.audio.enabled=!this.audio.enabled;this.renderControls();break;
      case 'camera':
        this.camera.enabled=!this.camera.enabled;
        this.local.hidden=!this.camera.enabled;
        this.renderControls();break;
      case 'play': this.play();break;
    }
  }

  async play(){
    try{
      if(this.relay)await this.relay.ctx.resume();
      else await this.remote.play();
      this.playback.hidden=true;
    }
    catch{this.playback.hidden=false}
  }

  // Preserve delivery order even if the user cancels during a pending invite.
  signal(type,data={}){
    const terminal=type==='end'||type==='reject';
    this.outbox=this.outbox.then(()=>{
      if((this.done&&!terminal)||(this.relay&&['ice','offer','answer'].includes(type)))return;
      const body={to:this.peer,call:this.id,type,data};
      return api('signal',body,terminal?{keepalive:true}:{});
    }).catch(error=>{
      if(!this.done)this.finish(error.message||tr('通话信令中断'),error.status?'':'end','network');
    });
    return this.outbox;
  }

  async prepare(){
    this.stage('preparing',this.video?tr('正在打开摄像头和麦克风…'):tr('正在打开麦克风…'),35000);
    if(window.AudioWorkletNode&&crypto.subtle){
      try{this.backup=new CallRelay(this)}catch{/* Direct calls remain available. */}
    }
    try{
      // Only entered directly from a dial or answer button. Permission prompts
      // can resolve late, after the other party has already disconnected.
      const stream=await navigator.mediaDevices.getUserMedia({
        audio:true,video:this.video?{width:{ideal:960},height:{ideal:540},frameRate:{ideal:24}}:false
      });
      if(this.done){stream.getTracks().forEach(t=>t.stop());return}
      this.stream=stream;
      this.audio=stream.getAudioTracks()[0];
      this.camera=stream.getVideoTracks()[0];
      if(!this.audio||(this.video&&!this.camera))throw new Error('No media');
      stream.getTracks().forEach(t=>t.onended=()=>this.finish(tr('通话设备已断开'),'end','device'));
      if(this.camera){
        this.local.srcObject=stream;
        this.local.hidden=false;
        this.local.play().catch(()=>{});
      }
    }catch{
      this.finish(this.video?tr('无法使用摄像头或麦克风，请检查设备和权限'):tr('无法使用麦克风，请检查设备和权限'),this.outgoing?null:'reject','device');
      return;
    }
    const key=await this.backup?.publicKey;
    if(this.done)return;
    if(this.outgoing){
      this.stage('waiting',tr('正在等待对方接听…'),35000);
      this.invited=true;
      this.signal('invite',{video:this.video,key});
    }else{
      this.signal('accept',{key});
      try{this.connect()}catch{this.fallback()}
    }
  }

  connected(){
    clearTimeout(this.retry);
    this.started ||= Date.now();
    if(this.phase!=='connected')this.stage('connected',this.elapsed());
  }

  async fallback(notify=true){
    if(this.done||this.relay)return;
    if(!this.backup||!this.peerKey){
      this.finish(tr('无法直连，请双方重新打开云端页面后重试'),'end','network');
      return;
    }
    clearTimeout(this.retry);
    this.relay=this.backup;
    this.stage('connecting',tr('正在通过云端连接…'),16000);
    this.pc?.close();
    this.pc=null;
    this.remote.srcObject=null;
    this.remote.remove();
    this.playback.hidden=true;
    this.panel.classList.remove('hasRemote');
    if(notify)await this.signal('relay');
    if(this.done)return;
    try{await this.relay.open()}catch{this.relay.fail()}
  }

  connect(){
    this.stage('connecting',tr('正在连接…'),22000);
    if(this.backup&&this.peerKey)this.retry=setTimeout(()=>this.fallback(),5000);
    const pc=this.pc=new RTCPeerConnection({iceServers:[]});
    this.stream.getTracks().forEach(track=>pc.addTrack(track,this.stream));
    pc.onicecandidate=({candidate:c})=>{
      if(c?.candidate&&!this.relay)this.signal('ice',{candidate:c.candidate,sdpMid:c.sdpMid,sdpMLineIndex:c.sdpMLineIndex,usernameFragment:c.usernameFragment});
    };
    pc.ontrack=ev=>{
      if(this.done||this.relay)return;
      this.received.addTrack(ev.track);
      if(ev.track.kind==='video')this.panel.classList.add('hasRemote');
      this.play();
    };
    const stateChanged=()=>{
      if(this.done||this.relay)return;
      const state=pc.connectionState||pc.iceConnectionState;
      if(state==='connected'||state==='completed'){
        this.connected();
      }else if(state==='failed'||state==='closed'){
        this.fallback();
      }else if(state==='disconnected'&&this.phase!=='reconnecting'){
        clearTimeout(this.retry);
        if(this.backup&&this.peerKey)this.retry=setTimeout(()=>this.fallback(),3500);
        this.stage('reconnecting',tr('连接中断，正在重连…'),10000);
      }
    };
    pc.onconnectionstatechange=pc.oniceconnectionstatechange=stateChanged;
  }

  async receive({type,data}){
    if(this.done||this.relay)return;
    if((type==='offer'||type==='relay')&&!this.outgoing&&!this.pc){
      this.finish(tr('已在其他设备接听'));
      return;
    }
    if(type==='relay')return this.fallback(false);
    if(type==='accept'&&this.outgoing&&this.phase==='waiting'){
      this.peerKey=data?.key;
      this.connect();
      const pc=this.pc;
      await pc.setLocalDescription(await pc.createOffer());
      return this.signal('offer',{type:'offer',sdp:pc.localDescription.sdp});
    }
    const pc=this.pc;
    if(!pc)return;
    if(type==='ice'&&data?.candidate){
      if(pc.remoteDescription)await pc.addIceCandidate(data).catch(()=>{});
      else if(this.pendingICE.length<128)this.pendingICE.push(data);
      return;
    }
    if(pc.remoteDescription||type!==(this.outgoing?'answer':'offer')||typeof data?.sdp!=='string')return;
    await pc.setRemoteDescription({type,sdp:data.sdp});
    for(const candidate of this.pendingICE)await pc.addIceCandidate(candidate).catch(()=>{});
    this.pendingICE=[];
    if(type==='offer'){
      await pc.setLocalDescription(await pc.createAnswer());
      await this.signal('answer',{type:'answer',sdp:pc.localDescription.sdp});
    }
  }

  finish(message,signal,reason){
    if(this.done)return;
    this.done=true;
    clearTimeout(this.timer);
    clearInterval(this.tick);
    clearTimeout(this.retry);
    this.backup?.close();
    if(signal&&(!this.outgoing||this.invited))this.signal(signal,{reason});
    this.stream?.getTracks().forEach(t=>t.stop());
    this.received.getTracks().forEach(t=>t.stop());
    this.pc?.close();
    this.local.srcObject=this.remote.srcObject=null;
    this.panel.close();
    this.panel.remove();
    activeCall=null;
    if(message)toast(message+(this.started?' · '+this.elapsed():''));
  }
}

function dial(video){
  if(activeCall||conference)return toast(tr('正在通话中'));
  const chat=current();
  if(!supportsCalls()||!chat||chat.members.length!==2)return toast(tr('此会话暂不支持通话'));
  const peer=others(chat)[0];
  if(!user(peer).callable)return toast(tr('对方暂时无法接听'));
  const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  new PeerCall(peer,id,video,true).prepare();
}
actionMap.audioCall=()=>dial(false);
actionMap.videoCall=()=>dial(true);

// Snapshots may repeat the same events. Skip the initial history on every launch.
function handleSignals(signals,initial=false){
  for(const s of signals){
    if(!Number.isSafeInteger(s.seq)||s.seq<=lastSignal)continue;
    lastSignal=s.seq;
    if(initial)continue;
    const call=activeCall;
    if(s.type==='invite'){
      if(call||conference||!supportsCalls()||recorder?.state==='recording'){
        api('signal',{type:'busy',call:s.call,to:s.from,data:{}}).catch(()=>{});
      }else{
        const incoming=new PeerCall(s.from,s.call,s.data?.video===true,false);
        incoming.peerKey=s.data?.key;
      }
      continue;
    }
    if(!call||call.id!==s.call||call.peer!==s.from)continue;
    if(['end','reject','busy'].includes(s.type)){
      const reasons=new Map([
        ['cancel',tr('对方已取消')],['hangup',tr('通话已结束')],['unanswered',tr('无人接听')],
        ['device',call.video?tr('对方无法使用摄像头或麦克风'):tr('对方无法使用麦克风')],
        ['network',tr('通话网络连接失败，请重试')],['timeout',tr('通话连接超时，请重试')],['left',tr('对方已离开通话')]
      ]);
      call.finish(reasons.get(s.data?.reason)||(s.type==='busy'?tr('对方正在通话中'):s.type==='reject'?tr('对方已拒绝'):tr('通话已结束')));
      continue;
    }
    call.inbox=call.inbox.then(()=>call.receive(s)).catch(()=>call.fallback());
  }
}
window.addEventListener('pagehide',()=>activeCall?.finish('','end','left'));
