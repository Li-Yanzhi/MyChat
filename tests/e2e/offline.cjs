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
