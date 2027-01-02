'use strict';
MyChatI18n.add('en',{
  'AI 助手':'AI assistant','对话助手':'Chat assistant','未读摘要':'Unread summary','群聊重点':'Group highlights',
  '智能回复':'Smart reply','翻译':'Translate','语音转文字':'Speech to text','会议纪要':'Meeting minutes',
  'AI 任务':'AI task','输出语言':'Output language','选择会话':'Choose chat','核对内容':'Review content',
  '输入问题':'Enter a question','输入或编辑会议记录':'Enter or edit meeting notes',
  '仅勾选的内容会发送。加密、限时和已撤回消息不可用。':'Only selected content will be sent. Encrypted, disappearing and recalled messages are excluded.',
  '此 AI 服务尚未启用':'This AI service is not enabled.',
  '未找到可用消息':'No eligible messages found','选择最近 {0} 条':'Select last {0}',
  '请检查 AI 任务、所选范围和内容长度':'Check the AI task, selection and length.',
  '部分消息已更改或不支持 AI，请重新选择':'Some messages changed or are not eligible for AI. Select again.',
  'AI 服务请求失败，请稍后重试或联系管理员':'AI service request failed. Try again later or contact your administrator.',
  '当前账号无法使用 AI':'AI is unavailable for this account.',
  'AI 服务配置已更改，请重新打开并确认':'The AI configuration changed. Reopen the assistant and confirm again.',
  '请先确认发送给 AI 的内容':'Review and confirm the content to send to AI.',
  'AI 服务繁忙，请稍后重试':'The AI service is busy. Try again later.',
  '请选 1–50 条消息，总计不超过 32,000 字。':'Select 1–50 messages totaling up to 32,000 characters.',
  '确认发送给 AI':'Confirm and send to AI',
  '将以下内容发送给 {0} 处理。对方可能保留数据，请先征得相关人员同意。':'Send the content below to {0} for processing. The provider may retain data. Obtain permission from everyone involved first.',
  '整段语音 · {0}':'Entire voice recording · {0}','仅本次输入，不附带聊天记录。':'Only this input will be sent, without chat history.',
  '正在加载…':'Loading…','AI 处理中…':'Waiting for AI…','AI 生成，仅供参考。不会自动发送到聊天。':'AI-generated. Check for mistakes. Nothing is sent to the chat automatically.',
  '继续提问':'Ask a follow-up','插入草稿':'Insert into draft','最多显示最近 50 条可用消息。':'Showing up to 50 recent eligible messages.'
});
shapes.ai='<path d="m10 4 2.3 6.7L19 13l-6.7 2.3L10 22l-2.3-6.7L1 13l6.7-2.3zM19 2v6m-3-3h6"/>';

function aiEligible(m){
  return ['text','voice'].includes(m.kind)&&!(m.kind==='text'&&m.file)&&
    !['revoked','expired','expiresAt','burnAfterRead','destroyAfter','retention','sealed','encrypted','poll','bundle']
      .some(k=>m[k]!=null&&m[k]!==0&&m[k]!==false&&m[k]!=='')&&
    !m.text?.includes('-----BEGIN PGP MESSAGE-----');
}

