'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const port='18787',url='http://127.0.0.1:'+port+'/';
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
  p.setDefaultTimeout(8000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('response',r=>{if(r.status()>=400)errors.push([r.status(),new URL(r.url()).pathname])});
  p.handle=prefix+suffix;
  p.pw=crypto.randomBytes(24).toString("hex");await post(p,'register',{name,handle:p.handle,password:p.pw});
  p.uid=(await (await p.request.get(url+'api/state')).json()).me;
  return p;
}
async function main(){
  {
    tmp=fs.mkdtempSync('build/meme-test-');
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});


  const a=await account('a','甲',1150), b=await account('b','乙',1150);
  await post(a,'friend',{id:b.handle});
  const {id}=await post(b,'answerFriend',{id:a.uid,enabled:true});
  await Promise.all(pages.map(p=>p.goto(url)));
  for(const p of pages)await p.waitForFunction(chat=>current()?.id===chat,id);
  async function panel(){
    await a.click('#toolbar [data-do=emoji]');
    await a.click('[data-do=memes]');
    await a.waitForFunction(()=>document.querySelectorAll('.memeGrid img').length>=10&&
      [...document.querySelectorAll('.memeGrid img')].every(i=>i.naturalWidth>0));
  }
  await panel();
  assert.equal(await a.locator('.memeGrid img').count(),10);
  if(process.env.MEME_PREVIEW)await a.locator('#pop').screenshot({path:'build/meme-preview.png'});
  await a.click('[data-do=sendMeme][data-id=fine]');
  await b.waitForFunction(()=>current().messages[0]?.kind==='image');
  await panel();
  const picker=a.waitForEvent('filechooser');
  await a.click('[data-do=addMeme]');
  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
  await (await picker).setFiles([{name:'smile.gif',mimeType:'image/gif',buffer:gif},
    {name:'bad.png',mimeType:'image/png',buffer:Buffer.from('<svg/>')}]);
  await a.waitForSelector('.myMemes img');
  assert.equal(await a.locator('.myMemes img').count(),1);
  await a.reload();
  await a.waitForFunction(chat=>current()?.id===chat,id);
  await panel();
  await a.click('.myMemes [data-do=sendMeme]');
  await b.waitForFunction(()=>current().messages[1]?.kind==='image');
  assert.equal(await b.evaluate(()=>current().messages[1].name),'smile.gif');
  await panel();
  await a.click('[data-do=syncMemes]');await a.click('#modal [data-do=ok]');
  await a.waitForSelector('[data-do=sendCloudMeme]');
  const device=await browser.newPage();
  await post(device,'login',{handle:a.handle,password:a.pw});
  await device.goto(url);
  await device.waitForFunction(chat=>current()?.id===chat,id);
  await device.click('[data-do=emoji]');await device.click('[data-do=memes]');
  await device.click('[data-do=sendCloudMeme]');
  await b.waitForFunction(()=>current().messages[2]?.name==='smile.gif');
  assert.equal(await b.evaluate(()=>db.memeFiles?.length||0),0);
  await a.click('[data-do=manageMemes]');
  await a.click('[data-do=removeCloudMeme]');await a.click('#modal [data-do=ok]');
  await device.waitForFunction(()=>!db.memeFiles.length);
  await device.close();
  await a.waitForFunction(()=>document.querySelector('.myMemes')?.textContent.includes('仅保存'));
  await a.click('.faceTabs [data-do=emoji]');
  await a.locator('.emojiGrid button').first().click();
  assert.equal(await a.inputValue('#compose'),'😀');
  await a.setViewportSize({width:360,height:640});
  if(!await a.locator('#toolbar').isVisible())await a.click('#list [data-do=chat]');
  await panel();
  assert.ok(await a.locator('#pop').evaluate(el=>el.scrollWidth<=el.clientWidth&&el.getBoundingClientRect().right<=innerWidth));
  assert.deepEqual(errors,[]);
  console.log('PASS built-in memes, custom GIF, invalid file, reload, delivery, removal and emoji');
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
