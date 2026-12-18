'use strict';
async function cropAvatar(file){
  const box=$('#avatarCrop');
  if(!box||!file)return;
  if(file.size>10*1024*1024)throw new Error('请选择 10 MB 以内的图片');
  const source=new Image(),url=URL.createObjectURL(file);
  try{source.src=url;await source.decode()}catch{throw new Error('无法读取图片')}finally{URL.revokeObjectURL(url)}
  if(!box.isConnected)return;
  box.hidden=false;
  box.innerHTML=`<canvas width="512" height="512"></canvas><label>拖动调整位置 · 缩放<input type="range" min="1" max="4" value="1" step="0.01"></label>`;
  const canvas=box.querySelector('canvas'),slider=box.querySelector('input'),ctx=canvas.getContext('2d');
  let x=0,y=0,start;
  function draw(){
    const scale=512/Math.min(source.naturalWidth,source.naturalHeight)*Number(slider.value);
    const w=source.naturalWidth*scale,h=source.naturalHeight*scale;
    x=Math.max((512-w)/2,Math.min((w-512)/2,x));
    y=Math.max((512-h)/2,Math.min((h-512)/2,y));
    ctx.fillStyle='#fff';ctx.fillRect(0,0,512,512);
    ctx.drawImage(source,(512-w)/2+x,(512-h)/2+y,w,h);
    $('#avatarPreview img').src=canvas.toDataURL('image/jpeg',.8);
  }
  canvas.onpointerdown=ev=>{canvas.setPointerCapture(ev.pointerId);start=[ev.clientX,ev.clientY,x,y]};
  canvas.onpointermove=ev=>{
    if(!start)return;
    x=start[2]+(ev.clientX-start[0])*512/canvas.clientWidth;
    y=start[3]+(ev.clientY-start[1])*512/canvas.clientHeight;
    draw();
  };
  canvas.onlostpointercapture=()=>start=null;
  slider.oninput=draw;draw();
  all('.avatars button').forEach(el=>el.classList.remove('chosen'));
  box.scrollIntoView({block:'nearest'});
}

function groupOptions(c){
  const own=c.leader===db.me;
  return `<div class="bio"><span>群主</span>${e(display(c.leader))}</div>
    ${own?line('rename','群聊名称','<span class="label">'+e(chatName(c))+'</span>'):''}
    ${line('notice','群公告','<span class="label">'+e(c.notice||'暂无公告')+'</span>')}
    ${own?line('groupQR','群二维码'):''}
    ${own&&c.members.length>1?line('manageGroup','转让群主','','transfer')+line('manageGroup','移出成员','','remove'):''}
    ${line('endGroup',own?'解散群聊':'退出群聊',' ',own?'dissolve':'leave','danger')}`;
}
async function groupChange(chat,kind,id='',text=''){
  await api('group',{chat,kind,id,text});await refresh();
  if(current()?.id===chat)openDrawer('details');
}
Object.assign(actionMap,{
  notice(){
    const c=current(),own=c.leader===db.me;
    modal('群公告',own?`<textarea class="noticeText" maxlength="500" placeholder="填写群公告，清空可移除">${e(c.notice)}</textarea>`:`<div class="noticeRead">${e(c.notice||'暂无公告')}</div>`,own?'发布':null,()=>groupChange(c.id,'notice','',$('.noticeText').value));
  },
  manageGroup(kind){
    const c=current(),name=kind==='transfer'?'转让群主':'移出成员';
    modal(name,others(c).map(id=>`<button class="checkRow" data-do="groupTarget" data-kind="${kind}" data-id="${e(id)}">${avatar(id,32)}<span class="label">${e(display(id))}</span>${icon('right',15)}</button>`).join(''));
  },
  groupTarget(id,el){
    const c=current(),k=el.dataset.kind;
    ask(k==='transfer'?'转让群主':'移出成员',k==='transfer'?'将群主权限交给 '+display(id)+'？':'将 '+display(id)+' 移出本群？','确定',()=>groupChange(c.id,k,id));
  },
  endGroup(k){
    const c=current(),name=k==='leave'?'退出群聊':'解散群聊';
    ask(name,(k==='leave'?'退出后你':'解散后所有成员')+'将无法再查看本群消息。确认继续？',name,()=>groupChange(c.id,k));
  }
});

