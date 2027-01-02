'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const live=false,port='18782',url=live||'http://127.0.0.1:'+port+'/';
const prefix='soc'+crypto.randomBytes(6).toString('hex');
const pages=[],errors=[];
let browser,server,tmp;
async function post(p,action,data){
  const res=await p.request.post(url+'api/'+action,{headers:{'X-MyChat-Client':'1'},data,timeout:60000});
  assert.equal(res.status(),200,action+' '+res.status());
  return res.json();
}
async function account(suffix,name,width){
  const p=await browser.newPage({viewport:{width,height:800},locale:'zh-CN'});
  pages.push(p);
  p.setDefaultTimeout(live?45000:8000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('response',r=>{if(r.status()>=400)errors.push([r.status(),new URL(r.url()).pathname])});
  p.handle=prefix+suffix;
  p.pw=crypto.randomBytes(24).toString("hex");await post(p,'register',{name,handle:p.handle,password:p.pw});
  p.uid=(await (await p.request.get(url+'api/state')).json()).me;
  return p;
}
async function main(){
  if(!live){
    tmp=fs.mkdtempSync('build/offline-test-');
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});


  const a=await account('a','甲',1150), b=await account('b','乙',1150);
  await post(a,'friend',{id:b.handle});
  const {id}=await post(b,'answerFriend',{id:a.uid,enabled:true});
  await Promise.all(pages.map(p=>p.goto(url)));
  for(const p of pages)await p.waitForFunction(chat=>current()?.id===chat,id);
  const send=async text=>{
    await a.fill('#compose',text);await a.click('#send');
    await a.waitForFunction(()=>!$compose.value);
  };
  await a.context().setOffline(true);
  await send('断网一');await send('断网二');
  await a.evaluate(async()=>enqueue(current().id,{text:''},new File(['demo'],'note.txt',{type:'text/plain'})));
  await a.waitForFunction(async()=> (await pending()).length===3);
  await a.goto('about:blank');
  await a.context().setOffline(false);await a.goto(url);
  await b.waitForFunction(()=>current().messages.length===3);
  assert.deepEqual(await b.evaluate(()=>current().messages.map(m=>m.text||m.name)),['断网一','断网二','note.txt']);
  await a.waitForFunction(()=>current().receipts?.[others(current())[0]]?.read===3);
  await b.evaluate(()=>actionMap.hideRead());
  await b.click('#modal [data-do=dismiss]');
  await a.waitForFunction(()=>current().receipts?.[others(current())[0]]?.read===0);
  console.log('PASS offline restart, order, attachments, read receipt and privacy');
  let dropped=false;
  await a.route('**/api/send',async route=>{
    if(dropped)return route.continue();
    await route.fetch();dropped=true;
    await route.abort('failed');
  });
  await send('丢失确认');
  await b.waitForFunction(()=>current().messages.length===4);
  await a.waitForFunction(async()=> (await pending()).length===0);
  assert.equal(dropped,true);
  assert.equal((await (await b.request.get(url+'api/state')).json()).chats.find(c=>c.id===id).messages.length,4);
  const other=await browser.newPage();
  await post(other,'login',{handle:b.handle,password:b.pw});await other.goto(url);
  await other.waitForFunction(()=>current()?.receipts?.[db.me]?.read===4);
  await b.waitForFunction(()=>current().receipts?.[db.me]?.read===4);
  await b.fill('#compose','多端同步草稿');
  await other.waitForFunction(()=>$compose.value==='多端同步草稿');
  await other.evaluate(()=>{p.pin[selected]=true;return save(0)});
  await b.waitForFunction(()=>p.pin[selected]);
  assert.equal(await b.inputValue('#compose'),'多端同步草稿');
  console.log('PASS live draft and pin propagation');
  const rows=b.locator('#body .message'),bar=b.locator('#selectionBar');
  const first=await rows.first().locator('.bubble').boundingBox();
  const second=await rows.nth(1).locator('.bubble').boundingBox();
  const mouse=b.mouse;
  await mouse.move(first.x+first.width+100,first.y+3);
  await mouse.down();
  await mouse.move(second.x+4,second.y+second.height-3,{steps:8});
  await b.waitForSelector('#selectionBox');
  await mouse.up();
  assert.equal(await b.locator('.message.picked').count(),2);
  assert.equal(await b.locator('#selectionBox').isVisible(),false);
  await b.keyboard.press('Escape');
  await mouse.move(second.x+second.width-2,second.y+second.height-3);
  await mouse.down();
  await mouse.move(first.x+1,first.y+4,{steps:6});
  await mouse.up();
  assert.equal(await b.locator('.message.picked').count(),2);
  await a.evaluate(()=>api('react',{chat:current().id,id:current().messages[0].id,text:'👍'}));
  await b.waitForSelector('#body .reactions');
  assert.equal(await b.locator('.messageCheck[aria-checked=true]').count(),2);
  await b.context().grantPermissions(['clipboard-read','clipboard-write'],{origin:url});
  await b.bringToFront();
  const copy=async()=>{
    await b.keyboard.press('Control+c');
    return b.evaluate(async()=>(await navigator.clipboard.readText()).replaceAll('\r\n','\n'));
  };
  assert.equal(await copy(),'断网一\n断网二');
  assert.equal(await rows.and(b.locator('.picked')).count(),2);
  await bar.locator('[data-do=quoteSelected]').click();
  assert.equal(await b.inputValue('#compose'),'多端同步草稿');
  await b.click('#send');
  const refs=a.locator('#body .message').last().locator('.citation');
  await refs.nth(1).waitFor();
  assert.deepEqual(await refs.allTextContents(),['甲：断网一','甲：断网二']);
  await refs.first().click();
  await b.locator('.bubble').first().click();
  assert.equal(await b.locator('.picked').count(),1);
  await bar.locator('[data-do=forwardSelected]').click();
  await b.locator('#modal [data-target]').filter({hasText:'文件传输助手'}).click();
  await b.click('#modal [data-do=ok]');
  await b.waitForFunction(()=>db.chats.find(isSelfChat).messages[0]?.text==='断网一');
  await b.locator('.bubble').first().click();
  await rows.nth(2).locator('.messageCheck').click({modifiers:['Shift']});
  assert.equal(await b.locator('.picked').count(),3);
  assert.equal(await copy(),'断网一\n断网二\n[文件] note.txt');
  await b.keyboard.press('Escape');
  assert.equal(await bar.isVisible(),false);
  await b.locator('.bubble').first().click();
  await rows.nth(1).locator('.messageCheck').click();
  await bar.locator('[data-do=deleteSelected]').click();
  await b.click('#modal [data-do=dismiss]');
  assert.equal(await b.locator('.picked').count(),2);
  await bar.locator('[data-do=deleteSelected]').click();
  await b.click('#modal [data-do=ok]');
  await other.waitForFunction(()=>document.querySelectorAll('#body .message').length===3);
  assert.equal(await rows.count(),3);
  assert.equal(await a.locator('#body .message').count(),5);
  assert.equal(await b.locator('#body .citation').count(),0);
  assert.equal(await refs.count(),2);
  await b.click('#toolbar [data-do=batch]');
  await rows.first().locator('.messageCheck').click();
  await b.locator('#list .row').filter({hasText:'文件传输助手'}).click();
  assert.equal(await bar.isVisible(),false);
  assert.equal(await b.locator('.picked').count(),0);
  console.log('PASS mouse selection, multi-quote, single forward, range selection, cancel and account-only batch deletion');
  assert.deepEqual(errors.filter(r=>r[0]!==409),[]);
  console.log('PASS lost confirmation retry without duplicates and multi-device read progress');
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
