'use strict';

const fileKinds={all:'全部',image:'图片',video:'视频',file:'文档',voice:'音频',other:'其他'};
const fileIcons={image:'image',video:'camera',file:'file',voice:'mic',other:'folder'};
const fileType=f=>f.kind!=='file'?f.kind:/\.(pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|odt|ods|odp)$/i.test(f.name)?'file':'other';
const previewable=name=>/\.(pdf|docx|xlsx|pptx|txt|md|csv)$/i.test(name);
const filePath=id=>'file/'+encodeURIComponent(id);
let fileCenter;

async function openFileCenter(tab='files',previous){
  const state=fileCenter={tab,filter:'all',query:'',ids:new Set(),files:[],...previous};
  modal('文件中心',`<div class="fileTabs segment">${[['files','全部文件'],['space','个人空间'],['tasks','传输任务']].map(([id,title])=>
    `<button class="${id===state.tab?'on':''}" data-do="fileTab" data-id="${id}">${title}</button>`).join('')}</div>
    <div id="filePanel"><div class="spinner"></div></div>`,null,null,'fileCenter');
  onClose=()=>{if(fileCenter===state)fileCenter=null};
  if(state.tab==='tasks'){
    renderFileTasks();
    trackQueuedFiles(await pending());
    return;
  }
  try{
    const [data,jobs]=await Promise.all([api('files'),pending()]);
    if(fileCenter!==state)return;
    const reserved=new Set([...jobs.map(j=>j.content.file),...p.stars.map(s=>s.file)]);
    state.files=data.files.filter(f=>state.tab!=='space'||f.mine);
    for(const file of state.files)if(reserved.has(file.id))file.removable=false;
    const space=state.tab==='space';
    state.ids=new Set(state.files.filter(f=>state.ids.has(f.id)&&(!space||f.removable)).map(f=>f.id));
    state.files.sort((a,b)=>space?b.size-a.size:b.at-a.at);
    const available=state.files.filter(f=>f.removable).reduce((n,f)=>n+f.size,0);
    $('#filePanel').innerHTML=`${space?`<div class="storageInfo">
      <b>已使用 ${bytes(data.used)} / ${data.quota?bytes(data.quota):'不限额'}</b> · 可清理 ${bytes(available)}
      ${data.quota?`<progress value="${Math.min(data.used,data.quota)}" max="${data.quota}"></progress>`:''}
      <p>仅可清理自己上传且未被消息、头像、朋友圈、收藏或同步 Meme 使用的文件。</p></div>`:''}
      <div class="fileSearch"><label class="field">${icon('search',17)}<input id="findFile" type="search" value="${e(state.query)}" placeholder="搜索文件名"></label>
      ${space?'':'<button data-do="privateUpload">＋ 上传到个人空间</button>'}</div>
      <div class="fileKinds">${Object.entries(fileKinds).map(([id,label])=>`<button data-do="fileKind" data-id="${id}">${label}</button>`).join('')}
      ${space?'<button data-do="fileKind" data-id="unused">可清理</button>':''}</div>
      <div id="fileRows" class="scroll"></div>
      <div class="fileActions"><label><input type="checkbox" id="fileAll"> 全选</label><button data-do="clearFileSelection" id="fileCount"></button>
      <button data-do="${space?'fileCleanup':'fileBatch'}" class="${space?'danger':'primary'}">${space?'清理所选':'批量下载'}</button></div>`;
    $('#findFile').oninput=ev=>{state.query=ev.target.value;if(space)state.ids.clear();renderFiles()};
    renderFiles();
  }catch(error){
    if(fileCenter===state)$('#filePanel').innerHTML=empty(error.message,'folder');
  }
}

