'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const live=false,port='18787',url=live||'http://127.0.0.1:'+port+'/';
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
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio']});


  const a=await account('a','甲',1150), b=await account('b','乙',1150);
  await post(a,'friend',{id:b.handle});

  await post(b,'answerFriend',{id:a.uid,enabled:true});
  const c=await account('c','丙',900);
  await post(a,'friend',{id:c.handle});await post(c,'answerFriend',{id:a.uid,enabled:true});
  const {id}=await post(a,'chat',{members:[b.uid,c.uid],name:'讨论组'});
  for(const p of pages){
    await p.goto(url);await p.waitForSelector('#app:not([hidden])');
    await p.evaluate(id=>openChat(id),id);
    await p.click('#headtools [data-do=meeting]');
    await p.check('#withCamera');await p.click('#modal [data-do=ok]');
    await p.waitForSelector('#roomMic');
  }
  for(const p of pages)await p.waitForFunction(()=>document.querySelectorAll('.tile.hasRemote').length===2);
  await a.click('#roomMic');await b.click('#roomCam');
  await c.waitForFunction(()=>document.querySelectorAll('.tile.hasRemote').length===1);
  await a.click('#endRoom');for(const p of pages)await p.waitForSelector('#conference',{state:'detached'});
  assert.deepEqual(errors.filter(r=>r[0]!==409),[]);
  console.log('PASS 3-party encrypted relay, camera, mute and meeting shutdown');
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