(()=>{
  const names={assistant:tr('对话助手'),unread:tr('未读摘要'),highlights:tr('群聊重点'),reply:tr('智能回复'),
    translate:tr('翻译'),transcribe:tr('语音转文字'),minutes:tr('会议纪要')};
  const voiceLabel=m=>tr('整段语音 · {0}',`${fullTime(m.at)} · ${m.name} · ${bytes(m.size)}`);
  const option=(id,name,active)=>`<option value="${e(id)}" ${active?'selected':''}>${e(name)}</option>`;
  const choose=(id,title,options)=>`<label class="line">${title}<select id="${id}">${options}</select></label>`;
  const invalid=()=>new Error(tr('请检查 AI 任务、所选范围和内容长度'));

  async function open(task,chat=selected,initial='',text=''){
    modal(tr('AI 助手'),`<p id="aiLoad" role="status">${tr('正在加载…')}</p>`,null,null,'aiPanel');
    const loading=$('#aiLoad');
    let services;
    try{services=await api('ai')}catch(error){loading.textContent=error.message;return}
    if(!loading.isConnected)return;
    const lang=MyChatI18n.locale;
    const languages={'zh-CN':'简体中文','zh-TW':'繁體中文',en:'English',ja:'日本語',ko:'한국어',
      fr:'Français',de:'Deutsch',es:'Español',pt:'Português',ru:'Русский',ar:'العربية'};
    const tools=Object.entries(names).map(([id,title])=>option(id,title,id===task)).join('');
    const body=choose('aiTask',tr('AI 任务'),tools)+
      choose('aiLanguage',tr('输出语言'),Object.entries(languages).map(([id,title])=>option(id,title,id===lang)).join(''))+
      '<div id="aiScope"></div>';
    let service,items=[],manual=false,voice=false;
    modal(tr('AI 助手'),body,tr('核对内容'),()=>{
      const language=$('#aiLanguage').value;
      const request={task,providerRevision:service.revision};
      if(!voice)request.language=language;
      let preview;
      if(manual){
        request.text=$('#aiText').value.trim();
        if(!request.text||request.text.includes('-----BEGIN PGP MESSAGE-----'))throw invalid();
        preview=request.text;
      }else{
        const selectedItems=all('#aiItems input:checked').map(el=>items[Number(el.value)]);
        if(!selectedItems.length)throw invalid();
        request.chat=chat;
        request.selected=selectedItems.map(m=>({id:m.id,revision:m.revisions?.length||0}));
        preview=voice?voiceLabel(selectedItems[0]):selectedItems.map(m=>m.text).join('\n');
        if([...preview].length>32000)throw new Error(tr('请选 1–50 条消息，总计不超过 32,000 字。'));
      }
      return ()=>confirmRequest(service,request,preview);
    },'aiPanel');

    function renderItems(){
      const c=chatBy(chat);
      items=c?messages(c).filter(m=>aiEligible(m)&&m.kind===(voice?'voice':'text')&&
        (task!=='unread'||m.from!==db.me&&m.at>(p.seen[chat]||0))):[];
      const index=items.findIndex(m=>m.id===initial);
      if(index>=0&&index<items.length-50)items=[items[index],...items.slice(-49)];
      else items=items.slice(-50);
      $('#aiItems').innerHTML=items.length?items.map((m,i)=>`<label class="checkRow">
        <input type="${voice?'radio':'checkbox'}" name="aiItem" value="${i}" ${initial===m.id?'checked':''}>
        <span><small>${e(display(m.from))} · ${fullTime(m.at)}</small>${e(voice?voiceLabel(m):m.text)}</span></label>`).join(''):
        `<p class="description">${tr('未找到可用消息')}</p>`;
      $('#modal [data-do=ok]').disabled=!items.length;
      const recent=$('#aiRecent');
      if(recent){
        recent.hidden=!items.length;
        recent.textContent=tr('选择最近 {0} 条',items.length);
        recent.onclick=()=>{for(const box of all('#aiItems input'))box.checked=true};
      }
      if(index>=0)$('#aiItems input:checked')?.scrollIntoView({block:'nearest'});
    }
    function renderTask(){
      task=$('#aiTask').value;
      voice=task==='transcribe';
      manual=task==='assistant'||task==='minutes';
      service=services[voice?'transcription':'chat'];
      const scope=$('#aiScope');
      $('#aiLanguage').parentElement.hidden=voice;
      $('#modal [data-do=ok]').disabled=!service.enabled;
      if(!service.enabled){
        scope.innerHTML=`<p class="description">${tr('此 AI 服务尚未启用')}</p>`;
        return;
      }
      if(manual){
        scope.innerHTML=`<label>${task==='minutes'?tr('输入或编辑会议记录'):tr('输入问题')}
          <textarea class="messageInput" id="aiText" maxlength="32000"></textarea></label>
          <p class="description">${tr('仅本次输入，不附带聊天记录。')}</p>`;
        $('#aiText').value=text;
        text='';
        return;
      }
      const available=chats().filter(c=>task==='highlights'?isGroup(c):task!=='unread'||unread(c));
      if(!available.some(c=>c.id===chat))chat=available[0]?.id||'';
      scope.innerHTML=choose('aiChat',tr('选择会话'),available.map(c=>option(c.id,chatName(c),chat===c.id)).join(''))+
        `<p class="description">${tr('仅勾选的内容会发送。加密、限时和已撤回消息不可用。')} ${tr('最多显示最近 50 条可用消息。')}</p>
        ${voice?'':'<button class="link" id="aiRecent"></button>'}<div id="aiItems"></div>`;
      $('#aiChat').onchange=()=>{chat=$('#aiChat').value;initial='';renderItems()};
      renderItems();
    }
    $('#aiTask').onchange=renderTask;
    renderTask();
  }

  function confirmRequest(service,request,preview){
    modal(names[request.task],`<p class="description">${e(tr('将以下内容发送给 {0} 处理。对方可能保留数据，请先征得相关人员同意。',service.origin))}</p>
      <article class="discussionRow"><p>${e(preview)}</p></article>`,tr('确认发送给 AI'),()=>()=>send(request),'aiPanel');
  }
  async function send(request){
    const controller=new AbortController();
    modal(names[request.task],`<p id="aiProgress" role="status">${tr('AI 处理中…')}</p>`,null,null,'aiPanel');
    onClose=()=>controller.abort();
    const progress=$('#aiProgress');
    let result;
    try{result=await api('ai',{...request,confirmed:true},{signal:controller.signal})}
    catch(error){progress.textContent=error.message;return}
    if(!progress.isConnected)return;
    const canDraft=request.chat===selected&&active()&&request.task==='reply';
    const follow=request.task==='assistant';
    modal(names[request.task],`<article class="discussionRow"><p>${e(result.text)}</p></article>
      <p class="description">${tr('AI 生成，仅供参考。不会自动发送到聊天。')}</p>
      <button class="link" id="aiCopy">${tr('复制')}</button>
      ${canDraft?`<button class="link" id="aiDraft">${tr('插入草稿')}</button>`:''}
      ${follow?`<button class="link" id="aiFollow">${tr('继续提问')}</button>`:''}`,null,null,'aiPanel');
    $('#aiCopy').onclick=()=>copyText(result.text).catch(fail);
    if(canDraft)$('#aiDraft').onclick=()=>{
      if(request.chat!==selected)return;
      closeModal();insertText(result.text);
    };
    if(follow)$('#aiFollow').onclick=()=>open('assistant',selected,'',`${request.text}\n${result.text}\n\n`);
  }
  actionMap.ai=id=>{
    const m=id&&findMessage(id);
    return open(m?m.kind==='voice'?'transcribe':'translate':'assistant',selected,id);
  };
  actionMap.aiUnread=id=>open('unread',id);
  window.mychatMeetingMinutes=text=>open('minutes',selected,'',String(text??''));
})();