function renderFiles(){
  const {filter,files,tab,query,ids}=fileCenter,space=tab==='space';
  all('.fileKinds button').forEach(b=>b.classList.toggle('on',filter===b.dataset.id));
  const rows=files.filter(f=>(filter==='all'||filter===fileType(f)||filter==='unused'&&f.removable)&&matches(f.name,query.trim()));
  const selectable=rows.filter(f=>!space||f.removable);
  const starred=new Set(p.stars.map(m=>m.file));
  $('#fileRows').innerHTML=rows.map(f=>{
    const type=fileType(f),title=fileKinds[type]||'文件';
    return `<div class="fileRow">
      <input type="checkbox" aria-label="选择 ${e(f.name)}" value="${e(f.id)}" ${space&&!f.removable?'disabled':''} ${ids.has(f.id)?'checked':''}>
      <button data-do="filePreview" data-id="${e(f.id)}" class="fileMain">${icon(fileIcons[type]||'file',26)}
        <span class="label">${e(f.name)}<small>${title} · ${bytes(f.size)} · ${space?(f.removable?'可清理':'使用中'):(f.mine?'我上传的':'收到的')} ${time(f.at)}</small></span></button>
      ${btn('starFile','star',starred.has(f.id)?'整理收藏':'收藏',f.id,18,starred.has(f.id)?'marked':'')}
      ${btn('saveFile','download','下载',f.id,18)}</div>`;
  }).join('')||empty('暂无文件','folder');
  const master=$('#fileAll');
  function sync(){
    const n=selectable.filter(f=>ids.has(f.id)).length;
    master.disabled=!selectable.length;master.checked=n>0&&n===selectable.length;
    master.indeterminate=n>0&&n<selectable.length;
    $('#fileCount').textContent=`已选 ${ids.size} / 100${ids.size?' ×':''}`;
    all('.fileActions button').forEach(button=>button.disabled=!ids.size);
  }
  master.onchange=()=>{
    for(const f of selectable){
      if(!master.checked)ids.delete(f.id);
      else if(ids.size<100)ids.add(f.id);
    }
    renderFiles();
  };
  $('#fileRows').onchange=ev=>{
    const box=ev.target;
    if(box.type!=='checkbox')return;
    if(box.checked&&ids.size>=100){box.checked=false;return toast('每次最多选择 100 个文件')}
    if(box.checked)ids.add(box.value);else ids.delete(box.value);
    sync();
  };
  sync();
}

async function previewFile(file){
  const previous=fileCenter;
  const path=filePath(file.id),url='/api/'+path;
  modal(file.name,`<div id="previewContent"></div><div class="fileActions">
    ${previous?'<button data-do="backToFiles">返回文件中心</button>':''}
    <button data-do="download" data-name="${e(file.name)}" data-id="${e(file.id)}" class="primary">下载原件</button></div>`,null,null,'filePreview');
  const target=$('#previewContent');
  if(previous)$('[data-do=backToFiles]').onclick=()=>openFileCenter(previous.tab,previous);
  if(file.kind==='image')target.innerHTML=`<img alt="图片预览" src="${url}">`;
  else if(file.kind==='voice')target.innerHTML=`<audio src="${url}" controls></audio>`;
  else if(file.kind==='video')target.innerHTML=`<video src="${url}" controls playsinline></video>`;
  else if(/\.pdf$/i.test(file.name))target.innerHTML=`<iframe title="PDF 预览" src="${url}?preview=1"></iframe><small>若浏览器不支持 PDF 预览，请下载查看。</small>`;
  else if(previewable(file.name)){
    target.textContent='正在加载文字预览…';
    try{
      let text;
      if(/\.(txt|md|csv)$/i.test(file.name)){
        const response=await fetch(url,{headers:{Range:'bytes=0-99999'}});
        if(!response.ok&&response.status!==416)throw new Error('附件不可用');
        text=response.ok?await response.text():'';
      }else text=(await api(path+'?preview=1')).text;
      target.innerHTML='<small>仅预览文字，格式及部分内容可能省略。</small><pre></pre>';
      target.lastElementChild.textContent=text||'没有文字';
    }catch(error){target.textContent=error.message}
  }else target.textContent='此格式暂不支持预览，请下载后打开。';
}

Object.assign(actionMap,{
  fileTab:tab=>openFileCenter(tab),
  fileKind(id){fileCenter.filter=id;if(fileCenter.tab==='space')fileCenter.ids.clear();renderFiles()},
  clearFileSelection(){fileCenter.ids.clear();renderFiles()},
  filePreview:id=>previewFile(fileCenter.files.find(f=>f.id===id)),
  saveFile(id){const f=fileCenter.files.find(f=>f.id===id);return transferDownload(f.name,[id])},
  fileBatch(){
    const {ids,files}=fileCenter;
    if(files.reduce((n,f)=>n+(ids.has(f.id)?f.size:0),0)>100*1048576)return toast('批量下载不能超过 100 MB');
    const task=transferDownload('MyChat.zip',[...ids],true);
    openFileCenter('tasks');return task;
  },
  fileCleanup(){
    const ids=[...fileCenter.ids];
    ask('清理个人空间',`永久删除所选 ${ids.length} 个文件，无法恢复。请确认没有其他设备正在发送这些文件。`,'永久删除',async()=>{
      const result=await api('fileCleanup',{ids});
      toast('已释放 '+bytes(result.freed));
      return ()=>openFileCenter('space');
    });
  },
  privateUpload(){
    pick('',true,async files=>{
      openFileCenter('tasks');
      for(const file of files)await upload(file).catch(fail);
    });
  }
});

