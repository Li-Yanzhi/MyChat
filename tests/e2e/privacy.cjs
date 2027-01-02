'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const live=false,port='18786',url=live||'http://127.0.0.1:'+port+'/';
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
  p.setDefaultTimeout(20000);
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
    server=spawn(process.env.MYCHAT_TEST_BINARY||'./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});


  const a=await account('a','甲',1150), b=await account('b','乙',1150);
  await post(a,'friend',{id:b.handle});
  const {id}=await post(b,'answerFriend',{id:a.uid,enabled:true});
  await Promise.all(pages.map(p=>p.goto(url)));
  for(const p of pages)await p.waitForFunction(chat=>current()?.id===chat,id);

  const ok=p=>p.click('#modal [data-do=ok]');
  const identity=async p=>{
    await p.evaluate(()=>actionMap.identity());
    await p.fill('#confirmPass',p.pw);await p.fill('#keyPass','private key test - 1234');await ok(p);
    await p.waitForFunction(()=>!!unlocked);
    await p.click('#modal [data-do=dismiss]');
  };
  await identity(a);await identity(b);
  const send=async(withFile=false)=>{
    await a.click('#headtools [data-do=secureCompose]');
    await a.fill('#secretText','private-test-999');
    if(withFile)await a.setInputFiles('#secretFile',{name:'private-test-name.txt',mimeType:'text/plain',buffer:Buffer.from('private-test-body')});
    await ok(a);
  };
  await send();await b.click('.sealed');
  await b.locator('.noticeRead').filter({hasText:'private-test-999'}).waitFor();
  await b.click('#modal [data-do=dismiss]');
  await send(true);await b.locator('.sealed').nth(1).click();
  assert.equal(await b.innerText('#saveSecret'),'下载 private-test-name.txt');
  const raw=await (await b.request.get(url+'api/state')).text();
  assert(!raw.includes('private-test-')&&!raw.includes('PGP PRIVATE'));
  const fileID=JSON.parse(raw).chats.find(c=>c.id===id).messages.at(-1).file;
  assert(!(await (await b.request.get(url+'api/file/'+fileID)).body()).includes('private-test-'));
  console.log('PASS signed private messages, encrypted filename and attachment, server plaintext checks');
  await a.evaluate(()=>actionMap.backup());await a.fill('#backupPass','long separate backup password');
  await a.fill('#confirmPass',a.pw);
  await a.check('#backupFiles');
  const dl=a.waitForEvent('download');await ok(a);const backup=await (await dl).path();
  const other=await browser.newPage();
  await post(other,'login',{handle:a.handle,password:a.pw});await other.goto(url);await other.waitForSelector('#app:not([hidden])');
  await other.evaluate(()=>actionMap.restore());await other.fill('#backupPass','long separate backup password');
  await other.fill('#confirmPass',a.pw);
  await other.setInputFiles('#backupInput',backup);await ok(other);await other.waitForSelector('#modal details');
  await other.click('#modal [data-do=dismiss]');await other.locator('.sealed').first().click();
  await other.fill('#keyPass','private key test - 1234');await ok(other);
  await other.locator('.noticeRead').filter({hasText:'private-test-999'}).waitFor();
  console.log('PASS encrypted backup restore, second device unlock and history');
  const c=await account('c','丙',1050);
  await post(a,'friend',{id:c.handle});await post(c,'answerFriend',{id:a.uid,enabled:true});
  const group=(await post(a,'chat',{members:[b.uid,c.uid],name:'密文验证'})).id;
  await c.goto(url);await c.waitForSelector('#app:not([hidden])');await identity(c);
  for(const p of [a,b,c]){await p.waitForFunction(id=>chatBy(id),group);await p.evaluate(id=>openChat(id),group)}
  await send();
  await c.click('.sealed');await c.locator('.noticeRead').filter({hasText:'private-test-999'}).waitFor();
  await post(a,'group',{chat:group,kind:'remove',id:c.uid});
  await a.waitForFunction(()=>current().members.length===2);await send();
  await b.waitForFunction(()=>current().messages.length===2);
  const latest=await b.evaluate(()=>current().messages[1].text);
  assert.equal(await c.evaluate(async txt=>{
    const pgp=await library();
    try{await pgp.decrypt({message:await pgp.readMessage({armoredMessage:txt}),decryptionKeys:unlocked});return true}catch{return false}
  },latest),false);
  console.log('PASS group message, removed key cannot decrypt new messages');
  let interrupted=false;const offsets=[];
  await a.route('**/api/upload',async route=>{
    const pos=route.request().headers()['x-upload-offset'];offsets.push(pos);
    if(!interrupted&&pos==='1048576'){interrupted=true;return route.abort('failed')}
    await route.continue();
  });
  await a.evaluate(()=>enqueue(current().id,{text:''},new File([new Uint8Array(2500000)],'large.bin')));
  await b.waitForFunction(()=>current().messages.at(-1)?.size===2500000);
  assert.deepEqual(offsets,['0','1048576','0','1048576','2097152']);
  console.log('PASS interrupted large attachment resume');
  await a.evaluate(()=>settings());
  await a.click('#modal [data-do=privacyCenter]');
  await a.selectOption('#presence','hidden');
  await a.selectOption('#strangers','silent');
  await ok(a);
  await b.waitForFunction(uid=>!user(uid).online,a.uid);
  await a.click('#toolbar [data-do=disappearing]');
  await a.fill('#disappearingText','test-vanishing-text');
  await ok(a);
  await b.waitForFunction(()=>current().messages.at(-1)?.burnAfterRead===10);
  await b.waitForFunction(()=>current().messages.at(-1)?.expired);
  assert.ok(!(await b.innerText('#body')).includes('test-vanishing-text'));
  await c.evaluate(()=>actionMap.privacyCenter());
  await c.click('#modal [data-do=exportData]');
  await c.fill('#confirmPass',c.pw);
  const exported=c.waitForEvent('download');await ok(c);
  const data=JSON.parse(fs.readFileSync(await (await exported).path(),'utf8'));
  assert.equal(data.profile.id,c.uid);
  await c.evaluate(()=>actionMap.privacyCenter());
  await c.click('#modal [data-do=deleteAccount]');
  await c.fill('#confirmPass',c.pw);await ok(c);
  await c.fill('#cancelPassword',c.pw);
  await c.click('#cancelDeletion button');
  await c.waitForSelector('#app:not([hidden])');
  console.log('PASS privacy settings, disappearing text, export and cancellation');
  assert.deepEqual(errors.filter(r=>r[0]!==409),[]);
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
