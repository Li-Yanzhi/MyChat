'use strict';
shapes.clock='<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>';
shapes.window='<path d="M10 4H4v16h16v-6M12 12l8-8m-7 0h7v7"/>';

const segmenter=Intl.Segmenter&&new Intl.Segmenter(MyChatI18n.locale,{granularity:'word'});
function messageSearch(query){
  const q=query.normalize('NFKC').toLocaleLowerCase();
  const terms=segmenter?[...segmenter.segment(q)].filter(s=>s.isWordLike).map(s=>s.segment):q.split(/\s+/);
  return m=>{
    if(m.revoked)return false;
    if(!q)return true;
    if(m.kind==='sealed'||disappearing(m))return false;
    const text=[preview(m),m.name,m.text,...(m.bundle||[]).flatMap(x=>[x.from,x.name,x.text])].join(' ').normalize('NFKC').toLocaleLowerCase();
    return text.includes(q)||(terms.length>1&&terms.every(word=>text.includes(word)));
  };
}

let chatGroup='';
function renderChatFilters(query){
  const bar=$('#chatFilters'),groups=[...new Set(chats().map(c=>p.chatGroups[c.id]).filter(Boolean))];
  if(!groups.includes(chatGroup))chatGroup='';
  const total=chats().filter(unread).length;
  const due=db.messageTasks?.filter(t=>t.error||t.reminder&&t.due<=Date.now()).length;
  bar.hidden=view!=='chats'||!!query||!(groups.length||total||due);
  const filters=groups.length?['',...groups].map(g=>`<button data-do="filterGroup" aria-pressed="${g===chatGroup}" data-id="${e(g)}">${e(g||tr('全部'))}</button>`).join(''):'';
  const content=(due?`<button class="danger" data-do="tasks">${tr('待处理 {0}',due)}</button>`:'')+
    (total?`<button data-do="jumpUnread">${tr('未读会话 {0}',total)} ↓</button>`:'')+filters;
  if(bar.innerHTML!==content)bar.innerHTML=content;
}
actionMap.filterGroup=id=>{chatGroup=id;renderList()};
actionMap.chatGroup=id=>{
  const groups=new Set(Object.values(p.chatGroups));
  modal(tr('会话分组'),`<label>${tr('选择或新建分组，清空则移出')}<div class="field"><input id="groupName" list="knownGroups" maxlength="24" value="${e(p.chatGroups[id])}"></div></label>
    <datalist id="knownGroups">${[...groups].map(g=>`<option value="${e(g)}"></option>`).join('')}</datalist>`,tr('保存'),()=>{
    const name=$('#groupName').value.trim();
    if(name)p.chatGroups[id]=name;else delete p.chatGroups[id];
    chatGroup='';save(0);renderList();
  });
};
actionMap.jumpUnread=id=>{
  const c=id?chatBy(id):chats().find(unread);
  const m=c&&messages(c).find(m=>m.from!==db.me&&!m.revoked&&m.at>(p.seen[c.id]||0));
  if(!m)return toast(tr('暂无未读消息'));
  chatGroup='';openChat(c.id,m.id);
};