let codec;
async function loadQR(){
  if(!codec)codec=Promise.all(['qrcode','jsQR'].map(name=>new Promise((resolve,reject)=>{
    const s=document.createElement('script');s.src='/qr/'+name+'.js';s.onload=resolve;s.onerror=reject;document.head.append(s);
  })));
  try{await codec}catch{codec=null;throw new Error('二维码组件加载失败，请重试')}
}
function mychatMatrix(text){
  const code=qrcode(0,'M');
  code.addData(text);code.make();
  const n=code.getModuleCount(),size=n+8,data=new Uint8Array(size*size);
  for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(code.isDark(y,x))data[(y+4)*size+x+4]=1;
  return data;
}
async function showQR(group,reset=false){
  const c=group?current():null;
  const link=group?await api('groupCode',{chat:c.id,kind:reset?'reset':''}):null;
  const url=location.origin+'/#'+(group?'group='+link.key:'friend='+user(db.me).handle);
  modal(group?'群二维码':'我的二维码',`<section class="codeSheet">
    ${group?chatAvatar(c,48):avatar(db.me,48)}<h2>${e(group?chatName(c):display(db.me))}</h2>
    <canvas id="qrCode" aria-label="二维码"></canvas>
    <small>${group?'扫码可加入群聊并查看历史消息 · '+time(link.until)+' 到期':'扫码添加我为好友 · @'+e(user(db.me).handle)}</small>
    <div><button class="secondary" id="codeCopy">复制链接</button><button class="primary" id="codeSave" disabled>保存图片</button></div>
    ${group?'<button class="link" data-do="resetQR">重置二维码</button><button class="danger" data-do="revokeQR">停用二维码</button>':''}</section>`,null,null,'qrSheet');
  $('#codeCopy').onclick=()=>copyText(url).catch(fail);
  const canvas=$('#qrCode');
  await loadQR();if(!canvas.isConnected)return;
  const data=mychatMatrix(url),size=Math.sqrt(data.length),scale=10;
  canvas.width=canvas.height=size*scale;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.fillStyle='#142a25';
  data.forEach((v,i)=>{if(v)ctx.fillRect(i%size*scale,Math.floor(i/size)*scale,scale,scale)});
  $('#codeSave').disabled=false;
  $('#codeSave').onclick=()=>canvas.toBlob(blob=>downloadURL(URL.createObjectURL(blob),'MyChat-二维码.png',true));
}
async function handleCode(text){
  let url;
  try{url=new URL(text)}catch{}
  if(!url||url.origin!==location.origin||url.pathname!=='/'||url.username||url.password)throw new Error('请选择本站的 MyChat 二维码');
  const args=new URLSearchParams(url.hash.slice(1));
  if(/^[a-z][a-z0-9_]{2,23}$/.test(args.get('friend')||'')){
    addFriend();$('#friendID').value=args.get('friend');return;
  }
  const key=args.get('group')||'';
  if(!/^[\w-]{32}$/.test(key))throw new Error('无法识别该二维码');
  const info=await api('previewCode',{id:key});
  ask(info.name||'群聊',`群主 ${info.owner} · ${info.count} 位成员。${info.joined?'你已经在该群内。':'加入后可以查看群聊历史，群成员可查看你的资料。'}`,info.joined?'打开群聊':'加入群聊',async()=>{
    const r=await api('joinCode',{id:key});await refresh();return ()=>openChat(r.id);
  });
}
function openInvite(){
  if(!/^#(group|friend)=/.test(location.hash))return;
  const link=location.href;history.replaceState(null,'','/');handleCode(link).catch(fail);
}
window.addEventListener('hashchange',()=>{if(db)openInvite()});
function decodeFrame(obj){
  const w=obj.videoWidth||obj.naturalWidth,h=obj.videoHeight||obj.naturalHeight;
  if(!w||!h)return '';
  const scale=Math.min(1,1200/Math.max(w,h)),canvas=document.createElement('canvas');
  canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
  const ctx=canvas.getContext('2d');ctx.drawImage(obj,0,0,canvas.width,canvas.height);
  return jsQR(ctx.getImageData(0,0,canvas.width,canvas.height).data,canvas.width,canvas.height)?.data||'';
}
Object.assign(actionMap,{
  myQR:()=>showQR(false),groupQR:()=>showQR(true),
  resetQR:()=>ask('重置二维码','旧二维码将立即失效。','重置',()=>()=>showQR(true,true)),
  revokeQR(){const chat=current().id;ask('停用二维码','已分享的群二维码将立即失效。','停用',async()=>{await api('groupCode',{chat,kind:'revoke'});toast('已停用')})},
  scanQR(){
    modal('扫一扫',`<div class="codeSheet">${icon('qr',62)}<p>识别好友或群聊二维码</p><small>图片只在设备内识别</small><button class="primary" data-do="cameraQR">打开摄像头</button><button class="secondary" data-do="imageQR">从图片识别</button><button class="link" data-do="pasteQR">粘贴邀请链接</button></div>`);
  },
  pasteQR(){editValue('邀请链接','',512,v=>()=>handleCode(v.trim()))},
  imageQR(){pick('image/*',false,async files=>{
    const img=new Image();img.src=URL.createObjectURL(files[0]);
    try{
      await Promise.all([img.decode(),loadQR()]);const text=decodeFrame(img);
      if(!text)throw new Error('未识别到二维码');await handleCode(text);
    }finally{URL.revokeObjectURL(img.src)}
  })},
  async cameraQR(){
    if(activeCall||recorder?.state==='recording')return toast('请先结束通话或录音');
    modal('对准二维码','<video id="scanner" autoplay muted playsinline></video><p class="description">请将二维码完整放入画面</p>');
    const v=$('#scanner');
    let stream,timer;
    const stop=()=>{clearInterval(timer);stream?.getTracks().forEach(t=>t.stop());v.srcObject=null};
    onClose=stop;
    try{
      stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
      if(!v.isConnected)return stop();
      v.srcObject=stream;await Promise.all([v.play(),loadQR()]);
      if(!v.isConnected)return stop();
      timer=setInterval(()=>{
        const text=decodeFrame(v);
        if(text){closeModal();handleCode(text).catch(fail)}
      },330);
    }catch{stop();if(v.isConnected){closeModal();toast('无法扫码，请检查摄像头权限或从图片识别')}}
  }
});

let chosenTag='';
function taggedContacts(friends){
  const tags=[...new Set(friends.flatMap(f=>p.tags[f.id]||[]))];
  if(!tags.includes(chosenTag))chosenTag='';
  const list=chosenTag?friends.filter(f=>p.tags[f.id]?.includes(chosenTag)):friends;
  return (tags.length?`<div class="tagFilter">${['',...tags].map(t=>`<button class="${chosenTag===t?'current':''}" data-do="tagFilter" data-id="${e(t)}">${e(t||'全部')}</button>`).join('')}</div>`:'')+
    (list.length?groupLabel('联系人 · '+list.length)+list.map(contactRow).join(''):'');
}
actionMap.tagFilter=id=>{chosenTag=id;renderList()};
actionMap.tags=id=>editValue('联系人标签（用逗号分隔）',(p.tags[id]||[]).join('，'),100,value=>{
  p.tags[id]=[...new Set(value.split(/[，,]/).map(x=>x.trim()).filter(Boolean))];
  save(0);render();
});

shapes.mention='<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>';
actionMap.mention=()=>{
  const c=current();
  if(!others(c).length)return toast('群里还没有其他成员');
  modal('提及群成员',others(c).map(id=>`<button class="checkRow" data-do="mentionPerson" data-id="${e(id)}">${avatar(id,32)}<span class="label">${e(display(id))}</span><small>@${e(user(id).handle)}</small></button>`).join(''));
};
actionMap.mentionPerson=id=>{
  const prev=$compose.value.slice(0,$compose.selectionStart);
  closeModal();
  insertText((/[a-z0-9_]$/i.test(prev)?' ':'')+'@'+user(id).handle+' ');
};


actionMap.batch=id=>{
  const c=current(),items=messages(c).filter(m=>!m.revoked&&['text','image','file','voice','video'].includes(m.kind));
  modal('多选转发',`<p class="description">按原顺序逐条发送，最多 30 条</p><div class="scroll batchList">${items.map(m=>`<label class="checkRow"><input type="checkbox" value="${e(m.id)}" ${m.id===id?'checked':''}><span class="label"><small>${e(display(m.from))} · ${time(m.at,true)}</small>${e(preview(m))}</span></label>`).join('')}</div>`,'下一步',()=>{
    const ids=all('.batchList input:checked').map(el=>el.value);
    if(!ids.length||ids.length>30)throw new Error('请选择 1 至 30 条消息');
    return ()=>{
      modal('转发 '+ids.length+' 条消息给',chats().map(t=>`<button type="button" class="checkRow" data-target="${e(t.id)}">${chatAvatar(t,34)}<span class="label">${e(chatName(t))}</span></button>`).join(''));
      for(const el of all('#modal [data-target]'))el.onclick=()=>{
        const target=el.dataset.target;
        ask('转发给 '+chatName(chatBy(target)),'确认逐条发送这 '+ids.length+' 条消息？','发送',async()=>{
          await api('forwardBatch',{chat:c.id,id:target,ids});await refresh();toast('已转发 '+ids.length+' 条消息');
        });
      };
    };
  });
  $('.batchList input:checked')?.scrollIntoView({block:'center'});
};

const faces=['👍','❤️','😂','😮','👏','🎉'];
function reactions(m){
  if(!m.reactions)return '';
  const groups=faces.map(face=>{
    const ids=Object.keys(m.reactions).filter(id=>m.reactions[id]===face);
    return ids.length?`<button title="${e(ids.map(display).join('、'))}" data-do="respondEmoji" data-id="${e(m.id)}" data-face="${face}" class="${ids.includes(db.me)?'mine':''}">${face} ${ids.length}</button>`:'';
  }).join('');
  return groups?'<div class="reactions">'+groups+'</div>':'';
}
actionMap.react=(id,el)=>pop(document.getElementById('m-'+id)||el,
  `<div class="faceBar">${faces.map(f=>`<button data-do="respondEmoji" data-id="${e(id)}" data-face="${f}">${f}</button>`).join('')}</div>`);
actionMap.respondEmoji=async(id,el)=>{
  await api('react',{chat:current().id,id,text:el.dataset.face});await refresh();
};


shapes.poll='<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 15v-4m4 4V7m4 8v-2"/>';
function pollCard(m){
  const {votes,closed,options}=m.poll,total=Object.keys(votes).length,mine=votes[db.me];
  return `<div class="pollCard"><small>${icon('poll',16)} 群投票 · ${closed?'已结束':mine?'已投票':'单选'} · ${total} 人参与</small>
    <b>${e(m.text)}</b>${options.map((option,i)=>{
      const ids=Object.keys(votes).filter(k=>votes[k]===i+1),pct=Math.round(100*ids.length/(total||1));
      return `<button data-do="vote" data-id="${e(m.id)}" data-index="${i+1}" title="${e(ids.map(display).join('、'))}" ${mine||closed?'disabled':''}><i style="width:${pct}%"></i><span>${mine===i+1?'✓ ':''}${e(option)}</span><span>${ids.length} 票</span></button>`;
    }).join('')}<footer><small>实名 · 每人一票</small>${!closed&&(m.from===db.me||current()?.leader===db.me)?`<button data-do="closePoll" data-id="${e(m.id)}">结束投票</button>`:''}</footer></div>`;
}
actionMap.createPoll=()=>{
  const chat=current().id;
  modal('发起群投票','<div class="field"><input id="pollTitle" maxlength="100" placeholder="投票主题"></div><textarea class="noticeText" id="pollOptions" placeholder="每行一个选项，共 2 至 8 项"></textarea><p class="description">实名单选，提交后不能改票。发起人和群主可结束投票。</p>','发起',async()=>{
    await api('poll',{chat,text:$('#pollTitle').value,options:$('#pollOptions').value.split('\n').map(s=>s.trim()).filter(Boolean)});
    await refresh();scrollBottom();
  });
};
actionMap.vote=(id,el)=>{
  const chat=current().id,amount=Number(el.dataset.index);
  ask('确认投票','选择「'+findMessage(id).poll.options[amount-1]+'」后不可更改，全群可见。','投票',async()=>{
    await api('vote',{chat,id,amount});await refresh();
  });
};
actionMap.closePoll=id=>{
  const chat=current().id;
  ask('结束投票','结束后将不再接受新投票。','结束',async()=>{await api('closePoll',{chat,id});await refresh()});
};

actionMap.devices=async()=>{
  const {items}=await api('devices',{});
  const date=t=>new Date(t).toLocaleString('zh-CN');
  modal('登录设备管理',`<p class="description">每次登录单独列出。退出后，该设备需要重新登录。</p>${items.map(d=>`<div class="device"><div><b>${e(d.name)}</b>${d.created?'<small>登录于 '+e(date(d.created))+'</small>':''}<small>有效至 ${e(date(d.until))}</small></div>${d.current?'<strong>本机</strong>':`<button class="danger" data-do="signoutDevice" data-id="${e(d.id)}" data-name="${e(d.name)}">退出</button>`}</div>`).join('')}`);
};
actionMap.signoutDevice=(id,el)=>{
  ask('退出其他设备','确认让 '+el.dataset.name+' 退出登录？','退出',async()=>{
    await api('signoutDevice',{id});return actionMap.devices;
  });
};

actionMap.inviteMember=id=>{
  const u=user(id);
  if(!u.handle)return toast('该成员已退出群聊');
  addFriend();$('#friendID').value=u.handle;
};
