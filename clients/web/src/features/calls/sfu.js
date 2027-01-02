'use strict';
(()=>{
  const t=(zh,en)=>MyChatI18n.locale==='en'?en:zh;
  MyChatI18n.add('en',{'视频会议':'Video meeting'});
  const codePattern=/^[\w-]{32}$/;
  function lobby(code=''){
    if(conference||activeCall)return toast(tr('已有通话进行中'));
    modal(tr('视频会议'),`<p class="description">${t('最多 50 人，无需建群。任何已登录且拥有邀请链接的人均可加入。媒体由 LiveKit 转发，不是端到端加密。默认关闭麦克风和摄像头。','Up to 50 people, no group needed. Anyone signed in with the invitation can join. LiveKit forwards the media; it is not end-to-end encrypted. Mic and camera start off.')}</p>
      <div class="field"><input id="sfuCode" placeholder="${t('邀请码或链接','Invitation code or link')}" value="${e(code)}"></div>
      <button class="link" id="sfuCreate">${t('创建新会议','Create new meeting')}</button>`,tr('加入'),()=>{
      const value=$('#sfuCode').value.trim(),invite=value.split('#meeting=').at(-1);
      if(!codePattern.test(invite))throw new Error(t('请填写有效的邀请码','Enter a valid invitation code'));
      return ()=>join(invite);
    });
    $('#sfuCreate').onclick=()=>{closeModal();join('')};
  }
  actionMap.sfu=()=>lobby();
  window.openMeetingInvite=()=>{
    if(!db||!location.hash.startsWith('#meeting='))return;
    const code=location.hash.slice(9);
    history.replaceState(null,'','/');
    if(codePattern.test(code))lobby(code);
  };
  window.addEventListener('hashchange',window.openMeetingInvite);

  function join(code){
    if(conference||activeCall)return toast(tr('已有通话进行中'));
    const panel=document.createElement('section');
    panel.id='sfu';panel.setAttribute('aria-label',tr('视频会议'));
    panel.innerHTML=`
      <div class="sfuLine"><b>${tr('视频会议')}</b><span id="sfuCount">${tr('连接中')}</span>
        <span id="sfuStatus" role="status"></span>
        <button id="sfuInvite" hidden>${t('复制邀请链接','Copy invitation')}</button>
        <button id="sfuLock" hidden></button><button id="sfuLeave" class="sfuExit">${tr('离开')}</button>
      </div>
      <div class="sfuStage"><div id="sfuVideo"></div><div class="sfuSide">
        <div id="sfuPeople"></div>
        <div class="sfuConsent">
          <label><input type="checkbox" id="sfuRecord">${t('同意主持人在本地录制本次音视频','Allow host to record audio and video locally')}</label>
          <label><input type="checkbox" id="sfuShare">${t('同意主持人将本轮字幕分享给 AI 生成纪要','Allow host to share this roster’s captions with AI for minutes')}</label>
          <small id="sfuVotes"></small>
          <button hidden id="sfuStart"></button>
        </div>
        <div class="sfuLine"><strong>${t('实时字幕','Live captions')}</strong>
          <select id="sfuLang" aria-label="${t('识别语言','Speech language')}"><option value="zh-CN">中文</option><option value="en-US">English</option></select>
          <button id="sfuSpeech">${t('分享我的本机语音字幕','Share my on-device captions')}</button>
        </div>
        <div id="sfuCaptions" aria-live="polite"></div>
        <div class="sfuLine"><input id="sfuText" maxlength="500" placeholder="${t('手动输入字幕','Type a caption')}"><button id="sfuPost">${tr('发送')}</button></div>
        <button hidden id="sfuMinutes">${t('将选中字幕用于 AI 纪要','Use selected captions for AI minutes')}</button>
      </div></div>
      <div class="sfuLine" id="sfuTools">
        <button id="sfuAudio" hidden>${t('播放声音','Play audio')}</button>
        <button id="sfuMic">${tr('取消静音')}</button><button id="sfuCam">${tr('开启摄像头')}</button>
        <button id="sfuScreen">${tr('共享屏幕')}</button><button id="sfuHand">${t('举手','Raise hand')}</button>
        <select id="sfuEffect" aria-label="${t('背景','Background')}">
          <option value="none">${t('原始背景','Original background')}</option>
          <option value="blur">${t('背景模糊','Blur background')}</option>
          <option value="image">${t('虚拟背景（选择图片）','Virtual background (choose image)')}</option>
        </select>
        <input type="file" id="sfuImage" accept="image/jpeg,image/webp,image/png" hidden>
      </div>`;
    const el=id=>panel.querySelector('#sfu'+id);
    document.body.append(panel);
    $('#app').inert=true;
    el('Lang').value=t('zh-CN','en-US');
    el('Screen').hidden=!navigator.mediaDevices?.getDisplayMedia;
    const socket=new WebSocket(location.origin.replace(/^http/,'ws')+'/api/sfu');
    const tracks=new Map();
    let room,sdk,id,invite,state,connected=false,closed=false,beat=Date.now();
    let audioContext,stopCapture,recognition,bgUrl,processor,pendingMinutes,reviewing=false;
    const me=()=>state?.members.find(m=>m.id===id);
    const host=()=>state?.host===id&&!!id;
    const match=()=>connected&&state&&room.localParticipant.identity===id
      &&room.remoteParticipants.size+1===state.members.length
      &&state.members.every(m=>m.ready&&(m.id===id||room.remoteParticipants.has(m.id)));
    const allowed=kind=>match()&&state.members.every(m=>m[kind])&&Date.now()-beat<12000;
    const send=(op,extra={})=>{
      if(!closed&&socket.readyState===1)socket.send(JSON.stringify({op,revision:state?.revision,...extra}));
    };
    const timeout=setInterval(()=>{
      if(Date.now()-beat>=12000)leave(t('会议连接已断开','Meeting disconnected'));
    },1000);
    function stopSpeech(){
      const old=recognition;recognition=null;old?.abort();
      el('Speech').textContent=t('分享我的本机语音字幕','Share my on-device captions');
    }
    function stopRecording(notify=false){
      const stop=stopCapture;
      stopCapture=null;stop?.();
      if(audioContext)audioContext.close().catch(()=>{});
      audioContext=null;
      if(notify&&host())send('recording',{enabled:false});
    }
    function revokeReview(){
      pendingMinutes=null;
      if(reviewing&&modalKind==='aiPanel')closeModal();
      reviewing=false;
    }
    function leave(reason){
      if(closed)return;
      closed=true;connected=false;conference=null;
      clearInterval(timeout);stopRecording();stopSpeech();revokeReview();
      socket.close();room?.disconnect().catch(()=>{});
      if(bgUrl)URL.revokeObjectURL(bgUrl);
      panel.remove();$('#app').inert=false;
      if(reason)toast(reason,4500);
    }
    conference={leave};
    el('Leave').onclick=()=>leave();
    el('Invite').onclick=()=>copyText(location.origin+'/login#meeting='+invite).catch(fail);
    el('Lock').onclick=()=>send('lock',{enabled:!state.locked});
    el('Hand').onclick=()=>send('hand',{enabled:!me().hand});
    for(const field of ['Record','Share']){
      el(field).onchange=()=>{
        const enabled=el(field).checked;
        if(field==='Record'&&!enabled)stopRecording();
        send(field.toLowerCase(),{enabled});
      };
    }
    const busy=new Set();
    function action(name,fn){
      el(name).onclick=async()=>{
        if(!connected||busy.has(name))return;
        busy.add(name);render();
        try{await fn()}catch(err){fail(err)}finally{busy.delete(name);render()}
      };
    }
    action('Start',async()=>{
      if(state.recording)return stopRecording(true);
      if(!window.MediaRecorder||!HTMLCanvasElement.prototype.captureStream)throw new Error(t('浏览器不支持录制','Recording not supported'));
      const revision=state.revision;
      const context=new AudioContext();
      try{
        await context.resume();
        if(closed||!allowed('record')||revision!==state.revision)return;
        audioContext=context;send('recording',{enabled:true});
      }finally{if(audioContext!==context)context.close().catch(()=>{})}
    });
    function applyState(next){
      if(state?.revision!==next.revision){
        stopRecording();revokeReview();
        el('Captions').replaceChildren();
      }
      state=next;
      if(!me())return leave();
      if(!next.recording||!allowed('record')){
        if(stopCapture)stopRecording();
        if(next.recording&&host())stopRecording(true);
      }else if(host()&&!stopCapture){
        if(!audioContext)return stopRecording(true);
        try{
          const rev=next.revision;
          stopCapture=recordMeeting(audioContext,tracks,()=>state.revision===rev&&state.recording&&allowed('record'),()=>stopRecording(true));
          audioContext=null;
        }catch(err){stopRecording(true);fail(err)}
      }
      if(!allowed('share'))revokeReview();
      render();
    }
    function rosterChanged(){
      if(stopCapture||audioContext)stopRecording(true);
      revokeReview();
      render();
    }
    function render(){
      if(closed)return;
      const local=room?.localParticipant,mine=me();
      for(const name of ['Audio','Mic','Cam','Screen','Hand','Effect','Speech','Record','Share','Post']){
        el(name).disabled=!connected||!mine?.ready||busy.has(name);
      }
      if(busy.has('Cam'))el('Effect').disabled=true;
      if(!mine)return;
      el('Count').textContent=state.members.length+' / 50';
      el('Status').textContent=state.recording?t('● 正在录制','● Recording'):match()?'':tr('连接中');
      el('Invite').hidden=el('Lock').hidden=el('Start').hidden=el('Minutes').hidden=!host();
      el('Leave').textContent=host()?tr('结束全体'):tr('离开');
      el('Lock').textContent=state.locked?t('解除锁定','Unlock'):t('锁定会议','Lock meeting');
      el('Hand').textContent=mine.hand?t('放下手','Lower hand'):t('举手','Raise hand');
      el('Mic').textContent=local?.isMicrophoneEnabled?tr('静音'):tr('取消静音');
      el('Cam').textContent=local?.isCameraEnabled?tr('关闭摄像头'):tr('开启摄像头');
      el('Screen').textContent=local?.isScreenShareEnabled?tr('停止共享'):tr('共享屏幕');
      el('Record').checked=mine.record;el('Share').checked=mine.share;
      const count=k=>state.members.filter(m=>m[k]).length+'/'+state.members.length;
      el('Votes').textContent=`${t('录制','Recording')} ${count('record')} · ${t('分享字幕','Share captions')} ${count('share')}`;
      el('Start').disabled=busy.has('Start')||(!state.recording&&(!!audioContext||!allowed('record')));
      el('Start').textContent=state.recording?t('停止并下载录制','Stop and save'):t('录制到本机','Record locally');
      el('Minutes').disabled=!allowed('share')||!el('Captions').querySelector(':checked')||!window.mychatMeetingMinutes;
      el('People').replaceChildren();
      for(const m of state.members){
        const row=document.createElement('div'),name=document.createElement('span');
        name.textContent=(m.hand?'✋ ':'')+m.name+(m.id===id?' · '+tr('我'):'')+(m.id===state.host?t(' · 主持人',' · Host'):'')+(m.ready?'':' …');
        row.append(name);
        if(host()&&m.id!==id){
          const remove=document.createElement('button');remove.textContent=tr('移出');
          remove.onclick=()=>send('remove',{id:m.id});row.append(remove);
        }
        el('People').append(row);
      }
    }
    function caption({revision,id:from,text}){
      const member=state.members.find(m=>m.id===from);
      if(!member||state.revision!==revision)return;
      const line=document.createElement('label'),input=document.createElement('input');
      input.type='checkbox';input.hidden=!host();input.onchange=render;
      line.append(input,member.name+': '+text);
      const log=el('Captions');log.append(line);
      if(log.childElementCount>200)log.firstChild.remove();
      log.scrollTop=log.scrollHeight;
    }
    action('Post',()=>{
      const text=el('Text').value.trim();
      if(text)send('caption',{text});
      el('Text').value='';
    });
    el('Text').onkeydown=event=>{
      event.stopPropagation();
      if(event.key==='Enter'&&!event.isComposing)el('Post').click();
    };
    el('Minutes').onclick=()=>{
      if(!host()||!allowed('share'))return;
      const lines=Array.from(el('Captions').querySelectorAll(':checked'),input=>input.parentNode.textContent);
      if(!lines.length)return;
      pendingMinutes=lines.join('\n');send('minutes');
    };
    action('Speech',async()=>{
      if(recognition)return stopSpeech();
      if(!room.localParticipant.isMicrophoneEnabled)throw new Error(t('请先打开麦克风','Unmute your microphone first'));
      const Recognizer=window.SpeechRecognition||window.webkitSpeechRecognition;
      if(!Recognizer||!('processLocally' in Recognizer.prototype)){
        throw new Error(t('浏览器不支持本机识别，不会使用云端语音服务','On-device recognition unavailable. No cloud fallback.'));
      }
      const engine=new Recognizer();
      engine.lang=el('Lang').value;engine.processLocally=true;engine.continuous=true;
      engine.onresult=event=>{
        if(recognition!==engine||!room.localParticipant.isMicrophoneEnabled)return;
        for(let i=event.resultIndex;i<event.results.length;i++){
          if(event.results[i].isFinal)send('caption',{text:event.results[i][0].transcript.slice(0,500)});
        }
      };
      engine.onerror=()=>{
        if(recognition===engine){
          stopSpeech();toast(t('本机识别失败，请检查麦克风和离线语言包','Check microphone access and installed offline language pack'));
        }
      };
      engine.onend=()=>{if(recognition===engine)stopSpeech()};
      engine.start();recognition=engine;el('Speech').textContent=t('停止字幕','Stop captions');
    });
    action('Audio',()=>room.startAudio());
    action('Mic',()=>{
      const local=room.localParticipant;
      if(local.isMicrophoneEnabled)stopSpeech();
      return local.setMicrophoneEnabled(!local.isMicrophoneEnabled);
    });
    action('Screen',()=>room.localParticipant.setScreenShareEnabled(!room.localParticipant.isScreenShareEnabled));
    async function effect(track){
      const mode=el('Effect').value;
      if(mode==='none'&&!processor)return;
      const options=mode==='image'?{mode:'virtual-background',imagePath:bgUrl}:
        mode==='blur'?{mode:'background-blur',blurRadius:12}:{mode:'disabled'};
      if(processor)return processor.switchTo(options);
      const lib=await import('/sfu/processors.js');
      if(!lib.supportsBackgroundProcessors())throw new Error(t('本机不支持视频背景','Video backgrounds unavailable on this device'));
      const next=lib.BackgroundProcessor({...options,assetPaths:{tasksVisionFileSet:'/sfu/wasm',modelAssetPath:'/sfu/selfie.tflite'}});
      await track.setProcessor(next);processor=next;
    }
    const camera=()=>room?.localParticipant.getTrackPublication(sdk.Track.Source.Camera)?.videoTrack;
    async function cameraOff(){
      const track=camera();
      if(track){await room.localParticipant.unpublishTrack(track);track.stop()}
      processor=null;
    }
    action('Cam',async()=>{
      if(camera())return cameraOff();
      const track=await sdk.createLocalVideoTrack({resolution:sdk.VideoPresets.h540.resolution});
      try{
        await effect(track);
        if(closed)return track.stop();
        await room.localParticipant.publishTrack(track,{source:sdk.Track.Source.Camera});
      }catch(err){track.stop();processor=null;throw err}
    });
    async function updateEffect(){
      const track=camera();
      if(!track)return;
      busy.add('Effect');busy.add('Cam');render();
      try{await effect(track)}catch(err){await cameraOff();fail(err)}
      finally{busy.delete('Effect');busy.delete('Cam');render()}
    }
    el('Effect').onchange=()=>{
      if(el('Effect').value==='image'){el('Image').value='';el('Image').click()}
      else updateEffect().catch(fail);
    };
    el('Image').oncancel=()=>{if(!bgUrl){el('Effect').value='none';updateEffect().catch(fail)}};
    el('Image').onchange=()=>{
      const file=el('Image').files[0];
      if(!file)return;
      if(bgUrl)URL.revokeObjectURL(bgUrl);
      bgUrl=URL.createObjectURL(file);updateEffect().catch(fail);
    };
    function attach(track,participant){
      if(closed||tracks.has(track)||(!participant.isLocal&& !state.members.some(m=>m.id===participant.identity)))return;
      const local=participant===room.localParticipant;
      const name=state.members.find(m=>m.id===participant.identity)?.name||'';
      const element=local&&track.kind==='audio'?null:track.attach();
      tracks.set(track,{element,name});
      if(element){
        element.autoplay=true;element.playsInline=true;element.muted=local;
        if(track.kind==='video'){
          const tile=document.createElement('div'),tag=document.createElement('span');
          tag.textContent=name;tile.append(element,tag);el('Video').append(tile);
        }else panel.append(element);
      }
      render();
    }
    function detach(track){
      const item=tracks.get(track);
      if(!item)return;
      const element=item.element;
      if(element){
        track.detach(element);
        if(track.kind==='video')element.parentNode?.remove();else element.remove();
      }
      tracks.delete(track);render();
    }
    async function connect(welcome){
      id=welcome.id;invite=welcome.code;
      sdk=await import('/sfu/client.js');
      if(closed)return;
      const R=sdk.RoomEvent;
      room=new sdk.Room({
        adaptiveStream:true,dynacast:true,publishDefaults:{simulcast:true},
        audioCaptureDefaults:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},
        reconnectPolicy:{nextRetryDelayInMs:()=>null}
      });
      room.on(R.TrackSubscribed,(track,pub,participant)=>attach(track,participant))
        .on(R.TrackUnsubscribed,detach)
        .on(R.LocalTrackPublished,pub=>attach(pub.track,room.localParticipant))
        .on(R.LocalTrackUnpublished,pub=>detach(pub.track))
        .on(R.TrackMuted,(pub,participant)=>{
          if(participant===room.localParticipant&&pub.kind==='audio')stopSpeech();
          render();
        })
        .on(R.TrackUnmuted,render)
        .on(R.AudioPlaybackStatusChanged,()=>{el('Audio').hidden=room.canPlaybackAudio})
        .on(R.ParticipantConnected,rosterChanged).on(R.ParticipantDisconnected,rosterChanged)
        .on(R.Disconnected,()=>leave(t('媒体连接已断开','Media disconnected')))
        .on(R.Reconnecting,()=>leave(t('媒体连接已断开','Media disconnected')));
      await room.connect(welcome.url,welcome.token);
      if(closed)return room.disconnect();
      connected=true;send('ready');render();
    }
    socket.onopen=()=>send(code?'join':'create',{code});
    socket.onclose=()=>leave(t('会议已结束或连接断开','Meeting ended or disconnected'));
    socket.onmessage=({data})=>{
      if(closed)return;
      const msg=JSON.parse(data);
      switch(msg.op){
        case 'heartbeat': beat=Date.now();socket.send('pong');break;
        case 'error': leave(msg.reason==='disabled'?t('服务器未启用 LiveKit','LiveKit is not configured'):t('请检查邀请码、人数限制、会议锁定或重复加入','Check invitation, capacity, room lock or duplicate join'));break;
        case 'welcome': connect(msg).catch(()=>leave(t('无法连接 LiveKit，请检查部署','Unable to connect to LiveKit. Check deployment.')));break;
        case 'state':applyState(msg);break;
        case 'rejected':pendingMinutes=null;if(audioContext)stopRecording();render();toast(t('成员或授权已变更，请重试','Roster or permissions changed. Retry.'));break;
        case 'caption':caption(msg);break;
        case 'minutes':{
          const text=pendingMinutes;pendingMinutes=null;
          if(text&&host()&&allowed('share')&&state.revision===msg.revision){
            reviewing=true;
            Promise.resolve(window.mychatMeetingMinutes(text)).catch(fail);
          }
        }
      }
    };
    render();el('Leave').focus();
  }
})();
