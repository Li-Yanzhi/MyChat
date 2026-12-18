'use strict';
// IDB is shared by tabs. Every operation is scoped to the signed-in account.
let queueDB,draining=false,queuedAgain=false,retryTimer,ackTimer;
async function queueOp(operation){
  if(!queueDB)queueDB=new Promise((resolve,reject)=>{
    const req=indexedDB.open('mychat-outbox',1);
    req.onupgradeneeded=()=>req.result.createObjectStore('messages',{keyPath:'seq',autoIncrement:true}).createIndex('actor','actor');
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>resolve(req.result);
  });
  const conn=await queueDB;
  return new Promise((resolve,reject)=>{
    const tx=conn.transaction('messages','readwrite');
    const request=operation(tx.objectStore('messages'));
    tx.oncomplete=()=>resolve(request.result);
    tx.onabort=()=>reject(new Error('无法保存待发消息，请检查设备可用空间'));
  });
}
const pending=()=>queueOp(s=>s.index('actor').getAll(db.me));
async function enqueue(chat,content,attachment,id=crypto.randomUUID()){
  const job={id,actor:db.me,chat,content,attachment};
  await queueOp(s=>s.add(job));
  drain();
}
function updateBadge(items){
  const button=$('#outbox');
  button.hidden=!items.length;
  button.textContent=items.length+' 条待发送'+(items.some(x=>x.error)?' · 需处理':'');
}
async function sendPending(){
  const items=await pending(),blocked=new Set();
  updateBadge(items);
  for(const j of items){
    if(j.error)blocked.add(j.chat);
    if(blocked.has(j.chat))continue;
    const {id,actor,chat}=j;
    try{
      if(j.attachment){
        let up,offset=0;
        const file=j.attachment;
        do{
          const headers={'X-MyChat-Actor':actor,'X-MyChat-Request':id};
          if(file.size>1048576){headers['X-Upload-Total']=String(file.size);headers['X-Upload-Offset']=String(offset)}
          const form=new FormData();form.append('file',file.slice(offset,offset+1048576,file.type),file.name);
          up=await api('upload',form,{signal:AbortSignal.timeout(120000),headers});
          if(!up.id&&(!Number.isInteger(up.offset)||up.offset<0||up.offset>=file.size||up.offset===offset))throw new Error('分片响应有误');
          offset=up.offset;
        }while(!up.id);
        j.content={...j.content,kind:j.content.kind==='sealed'?'sealed':up.kind,file:up.id,text:'',name:up.name};
        delete j.attachment;
        await queueOp(s=>s.put(j));
      }
      const result=await api('send',{id,actor,chat,...j.content},{signal:AbortSignal.timeout(30000)});
      if(!result.id)throw new Error('尚未收到服务器确认');
    }catch(err){
      if(!err.status||err.status>=500||[401,408,429].includes(err.status)){
        retryTimer=setTimeout(drain,err.status===429?30000:4500);
        break;
      }
      j.error=err.message;
      await queueOp(s=>s.put(j));blocked.add(chat);
      continue;
    }
    await queueOp(s=>s.delete(j.seq));
    await refresh().catch(()=>{});
  }
  updateBadge(await pending());
}
async function drain(){
  if(!db)return;
  if(draining){queuedAgain=true;return}
  clearTimeout(retryTimer);draining=true;
  try{
    if(navigator.locks)await navigator.locks.request('mychat-outbox-'+db.me,sendPending);
    else await sendPending();
  }catch(err){fail(err)}
  finally{draining=false;if(queuedAgain){queuedAgain=false;drain()}}
}
actionMap.outbox=async()=>{
  const items=await pending();
  modal('待发送消息',items.map(j=>`<section class="queueRow"><b>${e(chatBy(j.chat)?chatName(chatBy(j.chat)):'不可用的会话')}</b>
  <p>${e(j.content.kind==='sealed'?'加密消息':j.attachment?.name||j.content.name||j.content.text.slice(0,100))}</p>
  <small>${e(j.error||'正在等待发送')}</small> <button data-do="retryJob" data-id="${j.seq}">重试</button>
  <button class="danger" data-do="discardJob" data-id="${j.seq}">移除</button></section>`).join('')||empty('没有待发送消息'));
};
async function changeJob(id,remove){
  const run=async()=>{
    const job=await queueOp(s=>s.get(Number(id)));
    if(job?.actor!==db.me)return;
    delete job.error;
    await queueOp(s=>remove?s.delete(job.seq):s.put(job));
  };
  if(navigator.locks)await navigator.locks.request('mychat-outbox-'+db.me,run);
  else await run();
  closeModal();drain();
}
actionMap.retryJob=id=>changeJob(id,false);
actionMap.discardJob=id=>ask('移除待发消息','将停止重试，已经送达的消息不会撤回。','移除',()=>changeJob(id,true));

