'use strict';
MyChatI18n.add('en',{
  '朋友圈主页':'Moments profile','我的主页':'My profile','相册':'Album','收藏的动态':'Saved posts','待发布':'Scheduled',
  '全部动态':'All posts','暂无可见动态':'No visible posts','暂无照片或视频':'No photos or videos',
  '暂无收藏的动态':'No saved posts','暂无待发布的动态':'No scheduled posts','话题':'Topic','短视频':'Short video',
  '添加短视频':'Add a short video','可选，最多 5 个，用逗号分隔':'Optional, up to 5, comma-separated',
  '谁可以看':'Who can see this','全部好友':'All friends','部分好友':'Selected friends','仅自己':'Only me',
  '按标签选择后，可再调整名单。之后修改标签不影响这条动态。':'Select by tag, then adjust the list. Later tag edits won’t change this post.',
  '还没有可选的好友':'No friends to select','已选 {0} 人':'{0} selected','定时发布':'Schedule post',
  '取消定时':'Cancel post','取消后将删除这条待发布的动态。':'This will delete the scheduled post.',
  '请填写内容或选择至多 9 张图片或 1 个短视频':'Enter some text or select up to 9 photos or one short video.',
  '图片或视频格式不支持':'Unsupported image or video format.',
  '可见名单只能包含不同的好友':'Select friends only, without duplicates.',
  '最多 5 个话题，每个话题 1 至 30 字，不能包含空白或井号':'Add up to five topics, each 1–30 characters without whitespace or #.',
  '请选择未来一年内的发布时间':'Choose a time within the next year.',
  '最多可同时安排 100 条定时动态':'You can have up to 100 scheduled posts.',
  '最多 9 张图片或 1 个短视频，每个文件不超过 10 MB':'Up to 9 photos or one short video, 10 MB per file.',
});

