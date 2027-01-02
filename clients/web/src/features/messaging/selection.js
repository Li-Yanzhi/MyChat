'use strict';
const selectionBar=$('#selectionBar'),selectionBox=$('#selectionBox');
let selectionChat='',picked=new Set(),selectionAnchor='',selectionDrag,dragFrame,ignoreDragClick=false;
const referencesOf=m=>m.reply?[m.reply,...(m.alsoReply||[])]:[];
const selectable=()=>messages(current()).filter(m=>!m.revoked);
const selectedMessages=()=>selectable().filter(m=>picked.has(m.id));
const canForward=m=>!disappearing(m)&&!m.poll&&['text','image','file','video','voice'].includes(m.kind);
const canQuote=m=>!disappearing(m)&&m.kind!=='sealed';

$('.selectionActions').innerHTML=[
  ['forwardSelected','forward',tr('逐条转发')],['mergeSelected','chat',tr('合并转发')],
  ['quoteSelected','reply',tr('引用回复')],['deleteSelected','trash',tr('删除')]
].map(([action,shape,title])=>`<button data-do="${action}">${icon(shape,21)}<span>${title}</span></button>`).join('');

function cancelSelection(){
  stopSelectionDrag();
  selectionChat=selectionAnchor='';
  picked.clear();
  selectionBar.hidden=true;
  $('#editor').classList.remove('selecting');
  $body.classList.remove('selecting');
  for(const row of all('#body .picked'))markPicked(row,false);
  for(const packet of all('#body .packet[inert]'))packet.inert=false;
}
function markPicked(row,on){
  row.classList.toggle('picked',on);
  row.querySelector('.messageCheck').setAttribute('aria-checked',String(on));
}
function syncSelection(){
  if(selectionChat!==selected||!active()||!current())return cancelSelection();
  const items=selectedMessages();
  picked=new Set(items.map(m=>m.id));
  selectionBar.hidden=false;
  $('#editor').classList.add('selecting');
  if(!$body.classList.contains('selecting')){
    $body.classList.add('selecting');
    for(const packet of $body.querySelectorAll('.packet'))packet.inert=true;
  }
  for(const row of $body.querySelectorAll('[data-mid]')){
    const on=picked.has(row.dataset.mid);
    if(row.classList.contains('picked')!==on)markPicked(row,on);
  }
  const n=items.length,forwardable=items.every(canForward),quotable=items.every(canQuote);
  $('#selectionCount').textContent=tr('已选 {0} 条',n);
  $('#selectionHint').textContent=n>30?tr('转发或引用最多 30 条'):items.some(disappearing)?tr('限时消息不可转发或引用'):!quotable?tr('加密消息不可转发或引用'):
    !forwardable?tr('所选消息含不可转发的内容'):small()?tr('点按消息进行选择'):tr('点击或拖框选择 · Shift 连选 · Esc 退出');
  const forward=$('[data-do=forwardSelected]');
  forward.querySelector('span').textContent=n===1?tr('单条转发'):tr('逐条转发');
  forward.disabled=$('[data-do=mergeSelected]').disabled=!n||n>30||!forwardable;
  $('[data-do=quoteSelected]').disabled=!n||n>30||!quotable;
  $('[data-do=deleteSelected]').disabled=!n;
}
function pickMessage(id,range=false){
  closePop();closeDrawer();
  selectionChat=selected;
  if(range&&selectionAnchor&&picked.has(selectionAnchor)){
    const ids=selectable().map(m=>m.id);
    const a=ids.indexOf(selectionAnchor),b=ids.indexOf(id);
    for(const key of ids.slice(Math.min(a,b),Math.max(a,b)+1))picked.add(key);
  }else{
    if(!picked.delete(id))picked.add(id);
    selectionAnchor=id;
  }
  syncSelection();
}
actionMap.batch=id=>{
  if(id)pickMessage(id);
  else{selectionChat=selected;syncSelection()}
  const row=id?document.getElementById('m-'+id):$body.querySelector('[data-mid]');
  row?.querySelector('.messageCheck').focus({preventScroll:true});
};
actionMap.cancelSelection=cancelSelection;
actionMap.forwardSelected=()=>forwardMessages([...picked],false);
actionMap.mergeSelected=()=>forwardMessages([...picked],true);
actionMap.deleteSelected=()=>deleteMessages([...picked]);
actionMap.quoteSelected=()=>quoteMessages([...picked]);

