'use strict';
let onOK,onClose,modalBusy=false,avatarChoice='a1',pickAction,modalKind='',modalReturn;
let popReturn;
function closePop(){
  if($pop.contains(document.activeElement)&&popReturn?.isConnected)popReturn.focus({preventScroll:true});
  popReturn=null;$pop.hidden=true;$pop.replaceChildren();
}
function closeDrawer(){drawer='';$drawer.hidden=true;$drawer.replaceChildren()}
function closeModal(){
  if(modalBusy)return;
  $('#shade').hidden=true;$modal.replaceChildren();modalKind='';onOK=null;
  const end=onClose;onClose=null;end?.();
  if($('#shade').hidden&&modalReturn?.isConnected)modalReturn.focus({preventScroll:true});
  modalReturn=null;
}
function modal(title,content,ok,handler,kind='',cancel=tr('取消')){
  closePop();closeModal();onOK=handler;modalKind=kind;
  modalReturn=document.activeElement;
  $modal.className='scroll '+kind;
  $modal.innerHTML=`<div class="dialogTitle drag"><h2 id="dialogHeading">${e(title)}</h2>${btn('dismiss','close',tr('关闭'),'',18)}</div>
    <div class="dialogBody">${content}</div>
    ${ok?`<div class="actions"><button class="secondary" data-do="dismiss">${cancel}</button><button class="primary" data-do="ok">${e(ok)}</button></div>`:''}`;
  $('#shade').hidden=false;
  hydrate($modal);
  $modal.scrollTop=0;
  if(!small())$modal.querySelector('input:not([type=checkbox]):not([readonly]),textarea')?.focus({preventScroll:kind==='profile'});
  if(!$modal.contains(document.activeElement))$modal.querySelector('[data-do=dismiss]').focus({preventScroll:true});
}
async function submit(){
  if(modalBusy||!onOK)return;
  modalBusy=true;
  const button=$modal.querySelector('[data-do=ok]');
  if(button)button.disabled=true;
  let success=false,after;
  try{after=await onOK();success=after!==false}
  finally{modalBusy=false;if(button)button.disabled=false}
  if(success){closeModal();if(typeof after==='function')await after()}
}
function ask(title,explanation,ok,fn){
  modal(title,`<p class="description">${e(explanation)}</p>`,ok,fn,'ask');
}
function editValue(title,def,max,handler){
  modal(title,`<div class="field"><input id="val" value="${e(def)}" maxlength="${max}"></div>`,tr('完成'),()=>handler($('#val').value.trim()));
}
function pop(target,items,extra=''){
  popReturn=target instanceof HTMLElement?target:document.activeElement;
  $pop.className='scroll '+extra;
  $pop.innerHTML=typeof items==='string'?items:items.filter(Boolean).map(row=>{
    if(row==='-')return '<hr>';
    const [action,title,i,id='',cls='']=row;
    return `<button class="menuitem ${cls}" data-do="${action}" data-id="${e(id)}">${i?icon(i,17):''}${e(title)}</button>`;
  }).join('');
  $pop.hidden=false;$pop.scrollTop=0;
  const r=target.getBoundingClientRect?target.getBoundingClientRect():target;
  const {offsetWidth:w,offsetHeight:h}=$pop;
  const left=Math.max(7,Math.min(r.left,window.innerWidth-w-8));
  const top=r.bottom+h+6<window.innerHeight?r.bottom+4:Math.max(6,r.top-h-5);
  Object.assign($pop.style,{left:left+'px',top:top+'px'});
  if(typeof items!=='string')$pop.querySelector('button')?.focus({preventScroll:true});
}
const line=(action,title,right='',id='',cls='')=>`<button class="line ${cls}" data-do="${action}" data-id="${e(id)}"><span>${e(title)}</span>${right||icon('right',15)}</button>`;
const toggle=(action,title,on,id='')=>line(action,title,`<span role="switch" aria-checked="${!!on}" class="switch ${on?'yes':''}"></span>`,id);
const onlineCount=()=>tr('{0} 位好友在线',db.users.filter(u=>u.id!==db.me&&u.online).length);
function settings(){
  const choices=(key,opts)=>`<div class="segment">${opts.map(([id,n])=>`<button class="${p[key]===id?'on':''}" data-do="set" data-id="${key}" data-value="${id}">${n}</button>`).join('')}</div>`;
  modal(tr('设置'),`<button class="selfCard" data-do="profile">${avatar(db.me,49)}<span><b>${e(user(db.me).name)}</b><small>${tr('编辑头像、昵称和签名')}</small></span>${icon('right',15)}</button>
    <label class="line"><span>${tr('语言')}</span>${MyChatI18n.selector()}</label>
    <div class="line"><span>${tr('外观')}</span>${choices('theme',[['system',tr('自动')],['light',tr('浅色')],['dark',tr('深色')]])}</div>
    ${line('appearance',tr('主题色、聊天背景与排版'))}
    ${line('shortcuts',tr('快捷键'))}
    ${line('tasks',tr('定时发送与稍后提醒'))}
    ${!small()?`<div class="line"><span>${tr('发送快捷键')}</span>${choices('sendKey',[['enter','Enter'],['cmd','⌘ Enter']])}</div>`:''}
    ${native?toggle('set',tr('新消息通知'),p.notify,'notify')+(p.notify?toggle('set',tr('通知显示消息内容'),p.showPreview,'showPreview'):''):''}
    ${toggle('hideRead',tr('隐藏我的已读回执'),db.readPrivate,'private')}
    ${line('outbox',tr('待发送消息'))}
    ${line('securityCenter',tr('安全、加密与备份'))}
    ${line('devices',tr('登录设备管理'))}
    ${line('checkUpdates',tr('检查更新'),e(appVersion||pageVersion))}
    ${line('about',tr('关于 MyChat'))}`);
}
function about(){
  modal(tr('关于 MyChat'),`<div class="about"><div class="logo">${icon('chat',41)}</div><h2>MyChat ${e(appVersion||pageVersion)}</h2>
    <p class="description">${tr('云端版本')} ${e(pageVersion)} ${tr('· 数据保存在云端，仅通过加密入口发送的消息采用端到端加密。单文件 10 MB，个人配额请查看文件中心。')}</p></div>${line('checkUpdates',tr('检查更新'))}`);
}
function chooseAvatar(current){
  avatarChoice=current;
  const portraits=(start,names)=>names.map((name,i)=>({id:'p'+(start+i),name}));
  const groups={
    日常:portraits(1,[
      tr('雏菊发夹'),tr('金框眼镜与黄卫衣'),tr('红发双辫'),tr('卷发与青衬衣'),tr('银发红框眼镜'),
      tr('黄蝴蝶结双丸子头'),tr('反戴红帽'),tr('蓝色耳机'),tr('淡紫头巾'),tr('金发小宝贝'),
      tr('长辫与金耳环'),tr('薄荷绿短发'),tr('鸭舌帽与白胡子'),tr('运动高马尾'),tr('针织帽与眼镜'),
      tr('银色卷发'),tr('绿围巾'),tr('深蓝包头巾'),tr('紫色侧分短发'),tr('花白波浪发'),
      tr('粉色耳机'),tr('眼镜与开衫'),tr('红发与蓝发带'),tr('琥珀色墨镜'),tr('长辫与玫红披肩')
    ]),
    职业:portraits(26,[
      tr('医生'),tr('厨师'),tr('工程师'),tr('飞行员'),tr('画家'),
      tr('消防员'),tr('花艺师'),tr('外科医生'),tr('航天员'),tr('调音师'),
      tr('农场主'),tr('机长'),tr('科学家'),tr('客服专员'),tr('毕业生'),
      tr('护林员'),tr('教授'),tr('篮球运动员'),tr('机械师'),tr('咖啡师'),
      tr('水手'),tr('武术教练'),tr('商务人士'),tr('山地救援员'),tr('护士')
    ]),
    经典:Array.from({length:16},(_,i)=>({id:'a'+(i+1),name:tr('经典头像 ')+(i+1)}))
  };
  let active=Object.keys(groups).find(key=>groups[key].some(a=>a.id===current));
  if(!active){
    groups.经典.unshift({id:current,name:tr('当前头像')});
    active='经典';
  }
  const tabs=Object.keys(groups).map(key=>`<button data-do="avatarGroup" data-id="${key}" aria-pressed="${key===active}">${tr(key)}</button>`).join('');
  const grids=Object.entries(groups).map(([key,options])=>`<div class="avatars" data-group="${key}" ${key===active?'':'hidden'}>
    ${options.map(({id,name})=>`<button data-do="avatar" data-id="${e(id)}" aria-pressed="${id===current}" title="${name}"><img class="avatar" loading="lazy" width="56" height="56" ${src(id)} alt="${name}"></button>`).join('')}</div>`).join('');
  return `<div class="avatarLabel"><div class="segment" role="group" aria-label="${tr('选择头像')}">${tabs}</div><button class="link" data-do="customAvatar">${tr('上传图片')}</button></div>${grids}`;
}
function avatarGroup(key){
  all('[data-do=avatarGroup]').forEach(b=>b.ariaPressed=String(b.dataset.id===key));
  all('.avatars').forEach(grid=>grid.hidden=grid.dataset.group!==key);
}
function profile(){
  const me=user(db.me);
  modal(tr('个人信息'),`<div class="profileHero"><div id="avatarPreview">${avatar(db.me,64)}</div><div><h2>${e(me.name)}</h2><small>@${e(me.handle)}</small></div>${btn("myQR","qr",tr("我的二维码"))}</div><div id="avatarCrop" hidden></div>${chooseAvatar(me.avatar)}
    <label class="formLabel">${tr('昵称')}</label><div class="field"><input id="nick" maxlength="40" value="${e(me.name)}"></div>
    <div class="profileFields"><label>${tr('地区')}<input id="region" placeholder="${tr('选填')}" maxlength="48" value="${e(me.region)}"></label><label>${tr('性别')}<select id="gender">${['','男','女','其他'].map(x=>`<option value="${x}" ${me.gender===x?'selected':''}>${tr(x||'不显示')}</option>`).join('')}</select></label></div>
    <label class="formLabel">${tr('个性签名')}</label><div class="field"><input id="bio" maxlength="160" value="${e(me.bio)}" placeholder="${tr('写点什么吧')}"></div>`,tr('保存'),async()=>{
    if(!$('#nick').value.trim())throw new Error(tr('请填写昵称'));
    if($('#avatarCrop canvas')){
      const blob=await new Promise(r=>$('#avatarCrop canvas').toBlob(r,'image/jpeg',.9));
      if(!blob)throw new Error(tr('头像处理失败'));
      avatarChoice=(await upload(new File([blob],'avatar.jpg',{type:'image/jpeg'}))).id;
      $('#avatarCrop').replaceChildren();
    }
    await api('profile',{region:$('#region').value,gender:$('#gender').value,name:$('#nick').value.trim(),avatar:avatarChoice,bio:$('#bio').value.trim()});
    await refresh();toast(tr('个人信息已保存'));
  },'profile');
}
function avatarSelect(a){
  avatarChoice=a;
  $('#avatarCrop').hidden=true;$('#avatarCrop').replaceChildren();
  $('#avatarPreview').innerHTML=`<img class="avatar" width="64" height="64" ${src(a)} alt="${tr('头像')}">`;hydrate($('#avatarPreview'));
  all('.avatars button').forEach(b=>b.ariaPressed=String(b.dataset.id===a));
}
function openDrawer(type){
  drawer=type;$drawer.hidden=false;
  const c=current();if(!c)return closeDrawer();
  const top=`<div class="drawerTitle"><span>${type==='history'?tr('聊天记录'):tr('聊天信息')}</span>${btn('closeDrawer','close',tr('关闭'),'',18)}</div>`;
  if(type==='history'){
    const extensions=[...new Set(messages(c).flatMap(m=>m.bundle||[m]).map(fileExtension).filter(Boolean))].sort();
    $drawer.innerHTML=top+`<div class="field">${icon('search',16)}<input id="historyInput" aria-label="${tr('搜索聊天记录')}" placeholder="${tr('搜索聊天记录')}" autocomplete="off"></div>
    <div class="historyFilters">
      <input id="historyDate" aria-label="${tr('日期')}" type="date">
      <select id="historyFrom" aria-label="${tr('发送者')}"><option value="">${tr('所有人')}</option>${[...new Set([...c.members,...messages(c).map(m=>m.from)])].map(id=>`<option value="${e(id)}">${e(display(id))} ${user(id).handle?'@'+e(user(id).handle):tr('(已退出)')}</option>`).join('')}</select>
      <button data-do="history">${tr('重置')}</button>
      ${extensions.length?`<select id="historyExtension" aria-label="${tr('文件类型')}"><option value="">${tr('全部文件格式')}</option>${extensions.map(ext=>`<option>${e(ext)}</option>`).join('')}</select>`:''}
    </div>
    <div class="tabs">${[tr('全部'),tr('图片'),tr('文件'),tr('视频'),tr('语音')].map((n,i)=>`<button data-do="filterHistory" data-id="${i}" class="${i?'':'on'}">${n}</button>`).join('')}</div><div class="scroll" id="historyList"></div>`;
    $('.historyFilters').onchange=$('#historyInput').oninput=filterHistory;filterHistory();$('#historyInput').focus();return;
  }
  $drawer.innerHTML=top+`<div class="scroll settingsList"><div class="members">${c.members.map(id=>`<button data-do="person" data-id="${e(id)}">${avatar(id,40)}<small class="label">${e(display(id))}</small></button>`).join('')}
    ${!isSelfChat(c)&&(!isGroup(c)||c.leader===db.me)?`<button data-do="extend" title="${tr('添加成员')}"><i>${icon('plus',22)}</i><small>${tr('添加')}</small></button>`:''}</div>
    ${isGroup(c)?groupOptions(c):!isSelfChat(c)?line('alias',tr('设置备注'),'',others(c)[0]):''}
    ${line('history',tr('查找聊天记录'))}
    ${line('chatGroup',tr('会话分组'),`<span class="label">${e(p.chatGroups[c.id]||tr('未分组'))}</span>`,c.id)}
    ${line('retention',tr('我发送的消息保留时间'),retentionLabel(c.id))}
    ${line('tasks',tr('定时发送与稍后提醒'))}
    ${toggle('pin',tr('置顶聊天'),p.pin[c.id],c.id)}
    ${toggle('mute',tr('消息免打扰'),p.mute[c.id],c.id)}
    ${line('export',tr('导出聊天记录'))}
    ${line('clear',tr('清空我的聊天记录'),' ','','danger')}
  </div>`;
  hydrate($drawer);
}
function fileExtension(m){
  return m.kind!=='sealed'&&m.name?.match(/\.[a-z0-9]{1,16}$/i)?.[0].toLowerCase();
}
function filterHistory(){
  const k=['','image','file','video','voice'][Number($('.tabs .on')?.dataset.id||0)],q=$('#historyInput').value.trim();
  const c=current();
  const from=$('#historyFrom').value,day=$('#historyDate').value;
  const localDay=d=>[d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-');
  const test=messageSearch(q),ext=$('#historyExtension')?.value;
  const found=messages(c).reverse().filter(m=>test(m)&&(!from||m.from===from)&&(!day||localDay(new Date(m.at))===day)&&
    (m.bundle||[m]).some(item=>(!k||item.kind===k)&&(!ext||fileExtension(item)===ext)));
  $('#historyList').innerHTML=found.map(m=>historyRow(c,m,true)).join('')||empty(tr('暂无相关记录'),'history');
  hydrate($drawer);
}
function userCard(id){
  const u=user(id);
  return `<div class="userCard"><div class="cardTop">${avatar(id,68)}
    <div><h2>${e(display(id))}</h2><small>${id===db.me?tr('我的个人资料'):u.blocked?tr('已限制访问'):u.online?tr('在线'):tr('离线')}</small></div></div>
    <div class="bio"><span>${tr('账号')}</span>@${e(u.handle)}</div>${p.aliases[id]?`<div class="bio"><span>${tr('昵称')}</span>${e(u.name)}</div>`:''}
    ${u.region?`<div class="bio"><span>${tr('地区')}</span>${e(u.region)}</div>`:''}${u.gender?`<div class="bio"><span>${tr('性别')}</span>${e(tr(u.gender))}</div>`:''}
    ${u.bio?`<div class="bio"><span>${tr('个性签名')}</span>${e(u.bio)}</div>`:''}
    ${id!==db.me&&isFriend(id)?line('tags',tr('联系人标签'),e((p.tags[id]||[]).join(tr('、'))||tr('添加')),id):''}
    ${id!==db.me?line('alias',tr('设置备注'),'',id):''}
    <div class="center"><button class="primary" data-do="${id===db.me?'profile':isFriend(id)?'dm':'inviteMember'}" data-id="${e(id)}">${id===db.me?tr('编辑资料'):isFriend(id)?tr('发消息'):tr('添加好友')}</button></div></div>`;
}
function renderContact(){
  $('#heading').textContent=tr('通讯录');$('#headtools').innerHTML=btn('new','userplus',tr('发起聊天'));
  $body.className='scroll contactPage';
  if(contact==='groups'){
    const groups=everyChat().filter(isGroup);
    $body.innerHTML=`<section class="groupPage"><h2>${tr('群聊 ({0})',groups.length)}</h2>${groups.map(chatRow).join('')}<button class="primary" data-do="new">${tr('发起群聊')}</button></section>`;
  }else $body.innerHTML=userCard(contact||db.me);
}
function pickFriends(existing){
  const c=existing&&current();
  const options=people().filter(u=>!u.blocked&&u.id!==db.me&&isFriend(u.id)&&(!c||(!c.members.includes(u.id))));
  if(!options.length)return addFriend();
  const real=options.map(u=>`<label class="checkRow" data-filter="${e(display(u.id))}"><input type="checkbox" value="${e(u.id)}">${avatar(u.id,32)}<span class="label">${e(display(u.id))}</span></label>`).join('');
  modal(c?tr('添加成员'):tr('发起聊天'),`<div class="field">${icon('search',16)}<input class="filter" placeholder="${tr('搜索联系人')}"></div>
    <div class="choices scroll">${real}</div>
    ${c?`<p class="description">${isGroup(c)?tr('新成员可查看这个群的历史消息。'):tr('邀请后将创建新群，私聊记录不会共享。')}</p>`:`<div class="field"><input id="groupname" placeholder="${tr('群聊名称（选择多人时可填）')}" maxlength="120"></div>`}`,
    tr('确定'),()=>{
      const ids=all('.checkRow input:checked').map(b=>b.value);
      if(!ids.length)throw new Error(tr('请选择联系人'));
      const name=ids.length>1?$('#groupname')?.value.trim()||'':'';
      return ()=>newChat(ids,name,c?.id);
    },'friendPicker');
}
function chooseTarget(title,confirm){
  modal(title,`<div class="field">${icon('search',16)}<input class="filter" aria-label="${tr('搜索会话')}" placeholder="${tr('搜索会话')}"></div>
    <div class="choices scroll">${chats().map(c=>`<button class="checkRow" data-filter="${e(chatName(c))}" data-target="${e(c.id)}">${chatAvatar(c,34)}<span class="label">${e(chatName(c))}</span></button>`).join('')}</div>`);
  for(const el of all('#modal [data-target]'))el.onclick=()=>{
    const chat=chatBy(el.dataset.target);
    if(!chat)return toast(tr('目标会话已不可用'));
    confirm(chat);
  };
}
function starType(m){return {image:'图片',file:'文件',video:'视频',voice:'语音',text:m.note?'笔记':'聊天记录'}[m.kind]}
function starList(){
  return ['全部收藏','聊天记录','图片','视频','文件','语音','笔记'].map((n,i)=>`<button data-do="category" data-id="${n}" class="row compact ${category===n?'sel':''}">${icon(['star','chat','image','camera','folder','mic','edit'][i])}${tr(n)}</button>`).join('')+starFolders();
}
function renderStars(){
  $('#heading').textContent=category.startsWith('收藏夹 · ')?tr('收藏夹 · {0}',category.slice(6)):tr(category);
  $('#headtools').innerHTML=btn('note','edit',tr('新建笔记'));
  const items=p.stars.filter(starMatches);
  $body.className='scroll favorites';
  $body.innerHTML=items.map(m=>`<article class="starItem"><div class="starMeta"><span class="label">${e(starSourceLabel(m))}</span> <time>${time(m.starAt)}</time></div>
    ${bubble(m)}<div class="starTools">${starLabels(m)}${m.note?btn('note','edit',tr('编辑笔记'),m.id,17):m.chat?btn('origin','chat',tr('查看原消息'),m.id,17):''}
      ${btn('forwardStar','forward',tr('转发'),m.id,17)}${btn('unstar','trash',tr('取消收藏'),m.id,17)}</div></article>`).join('')||empty(tr('暂无收藏，右键消息可添加收藏'),'star');
}
function writeNote(id){
  const m=p.stars.find(n=>n.id===id);
  modal(m?tr('编辑笔记'):tr('新建笔记'),`<textarea class="postText" id="note" maxlength="16000" placeholder="${tr('记录此刻的想法…')}">${e(m?.text)}</textarea>`,tr('保存'),()=>{
    const text=$('#note').value.trim();if(!text)throw new Error(tr('请输入笔记内容'));
    if(m){m.text=text;m.starAt=Date.now()}
    else p.stars.unshift({id:localID(),note:true,kind:'text',text,source:'我的笔记',starAt:Date.now()});
    category='笔记';clearSearch();save(0);render();
  });
}
function posts(){return db.posts.slice().sort((a,b)=>b.at-a.at)}
function renderFeed(force=false){
  $('#heading').textContent=tr('朋友圈');$('#headtools').innerHTML=btn('newPost','camera',tr('发表动态'),'',23);
  const out=`<div class="feedWrap"><div class="cover"><div>${e(display(db.me))} ${avatar(db.me,64,true)}</div></div>
    ${posts().map(t=>`<article class="post">${avatar(t.from,42,true)}<div class="postMain">
      <button class="author" data-do="person" data-id="${e(t.from)}">${e(display(t.from))}</button>
      <p>${e(t.text)}</p>
      <div class="photos ${t.files.length===1?'one':''}">${t.files.map(f=>`<img alt="${tr('动态图片')}" ${src(f)} data-do="photo" data-id="${e(f)}">`).join('')}</div>
      <div class="postFoot"><time>${time(t.at)}</time>${t.from===db.me?btn('removePost','trash',tr('删除动态'),t.id,15):''}<div class="space"></div>
        ${btn('like','heart',t.likes.includes(db.me)?tr('取消赞'):tr('赞'),t.id,18,t.likes.includes(db.me)?'liked':'')}${btn('comment','reply',tr('评论'),t.id,18)}</div>
      ${t.likes.length||t.comments.length?`<div class="reactions">${t.likes.length?`<div class="likes">${icon('heart',15)} ${t.likes.map(id=>e(display(id))).join('，')}</div>`:''}
        ${t.comments.map(r=>`<p><b>${e(display(r.from))}</b>：${e(r.text)}</p>`).join('')}</div>`:''}
    </div></article>`).join('')||empty(tr('点击相机，发表第一条动态'),'camera')}</div>`;
  const y=$body.scrollTop;$body.className='scroll feed';
  if(force||renderFeed.html!==out){$body.innerHTML=out;renderFeed.html=out;$body.scrollTop=force?0:y}
}
let postFiles=[];
function makePost(){
  postFiles=[];
  modal(tr('发表动态'),`<textarea class="postText" id="postText" maxlength="16000" placeholder="${tr('这一刻的想法…')}"></textarea><div id="postFiles"></div>
    <p class="description">${tr('好友可见，包含以后添加的好友')}</p>`,tr('发表'),async()=>{
      const text=$('#postText').value.trim();
      const files=[];
      for(const f of postFiles){
        const up=await upload(f);
        if(up.kind!=='image')throw new Error(tr('不支持这种图片格式'));
        files.push(up.id);
      }
      await api('post',{text,files});await refresh();renderFeed(true);hydrate($body);
    },'newPost');
  showPostFiles();onClose=()=>{postFiles.forEach(f=>URL.revokeObjectURL(f.tmp));postFiles=[]};
}
function showPostFiles(){
  $('#postFiles').innerHTML=postFiles.map((f,i)=>`<button data-do="unpick" data-id="${i}" title="${tr('移除')}"><img src="${f.tmp}" alt="${tr('待发送图片')}">×</button>`).join('')+(postFiles.length<9?btn('postImages','plus',tr('添加图片'),'',28):'');
}
async function postAction(action,id,text){
  const t=posts().find(t=>t.id===id);
  if(!t)return;
  await api(action,{id,text});await refresh()
}