const fullTime=at=>new Date(at).toLocaleString(MyChatI18n.locale,{hour12:false});
function messageMeta(m,count){
  return (m.burnAfterRead?`<small>${tr('全员已读后 {0} 秒销毁',m.burnAfterRead)}</small>`:'')+
    (m.revisions?`<button class="link" data-do="revisions" data-id="${e(m.id)}">${tr('已编辑 · {0} 次',m.revisions.length)}</button>`:'')+
    (count?`<button class="link" data-do="thread" data-id="${e(m.id)}">${count===1?tr('1 条回复'):tr('{0} 条回复',count)}</button>`:'')+
    (m.expiresAt?`<small>${tr('{0} 过期',fullTime(m.expiresAt))}</small>`:'');
}
actionMap.voiceSpeed=(_,button)=>{
  const audio=button.previousElementSibling;
  const speeds=[1,1.25,1.5,2,.75];
  const rate=speeds[(speeds.indexOf(audio.playbackRate)+1)%speeds.length];
  // Assigning the downloaded voice URL resets playbackRate to defaultPlaybackRate.
  audio.defaultPlaybackRate=rate;
  audio.playbackRate=rate;
  button.textContent=rate+'×';
};
actionMap.editMessage=id=>{
  const m=findMessage(id),chat=selected;
  modal(tr('编辑消息'),`<textarea class="messageInput" aria-label="${tr('编辑消息')}" maxlength="16000">${e(m.text)}</textarea>
    <p class="description">${tr('会话成员可以查看编辑前的内容。')}</p>`,tr('保存'),async()=>{
    await api('editMessage',{chat,id,text:$('#modal textarea').value.trim(),revision:m.revisions?.length||0});
    await refresh();
  });
};
actionMap.revisions=id=>{
  const m=findMessage(id);
  const versions=[...m.revisions,{text:m.text}];
  modal(tr('编辑记录'),versions.map((v,i)=>`<article class="discussionRow"><small>${i?tr('第 {0} 次编辑',i):tr('原文')} · ${fullTime(i?versions[i-1].at:m.at)}</small><p>${e(v.text)}</p></article>`).reverse().join(''));
  $('#modal .dialogBody').dataset.sourceMessage=id;
};
actionMap.bundle=id=>{
  const entries=findMessage(id).bundle;
  modal(tr('合并转发 · {0} 条',entries.length),entries.map(m=>`<article class="discussionRow"><small>${e(m.from)} · ${fullTime(m.at)}</small><div>${bubble(m)}</div></article>`).join(''));
  $('#modal .dialogBody').dataset.sourceMessage=id;
};

function updateDiscussion(){
  const source=$('#modal [data-source-message]')?.dataset.sourceMessage;
  if(source&&(!current()||!messages(current()).some(m=>m.id===source&&!m.revoked)))return closeModal();
  const box=$('#discussion');
  if(!box)return;
  const items=messages(current()).filter(m=>!m.revoked),byId=new Map(items.map(m=>[m.id,m]));
  let root=byId.get(box.dataset.id);
  if(!root)return closeModal();
  const ancestors=new Set();
  while(byId.has(root.reply)&&!ancestors.has(root.reply)){
    ancestors.add(root.id);root=byId.get(root.reply);
  }
  const levels=new Map([[root.id,0]]),rows=[];
  for(const m of items){
    const parent=referencesOf(m).find(id=>levels.has(id));
    if(parent)levels.set(m.id,levels.get(parent)+1);
    if(!levels.has(m.id))continue;
    const level=levels.get(m.id);
    rows.push(`<article class="discussionRow" style="margin-left:${Math.min(level,4)*12}px">
      <small>${e(level?tr('{0} 回复 {1}',display(m.from),display(byId.get(parent).from)):display(m.from))} · ${time(m.at)}</small>
      <p>${e(preview(m))}</p><button class="link" data-do="replyInThread" data-id="${e(m.id)}" aria-pressed="${m.id===box.dataset.id}">${m.id===box.dataset.id?tr('正在回复'):tr('回复')}</button>
      <button class="link" data-do="jump" data-chat="${e(selected)}" data-id="${e(m.id)}">${tr('定位')}</button></article>`);
  }
  const html=rows.join('');
  if(box.innerHTML!==html)box.innerHTML=html;
}
actionMap.replyInThread=id=>{
  $('#discussion').dataset.id=id;updateDiscussion();$('#discussionText').focus();
};
actionMap.thread=id=>{
  const chat=selected;
  modal(tr('楼中楼讨论'),`<div id="discussion" data-id="${e(id)}"></div>
    <textarea class="messageInput" id="discussionText" maxlength="16000" aria-label="${tr('回复消息')}" placeholder="${tr('回复会同步显示在原会话中')}"></textarea>`,tr('发送回复'),async()=>{
    const text=$('#discussionText').value.trim();
    if(!text)throw new Error(tr('请输入回复内容'));
    await enqueue(chat,{kind:'text',text,reply:$('#discussion').dataset.id});
  });
  updateDiscussion();
  $('#discussion [aria-pressed=true]')?.scrollIntoView({block:'nearest'});
};

