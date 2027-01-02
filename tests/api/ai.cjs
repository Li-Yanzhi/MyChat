'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');

const binary=path.resolve(process.env.MYCHAT_AI_TEST_BIN||`build/cloud-local${process.platform==='win32'?'.exe':''}`);
const port=18843,base=`http://127.0.0.1:${port}`;
const chatKey=randomUUID(),voiceKey=randomUUID();
function redacted(text){
  assert.ok(!text.includes(chatKey)&&!text.includes(voiceKey),'Provider key leaked');
}

async function withServer(dir,admin,run){
  const child=spawn(binary,['-data',dir],{env:{...process.env,PORT:String(port),MYCHAT_HOST:'',
    MYCHAT_ADMIN_USER_IDS:admin,MYCHAT_BIND_ALL:'',MYCHAT_SNAPSHOT:''}});
  const closed=once(child,'close');
  let logs='';
  child.stderr.on('data',chunk=>logs+=chunk);
  try{
    await Promise.race([once(child.stdout,'data'),closed.then(()=>{throw new Error('Server exited')})]);
    await run();
  }finally{
    child.kill();await closed;
    redacted(logs);
  }
}

function account(handle){
  const user={cookie:''};
  user.api=async(route,body,status=200)=>{
    const form=body instanceof FormData;
    const res=await fetch(`${base}/api/${route}`,{method:body===undefined?'GET':'POST',
      headers:{cookie:user.cookie,'X-MyChat-Client':'1',...(form?{}:{'Content-Type':'application/json'})},
      body:form?body:JSON.stringify(body)});
    const text=await res.text();
    redacted(text);
    assert.equal(res.status,status,`${route}: ${text.slice(0,120)}`);
    if(res.headers.has('set-cookie'))user.cookie=res.headers.get('set-cookie').split(';')[0];
    return JSON.parse(text);
  };
  user.register=async()=>{
    await user.api('register',{handle,password:randomUUID()});
    user.id=(await user.api('state')).me;
  };
  return user;
}