document.addEventListener('copy',ev=>{
  if(ev.defaultPrevented||!ev.clipboardData||!picked.size||selectionChat!==selected||!active()||!current())return;
  if(!$('#shade').hidden||drawer||!$pop.hidden||window.getSelection()?.toString())return;
  if(document.activeElement.matches('input,textarea,select')||document.activeElement.isContentEditable)return;
  const items=selectedMessages();
  if(!items.length)return;
  ev.clipboardData.setData('text/plain',items.map(preview).join('\n'));
  ev.preventDefault();
  toast(tr('已复制'));
});

function forwardMessages(ids,merge){
  const chat=selected;
  const mode=merge?tr('合并转发'):ids.length===1?tr('单条转发'):tr('逐条转发');
  chooseTarget(tr('{0} · {1} 条',mode,ids.length),target=>{
    const detail=merge?tr('将包含原发送者昵称、时间及附件。'):ids.length===1?preview(findMessage(ids[0])).slice(0,160):tr('按聊天顺序分别发送。');
    ask(tr('转发给 {0}',chatName(target)),tr('确认{0} {1} 条消息？\n{2}',mode,ids.length,detail),tr('发送'),async()=>{
      const available=new Set(chat===selected?selectable().filter(canForward).map(m=>m.id):[]);
      if(!ids.every(id=>available.has(id)))throw new Error(tr('部分消息已不可用，请重新选择'));
      await api('forwardBatch',{chat,id:target.id,ids,merge});
      cancelSelection();
      toast(tr('已转发 {0} 条消息',ids.length));
      return refresh;
    });
  });
}
function deleteMessages(ids){
  const chat=selected;
  ask(tr('删除 {0} 条消息',ids.length),tr('仅从自己账号的聊天记录中删除，不会撤回消息，也不会删除收藏或附件。'),tr('删除'),()=>{
    if(chat!==selected)throw new Error(tr('会话已切换，请重新选择'));
    const del={...p.del};
    for(const id of ids)del[id]=true;
    if(new Blob([JSON.stringify({...p,del})]).size>512*1024)throw new Error(tr('偏好空间不足，请先清理收藏或草稿'));
    p.del=del;cancelSelection();render();return save(0);
  });
}
function quoteMessages(ids){
  const wanted=new Set(ids);
  quoteIds=selectable().filter(m=>wanted.has(m.id)&&canQuote(m)).map(m=>m.id);
  cancelSelection();renderQuote();$compose.focus();
}
function renderQuote(){
  const byId=new Map(selectable().map(m=>[m.id,m]));
  const items=quoteIds.map(id=>byId.get(id)).filter(Boolean);
  if(items.length!==quoteIds.length)toast(tr('已移除不可用的引用'));
  if(!items.length)return clearQuote();
  quoteIds=items.map(m=>m.id);
  const summary=items.map(m=>tr('{0}：{1}',display(m.from),preview(m).slice(0,80))).join(' · ');
  const html=`<span class="label" title="${e(summary)}">${items.length>1?tr('引用 {0} 条',items.length)+' · ':''}${e(summary)}</span>
    <button data-do="cancelQuote" aria-label="${tr('取消引用')}">${icon('close',15)}</button>`;
  const box=$('#quoted');
  box.hidden=false;
  if(box.innerHTML!==html)box.innerHTML=html;
}

$body.addEventListener('click',ev=>{
  if(ignoreDragClick&&ev.detail){ignoreDragClick=false;ev.stopPropagation();ev.preventDefault();return}
  const row=ev.target.closest('[data-mid]');
  if(!row||!active())return;
  if(!selectionChat&&!ev.ctrlKey&&!ev.metaKey){
    if(!ev.target.matches('.bubble,.message')||window.getSelection()?.toString())return;
  }
  ev.stopPropagation();ev.preventDefault();
  pickMessage(row.dataset.mid,ev.shiftKey);
},true);