function retentionLabel(chat){
  const seconds=db.retention?.[chat];
  if(!seconds)return tr('永久');
  if(seconds===86400)return tr('1 天');
  return seconds%86400===0?tr('{0} 天',seconds/86400):tr('{0} 秒',seconds);
}
actionMap.retention=()=>{
  const chat=selected;
  modal(tr('消息保留时间'),`<label>${tr('保留秒数（0 为永久）')}<div class="field"><input id="keepSeconds" type="number" min="0" max="31536000" value="${db.retention?.[chat]||0}"></div></label>
    <div class="presets">${[[0,tr('永久')],[3600,tr('1 小时')],[86400,tr('1 天')],[604800,tr('{0} 天',7)],[2592000,tr('{0} 天',30)]].map(([s,label])=>`<button class="link" data-do="keepFor" data-id="${s}">${label}</button>`).join('')}</div>
    <p class="description">${tr('仅影响之后我在本会话发送的普通和加密消息（10 秒至 365 天）。到期后所有成员都看不到原文及编辑记录。不会删除转发、收藏、备份和附件存储。')}</p>`,tr('保存'),async()=>{
    const seconds=$('#keepSeconds').valueAsNumber;
    if(!Number.isInteger(seconds))throw new Error(tr('请输入整数秒数'));
    await api('retention',{chat,seconds});await refresh();
  });
};
actionMap.keepFor=id=>{$('#keepSeconds').value=id};

function taskDialog(id){
  const chat=selected,original=$compose.value,when=new Date(Date.now()+10*60000);
  const local=new Date(when.getTime()-when.getTimezoneOffset()*60000).toISOString().slice(0,16);
  modal(id?tr('稍后提醒'):tr('定时发送'),`<label>${tr('本地时间')}<div class="field"><input id="taskDue" type="datetime-local" value="${local}"></div></label>
    ${id?`<p class="description">${e(preview(findMessage(id)))}</p>`:`<textarea class="messageInput" aria-label="${tr('定时发送内容')}" maxlength="16000">${e(original)}</textarea>`}
    <p class="description">${id?tr('到时会在 MyChat 内提醒你，离线时下次打开可见。'):tr('由服务器发送普通文字，关闭客户端仍会发送。')}${tr('可在设置中管理任务。')}</p>`,tr('确认'),async()=>{
    const due=new Date($('#taskDue').value).getTime();
    if(!Number.isFinite(due)||due<=Date.now())throw new Error(tr('请选择未来的时间'));
    const text=id?'':$('#modal textarea').value.trim();
    await api(id?'remind':'schedule',{chat,id,due,text});
    if(!id&&selected===chat&&original.trim()===text&&$compose.value===original){
      $compose.value='';$compose.dispatchEvent(new Event('input'));
    }
    await refresh();toast(id?tr('已设置提醒'):tr('已安排发送'));
  });
}
actionMap.schedule=()=>taskDialog('');
actionMap.remind=taskDialog;
actionMap.tasks=()=>{
  modal(tr('定时发送与稍后提醒'),'',null,null,'tasks');
  renderTaskList();
};
function renderTaskList(){
  const tasks=[...(db.messageTasks||[])].sort((a,b)=>a.due-b.due);
  const html=tasks.map(t=>{
    const c=chatBy(t.chat),m=c&&messages(c).find(m=>m.id===t.reminder&&!m.revoked);
    const due=t.reminder&&t.due<=Date.now();
    return `<article class="discussionRow"><b>${t.reminder?tr('稍后提醒'):tr('定时发送')} · ${e(c?chatName(c):tr('不可用的会话'))}</b>
      <p>${e(t.reminder?m?preview(m):tr('原消息不可用'):t.text)}</p><small>${fullTime(t.due)} ${e(t.error?tr(t.error):due?tr('已到时间'):'')}</small><br>
      ${m?`<button class="link" data-do="jump" data-chat="${e(t.chat)}" data-id="${e(t.reminder)}">${tr('定位')}</button>`:''}
      <button class="danger" data-do="cancelTask" data-id="${e(t.id)}">${t.error||due?tr('完成'):tr('取消任务')}</button></article>`;
  }).join('')||empty(tr('暂无任务'),'clock');
  const body=$('#modal .dialogBody');
  if(body.innerHTML!==html)body.innerHTML=html;
}
actionMap.cancelTask=async id=>{
  await api('cancelTask',{id});await refresh();
};
let reminderTimer;
const alerted=new Set();
function syncTaskAlerts(){
  clearTimeout(reminderTimer);
  const now=Date.now();
  let next=Infinity;
  for(const t of db.messageTasks||[]){
    if(alerted.has(t.id)||(!t.reminder&&!t.error))continue;
    if(t.due>now){next=Math.min(next,t.due);continue}
    alerted.add(t.id);
    toast(t.error?tr(t.error):tr('有消息需要查看，请在会话列表点击「待处理」'),6500);
    if(p.notify)host('notify',{title:'MyChat',body:tr('有待处理的消息任务')});
  }
  if(next!==Infinity)reminderTimer=setTimeout(syncTaskAlerts,Math.min(2147483647,next-now+10));
  renderChatFilters($search.value.trim());
  if(modalKind==='tasks'&&!modalBusy)renderTaskList();
}