test('AI: explicit consent, immutable selection, isolated providers and redacted secrets',async t=>{
  fs.mkdirSync('build',{recursive:true});
  const dir=fs.mkdtempSync(path.resolve('build','ai-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const calls=[];
  const provider=http.createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const raw=Buffer.concat(chunks).toString();
    calls.push({path:req.url,body:raw,auth:req.headers.authorization});
    if(raw.includes('simulate-error')){res.writeHead(400);res.end(chatKey);return}
    if(raw.includes('simulate-redirect')){res.writeHead(307,{location:'/redirected'});res.end();return}
    const content=raw.includes('simulate-reflection')?chatKey:'<b>answer</b>';
    res.end(JSON.stringify(req.url==='/speech'?{text:'spoken'}:{choices:[{message:{content}}]}));
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>provider.close());
  const origin=`http://127.0.0.1:${provider.address().port}`;
  const chatConfig={service:'chat',endpoint:origin+'/completions',model:'language-model',enabled:true};
  const voiceConfig={service:'transcription',endpoint:origin+'/speech',model:'speech-model',enabled:true};
  const root=account('aiowner'),member=account('aiuser'),peer=account('aipeer'),guest=account('guest');
  const admin=(body,status)=>root.api('admin/ai',body,status);
  await withServer(dir,'',async()=>{
    await root.register();await member.register();await peer.register();
    await guest.api('ai',undefined,401);
    assert.deepEqual(await member.api('ai'),{chat:{enabled:false},transcription:{enabled:false}});
    await member.api('ai',{confirmed:true,task:'assistant',text:'no'},503);
  });
  await withServer(dir,root.id,async()=>{
    await member.api('admin/ai',undefined,403);
    await member.api('admin/ai',chatConfig,403);
    await admin(chatConfig,400);
    await admin({...chatConfig,key:chatKey,endpoint:origin+'/bad?key='+chatKey},400);
    assert.equal((await admin({...chatConfig,key:chatKey})).chat.hasKey,true);
    assert.equal((await admin(chatConfig)).chat.hasKey,true);
    await admin({...chatConfig,endpoint:origin+'/other'},400);
    assert.equal((await admin({...voiceConfig,key:voiceKey})).transcription.hasKey,true);
    await root.api('admin/audit');await root.api('state');await root.api('site');
  });
  await withServer(dir,root.id,async()=>{
    const caps=await member.api('ai');
    assert.equal(caps.chat.origin,origin);
    assert.equal(caps.transcription.enabled,true);
    assert.ok(!JSON.stringify(caps).includes('language-model'));
    for(const other of [member,peer]){
      await other.api('friend',{id:'aiowner'});
      await root.api('answerFriend',{id:other.id,enabled:true});
    }
    const chat=(await root.api('chat',{members:[member.id,peer.id],name:'Test group'})).id;
    const send=async body=>({id:(await root.api('send',{chat,...body})).id,revision:0});
    const normal=await send({text:'include this'}),changed=await send({text:'old'});
    await send({text:'omit this'});
    const burn=await send({text:'secret',burnAfterRead:300});
    await root.api('retention',{chat,seconds:300});
    const expiring=await send({text:'temporary'});
    await root.api('retention',{chat,seconds:0});
    await root.api('editMessage',{chat,id:changed.id,text:'new',revision:0});
    const prompt={confirmed:true,providerRevision:caps.chat.revision,task:'assistant',text:'question',language:'en'};
    const scope={confirmed:true,providerRevision:caps.chat.revision,task:'translate',language:'en',chat,selected:[normal]};
    await member.api('ai',{...scope,confirmed:false},400);
    await member.api('ai',{...scope,providerRevision:'stale'},409);
    await member.api('ai',{...scope,text:'not selected'},400);
    for(const item of [burn,expiring,changed,{id:'no-such-message',revision:0}]){
      await member.api('ai',{...scope,selected:[normal,item]},403);
    }
    const personal=(await root.api('state')).chats.find(c=>c.members.length===1).id;
    await member.api('ai',{...scope,chat:personal},403);
    await member.api('ai',{...prompt,text:'-----BEGIN PGP MESSAGE-----'},400);
    assert.equal(calls.length,0);
    for(const task of ['translate','unread','highlights','reply']){
      assert.deepEqual(await member.api('ai',{...scope,task,language:task==='translate'?'ja':'en'}),{text:'<b>answer</b>'});
      assert.equal(calls.at(-1).path,'/completions');
      assert.equal(calls.at(-1).auth,'Bearer '+chatKey);
      const body=JSON.parse(calls.at(-1).body);
      if(task==='translate')assert.match(body.messages[0].content,/Japanese/);
      assert.equal(body.model,'language-model');
      assert.deepEqual(body.messages.slice(1),[{role:'user',content:'include this'}]);
      assert.ok(!calls.at(-1).body.includes(root.id));
    }
    await member.api('ai',prompt);
    await member.api('ai',{...prompt,task:'minutes',text:'Meeting notes'});
    assert.equal(JSON.parse(calls.at(-1).body).messages[1].content,'Meeting notes');
    const form=new FormData();
    form.append('file',new Blob(['ID3voice-content'],{type:'audio/mpeg'}),'private-name.mp3');
    const audio=await send({file:(await root.api('upload',form)).id,kind:'voice'});
    const speech={...scope,task:'transcribe',providerRevision:caps.transcription.revision};
    await member.api('ai',speech,403);
    assert.deepEqual(await member.api('ai',{...speech,selected:[audio]}),{text:'spoken'});
    assert.equal(calls.at(-1).auth,'Bearer '+voiceKey);
    assert.equal(calls.at(-1).path,'/speech');
    assert.match(calls.at(-1).body,/ID3voice-content/);
    assert.match(calls.at(-1).body,/speech-model/);
    assert.doesNotMatch(calls.at(-1).body,/private-name/);
    for(const text of ['simulate-error','simulate-reflection','simulate-redirect']){
      await member.api('ai',{...prompt,text},502);
    }
    assert.equal(calls.length,10);
    if(process.env.MYCHAT_AI_BROWSER)await browserTest(root,calls,chat);
    await admin({...chatConfig,enabled:false,clearKey:true});
    assert.equal((await admin()).chat.hasKey,false);
    await member.api('ai',prompt,503);
    assert.equal((await member.api('ai')).transcription.enabled,true);
    redacted(fs.readFileSync(path.join(dir,'mychat.sqlite')).toString());
  });
});

async function browserTest(root,calls,chat){
  const browser=await require('playwright').chromium.launch({executablePath:process.env.BROWSER_BIN});
  try{
    const page=await browser.newPage({locale:'en-US'});
    page.setDefaultTimeout(8000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const [name,value]=root.cookie.split('=');
    await page.context().addCookies([{name,value,url:base}]);
    await page.goto(base+'/admin/');
    await page.locator('#ai-chat input[name=enabled]:checked').waitFor();
    await page.fill('#ai-chat input[name=key]',chatKey);
    await page.click('#ai-chat button[type=submit]');
    await page.locator('#ai-chat [role=status]').filter({hasText:'AI service saved'}).waitFor();
    assert.equal(await page.inputValue('#ai-chat input[name=key]'),'');
    redacted(await page.content());
    await page.goto(base);
    await page.locator(`#list [data-id="${chat}"]`).click();
    await page.locator('#toolbar [data-do=ai]').click();
    await page.selectOption('#aiTask','reply');
    await page.locator('#aiItems label').filter({hasText:'include this'}).click();
    assert.doesNotMatch(await page.innerText('#aiItems'),/secret|temporary/);
    await page.locator('#modal [data-do=ok]').click();
    assert.doesNotMatch(await page.innerText('#modal'),/omit this/);
    assert.equal(calls.length,10);
    await page.getByRole('button',{name:'Confirm and send to AI'}).click();
    await page.locator('#aiDraft').click();
    assert.equal(await page.inputValue('#compose'),'<b>answer</b>');
    await page.evaluate(()=>window.mychatMeetingMinutes('review this'));
    assert.equal(await page.inputValue('#aiText'),'review this');
    await page.locator('#modal [data-do=ok]').click();
    await page.getByRole('button',{name:'Cancel'}).click();
    assert.equal(calls.length,11);
    assert.deepEqual(errors,[]);
  }finally{await browser.close()}
}