// Within one bubble leave text selection native. Crossing its vertical
// boundary switches to a box, just like dragging from the gaps.
$body.addEventListener('pointerdown',ev=>{
  ignoreDragClick=false;
  if(ev.pointerType!=='mouse'||ev.button!==0||!db||!active()||!current()||!$('#shade').hidden)return;
  if(!selectionChat&&ev.target.closest('button,[data-do],audio,video,.picture'))return;
  if(ev.clientX>=$body.getBoundingClientRect().left+$body.clientWidth)return;
  const textBounds=ev.target.closest('.bubble')?.getBoundingClientRect();
  if(!textBounds)ev.preventDefault();
  selectionDrag={pointer:ev.pointerId,x:ev.clientX,y:ev.clientY,scroll:$body.scrollTop,textBounds,
    base:new Set(ev.ctrlKey||ev.metaKey||ev.shiftKey?picked:[]),started:false};
});
function stopSelectionDrag(){
  cancelAnimationFrame(dragFrame);
  const drag=selectionDrag;
  selectionDrag=null;
  if(drag&&$body.hasPointerCapture(drag.pointer))$body.releasePointerCapture(drag.pointer);
  selectionBox.hidden=true;
}
function drawSelection(){
  const d=selectionDrag;
  const rect=$body.getBoundingClientRect(),x=d.endX,y=d.endY;
  const startY=d.y+d.scroll-$body.scrollTop;
  const left=Math.max(rect.left,Math.min(d.x,x)),right=Math.min(rect.right,Math.max(d.x,x));
  const top=Math.min(startY,y),bottom=Math.max(startY,y);
  const visibleTop=Math.max(rect.top,top),visibleBottom=Math.min(rect.bottom,bottom);
  Object.assign(selectionBox.style,{left:left+'px',top:visibleTop+'px',width:Math.max(1,right-left)+'px',
    height:Math.max(1,visibleBottom-visibleTop)+'px'});
  const hits=new Set(d.base);
  for(const row of $body.querySelectorAll('[data-mid]')){
    const bounds=row.getBoundingClientRect();
    if(bounds.bottom<top||bounds.top>bottom)continue;
    const packet=row.querySelector('.packet').getBoundingClientRect();
    const sent=row.classList.contains('sent');
    if(right>=(sent?packet.left:bounds.left)&&left<=(sent?bounds.right:packet.right))hits.add(row.dataset.mid);
  }
  if(hits.size!==picked.size||[...hits].some(id=>!picked.has(id))){
    picked=hits;selectionChat=selected;syncSelection();
  }
  const speed=y<rect.top+24?-12:y>rect.bottom-24?12:0;
  const before=$body.scrollTop;
  if(speed)$body.scrollTop+=speed;
  if(before!==$body.scrollTop)dragFrame=requestAnimationFrame(drawSelection);
}
window.addEventListener('pointermove',ev=>{
  const d=selectionDrag;
  if(!d||d.pointer!==ev.pointerId)return;
  if(!(ev.buttons&1))return stopSelectionDrag();
  if(!d.started){
    if(d.textBounds&&ev.clientY>=d.textBounds.top&&ev.clientY<=d.textBounds.bottom)return;
    if(Math.hypot(ev.clientX-d.x,ev.clientY-d.y)<5)return;
    d.started=true;
    closePop();closeDrawer();window.getSelection()?.removeAllRanges();
    $body.setPointerCapture(d.pointer);
    selectionBox.hidden=false;
  }
  d.endX=ev.clientX;d.endY=ev.clientY;
  cancelAnimationFrame(dragFrame);
  dragFrame=requestAnimationFrame(drawSelection);
});
window.addEventListener('pointerup',ev=>{
  if(selectionDrag?.pointer!==ev.pointerId)return;
  if(selectionDrag.started){
    selectionDrag.endX=ev.clientX;selectionDrag.endY=ev.clientY;
    cancelAnimationFrame(dragFrame);drawSelection();
    ignoreDragClick=true;
    selectionAnchor=[...picked].at(-1)||'';
    if(!picked.size)cancelSelection();
  }
  stopSelectionDrag();
});
window.addEventListener('pointercancel',stopSelectionDrag);
window.addEventListener('blur',stopSelectionDrag);