// The outbox owns durable retries. Keep only display metadata for its jobs and recent transfers.
let queuedFiles=[],recentTransfers=[];
function trackQueuedFiles(items){
  queuedFiles=items.filter(j=>j.actor===db.me&&(j.attachment||j.content.file)).map(j=>({
    seq:j.seq,name:j.content.kind==='sealed'?'加密附件':j.attachment?.name||j.content.name||'附件',
    size:j.attachment?.size,done:queuedFiles.find(f=>f.seq===j.seq)?.done||0,
    status:j.error||(!j.attachment?'正在发送':online?'等待上传':'等待网络'),error:!!j.error
  }));
  renderFileTasks();
}
function queueFileProgress(job,done){
  const task=queuedFiles.find(t=>t.seq===job.seq);
  if(!task)return;
  if(done===null){
    queuedFiles=queuedFiles.filter(t=>t!==task);
    recordTransfer({name:task.name,status:'已发送'});
  }else{
    task.done=done;task.status=done===task.size?'正在发送':'正在上传';
  }
  renderFileTasks();
}
function recordTransfer(task){
  recentTransfers.unshift(task);
  recentTransfers=recentTransfers.filter((item,i)=>i<40||item.controller);
}
function renderFileTasks(){
  if(fileCenter?.tab!=='tasks')return;
  const tasks=[...queuedFiles,...recentTransfers],scroll=$('#fileRows')?.scrollTop||0;
  $('#filePanel').innerHTML=`<div class="fileActions"><small>本页最近任务及此设备的待发附件</small>
    <button data-do="clearTransfers">清除记录</button></div>
    <div id="fileRows" class="scroll">${tasks.map(t=>`<div class="fileRow">
      ${icon('transfer',22)}<div class="label">${e(t.name)}
      <small class="${t.error?'danger':''}">${e(t.status)}${t.done?' · '+bytes(t.done):''}</small>
      ${t.controller||t.seq&&!t.error?`<progress ${t.size?`value="${t.done}" max="${t.size}"`:''}></progress>`:''}</div>
      ${t.seq?`<button data-do="retryJob" data-id="${t.seq}">重试</button><button data-do="discardJob" data-id="${t.seq}">移除</button>`:''}
      ${t.controller?`<button data-do="cancelTransfer" data-id="${t.id}">取消</button>`:''}
      ${t.error&&t.retry?`<button data-do="retryTransfer" data-id="${t.id}">重试</button>`:''}</div>`).join('')||empty('暂无传输任务','transfer')}</div>`;
  $('#fileRows').scrollTop=scroll;
}
actionMap.clearTransfers=()=>{recentTransfers=recentTransfers.filter(t=>t.controller);renderFileTasks()};
actionMap.cancelTransfer=id=>recentTransfers.find(t=>t.id===id)?.controller?.abort();
actionMap.retryTransfer=id=>recentTransfers.find(t=>t.id===id)?.retry?.();

async function transfer(name,status,run,retry){
  const task={id:localID(),name,status,done:0,controller:new AbortController()};
  recordTransfer(task);renderFileTasks();
  try{
    const result=await run(task);
    task.status=status==='正在上传'?'已上传':'已交给浏览器保存';
    return result;
  }catch(error){
    task.status=task.controller.signal.aborted?'已取消':error.message;
    task.error=true;task.retry=retry;
    if(!task.controller.signal.aborted)throw error;
    throw new Error('已取消传输');
  }finally{
    delete task.controller;
    renderFileTasks();
  }
}
async function uploadChunks(file,actor,id,progress,signal){
  let offset=0;
  for(;;){
    const headers={'X-MyChat-Actor':actor,'X-MyChat-Request':id};
    if(file.size>1048576){headers['X-Upload-Total']=String(file.size);headers['X-Upload-Offset']=String(offset)}
    const form=new FormData();form.append('file',file.slice(offset,offset+1048576,file.type),file.name);
    const up=await api('upload',form,{signal:signal||AbortSignal.timeout(120000),headers});
    if(up.id){progress(file.size);return up}
    if(!Number.isInteger(up.offset)||up.offset<0||up.offset>=file.size||up.offset===offset)throw new Error('分片响应有误');
    offset=up.offset;progress(offset);
  }
}
function uploadFile(file){
  return transfer(file.name,'正在上传',task=>{
    task.size=file.size;
    return uploadChunks(file,db.me,crypto.randomUUID(),done=>{
      task.done=done;renderFileTasks();
    },task.controller.signal);
  });
}
function downloadFile(id,el){
  const name=el.dataset.name||everyChat().flatMap(c=>c.messages).find(m=>m.file===id)?.name;
  if(el.classList.contains('filecard')&&previewable(name))return previewFile({id,name,kind:'file'});
  return transferDownload(name,[id]);
}
function transferDownload(name,ids,batch=false){
  return transfer(name||'附件','正在下载',async task=>{
    const options={signal:task.controller.signal,cache:'no-store'};
    if(batch)Object.assign(options,{method:'POST',headers:{'X-MyChat-Client':'1','Content-Type':'application/json'},body:JSON.stringify({ids})});
    const response=await fetch('/api/'+(batch?'fileBatch':filePath(ids[0])+'?download=1'),options);
    if(!response.ok)throw new Error((await response.json().catch(()=>null))?.error||'下载失败');
    const reader=response.body.getReader(),parts=[];
    task.size=Number(response.headers.get('content-length'));
    let last=0;
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      parts.push(value);task.done+=value.length;
      if(Date.now()-last>150){renderFileTasks();last=Date.now()}
    }
    const ext=response.headers.get('content-type')?.split('/')[1]||'bin';
    downloadURL(URL.createObjectURL(new Blob(parts)),name||`MyChat-${Date.now()}.${ext}`,true);
  },()=>transferDownload(name,ids,batch));
}