function applyAppearance(){
  const {accent,background,wallpaper,size,density}=p.appearance;
  const root=document.documentElement;
  const color=value=>/^#[\da-f]{6}$/i.test(value)?value:'';
  root.style.setProperty('--custom-accent',color(accent));
  root.style.setProperty('--custom-background',color(background));
  root.style.setProperty('--fs',Number.isInteger(size)&&size>=13&&size<=24?size+'px':'');
  root.classList.toggle('customAccent',!!color(accent));
  root.dataset.wallpaper=wallpaper||'';
  root.dataset.density=density||'';
}
actionMap.appearance=()=>{
  const a=p.appearance;
  const select=(key,label,choices)=>`<label class="line">${label}<select id="${key}">${choices.map(([id,title])=>`<option value="${id}" ${id===a[key]?'selected':''}>${title}</option>`).join('')}</select></label>`;
  modal(tr('主题色、聊天背景与排版'),`<label class="line">${tr('主题色')}<input type="color" id="accent" value="${e(a.accent||'#07b658')}"></label>
    <label class="line">${tr('背景色')}<input type="color" id="background" value="${e(a.background||'#e8f2ee')}"></label>
    ${select('wallpaper',tr('聊天背景'),[['',tr('跟随外观')],['solid',tr('纯色')],['dots',tr('波点')],['grid',tr('方格')]])}
    <label class="line">${tr('消息字号')}<input id="size" type="range" min="13" max="24" value="${e(a.size||(p.large?17:15))}"></label>
    ${select('density',tr('消息密度'),[['',tr('标准')],['compact',tr('紧凑')],['loose',tr('宽松')]])}
    <div id="sampleChat" class="conversation"><span class="bubble">${tr('你好，MyChat')}</span></div>
    <button class="link" data-do="resetAppearance">${tr('恢复默认')}</button>`,tr('保存'),()=>{
    p.appearance=read();p.large=false;applyTheme();save(0);
  });
  const read=()=>({accent:$('#accent').value,background:$('#background').value,wallpaper:$('#wallpaper').value,
    size:$('#size').valueAsNumber,density:$('#density').value});
  const sample=()=>{
    const box=$('#sampleChat'),values=read();
    box.dataset.wallpaper=values.wallpaper;
    box.style.setProperty('--custom-background',values.background);
    box.style.setProperty('--fs',values.size+'px');
    box.style.borderColor=values.accent;
  };
  for(const el of all('#modal input,#modal select'))el.oninput=()=>{
    if(el.id==='background'&&!$('#wallpaper').value)$('#wallpaper').value='solid';
    sample();
  };
  sample();
};
actionMap.resetAppearance=()=>{
  p.appearance={};p.large=false;applyTheme();save(0);closeModal();
};
actionMap.shortcuts=()=>{
  const mod=/Mac/.test(navigator.platform)?'⌘ + ⌥':'Ctrl + Alt';
  modal(tr('快捷键'),`<p class="description">${tr('桌面客户端运行时可在其他应用中使用未被占用的组合键；网页版仅在页面内生效。')}</p>`+
    [['M',tr('聚焦聊天')],['F',tr('搜索')],['J',tr('截图')],['O',tr('独立聊天窗口')]].map(([key,label])=>`<div class="line">${label}<kbd>${mod} + ${key}</kbd></div>`).join(''));
};
document.addEventListener('keydown',ev=>{
  if(ev.key!=='Tab'||$('#shade').hidden||!$pop.hidden)return;
  const controls=all('#modal :is(button,input,select,textarea,a[href],summary):not(:disabled)').filter(el=>el.getClientRects().length);
  const first=controls[0],last=controls.at(-1);
  if(first&&(!$modal.contains(document.activeElement)||document.activeElement===(ev.shiftKey?first:last))){
    ev.preventDefault();(ev.shiftKey?last:first).focus();
  }
});