let postTab='all',postAuthor='',postTopic='';
function openPosts(tab,author='',topic=''){
  closeModal();
  postTab=tab;postAuthor=author;postTopic=topic;
  changeView('feed');
}
function postMedia(t){
  if(t.video)return `<video class="postVideo" playsinline controls preload="metadata" aria-label="${tr('短视频')}" src="/api/file/${encodeURIComponent(t.video)}"></video>`;
  if(!t.files.length)return '';
  return `<div class="photos ${t.files.length===1?'one':''}">${t.files.map(f=>`<img loading="lazy" alt="${tr('动态图片')}" ${src(f)} data-do="photo" data-id="${e(f)}">`).join('')}</div>`;
}
function postCard(t){
  const mine=t.from===db.me,liked=t.likes.includes(db.me);
  const visibility=mine&&t.audience?`<small title="${e(t.audience.map(display).join(tr('、')))}">${t.audience.length?tr('部分好友'):tr('仅自己')}</small>`:'';
  const footer=t.due?`<time>${new Date(t.due).toLocaleString(MyChatI18n.locale)}</time><div class="space"></div>
    <button class="danger" data-do="cancelPost" data-id="${e(t.id)}">${tr('取消定时')}</button>`:
    `<time>${time(t.at)}</time>${mine?btn('removePost','trash',tr('删除动态'),t.id,15):''}<div class="space"></div>
    ${btn('favoritePost','star',t.favorite?tr('取消收藏'):tr('收藏'),t.id,18,t.favorite?'liked':'')}
    ${btn('like','heart',liked?tr('取消赞'):tr('赞'),t.id,18,liked?'liked':'')}${btn('comment','reply',tr('评论'),t.id,18)}`;
  return `<article class="post" data-post="${e(t.id)}">${avatar(t.from,42,true)}<div class="postMain">
    <button class="author" data-do="postProfile" data-id="${e(t.from)}">${e(display(t.from))}</button> ${visibility}
    <p>${e(t.text)}</p>
    ${(t.topics||[]).map(topic=>`<button class="postTopic" data-do="postTopic" data-id="${e(topic)}">#${e(topic)}</button>`).join('')}
    ${postMedia(t)}
    <div class="postFoot">${footer}</div>
    ${t.likes.length||t.comments.length?`<div class="reactions">${t.likes.length?`<div class="likes">${icon('heart',15)} ${t.likes.map(id=>e(display(id))).join(tr('、'))}</div>`:''}
      ${t.comments.map(r=>`<p><b>${e(display(r.from))}</b>：${e(r.text)}</p>`).join('')}</div>`:''}
  </div></article>`;
}
function postAlbum(posts){
  let month='';
  return posts.filter(t=>t.files.length).map(t=>{
    const date=new Date(t.at),title=date.toLocaleDateString(MyChatI18n.locale,{year:'numeric',month:'long'});
    const header=title===month?'':`<h3>${e(title)}</h3>`;
    month=title;
    return `${header}<article class="albumEntry"><time>${pad(date.getDate())}</time><div>${postMedia(t)}<p>${e(t.text)}</p></div></article>`;
  }).join('')||empty(tr('暂无照片或视频'),'image');
}
function renderFeed(force=false){
  const profile=postTab==='author'||postTab==='album',author=profile&&postAuthor||db.me;
  const tabs={all:tr('全部动态'),author:author===db.me?tr('我的主页'):tr('朋友圈主页'),album:tr('相册'),favorites:tr('收藏的动态'),scheduled:tr('待发布')};
  $('#heading').textContent=postTopic?'#'+postTopic:postTab==='all'?tr('朋友圈'):tabs[postTab];
  $('#headtools').innerHTML=btn('newPost','camera',tr('发表动态'),'',23);
  let items=db.posts.slice().sort((a,b)=>b.at-a.at);
  if(profile)items=items.filter(t=>t.from===author);
  if(postTab==='favorites')items=items.filter(t=>t.favorite);
  if(postTab==='scheduled')items=(db.scheduledPosts||[]).slice().sort((a,b)=>a.due-b.due);
  if(postTopic)items=items.filter(t=>t.topics?.includes(postTopic));
  const noItems={all:tr('点击相机，发表第一条动态'),favorites:tr('暂无收藏的动态'),scheduled:tr('暂无待发布的动态')};
  const content=postTab==='album'?postAlbum(items):items.map(postCard).join('')||empty(noItems[postTab]||tr('暂无可见动态'),'camera');
  const u=user(author);
  const out=`<div class="feedWrap"><div class="cover"><div><button data-do="postProfile" data-id="${e(author)}">${e(display(author))}</button>${avatar(author,64,true)}</div></div>
    ${profile?`<div class="momentBio"><small>@${e(u.handle)} ${e(u.region)}</small><p>${e(u.bio)}</p></div>`:''}
    <div class="postTabs">${Object.entries(tabs).map(([key,label])=>`<button data-do="postView" data-id="${key}" aria-pressed="${postTab===key}">${label}</button>`).join('')}</div>
    ${content}</div>`;
  const y=$body.scrollTop;$body.className='scroll feed';
  if(force||renderFeed.html!==out){$body.innerHTML=out;renderFeed.html=out;$body.scrollTop=force?0:y}
}

let postFiles=[];
function makePost(){
  const friends=people().filter(u=>u.id!==db.me&&!u.blocked&&isFriend(u.id));
  const tags=[...new Set(friends.flatMap(u=>p.tags[u.id]||[]))];
  modal(tr('发表动态'),`<textarea class="postText" id="postText" maxlength="16000" placeholder="${tr('这一刻的想法…')}"></textarea>
    <div id="postFiles"></div><small>${tr('最多 9 张图片或 1 个短视频，每个文件不超过 10 MB')}</small>
    <label class="field">${tr('话题')}<input id="postTopics" maxlength="320" value="${e(postTopic)}" placeholder="${tr('可选，最多 5 个，用逗号分隔')}"></label>
    <label class="line">${tr('谁可以看')}<select id="postVisibility">
      <option value="friends">${tr('全部好友')}</option><option value="selected">${tr('部分好友')}</option><option value="private">${tr('仅自己')}</option>
    </select></label>
    <small id="postPublic">${tr('好友可见，包含以后添加的好友')}</small>
    <section id="postRecipients" hidden>
      ${tags.length?`<small>${tr('按标签选择后，可再调整名单。之后修改标签不影响这条动态。')}</small>
        <div class="postTabs">${tags.map(t=>`<button data-do="postTag" data-id="${e(t)}">${e(t)}</button>`).join('')}</div>`:''}
      <div class="scroll">${friends.map(u=>`<label class="checkRow"><input type="checkbox" value="${e(u.id)}"><span class="label">${e(display(u.id))}</span><small>@${e(u.handle)}</small></label>`).join('')||tr('还没有可选的好友')}</div>
      <small id="postCount" aria-live="polite"></small>
    </section>
    <label class="checkRow"><input type="checkbox" id="schedulePost">${tr('定时发布')}</label>
    <input type="datetime-local" id="postDue" aria-label="${tr('定时发布')}" hidden>`,tr('发表'),async()=>{
      const text=$('#postText').value.trim(),files=[];
      const topics=$('#postTopics').value.split(/[，,]/).map(x=>x.trim()).filter(Boolean);
      const mode=$('#postVisibility').value;
      const audience=mode==='friends'?undefined:mode==='private'?[]:all('#postRecipients input:checked').map(el=>el.value);
      if(mode==='selected'&&!audience.length)throw new Error(tr('请选择联系人'));
      const due=$('#schedulePost').checked?new Date($('#postDue').value).getTime():undefined;
      if(due!==undefined&&!(due>Date.now()&&due<=Date.now()+31536000000))throw new Error(tr('请选择未来一年内的发布时间'));
      for(const item of postFiles){
        item.uploaded??=await upload(item.file);
        if(item.uploaded.kind!==item.kind)throw new Error(tr('图片或视频格式不支持'));
        files.push(item.uploaded.id);
      }
      await api('post',{text,files,topics,audience,due});
      return async()=>{await refresh();openPosts(due?'scheduled':'all')};
    },'newPost');
  $('#postVisibility').onchange=ev=>{
    $('#postPublic').hidden=ev.target.value!=='friends';
    $('#postRecipients').hidden=ev.target.value!=='selected';
  };
  $('#postRecipients').onchange=updatePostRecipients;updatePostRecipients();
  $('#schedulePost').onchange=ev=>{
    $('#postDue').hidden=!ev.target.checked;
    $('#modal [data-do=ok]').textContent=ev.target.checked?tr('定时发布'):tr('发表');
    if(ev.target.checked)$('#postDue').focus();
  };
  showPostFiles();
  onClose=()=>{postFiles.forEach(f=>URL.revokeObjectURL(f.url));postFiles=[]};
}
function updatePostRecipients(){
  $('#postCount').textContent=tr('已选 {0} 人',all('#postRecipients input:checked').length);
  for(const button of all('#postRecipients [data-do=postTag]')){
    button.ariaPressed=all('#postRecipients input').every(el=>el.checked||!p.tags[el.value]?.includes(button.dataset.id));
  }
}
function showPostFiles(){
  const movie=postFiles[0]?.kind==='video';
  $('#postFiles').innerHTML=postFiles.map(({url,kind},i)=>`<button data-do="unpick" data-id="${i}" aria-label="${tr('移除')}">
    ${kind==='video'?`<video muted playsinline preload="metadata" src="${url}"></video>`:`<img src="${url}" alt="${tr('待发送图片')}">`}<b>×</b></button>`).join('')+
    (!movie&&postFiles.length<9?btn('postImages','image',tr('添加图片'),'',28):'')+
    (!postFiles.length?`<button data-do="postVideo" title="${tr('添加短视频')}">${icon('camera',25)}${tr('短视频')}</button>`:'');
}
function pickPostMedia(kind){
  const target=$('#postFiles');
  pick(kind+'/*',kind==='image',files=>{
    if(!target?.isConnected||modalBusy)return;
    for(const file of files){
      if(postFiles.length===9){toast(tr('最多添加 9 张图片'));break}
      if(!file.type.startsWith(kind+'/')){toast(tr('图片或视频格式不支持'));continue}
      if(file.size>10*1048576){toast(tr('单个文件不能超过 10 MB'));continue}
      postFiles.push({file,kind,url:URL.createObjectURL(file)});
    }
    showPostFiles();
  });
}
async function postAction(action,id,data={}){
  await api(action,{id,...data});await refresh();
}
Object.assign(actionMap,{
  newPost:makePost,
  postImages:()=>pickPostMedia('image'),postVideo:()=>pickPostMedia('video'),
  unpick(id){URL.revokeObjectURL(postFiles.splice(Number(id),1)[0].url);showPostFiles()},
  postTag(tag,el){
    for(const row of all('#postRecipients input'))if(p.tags[row.value]?.includes(tag))row.checked=el.ariaPressed!=='true';
    updatePostRecipients();
  },
  postView:tab=>openPosts(tab,tab==='album'||tab==='author'?postAuthor||db.me:''),
  postProfile:id=>openPosts('author',id),postTopic:topic=>openPosts('topic','',topic),
  like:id=>postAction('like',id),
  favoritePost:id=>postAction('favoritePost',id,{enabled:!db.posts.find(t=>t.id===id)?.favorite}),
  comment(id){editValue(tr('评论'),'',1000,text=>{if(!text)throw new Error(tr('请输入评论'));return postAction('comment',id,{text})})},
  removePost(id){ask(tr('删除动态'),tr('该动态及所有评论将从朋友圈中移除。'),tr('删除'),()=>postAction('removePost',id))},
  cancelPost(id){ask(tr('取消定时'),tr('取消后将删除这条待发布的动态。'),tr('取消定时'),()=>postAction('cancelPost',id))},
});