function starGroups(){
  return {
    folders:[...new Set(p.stars.map(m=>m.folder).filter(Boolean))],
    tags:[...new Set(p.stars.flatMap(m=>m.tags||[]))]
  };
}
function starFolders(){
  const {folders,tags}=starGroups();
  const rows=(title,prefix,items)=>items.length?groupLabel(title)+items.map(text=>{
    const id=prefix+text;
    return `<button class="row compact ${category===id?'sel':''}" data-do="category" data-id="${e(id)}">
      ${icon(prefix==='#'?'star':'folder')}<span class="label">${e(text)}</span></button>`;
  }).join(''):'';
  return rows('收藏夹','收藏夹 · ',folders)+rows('标签','#',tags);
}
function starMatches(m){
  const tags=m.tags||[];
  return (category==='全部收藏'||starType(m)===category||m.folder&&category==='收藏夹 · '+m.folder||tags.some(t=>'#'+t===category))&&
    matches([preview(m),m.source,m.name,m.folder,...tags].join(' '),$search.value.trim());
}
function starLabels(m){
  return `<span class="label starLabels">${e([m.folder,...(m.tags||[]).map(t=>'#'+t)].filter(Boolean).join(' · '))}</span>`+
    btn('organizeStar','folder','收藏夹与标签',m.id,17);
}
actionMap.starFile=id=>{
  let star=p.stars.find(s=>s.file===id);
  if(!star){
    const {name,kind,size}=fileCenter.files.find(f=>f.id===id);
    star={id:localID(),file:id,kind,name,size,text:'',source:'文件中心',starAt:Date.now()};
    p.stars.unshift(star);save(0);toast('已添加到收藏');
    if(view==='favorites')render();
    openFileCenter(fileCenter.tab);
  }else actionMap.organizeStar(star.id);
};
actionMap.organizeStar=id=>{
  const item=p.stars.find(m=>m.id===id),{folders,tags}=starGroups();
  modal('收藏夹与标签',`<label>收藏夹（留空可移出）<span class="field"><input id="starFolder" list="starFolders" maxlength="32" placeholder="选择或新建收藏夹" value="${e(item.folder)}"></span></label>
    <datalist id="starFolders">${folders.map(f=>`<option value="${e(f)}"></option>`).join('')}</datalist>
    <label>标签（最多 10 个，以逗号分隔）<span class="field"><input id="starTags" maxlength="240" value="${e((item.tags||[]).join('，'))}"></span></label>
    <div class="fileKinds">${tags.map(tag=>`<button data-do="addStarTag" data-id="${e(tag)}">${e(tag)}</button>`).join('')}</div>`,'保存',()=>{
    const folder=$('#starFolder').value.trim(),tags=[...new Set($('#starTags').value.split(/[,，、]/).map(t=>t.trim()).filter(Boolean))];
    if(tags.length>10||tags.some(t=>t.length>20))throw new Error('最多添加 10 个标签，每个不超过 20 字');
    const current=p.stars.find(m=>m.id===id);
    if(!current)throw new Error('此收藏已移除');
    Object.assign(current,{folder,tags});
    if(view==='favorites'){category='全部收藏';render()}
    return save(0);
  },'organizeStar');
};
actionMap.addStarTag=tag=>{
  const field=$('#starTags');
  field.value=field.value?field.value+'，'+tag:tag;
};