function mergeRead(){
  for(const c of db.chats){
    const n=c.receipts?.[db.me]?.read;
    if(n)p.seen[c.id]=Math.max(p.seen[c.id]||0,c.messages[n-1]?.at||0);
  }
}
function scheduleAck(){
  if(ackTimer)return;
  ackTimer=setTimeout(async()=>{
    ackTimer=null;
    const acks=[];
    for(const c of db.chats){
      if(isSelfChat(c)||!c.messages.length)continue;
      const old=c.receipts?.[db.me],delivered=c.messages.length;
      const read=c.messages.findLastIndex(m=>m.at<=(p.seen[c.id]||0))+1;
      if(!old||old.delivered<delivered||old.read<read)acks.push({chat:c.id,delivered,read});
    }
    try{
      while(acks.length)await api('ack',{actor:db.me,acks:acks.splice(0,100)});
    }catch{setTimeout(scheduleAck,5000)}
  },350);
}
function receiptLabel(c,m,n){
  if(isSelfChat(c))return '';
  const ids=others(c),read=ids.filter(id=>c.receipts?.[id]?.read>=n),delivered=ids.filter(id=>c.receipts?.[id]?.delivered>=n);
  const status=isGroup(c)?read.length+' 人已读 · '+delivered.length+' 人送达':read.length?'已读':delivered.length?'已送达':'已发送';
  return `<button class="receipt" data-do="receipt" data-id="${e(m.id)}">${status}</button>`;
}
actionMap.receipt=id=>{
  const c=current(),n=c.messages.findIndex(m=>m.id===id)+1;
  modal('消息回执',others(c).map(uid=>{
    const r=c.receipts?.[uid];
    return `<div class="checkRow">${avatar(uid,32)}<span class="label">${e(display(uid))}</span><small>${r?.read>=n?'已读':r?.delivered>=n?'已送达':'等待送达'}</small></div>`;
  }).join('')+'<p class="description">仅显示当前成员。对方隐藏已读回执时，最多显示已送达。</p>');
};
actionMap.hideRead=async()=>{await api('readPrivacy',{enabled:!db.readPrivate});await refresh();settings()};
function startSync(){
  scheduleAck();drain();
  window.addEventListener('online',()=>{drain();scheduleAck()});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)drain()});
}

// Keep edits made while another device was online. Merge maps by conversation
// and favorites by message ID. A stale writer must fetch a fresh tag first.
let prefsTag,prefsBase,prefsVersion=0;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function rebasePrefs(state){
  if(state.version<prefsVersion||state.prefsTag===prefsTag)return;
  const incoming=state.prefs;
  const maps=['draft','pin','mute','aliases','tags','clear','hide','del','seen'];
  for(const name of maps){
    const base=prefsBase[name],remote=incoming[name]||{},local=p[name];
    for(const k of new Set([...Object.keys(base),...Object.keys(remote)])){
      if(['__proto__','prototype','constructor'].includes(k))continue;
      if(same(remote[k],base[k]))continue;
      if(name==='seen'||name==='clear'){local[k]=Math.max(local[k]||0,remote[k]||0);continue}
      if(!same(local[k],base[k])){
        if(name==='draft'&&remote[k]&&remote[k]!==local[k]){
          if(!local[k])local[k]=remote[k];
          else if(!local[k].includes(remote[k])){
            local[k]+='\n'+remote[k];
            toast('另一台设备也编辑了草稿，已保留两份内容');
          }
        }
        continue;
      }
      if(Object.hasOwn(remote,k))local[k]=remote[k];else delete local[k];
    }
    prefsBase[name]=structuredClone(remote);
  }
  const stars=incoming.stars||[];
  if(!same(stars,prefsBase.stars)){
    const result=new Map(stars.map(m=>[m.id,m]));
    const before=new Map(prefsBase.stars.map(m=>[m.id,m]));
    const local=new Map(p.stars.map(m=>[m.id,m]));
    for(const [id,m] of local)if(!same(m,before.get(id)))result.set(id,m);
    for(const id of before.keys())if(!local.has(id))result.delete(id);
    p.stars=[...result.values()].sort((a,b)=>b.starAt-a.starAt);
    prefsBase.stars=structuredClone(stars);
  }
  for(const name of Object.keys(incoming)){
    if(maps.includes(name)||name==='stars'||!Object.hasOwn(p,name))continue;
    if(same(p[name],prefsBase[name]))p[name]=incoming[name];
    prefsBase[name]=incoming[name];
  }
  prefsTag=state.prefsTag;prefsVersion=state.version;
  if(current()&&$compose.value!==(p.draft[selected]||'')&&!sending){
    $compose.value=p.draft[selected]||'';$('#send').disabled=!$compose.value.trim();
  }
  applyTheme();
}
async function commitPrefs(){
  if(same(p,prefsBase))return;
  const body=JSON.stringify(p);
  if(new Blob([body]).size>512*1024){toast('偏好或草稿已达 512 KB，请清理后重试',5000);return}
  try{
    const result=await api('prefs',null,{method:'POST',headers:{'Content-Type':'application/json','X-MyChat-Actor':db.me,'X-MyChat-Prefs':prefsTag},body});
    if(result.version>=prefsVersion){
      prefsBase=JSON.parse(body);prefsTag=result.prefsTag;prefsVersion=result.version;
    }
  }catch(err){
    if(err.status===409)await refresh();
    throw err;
  }
}
