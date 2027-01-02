'use strict';
const $picker=$('#picker');
const actionMap={
  view:changeView,
  back(){cancelSelection();document.body.classList.remove('detail');if(view==='feed')changeView('chats');closeDrawer();renderList()},
  search(){if(small())document.body.classList.remove('detail');$search.focus();$search.select()},
  fileCenter:()=>openFileCenter(),popChat:()=>openChatWindow(),
  clearSearch(){clearSearch();renderList();if(view==='favorites')renderStars();$search.focus()},
  add(id,el){pop(el,[['addFriend',tr('添加好友'),'userplus'],['myQR',tr('我的二维码'),'qr'],['scanQR',tr('扫一扫'),'camera'],['new',tr('发起聊天'),'chat'],['assistant',tr('文件传输助手'),'transfer']])},
  menu(id,el){pop(el,[['profile',tr('个人信息'),'contacts'],['wallet',tr('积分钱包'),'wallet'],['assistant',tr('文件传输助手'),'transfer'],'-',['settings',tr('设置'),'settings'],['about',tr('关于 MyChat'),'chat'],!document.body.dataset.webOnly&&['downloads',tr('下载客户端'),'download'],['logout',tr('退出登录'),'left']])},
  assistant(){openChat(db.chats.find(isSelfChat).id)},
  settings,profile,about,avatar:avatarSelect,avatarGroup,
  customAvatar(){pick("image/*",false,files=>cropAvatar(files[0]))},
  set(id,el){p[id]=el.dataset.value||!p[id];applyTheme();save(0);render();settings()},
  dismiss:closeModal,ok:submit,
  chat:id=>openChat(id),jump:(id,el)=>openChat(el.dataset.chat,id),bottom:scrollBottom,
  new:()=>pickFriends(false),extend:()=>pickFriends(true),dm:id=>newChat([id]),
  person(id){modal(tr('详细资料'),userCard(id))},
  contact(id){closeDrawer();clearSearch();contact=id;view='contacts';document.body.classList.add('detail');render(true)},
  groups(){actionMap.contact('groups')},
  alias(id){editValue(tr('设置备注'),p.aliases[id]||'',40,val=>{
    p.aliases[id]=val;save(0);render();if(drawer)openDrawer(drawer);
  })},
  rename(){
    const c=current();
    editValue(tr('群聊名称'),c.name,120,async name=>{
      await api('edit',{chat:c.id,name});await refresh()
    });
  },
  details(){drawer==='details'?closeDrawer():openDrawer('details')},
  history(){openDrawer('history')},closeDrawer,
  filterHistory(id,el){$('.tabs .on').classList.remove('on');el.classList.add('on');filterHistory()},
  pin:id=>flip('pin',id),mute:id=>flip('mute',id),
  read(id){const c=chatBy(id);p.seen[id]=last(c)?.at||0;save();render();scheduleAck()},
  hide(id){
    p.hide[id]=Math.max(last(chatBy(id))?.at||0,1);
    if(selected===id){selected=chats()[0]?.id;p.last=selected;closeDrawer();clearQuote()}
    save(0);render(true);
  },
  clear(){
    const c=current();
    ask(tr('清空聊天记录'),tr('仅从你的会话中隐藏已有消息。对方记录、收藏和 Mac 上的附件不会被删除。'),tr('清空'),()=>{
      p.clear[c.id]=last(c)?.at||0;delete p.draft[c.id];save(0);closeDrawer();render(true);
    });
  },
  export(){
    const c=current();
    const text=messages(c).map(m=>new Date(m.at).toLocaleString(MyChatI18n.locale)+'  '+display(m.from)+'\n'+preview(m)).join('\n\n');
    downloadURL(URL.createObjectURL(new Blob([text],{type:'text/plain;charset=utf-8'})),chatName(c)+tr('-聊天记录.txt'),true);
  },
  emoji(id,el){
    const symbols='😀 😄 😁 😂 🤣 😊 😌 😍 🥰 😘 😎 😇 🙂 🙃 🤔 🧐 😏 😋 😜 😅 🥹 🥺 😭 😢 😔 😳 😤 😡 🫣 🤗 🤫 🤭 😴 🤯 😱 👻 🎃 🤖 🐶 🐱 🐰 🐼 🐣 🐳 🌸 🌹 🌻 🍀 ☀️ 🌙 ⭐️ 🌈 🍉 🍎 ☕️ 🍺 🍰 🍜 🎂 🎉 🎁 🎈 🎵 ❤️ 🧡 💛 💚 💙 💜 💔 💯 💪 🙏 🤝 👏 👍 👎 👋 🫶 ✌️ 👌 🔥 ✨'.split(' ');
    pop($('#toolbar [data-do="emoji"]'),`${faceTabs(false)}<div class="emojiGrid">${symbols.map(s=>`<button data-do="insert" data-id="${s}">${s}</button>`).join('')}</div>`,'emojiPanel');
  },
  insert:insertText,send:sendText,
  msg(id,el){messageMenu(id,el)},
  quote:id=>quoteMessages([id]),
  cancelQuote:clearQuote,
  copy(id){return copyText(findMessage(id).text)},
  async revoke(id){
    const c=current();
    await api('revoke',{id,chat:c.id});await refresh()
  },
  delete:id=>deleteMessages([id]),
  forward:id=>forwardMessages([id],false),
  forwardStar(id){
    const m=p.stars.find(item=>item.id===id);
    chooseTarget(tr('转发给'),c=>ask(tr('转发给 ')+chatName(c),preview(m).slice(0,160),tr('发送'),async()=>{
      await sendMessage(c.id,{kind:m.kind,file:m.file,text:m.text});toast(tr('已转发'));
    }));
  },
  star(id){
    const m=findMessage(id);
    if(p.stars.some(s=>s.id===id))return toast(tr('已在收藏中'));
    const {revisions,...snapshot}=m;
    p.stars.unshift({...snapshot,starAt:Date.now(),chat:selected,source:[...new Set([display(m.from),chatName(current())])].join(' · ')});
    save(0);toast(tr('已添加到收藏'));
  },
  unstar(id){
    ask(tr('移出收藏'),tr('移除后，该收藏条目将无法从收藏中恢复。'),tr('移除'),()=>{
      p.stars=p.stars.filter(m=>m.id!==id);save(0);render();
    });
  },
  origin(id){
    const m=p.stars.find(s=>s.id===id);
    if(!chatBy(m.chat))return toast(tr('原会话已隐藏'));
    openChat(m.chat,id);
  },
  category(id){category=id;document.body.classList.add('detail');render()},
  note:writeNote,
  files(){pick('',true,confirmFiles)},
  images(){pick('image/*,video/*',true,confirmFiles)},
  photo(id){
    modal(tr('图片'),`<img class="preview" ${src(id)} alt="${tr('图片预览')}"><div class="center">${btn('download','download',tr('另存为'),id,21)}</div>`,null,null,'photo');
  },
  download(id,el){
    const url=artURL(id);
    if(!url)return downloadFile(id,el);
    downloadURL(url,el.dataset.name||'MyChat-'+Date.now()+url.slice(url.lastIndexOf('.')));
  },
  record:startRecording,stopRecord(){recorder?.stop()},
  newPost:makePost,
  postImages(){pick('image/*',true,files=>{
    if(!$('#postFiles'))return;
    for(const f of files){
      if(postFiles.length===9){toast(tr('最多添加 9 张图片'));break}
      if(!f.type.startsWith('image/')||f.size>50*1048576){toast(tr('请选择小于 50 MB 的图片'));continue}
      f.tmp=URL.createObjectURL(f);postFiles.push(f);
    }
    showPostFiles();
  })},
  unpick(id){URL.revokeObjectURL(postFiles.splice(Number(id),1)[0].tmp);showPostFiles()},
  like:id=>postAction('like',id),
  comment(id){editValue(tr('评论'),'',1000,text=>{if(!text)throw new Error(tr('请输入评论'));return postAction('comment',id,text)})},
  removePost(id){ask(tr('删除动态'),tr('该动态及所有评论将从朋友圈中移除。'),tr('删除'),()=>postAction('removePost',id))},
  retry:()=>boot()
};
function flip(key,id){
  p[key][id]=!p[key][id];save();render();if(drawer)openDrawer(drawer);
}
function findMessage(id){return current().messages.find(m=>m.id===id)}
function messageMenu(id,target){
  const m=findMessage(id);
  if(!m||m.revoked)return;
  const remind=['remind',tr('稍后提醒'),'clock',id],discussion=[['quote',tr('引用回复'),'reply',id],['thread',tr('楼中楼讨论'),'chat',id],remind];
  const remove=[['batch',tr('多选'),'tick',id],m.from===db.me&&!m.poll&&m.kind!=='points'&&['revoke',tr('撤回'),'revoke',id],['delete',tr('删除'),'trash',id,'danger']];
  if(m.kind==='sealed')return pop(target,[['openSealed',tr('解锁查看'),'lock',id],remind,...remove]);
  if(m.poll)return pop(target,[['react',tr('表情回应'),'smile',id],...discussion,...remove]);
  if(m.kind==='points')return pop(target,[['pointDetail',tr('查看详情'),'wallet',id],...discussion,...remove]);
  if(m.bundle)return pop(target,[['bundle',tr('查看聊天记录'),'history',id],...discussion,...remove]);
  pop(target,[m.kind==='text'?['copy',tr('复制'),'copy',id]:['download',tr('另存为…'),'download',m.file],
    m.from===db.me&&m.kind==='text'&&['editMessage',tr('编辑'),'edit',id],m.revisions&&['revisions',tr('编辑记录'),'history',id],
    ['forward',tr('转发'),'forward',id],['react',tr('表情回应'),'smile',id],['star',tr('收藏'),'star',id],...discussion,'-',...remove]);
}
function chatMenu(id,target){
  const c=chatBy(id);
  pop(target,[[ 'pin',p.pin[id]?tr('取消置顶'):tr('置顶'),'pin',id],['mute',p.mute[id]?tr('允许消息提醒'):tr('消息免打扰'),'mute',id],['chatGroup',tr('会话分组'),'folder',id],unread(c)&&['jumpUnread',tr('跳到首条未读'),'down',id],unread(c)&&['read',tr('标为已读'),'tick',id],'-',['hide',tr('不显示该聊天'),'close',id]]);
}
async function copyText(text){
  if(native)host('copy',{text});
  else if(navigator.clipboard)await navigator.clipboard.writeText(text);
  else{
    const field=document.createElement('textarea');field.value=text;document.body.append(field);
    field.select();const copied=document.execCommand('copy');field.remove();
    if(!copied)throw new Error(tr('复制失败，请手动选择复制'));
  }
  toast(tr('已复制'));
}
function downloadURL(url,name,revoke=false){
  const a=document.createElement('a');a.href=url;a.download=name.replace(/[\\/:]/g,'-');
  document.body.append(a);a.click();a.remove();
  if(revoke)setTimeout(()=>URL.revokeObjectURL(url),120000);
}
function pick(accept,multiple,fn){
  pickAction=fn;$picker.value='';$picker.accept=accept;$picker.multiple=multiple;$picker.click();
}
$picker.onchange=()=>{
  const files=[...$picker.files];if(files.length)Promise.resolve((pickAction||confirmFiles)(files)).catch(fail);
};
async function upload(f){
  if(f.size>10*1048576)throw new Error(tr('云端单文件不能超过 10 MB'));
  return uploadFile(f);
}
function confirmFiles(files){
  if(!db||!active()||!current()||!files.length)return;
  if(files.some(f=>f.size>10*1048576))return toast(tr('单个文件不能超过 10 MB'));
  const c=current(),f=files[0];
  const image=files.length===1&&f.type.startsWith('image/')?URL.createObjectURL(f):'';
  modal(tr('发送给 ')+chatName(c),`${image?`<img class="thumb" alt="${tr('图片')}" src="`+image+'">':''}<div class="fileList scroll">${files.map(f=>`<div>${icon('file',18)}<span class="label">${e(f.name)}</span><small>${bytes(f.size)}</small></div>`).join('')}</div>`,tr('发送'),async()=>{
    while(files.length){
      await enqueue(c.id,{text:''},files[0]);
      files.shift();$('.fileList>div')?.remove();
    }
  });
  if(image)onClose=()=>URL.revokeObjectURL(image);
}
let recorder;
async function startRecording(){
  let stream;
  try{
    stream=await navigator.mediaDevices.getUserMedia({audio:true});
    recorder=new MediaRecorder(stream);
  }catch{
    stream?.getTracks().forEach(t=>t.stop());throw new Error(tr('无法录音，请检查麦克风权限'));
  }
  const r=recorder,chunks=[],start=Date.now();
  let cancelled=false;
  const timer=setInterval(()=>{
    const t=Math.floor((Date.now()-start)/1000);
    if($('#duration'))$('#duration').textContent=pad(Math.floor(t/60))+':'+pad(t%60);
    if(t>=60&&r.state==='recording')r.stop();
  },250);
  r.ondataavailable=ev=>{if(ev.data.size)chunks.push(ev.data)};
  r.onstop=()=>{
    clearInterval(timer);stream.getTracks().forEach(t=>t.stop());recorder=null;
    if(cancelled)return;
    closeModal();
    if(!chunks.length)return toast(tr('没有录到语音'));
    const type=chunks[0].type||r.mimeType;
    confirmFiles([new File(chunks,tr('语音消息.')+(type.includes('mp4')?'m4a':'webm'),{type})]);
  };
  modal(tr('正在录音'),`<div class="about">${icon('mic',40)}<h2 id="duration">00:00</h2><small>${tr('最长 60 秒')}</small><button class="primary" data-do="stopRecord">${tr('完成录音')}</button></div>`);
  onClose=()=>{if(r.state==='recording'){cancelled=true;r.stop()}};
  r.start();
}
function run(action,id='',el){
  try{const result=actionMap[action]?.(id,el);if(result?.catch)result.catch(fail)}
  catch(error){fail(error);console.error(error)}
}
document.addEventListener('click',ev=>{
  const el=ev.target.closest('[data-do]');
  if(modalBusy)return;
  if(ev.target===$('#shade'))return closeModal();
  if(!ev.target.closest('#pop')||el)closePop();
  if(drawer&&!ev.target.closest('#drawer,#shade,#pop,#headtools'))closeDrawer();
  if(!el||el.disabled)return;
  run(el.dataset.do,el.dataset.id,el);
});
document.addEventListener('mousedown',ev=>{
  if(ev.button===0&&ev.target.closest('.drag')&&!ev.target.closest('button,input,textarea,.searchbox,select'))host('drag');
});
document.addEventListener('contextmenu',ev=>{
  const item=ev.target.closest('[data-mid]'),row=ev.target.closest('#list .row[data-do=chat]');
  if(!item&&!row)return;
  if(window.getSelection()?.toString())return;
  ev.preventDefault();
  const pos={left:ev.clientX,top:ev.clientY,bottom:ev.clientY};
  if(item){
    if(selectionChat)return;
    messageMenu(item.dataset.mid,pos);
  }else chatMenu(row.dataset.id,pos);
});
document.addEventListener('keydown',ev=>{
  if(ev.isComposing||ev.keyCode===229)return;
  if(!$pop.hidden&&$pop.querySelector('.menuitem')&&['ArrowUp','ArrowDown','Home','End'].includes(ev.key)){
    const items=all('#pop .menuitem:not(:disabled)'),index=items.indexOf(document.activeElement);
    const target=ev.key==='Home'?0:ev.key==='End'?items.length-1:index+(ev.key==='ArrowUp'?-1:1);
    ev.preventDefault();items[(target+items.length)%items.length]?.focus();return;
  }
  if(ev.key==='Escape'){
    if(!$pop.hidden)closePop();else if(!$('#shade').hidden)closeModal();else if(drawer)closeDrawer();
    else if(selectionChat||selectionDrag)cancelSelection();
    else if($search.value)actionMap.clearSearch();else if(quoteIds.length)clearQuote();else if(small())actionMap.back();
    return;
  }
  if(!db)return;
  if(!$('#shade').hidden){
    if(ev.key==='Enter'&&ev.target.tagName==='INPUT'&&ev.target.type!=='checkbox'&&!ev.target.classList.contains('filter')){ev.preventDefault();run('ok')}
    return;
  }
  const cmd=ev.metaKey||ev.ctrlKey;
  if(cmd&&['f','n',','].includes(ev.key)){
    ev.preventDefault();run(({f:'search',n:'new',',':'settings'})[ev.key]);
  }
  if(ev.key==='Enter'&&ev.target===$compose&&!ev.shiftKey&&!ev.altKey&&!small()&&(p.sendKey==='enter'||cmd)){
    ev.preventDefault();run('send');
  }
  if(ev.key==='Enter'&&ev.target===$search&&!ev.shiftKey)$list.querySelector('[data-do]')?.click();

});
$compose.oninput=()=>{
  if(!selected)return;
  p.draft[selected]=$compose.value;save(280);$('#send').disabled=!$compose.value.trim()||sending;
};
$search.oninput=()=>{
  renderList();$list.scrollTop=0;
  if(view==='favorites'){renderStars();hydrate($body)}
};
document.addEventListener('input',ev=>{
  if(ev.target.classList?.contains('filter'))all('[data-filter]').forEach(el=>el.hidden=!matches(el.dataset.filter,ev.target.value.trim()));
});
$body.onscroll=()=>{
  if($body.scrollHeight-$body.clientHeight-$body.scrollTop<50){
    $('#newNotice').hidden=true;
    if(db&&current()&&active()&&unread(current())){markSeen();renderList();renderRail()}
  }
};
document.addEventListener('paste',ev=>{
  if(!db||!$('#shade').hidden||!active()||ev.target===$search)return;
  const files=[...ev.clipboardData.files];if(files.length){ev.preventDefault();confirmFiles(files)}
});
document.addEventListener('dragover',ev=>{
  if(!ev.dataTransfer.types.includes('Files'))return;
  ev.preventDefault();if(db&&$('#shade').hidden&&active()&&current())$('#drop').hidden=false;
});
document.addEventListener('dragleave',ev=>{if(!ev.relatedTarget)$('#drop').hidden=true});
document.addEventListener('drop',ev=>{
  ev.preventDefault();$('#drop').hidden=true;if(db&&$('#shade').hidden)confirmFiles([...ev.dataTransfer.files]);
});
for(const [selector,vertical] of [['#resize',true],['#resizeSide',false]]){
  const el=$(selector);
  el.onpointerdown=ev=>{
    ev.preventDefault();el.setPointerCapture(ev.pointerId);
    el.onpointermove=e=>{
      if(vertical)p.height=Math.max(128,Math.min(window.innerHeight*.45,window.innerHeight-e.clientY));
      else p.side=Math.max(214,Math.min(385,e.clientX-70));
      applyTheme();
    };
    el.onlostpointercapture=()=>{el.onpointermove=null;save()};
  };
}
document.addEventListener('visibilitychange',()=>{
  if(!db)return;
  if(!document.hidden){markSeen();renderRail();renderList();refresh().catch(()=>{})}
  else save(0);
});
window.addEventListener('resize',closePop);
window.addEventListener('mychat',ev=>{if(db||ev.detail==='checkUpdates')run(ev.detail)});
$('#glass').innerHTML=icon('search',15);
$('.plus').innerHTML=icon('plus',19);
$('#back').innerHTML=icon('left',21);
async function boot(){
  try{
    if(!(await api('session')).loggedIn)return cloudLogin();
    setup(await api('state'));
  }catch(error){
    if(error.status===401)return cloudLogin();
    $('#start').innerHTML=`<h2>${tr('暂时无法连接 MyChat')}</h2><p>${tr('请检查网络连接后重试。')}</p><button class="primary" data-do="retry">${tr('重试')}</button>`;
  }
}
window.addEventListener('DOMContentLoaded',boot);
