'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');

module.exports=async function desktopWindows(browser,main,url,errors){
  const peer=await browser.newPage();
  const handle='peer'+crypto.randomBytes(5).toString('hex');
  const post=async(path,data)=>{
    const response=await peer.request.post(url+'api/'+path,{headers:{'X-MyChat-Client':'1'},data});
    assert.equal(response.status(),200,path);
    return response.json();
  };
  await post('register',{handle,password:crypto.randomBytes(16).toString('hex')});
  await main.evaluate(id=>api('friend',{id}),handle);
  const {id}=await post('answerFriend',{id:await main.evaluate(()=>db.me),enabled:true});
  await peer.close();
  await main.waitForFunction(id=>chatBy(id),id);
  const original=await main.evaluate(()=>current().id);
  assert.notEqual(id,original);
  await main.evaluate(async id=>{
    // The saved preference may still point elsewhere when a window opens.
    const previous=selected;
    openChat(id);p.last=previous;await save(0);
  },id);
  await main.keyboard.press('Control+Alt+f');
  assert.equal(await main.evaluate(()=>document.activeElement.id),'search');
  await main.keyboard.press('Control+Alt+m');
  assert.equal(await main.evaluate(()=>document.activeElement.id),'compose');
  const [child]=await Promise.all([main.waitForEvent('popup'),main.click('[data-do=popChat]')]);
  child.setDefaultTimeout(8000);
  child.on('pageerror',e=>errors.push(e.message));
  await child.setViewportSize({width:690,height:720});
  await child.waitForSelector('#compose');
  assert.equal(child.url(),url+'#chat='+id);
  assert.deepEqual(await child.evaluate(()=>[window.opener===null,current().id,p.last]),[true,id,original]);
  await main.keyboard.press('Control+Alt+o');
  assert.equal(main.context().pages().length,2);
  await main.evaluate(original=>openChat(original),original);
  let sends=0;
  main.context().on('request',req=>{if(req.url()===url+'api/send')sends++});
  await child.fill('#compose','独立会话');
  await child.keyboard.press('Enter');
  await Promise.all([main,child].map(p=>p.evaluate(()=>drain())));
  await main.waitForFunction(id=>chatBy(id).messages.some(m=>m.text==='独立会话'),id);
  assert.equal(sends,1);
  assert.equal(await main.evaluate(()=>current().id),original);
  assert.equal(await child.evaluate(()=>current().id),id);
  const invite=(page,seq)=>page.evaluate(({id,seq})=>handleSignals([
    {seq,type:'invite',from:others(chatBy(id))[0],call:'test'}
  ]),{id,seq});
  for(const page of [main,child])await invite(page,100);
  assert.equal(await main.locator('#callPanel').count(),1);
  assert.equal(await child.locator('#callPanel').count(),0);
  await main.evaluate(()=>activeCall.finish());
  await main.reload();
  await main.waitForSelector('#compose');
  await invite(child,100);
  assert.equal(await child.locator('#callPanel').count(),0);
  await invite(child,101);
  assert.equal(await child.locator('#callPanel').count(),1);
  await child.evaluate(()=>activeCall.finish());
  await child.close();
  await main.evaluate(()=>{window.open=()=>null;openChatWindow()});
  assert.match(await main.locator('#toast').innerText(),/允许本站弹出窗口/);
  console.log('PASS independent Web chat selection, reuse, single delivery, incoming call ownership and popup blocker');

  for(const platform of ['Mac','Windows']){
    const page=await browser.newPage({userAgent:`Mozilla/5.0 MyChat${platform}/1.7.0`,storageState:await main.context().storageState()});
    page.setDefaultTimeout(8000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(platform=>{
      window.commands=[];
      if(platform==='Mac')window.webkit={messageHandlers:{host:{postMessage:m=>commands.push(m.action+':'+m.id)}}};
      else (window.chrome||={}).webview={postMessage:m=>commands.push(m)};
    },platform);
    await page.goto(url);
    await page.waitForSelector('#compose');
    await page.evaluate(id=>openChat(id),id);
    await page.keyboard.press((platform==='Mac'?'Meta':'Control')+'+Alt+o');
    assert.deepEqual(await page.evaluate(()=>commands.filter(c=>c.startsWith('openChatWindow:'))),['openChatWindow:'+id]);
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent('mychat',{detail:'search'})));
    assert.equal(await page.evaluate(()=>document.activeElement.id),'search');
    await page.close();
    console.log('PASS',platform,'selected chat bridge and native search dispatch');
  }
};
