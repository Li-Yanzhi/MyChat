'use strict';
const $=q=>document.querySelector(q), all=q=>[...document.querySelectorAll(q)];
const e=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const clientInfo=navigator.userAgent.match(/\bMyChat(Mac|Windows)\/(\d+\.\d+\.\d+)\b/);
const platform=clientInfo?(clientInfo[1]==='Mac'?'macOS':'windows'):'';
const appVersion=clientInfo?.[2]||'';
const pageVersion=$('meta[name=mychat-version]')?.content;
const native=platform==='macOS'?window.webkit?.messageHandlers?.host:null;
function host(action,fields={}){native?.postMessage({action,...fields})}
const small=()=>window.matchMedia('(max-width: 720px)').matches;
const $body=$('#body'),$list=$('#list'),$compose=$('#compose'),$search=$('#search');
const $pop=$('#pop'),$modal=$('#modal'),$drawer=$('#drawer');
let db,p,view='chats',selected='',contact='',category='全部收藏',quoteIds=[],drawer='',sending=false;
let toastTimer,saveTimer,lastSave=Promise.resolve(),rendered='',online=true;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function toast(s,ms=2300){
  clearTimeout(toastTimer);
  $('#toast').textContent=s;$('#toast').hidden=false;
  toastTimer=setTimeout(()=>$('#toast').hidden=true,ms);
}
function fail(error){toast(error.message||tr('操作失败，请重试'),4100)}
async function api(path,data,opts={}){
  if(path==='state'||path.startsWith('state?')){
    if(window.supportsCalls?.())path+=(path.includes('?')?'&':'?')+'callable=1';
  }
  const headers={'X-MyChat-Client':'1'};
  const form=data instanceof FormData;
  if(data&&!form)headers['Content-Type']='application/json';
  const res=await fetch('/api/'+path,{method:data?'POST':'GET',body:data?(form?data:JSON.stringify(data)):undefined,cache:'no-store',...opts,headers:{...headers,...opts.headers}});
  const json=await res.json().catch(()=>({}));
  if(!res.ok){
    const rawMessage=json.error||'请求失败，请稍后再试';
    throw Object.assign(new Error(tr(rawMessage)),{status:res.status,rawMessage});
  }
  return json;
}
// Keep writes ordered. Long-poll snapshots must never overwrite newer local drafts or reading positions.
function save(wait=170){
  clearTimeout(saveTimer);
  if(wait){saveTimer=setTimeout(()=>save(0),wait);return}
  lastSave=lastSave.then(commitPrefs).catch(err=>{
    if(err.status===401||err.status===403)return;
    if(err.status!==409)toast(tr('偏好或草稿保存失败，正在重试'),3500);
    save(err.status===409?300:4000);
  });
  return lastSave;
}
function setup(state){
  if(state.deleteAfter)return showDeletion(state.deleteAfter);
  // Invitations and the notification worker identify chat windows by their root path.
  if(location.pathname==='/login')history.replaceState(null,'','/'+location.hash);
  db=state;
  p={theme:'system',notify:false,sendKey:'enter',side:267,height:172,first:Date.now(),seen:{},pin:{},mute:{},hide:{},del:{},clear:{},draft:{},aliases:{},tags:{},stars:[],...state.prefs};
  delete p.demo;delete p.samples;
  p.chatGroups??={};p.appearance??={};
  prefsBase=structuredClone(p);prefsTag=state.prefsTag;
  applyTheme();
  const first=chats().find(c=>!isSelfChat(c))||chats()[0];
  selected=chatBy(p.last)?.id||first?.id;
  $('#start').hidden=true;$('#app').hidden=false;
  mergeRead();markSeen();
  render(true);save();startSync();
  scheduleDestruction();
  syncTaskAlerts();
  window.handleSignals?.(state.signals||[],true);
  poll();
  openInvite();
  window.openMeetingInvite?.();
}
function applyTheme(){
  document.documentElement.dataset.theme=p.theme;
  document.documentElement.style.setProperty('--side',p.side+'px');
  document.documentElement.style.setProperty('--editor',p.height+'px');
  document.documentElement.classList.toggle('large',!!p.large);
  applyAppearance();
}
const people=()=>db.users;
const user=id=>people().find(u=>u.id===id)||{id,name:tr('联系人'),avatar:'a1'};
const display=id=>p.aliases[id]||user(id).name;
const everyChat=()=>db.chats;
const chatBy=id=>everyChat().find(c=>c.id===id);
const current=()=>db&&chatBy(selected);
const isSelfChat=c=>!c.leader&&c.members.length===1;
const isGroup=c=>!!c.leader||c.members.length>2||!!c.name;
const others=c=>c.members.filter(id=>id!==db.me);
const chatName=c=>isSelfChat(c)?tr('文件传输助手'):c.name||others(c).map(display).join(tr('、'))||tr('群聊');
const messages=c=>c.messages.filter(m=>m.at>(p.clear[c.id]||0)&&!p.del[m.id]);
const last=c=>messages(c).at(-1);
function preview(m){
  if(!m)return '';
  if(disappearing(m))return tr('[限时消息]');
  if(m.expired)return tr('消息已过期');
  if(m.revoked)return tr('撤回了一条消息');
  if(m.bundle)return tr('[聊天记录] {0} 条消息',m.bundle.length);
  if(m.poll)return tr('[投票] ')+m.text;
  if(m.kind==='points')return pointPreview(m);
  if(m.kind==='text')return m.text;
  return {sealed:tr('[加密消息]'),image:tr('[图片]'),file:tr('[文件] ')+m.name,video:tr('[视频]'),voice:tr('[语音]')}[m.kind]||tr('[文件]');
}
const mentioned=m=>m.mentions?.includes(db.me);
const unread=c=>messages(c).filter(m=>m.from!==db.me&&m.at>(p.seen[c.id]||0)&&!m.revoked).length;
const active=()=>view==='chats'&&(!small()||document.body.classList.contains('detail'));
const relevant=c=>last(c)?.at||(!isSelfChat(c)?p.first+1000:isSelfChat(c)?p.first-42*60*1000:0);
function chats(){
  return everyChat().filter(c=>!p.hide[c.id]||(last(c)?.at||0)>p.hide[c.id]).sort((a,b)=>
    (Number(!!p.pin[b.id])-Number(!!p.pin[a.id]))||relevant(b)-relevant(a));
}
function markSeen(){
  const c=current();
  if(!active()||!c||document.hidden)return;
  if(rendered===c.id&&$body.scrollHeight-$body.scrollTop-$body.clientHeight>85)return;
  scheduleAck();
  const at=last(c)?.at||0;
  if(p.seen[c.id]!==at){p.seen[c.id]=at;save()}
}
function applyUpdate(state){
  if(state.deleteAfter){location.reload();return}
  if(state.me&&state.me!==db.me){location.reload();return}
  if(!state.me)return;
  if(state.epoch!==db.epoch){location.reload();return}
  if(state.version<=db.version)return;
  for(const c of state.chats){
    if(c.deltaCount==null)continue;
    const merged=new Map((chatBy(c.id)?.messages||[]).map(m=>[m.id,m]));
    for(const m of c.messages)merged.set(m.id,m);
    if(merged.size!==c.deltaCount){refresh().catch(fail);return}
    c.messages=[...merged.values()];
  }
  const prev=db;db=state;rebasePrefs(state);mergeRead();scheduleAck();
  scheduleDestruction();
  if(typeof activeCall!=='undefined'&&activeCall&&user(activeCall.peer).blocked)activeCall.finish(tr('已限制对方访问'));
  window.handleSignals?.(state.signals||[]);
  for(const c of db.chats){
    const m=c.messages.at(-1);
    if(!m||m.from===db.me||m.revoked||(p.mute[c.id]&&!mentioned(m))||m.id===prev.chats.find(x=>x.id===c.id)?.messages.at(-1)?.id)continue;
    if(p.notify&&(!document.hasFocus()||document.hidden))host('notify',{title:chatName(c),body:p.showPreview?preview(m).slice(0,85):tr('你有一条新消息')});
  }
  if(!current()){closeDrawer();closeModal();selected=chats()[0]?.id;}
  markSeen();render(false);
  syncTaskAlerts();
  updateDiscussion();
  updateWalletModal(prev.wallet);
  if(drawer==='details')openDrawer('details');
  if(drawer==='history')filterHistory();
}
async function refresh(){applyUpdate(await api('state'))}
function returnToLogin(){location.replace(platform?'/':'/login')}
async function poll(){
  for(;;){
    try{
      const state=await api('state?since='+db.version+'&epoch='+db.epoch);
      online=true;$('#disconnected').hidden=true;
      applyUpdate(state);
    }catch(err){
      online=false;$('#disconnected').hidden=false;
      if(err.status===401)return returnToLogin();
      if(err.status===403){$('#disconnected').textContent=tr('当前账号访问受限，请重新登录');break}
      await delay(2500);
    }
  }
}
function pad(n){return String(n).padStart(2,'0')}
function time(at,short=false){
  if(!at)return '';
  const d=new Date(at),n=new Date(),hm=pad(d.getHours())+':'+pad(d.getMinutes());
  const day=Math.round((new Date(n.toDateString())-new Date(d.toDateString()))/86400000);
  if(day===0)return hm;
  const prefix=day===1?tr('昨天'):d.toLocaleDateString(MyChatI18n.locale,day>1&&day<7
    ?{weekday:'long'}:{year:d.getFullYear()!==n.getFullYear()?'numeric':undefined,month:'numeric',day:'numeric'});
  return prefix+(short?'':' '+hm);
}
function bytes(n){return n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':(n/1048576).toFixed(1)+' MB'}
function btn(action,name,title,id='',size=20,classes=''){
  return `<button class="tool ${classes}" data-do="${action}" data-id="${e(id)}" title="${e(title)}" aria-label="${e(title)}">${icon(name,size)}</button>`;
}
function empty(message,i='chat'){return `<div class="empty">${icon(i,52)}<p>${e(message)}</p></div>`}
function artURL(id){
  if(/^p([1-9]|[1-4]\d|50)$/.test(id))return `/art/${id}.webp`;
  if(/^(a([1-9]|1[0-6])|forest|coast|cafe)$/.test(id))return `/art/${id}.svg`;
}
const blobs=new Map();
async function loadFile(id){
  const url=artURL(id);
  if(url)return url;
  if(!blobs.has(id)){
    if(blobs.size>75){
      const oldest=blobs.keys().next().value;
      const url=blobs.get(oldest);blobs.delete(oldest);
      url.then(value=>setTimeout(()=>URL.revokeObjectURL(value),120000)).catch(()=>{});
    }
    blobs.set(id,(async()=>{
      if(!/^f_[\w-]{32}$/.test(id))throw new Error(tr('无效附件'));
      const r=await fetch('/api/file/'+encodeURIComponent(id));
      if(!r.ok)throw new Error(tr('附件不可用'));
      return URL.createObjectURL(await r.blob());
    })().catch(err=>{blobs.delete(id);throw err}));
  }
  return blobs.get(id);
}
function hydrate(scope=document){
  scope.querySelectorAll('[data-src]').forEach(el=>{
    const id=el.dataset.src;delete el.dataset.src;
    loadFile(id).then(url=>{el.src=url}).catch(()=>el.alt=tr('无法加载'));
  });
}
function src(id){
  const url=artURL(id);
  return url?`src="${url}"`:`data-src="${e(id)}"`;
}
function avatar(id,size=38,clickable=false){
  const u=user(id);
  return `<img class="avatar" draggable="false" ${src(u.avatar)} width="${size}" height="${size}" alt="${e(display(id))}" ${clickable?'data-do="person" data-id="'+e(id)+'"':''}>`;
}
function chatAvatar(c,size=42){
  if(isSelfChat(c))return `<span class="avatar assistant" style="width:${size}px;height:${size}px">${icon('transfer',size*.68)}</span>`;
  if(!isGroup(c))return avatar(others(c)[0],size);
  const members=c.members.slice(0,9),n=members.length>4?3:2;
  return `<span class="avatar group" style="width:${size}px;height:${size}px">${members.map(id=>avatar(id,(size-4-(n-1)*1.5)/n)).join('')}</span>`;
}
function renderRail(){
  const count=chats().reduce((n,c)=>n+(!p.mute[c.id]?unread(c):messages(c).filter(m=>m.at>(p.seen[c.id]||0)&&mentioned(m)).length),0);
  const sections=[['chats','chat',tr('聊天')],['contacts','contacts',tr('通讯录')],['favorites','fav',tr('收藏')],['feed','moments',tr('朋友圈')]];
  $('#rail').innerHTML=`<div class="traffic drag"></div><button class="me" data-do="profile" aria-label="${tr('个人信息')}" title="${tr('个人信息')}">${avatar(db.me,36)}</button>
    ${sections.map(([v,i,t])=>`<button data-do="view" data-id="${v}" aria-label="${t}" title="${t}" class="nav ${view===v?'on':''}">${icon(i,26)}${v==='chats'&&count?badge(count):v==='contacts'&&db.requests?.length?badge(db.requests.length):''}</button>`).join('')}
    ${btn('fileCenter','folder',tr('文件中心'),'',23)}
    <div class="space drag"></div>
    ${btn('wallet','wallet',tr('积分钱包'),'',23)}
    ${btn('menu','menu',tr('更多'),'',23)}`;
  host('badge',{count});
}
const badge=(count,muted=false)=>`<b class="badge ${muted?'quiet':''}">${muted?'':count>99?'99+':Number(count)||0}</b>`;
function chatRow(c){
  const m=last(c),n=unread(c),draft=p.draft[c.id]&&c.id!==selected;
  const author=m&&m.from!==db.me&&isGroup(c)?display(m.from)+'：':'';
  const hint=isSelfChat(c)?tr('在这里保存消息和文件'):tr('开始聊天');
  return `<button data-do="chat" data-id="${e(c.id)}" class="row ${p.pin[c.id]?'pinned':''} ${view==='chats'&&selected===c.id?'sel':''}">
    <span class="face">${chatAvatar(c)}${n?badge(n,p.mute[c.id]):''}</span>
    <span class="excerpt"><span class="rowtop"><span class="label">${e(chatName(c))}</span><time>${time(m?.at,true)}</time></span>
    <span class="rowbottom"><span class="label">${n&&messages(c).some(x=>x.at>(p.seen[c.id]||0)&&mentioned(x))?`<span class="danger">${tr('[有人@我]')} </span>`:''}${draft?`<span class="danger">${tr('[草稿]')}</span> `+e(p.draft[c.id]):e((p.mute[c.id]&&n?tr('[{0}条] ',n):'')+author+(preview(m)||hint))}</span>${p.mute[c.id]?icon('mute',15):p.pin[c.id]?icon('pin',12):''}</span></span></button>`;
}
function contactRow(u){
  return `<button data-do="contact" data-id="${e(u.id)}" class="row compact ${view==='contacts'&&contact===u.id?'sel':''}">${avatar(u.id,35)}<span class="label">${e(display(u.id))}</span>${u.online?'<i class="online"></i>':''}</button>`;
}
function matches(text,q){return String(text||'').toLocaleLowerCase().includes(q.toLocaleLowerCase())}
function historyRow(c,m,local=false){
  return `<button data-do="jump" data-id="${e(m.id)}" data-chat="${e(c.id)}" class="row compact">${avatar(m.from,33)}
    <span class="excerpt"><span class="rowtop"><span class="label">${e(local?display(m.from):chatName(c))}</span><time>${time(m.at,true)}</time></span><span class="label">${e(preview(m))}</span></span></button>`;
}
const groupLabel=s=>'<div class="groupLabel">'+e(s)+'</div>';
function renderList(){
  const q=$search.value.trim();
  $('#cancelSearch').hidden=!q;$search.placeholder=view==='favorites'?tr('搜索收藏'):tr('搜索');
  let out='';
  renderChatFilters(q);
  if(view==='favorites')out=starList();
  else if(q){
    const cs=everyChat().filter(c=>matches(chatName(c),q));
    const hits=people().filter(u=>u.id!==db.me&&(matches(display(u.id),q)||matches(u.name,q)||matches(u.handle,q)||matches(p.tags[u.id],q)));
    const test=messageSearch(q);
    const found=everyChat().flatMap(c=>messages(c).filter(test).map(m=>({c,m}))).sort((a,b)=>b.m.at-a.m.at);
    if(cs.length)out+=groupLabel(tr('会话'))+cs.map(chatRow).join('');
    if(hits.length)out+=groupLabel(tr('联系人'))+hits.map(contactRow).join('');
    if(found.length)out+=groupLabel(tr('聊天记录 · ')+found.length)+found.map(({c,m})=>historyRow(c,m)).join('');
    if(!out)out=empty(tr('没有找到相关内容'),'search');
  }else if(view==='contacts'){
    const friends=people().filter(u=>u.id!==db.me&&isFriend(u.id)).sort((a,b)=>display(a.id).localeCompare(display(b.id),'zh-Hans-CN'));
    out=`<button class="row compact" data-do="addFriend"><span class="personicon">${icon('userplus',23)}</span>${tr('添加好友')}</button>`+friendRequests();
    out+=`<button class="row compact" data-do="groups"><span class="personicon green">${icon('contacts',24)}</span>${tr('群聊')}</button>`;
    out+=taggedContacts(friends,q);
  }else{
    const list=chats().filter(c=>!chatGroup||p.chatGroups[c.id]===chatGroup);
    out=list.map(chatRow).join('')||empty(tr('暂无聊天'));out=friendRequests()+out;
  }
  if($list.innerHTML!==out)$list.innerHTML=out;
  hydrate($list);
}
function bubble(m){
  if(m.bundle)return `<button class="filecard" data-do="bundle" data-id="${e(m.id)}"><span>${e(preview(m))}<small>${tr('查看合并转发')}</small></span>${icon('chat')}</button>`;
  if(m.kind==='sealed')return `<button class="sealed" data-do="openSealed" data-id="${e(m.id)}">${icon('lock',19)} ${m.file?tr('加密附件'):tr('加密消息')} ${tr('· 解锁查看')}</button>`;
  if(m.poll)return pollCard(m);
  if(m.kind==='points')return pointCard(m);
  if(m.kind==='image')return `<img class="picture" ${src(m.file)} alt="${tr('图片')}" data-do="photo" data-id="${e(m.file)}">`;
  if(m.kind==='video')return `<video class="movie" playsinline controls preload="metadata" ${src(m.file)}></video>`;
  if(m.kind==='voice')return `<audio controls aria-label="${tr('语音消息')}" preload="metadata" ${src(m.file)}></audio><button class="link" data-do="voiceSpeed" aria-label="${tr('调整语音倍速')}">1×</button>`;
  if(m.kind==='file')return `<button class="filecard" data-do="download" data-id="${e(m.file)}" data-name="${e(m.name)}"><span>${e(m.name)}<small>${bytes(m.size)}</small></span>${icon('file',38)}</button>`;
  return `<span class="bubble">${e(m.text)}</span>`;
}
function transcript(c){
  const allMsg=messages(c);let at=0;
  const indices=new Map(c.messages.map((m,i)=>[m.id,i+1]));
  const byID=new Map(allMsg.map(m=>[m.id,m]));
  const replies=new Map();
  for(const m of allMsg)if(m.reply&&!m.revoked)
    for(const id of referencesOf(m))replies.set(id,(replies.get(id)||0)+1);
  return allMsg.map(m=>{
    const me=m.from===db.me;
    const stamp=m.at-at>=300000?'<div class="stamp">'+time(m.at)+'</div>':'';
    at=m.at;
    if(m.revoked)return stamp+`<div id="m-${e(m.id)}" class="stamp">${m.expired?tr('消息已过期'):tr('{0}撤回了一条消息',me?tr('你'):'“'+e(display(m.from))+'”')}</div>`;
    return stamp+`<div class="message ${me?'sent':''}" id="m-${e(m.id)}" data-mid="${e(m.id)}">
      <button class="messageCheck" role="checkbox" aria-label="${e(tr('选择 {0}：{1}',display(m.from),preview(m).slice(0,60)))}" aria-checked="false">${icon('tick',16)}</button>
      ${avatar(m.from,36,true)}<div class="packet">${!me&&isGroup(c)?'<span class="sender">'+e(display(m.from))+'</span>':''}
      ${mentioned(m)?`<span class="mentionMark">${tr('提到了我')}</span>`:''}${bubble(m)}${reactions(m)}${me?receiptLabel(c,m,indices.get(m.id)):''}
      ${referencesOf(m).map(id=>byID.get(id)).filter(Boolean).map(r=>`<button class="citation" data-do="jump" data-chat="${e(c.id)}" data-id="${e(r.id)}">${e(display(r.from))}：${e(preview(r).slice(0,160))}</button>`).join('')}
      ${messageMeta(m,replies.get(m.id))}</div>${btn('msg','more',tr('消息操作'),m.id,16,'msgmore')}</div>`;
  }).join('');
}
function scrollBottom(){
  $body.scrollTop=$body.scrollHeight;
  $('#newNotice').hidden=true;
}
function renderChat(force){
  const c=current();
  if(!c){$('#heading').innerHTML='';$('#headtools').innerHTML='';$('#editor').hidden=true;$body.innerHTML=empty(tr('选择一个聊天'));rendered='';return}
  const change=rendered!==c.id||force;
  const near=$body.scrollHeight-$body.scrollTop-$body.clientHeight<85;
  const html=(c.meeting?`<button class="noticeBar" data-do="meeting">${icon('callVideo')} ${tr('{0} 人正在开会 · 加入会议',c.meeting)}</button>`:'')+(c.notice?`<button class="noticeBar" data-do="notice">${icon('pin',15)}<b>${tr('群公告')}</b><span class="label">${e(c.notice)}</span></button>`:'')+(transcript(c)||(isSelfChat(c)?`<div class="empty">${chatAvatar(c,62)}<p>${tr('发给自己的消息和文件可在其他设备上查看')}</p></div>`:empty(tr('发一条消息，开始聊天吧'))));
  const signature=[c.id,c.messages.length,c.messages.at(-1)?.id];
  const prev=renderChat.previous;
  renderChat.previous=signature;
  $('#editor').hidden=!isGroup(c)&&others(c).some(id=>user(id).deleted);
  $('#heading').innerHTML=`<span class="label">${e(chatName(c))}${isGroup(c)?' ('+c.members.length+')':''}</span>${!isSelfChat(c)&&!isGroup(c)&&user(others(c)[0]).online?`<i class="online" title="${tr('在线')}"></i>`:''}${p.mute[c.id]?icon('mute',17):''}`;
  $('#headtools').innerHTML=(!small()?btn('popChat','window',tr('独立聊天窗口')):'')+(isGroup(c)?btn('meeting','callVideo',tr('群会议'),'',22):'')+btn('secureCompose','lock',tr('加密发送'),'',21)+btn('details','more',tr('聊天信息'),'',24);
  const calls=!isSelfChat(c)&&!isGroup(c)&&window.supportsCalls?.()&&user(others(c)[0]).callable;
  $('#toolbar').innerHTML=btn('emoji','smile',tr('表情'),'',22)+btn('files','folder',tr('发送文件'),'',22)+btn('images','image',tr('发送图片或视频'),'',22)+(platform||navigator.mediaDevices?.getDisplayMedia?btn('capture','cut',tr('截图'),'',21):'')+(!isSelfChat(c)?btn('redPacket','redPacket',tr('发红包'),'',22)+(isGroup(c)?'':btn('payment','payment',tr('转账与收款'),'',22)):'')+(isGroup(c)?btn('mention','mention',tr('提及群成员'),'',21)+btn('createPoll','poll',tr('发起群投票'),'',21):'')+btn('history','history',tr('查找聊天记录'),'',21)+'<div class="space"></div>'+(navigator.mediaDevices?.getUserMedia&&window.MediaRecorder?btn('record','mic',tr('语音消息'),'',21):'')+(calls?btn('audioCall','callAudio',tr('语音通话'),'',21)+btn('videoCall','callVideo',tr('视频通话'),'',22):'');
  $('#toolbar [data-do=history]').insertAdjacentHTML('afterend',btn('schedule','clock',tr('定时发送'))+btn('batch','tick',tr('选择消息')));
  if(c.members.length>1)$('#toolbar [data-do=schedule]').insertAdjacentHTML('afterend',btn('disappearing','hourglass',tr('限时消息')));
  $('#toolbar [data-do=emoji]').insertAdjacentHTML('afterend',btn('ai','ai',tr('AI 助手'),'',21));
  $('#keyTip').textContent=p.sendKey==='cmd'?tr('⌘ / Ctrl + Enter 发送'):'';
  $('#send').disabled=!$compose.value.trim()||sending;
  if(change){
    clearQuote();
    $compose.value=p.draft[c.id]||'';
    $('#send').disabled=!$compose.value.trim()||sending;
  }
  if(change||renderChat.html!==html){
    const y=$body.scrollTop;
    const follow=change||(!selectionChat&&!selectionDrag&&(near||c.messages.at(-1)?.from===db.me));
    $body.className='scroll conversation';$body.innerHTML=html;
    renderChat.html=html;
    if(follow){scrollBottom();requestAnimationFrame(scrollBottom)}
    else{
      $body.scrollTop=y;
      if(prev?.[2]!==signature[2]){
        $('#newNotice').innerHTML=`<button data-do="bottom">${tr('有新消息 ↓')}</button>`;
        $('#newNotice').hidden=false;
      }
    }
    $body.querySelectorAll('.picture,video').forEach(el=>el.addEventListener(el.tagName==='IMG'?'load':'loadedmetadata',()=>{
      if(el.isConnected&&follow&&$body.scrollHeight-$body.scrollTop-$body.clientHeight<330)scrollBottom();
    }));
  }
  if(quoteIds.length)renderQuote();
  rendered=c.id;
}
function render(force=false){
  if((selectionChat||selectionDrag)&&(view!=='chats'||!current()||force||selectionChat&&selectionChat!==selected))cancelSelection();
  renderRail();renderList();
  if(view==='chats')renderChat(force);
  else{
    $('#editor').hidden=true;$('#newNotice').hidden=true;rendered='';
    if(view==='contacts')renderContact();
    if(view==='favorites')renderStars();
    if(view==='feed')renderFeed(force);
  }
  if(selectionChat)syncSelection();
  hydrate();
}
function openChat(id,mid){
  const c=chatBy(id);if(!c)return;
  closePop();closeDrawer();closeModal();
  clearSearch();view='chats';selected=id;p.last=id;
  document.body.classList.add('detail');
  delete p.hide[id];markSeen();render(true);save();
  if(!small())$compose.focus();
  if(mid)requestAnimationFrame(()=>{
    const el=document.getElementById('m-'+mid);
    if(!el)return toast(tr('原消息已移除'));
    el.scrollIntoView({block:'center'});el.classList.add('flash');setTimeout(()=>el.classList.remove('flash'),1600);
  });
  $list.querySelector('.sel')?.scrollIntoView({block:'nearest'});
}
function clearSearch(){$search.value='';$('#cancelSearch').hidden=true}
function changeView(v){
  view=v;closePop();closeDrawer();clearSearch();
  document.body.classList.toggle('detail',v==='feed'||v==='favorites');
  if(view==='contacts'&&!contact)contact=people().find(u=>u.id!==db.me)?.id||db.me;
  markSeen();render(true);
}
function localID(){return 'l'+Date.now().toString(36)+Math.random().toString(36).slice(2,10)}
async function newChat(ids,name,existing){
  const r=existing?await api('edit',{chat:existing,add:ids}):await api('chat',{members:ids,name:name||''});
  await refresh();
  openChat(r.id);
}
async function sendMessage(chatId,content){
  const c=chatBy(chatId);
  if(!c)throw new Error(tr('找不到会话'));
  if(!isGroup(c)&&!isSelfChat(c)&&user(others(c)[0]).blocked)throw new Error(tr('请先在联系人资料中恢复访问权限'));
  const {text,kind,file,reply}=content;
  await api('send',{chat:chatId,text,kind,file,reply});
  await refresh();
  if(selected===chatId&&active()){markSeen();scrollBottom()}
}
async function sendText(){
  const c=current(),value=$compose.value;
  if(!c||sending||!value.trim())return;
  sending=true;$('#send').disabled=true;
  try{
    await enqueue(c.id,{kind:'text',text:value.trim(),reply:quoteIds[0]||'',alsoReply:quoteIds.slice(1)});
    if(p.draft[c.id]===value)delete p.draft[c.id];
    if(selected===c.id){
      if($compose.value===value)$compose.value='';
      clearQuote();if(!small())$compose.focus();
    }
    renderList();save(0);
  }finally{sending=false;$('#send').disabled=!$compose.value.trim()}
}
function clearQuote(){quoteIds=[];$('#quoted').hidden=true;$('#quoted').replaceChildren()}
function insertText(s){
  $compose.setRangeText(s,$compose.selectionStart,$compose.selectionEnd,'end');
  $compose.dispatchEvent(new Event('input'));$compose.focus();
}
