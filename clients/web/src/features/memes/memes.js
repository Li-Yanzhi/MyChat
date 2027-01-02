'use strict';
const memePack = {
  fine:tr('问题不大'), cinema:tr('绝对神作'), buttons:tr('早睡还是再刷一条'),
  drake:tr('上班下班'), disaster:tr('我就改了一行'), trade:tr('交易提议'),
  mind:tr('周一应该放假'), escape:tr('摸鱼'), pigeon:tr('这是爱情吗'), handshake:tr('达成共识')
};
function faceTabs(memes){
  return `<div class="faceTabs"><button data-do="emoji" aria-pressed="${!memes}">${tr('表情')}</button>
    <button data-do="memes" aria-pressed="${memes}">${tr('Meme')}</button>
    ${memes?`<button data-do="addMeme">＋ ${tr('添加')}</button>`:''}</div>`;
}
let memeDB;
async function memeOp(actor,mode,fn){
  if(!memeDB)memeDB=new Promise((resolve,reject)=>{
    const req=indexedDB.open('mychat-memes',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('images');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
  const conn=await memeDB;
  return new Promise((resolve,reject)=>{
    const tx=conn.transaction('images',mode);
    const req=fn(tx.objectStore('images'),id=>[actor,id]);
    tx.oncomplete=()=>resolve(req.result);
    tx.onabort=()=>reject(new Error(tr('无法访问 Meme 图库，请检查设备存储空间')));
  });
}
function memeTile(id,title,src,remove=false){
  return `<button data-do="${remove?'removeMeme':'sendMeme'}" data-id="${id}" title="${e(remove?tr('移除 {0}',title):tr('发送 {0}',title))}">
    <img alt="${e(title)}" src="${src}">${remove?'<span>×</span>':''}</button>`;
}
async function showMemes(manage=false){
  const actor=db.me,anchor=$('#toolbar [data-do="emoji"]');
  if(!anchor||!active())return;
  const tiles=Object.entries(memePack).map(([id,title])=>memeTile(id,title,'/memes/'+id+'.png')).join('');
  let keys=[];
  try{
    keys=await memeOp(actor,'readonly',(s,key)=>s.getAllKeys(IDBKeyRange.bound(key(''),key('\uffff'))));
  }catch{toast(tr('本机图库不可用，仍可发送内置 Meme'))}
  if(db?.me!==actor||!active()||!$pop.hidden)return;
  const synced=db.memeFiles||[];
  pop(anchor,faceTabs(true)+`<div class="myMemes"></div><div class="memeTitle">${tr('内置精选')}</div><div class="memeGrid">${tiles}</div>`,'emojiPanel memePanel'+(keys.length||synced.length?' hasCustom':''));
  const area=$('.myMemes');
  if(!keys.length&&!synced.length){area.textContent=tr('添加的 Meme 默认仅保存在此设备，可在管理中开启跨设备同步');return}
  area.innerHTML=`<div class="memeTitle">${tr('我的 Meme')}${keys.length?`<button data-do="syncMemes">${tr('同步本机图库')}</button>`:''}<button data-do="${manage?'memes':'manageMemes'}">${manage?tr('完成'):tr('管理')}</button></div>
    ${synced.length?`${tr('已同步')}<div class="memeGrid">${synced.map(({id,name})=>`<button data-do="${manage?'removeCloudMeme':'sendCloudMeme'}" data-id="${e(id)}" title="${e(manage?tr('从所有设备移除 {0}',name):tr('发送 {0}',name))}"><img alt="${e(name)}" ${src(id)}>${manage?'<span>×</span>':''}</button>`).join('')}</div>`:''}
    ${keys.length?`${tr('仅本机')}<div class="memeGrid"></div>`:''}`;
  hydrate(area);
  const grid=area.lastElementChild;
  for(const [,id] of keys.reverse()){
    const file=await memeOp(actor,'readonly',(s,key)=>s.get(key(id)));
    if(!area.isConnected||db?.me!==actor)return;
    if(!file)continue;
    const url=URL.createObjectURL(file);
    grid.insertAdjacentHTML('beforeend',memeTile(id,file.name,url,manage));
    const img=grid.lastElementChild.firstElementChild;
    img.onload=img.onerror=()=>URL.revokeObjectURL(url);
  }
}
actionMap.memes=()=>showMemes();
actionMap.manageMemes=()=>showMemes(true);
actionMap.syncMemes=()=>{
  const actor=db.me;
  ask(tr('同步本机图库'),tr('本机自定义 Meme 将上传至你的服务器并占用个人配额，成功后改用所有设备共享的图库。'),tr('同步'),async()=>{
    const keys=await memeOp(actor,'readonly',(s,key)=>s.getAllKeys(IDBKeyRange.bound(key(''),key('\uffff'))));
    try{
      for(const [,id] of keys){
        const picture=await memeOp(actor,'readonly',(s,key)=>s.get(key(id)));
        if(!picture)continue;
        const form=new FormData();form.append('file',picture,picture.name);
        const uploaded=await api('upload',form,{headers:{'X-MyChat-Actor':actor,'X-MyChat-Request':id}});
        await api('meme',{actor,file:uploaded.id,enabled:true});
        await memeOp(actor,'readwrite',(s,key)=>s.delete(key(id)));
      }
    }finally{await refresh()}
    return ()=>showMemes();
  });
};
actionMap.removeCloudMeme=id=>ask(tr('移除已同步的 Meme'),tr('将从所有设备的图库移除，不撤回已发消息。'),tr('移除'),async()=>{
  await api('meme',{actor:db.me,file:id,enabled:false});await refresh();
  return ()=>showMemes(true);
});
actionMap.sendCloudMeme=id=>enqueue(selected,{text:'',kind:'image',file:id});
actionMap.addMeme=()=>{
  const actor=db.me;
  pick('image/png,image/jpeg,image/webp,image/gif',true,async files=>{
    let saved=0;
    for(const file of files){
      if(!file.size||file.size>10*1048576)continue;
      // Check the bytes too. A renamed SVG must never enter the image library.
      const bytes=new Uint8Array(await file.slice(0,12).arrayBuffer());
      const sig=String.fromCharCode(...bytes);
      const type=sig.startsWith('\x89PNG\r\n\x1a\n')?'png':sig.startsWith('\xff\xd8\xff')?'jpeg':
        /^GIF8[79]a/.test(sig)?'gif':/^RIFF[\s\S]{4}WEBP/.test(sig)?'webp':'';
      if(!type)continue;
      const picture=new File([file],file.name,{type:'image/'+type});
      const img=new Image(),url=URL.createObjectURL(picture);
      try{img.src=url;await img.decode()}catch{continue}finally{URL.revokeObjectURL(url)}
      if(db?.me!==actor)return;
      const id=Date.now()+'-'+crypto.randomUUID();
      await memeOp(actor,'readwrite',(s,key)=>s.add(picture,key(id)));
      saved++;
    }
    if(db?.me!==actor)return;
    toast(saved===files.length?tr('已添加 {0} 张 Meme',saved):tr('已添加 {0} 张，请选择 10 MB 以内的 PNG、JPG、WebP 或 GIF 图片',saved));
    await showMemes();
  });
};
actionMap.removeMeme=async id=>{
  const actor=db.me;
  await memeOp(actor,'readwrite',(s,key)=>s.delete(key(id)));
  if(db?.me===actor)await showMemes(true);
};
actionMap.sendMeme=async id=>{
  const actor=db.me,chat=current()?.id;
  if(!chat||!active())return;
  let file;
  if(Object.hasOwn(memePack,id)){
    const response=await fetch('/memes/'+id+'.png');
    if(!response.ok)throw new Error(tr('Meme 加载失败，请重试'));
    file=new File([await response.blob()],id+'.png',{type:'image/png'});
  }else{
    file=await memeOp(actor,'readonly',(s,key)=>s.get(key(id)));
    if(!file)throw new Error(tr('这张 Meme 已移除'));
  }
  if(db?.me===actor&&current()?.id===chat&&active())await enqueue(chat,{text:''},file);
};
