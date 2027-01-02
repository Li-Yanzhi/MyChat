'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const live=process.env.TEST_URL,port='18779',url=live||'http://127.0.0.1:'+port+'/';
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
const act=(p,id)=>p.click('#modal [data-do='+id+']');
const close=p=>act(p,'dismiss');
const ok=p=>act(p,'ok');
const choose=(p,name)=>p.locator('#list .row').filter({hasText:name}).first().click();

const menu=(p,op)=>p.click('#pop [data-do='+op+']');
async function scan(source,dest,kind){
  await source.click('[data-do='+kind+']');
  await source.waitForSelector('#codeSave:enabled');
  const data=await source.evaluate(()=>document.querySelector('#qrCode').toDataURL().split(',')[1]);
  await close(source);
  await dest.click('[data-do=add]');await menu(dest,'scanQR');await act(dest,'imageQR');
  await dest.setInputFiles('#picker',{name:'mychat.png',mimeType:'image/png',buffer:Buffer.from(data,'base64')});
}
async function main(){
  if(!live){
    tmp=fs.mkdtempSync('build/social-test-');
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});

  const a=await account('a','春晓',1160),b=await account('b','小北',1030),c=await account('c','明月',1020),d=await account('d','星辰',390);
  await Promise.all(pages.map(p=>p.goto(url)));
  await a.click('#rail [data-do=profile]');
  const gallery=a.locator('.avatars:not([hidden])');
  const portraits=new Set();
  for(const group of ['日常','职业']){
    await a.click(`[data-do=avatarGroup][data-id="${group}"]`);
    const images=await gallery.locator('img').evaluateAll(imgs=>Promise.all(imgs.map(async img=>{
      await img.decode();return img.src;
    })));
    assert.equal(images.length,25);
    images.forEach(url=>portraits.add(url));
  }
  assert.equal(portraits.size,50);
  await gallery.locator('[data-id=p50]').click();
  assert.equal(await a.getAttribute('#avatarPreview img','src'),'/art/p50.webp');
  await ok(a);
  await a.waitForSelector('#rail img[src="/art/p50.webp"]');
  await a.click('#rail [data-do=profile]');
  assert.equal(await gallery.locator('[aria-pressed=true]').getAttribute('data-id'),'p50');
  await a.click('[data-do=avatarGroup][data-id="经典"]');
  await gallery.locator('[data-id=a16]').click();
  assert.equal(await a.getAttribute('#avatarPreview img','src'),'/art/a16.svg');
  await a.fill('#region','上海');await a.selectOption('#gender','其他');
  const buffer=await a.locator('.profileHero').screenshot();
  await act(a,'customAvatar');await a.setInputFiles('#picker',{name:'avatar.png',mimeType:'image/png',buffer});
  await a.waitForSelector('#avatarCrop canvas');await ok(a);
  await a.waitForFunction(()=>user(db.me).region==='上海'&&user(db.me).avatar.startsWith('f_'));
  await a.click('[data-do=add]');
  await scan(a,b,'myQR');
  await b.waitForSelector('#friendID');assert.equal(await b.inputValue('#friendID'),a.handle);
  await b.fill('#verification','周六见 <Hello>');await ok(b);
  await a.locator('.verifyNote').filter({hasText:'周六见 <Hello>'}).waitFor();
  await a.click('[data-do=accept]');
  await post(a,'friend',{id:c.handle});await post(c,'answerFriend',{id:a.uid,enabled:true});
  await a.waitForFunction(id=>isFriend(id),c.uid);
  await a.evaluate(id=>run('person',id),b.uid);await act(a,'tags');await a.fill('#val','同学，好友');await ok(a);
  await a.waitForFunction(id=>p.tags[id]?.length===2,b.uid);
  await a.click('[data-do=add]');await menu(a,'new');
  for(const id of [b.uid,c.uid])await a.check('.choices input[value="'+id+'"]');
  await a.fill('#groupname','春游');await ok(a);
  await a.waitForFunction(()=>current()?.name==='春游');
  const chat=await a.evaluate(()=>current().id);
  await a.click('[data-do=details]');await a.click('#drawer [data-do=notice]');
  await a.fill('.noticeText','周六 10 点');await ok(a);
  await scan(a,d,'groupQR');
  await d.locator('#modal').filter({hasText:'群主 春晓'}).waitFor();await ok(d);
  await d.waitForSelector('.noticeBar');await a.waitForFunction(()=>current().members.length===4);
  console.log('PASS profile, crop, QR image recognition, verification, tags, group creation, notice and join');
  await a.click('[data-do=closeDrawer]');
  await a.click('[data-do=add]');await menu(a,'myQR');await a.waitForSelector('#codeSave:enabled');
  const qr=await a.evaluate(()=>document.querySelector('#qrCode').toDataURL());await close(a);
  await c.evaluate(async src=>{
    const img=new Image();img.src=src;await img.decode();
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=480;
    const ctx=canvas.getContext('2d');ctx.fillStyle='white';ctx.fillRect(0,0,640,480);
    navigator.mediaDevices.getUserMedia=async()=>{
      const stream=canvas.captureStream(10);window.fakeTrack=stream.getVideoTracks()[0];
      const t=setInterval(()=>{if(fakeTrack.readyState==='ended')clearInterval(t);else ctx.drawImage(img,140,60,360,360)},90);
      return stream;
    };
  },qr);
  await c.click('[data-do=add]');await menu(c,'scanQR');await act(c,'cameraQR');
  await c.waitForSelector('#friendID');assert.equal(await c.inputValue('#friendID'),a.handle);
  assert.equal(await c.evaluate(()=>fakeTrack.readyState),'ended');await close(c);
  console.log('PASS synthetic camera QR scan and camera cleanup');
  await a.click('[data-do=mention]');await a.click('[data-do=mentionPerson][data-id="'+b.uid+'"]');
  await a.keyboard.type('hello');await a.click('#send');
  await b.locator('#list .row').filter({hasText:'有人@我'}).waitFor();await choose(b,'春游');await b.waitForSelector('.mentionMark');
  await a.fill('#compose','第二条');await a.click('#send');
  await a.waitForFunction(()=>current().messages.length===2);
  const context=async (p,op)=>{await p.locator('.message .bubble').last().click({button:'right'});await menu(p,op)};
  await context(a,'batch');await a.locator('.messageCheck').first().click();
  await a.click('[data-do=forwardSelected]');
  await a.locator('#modal [data-target]').filter({hasText:'文件传输助手'}).click();await ok(a);
  await a.waitForFunction(()=>db.chats.find(isSelfChat).messages.length===2);
  await context(a,'react');await a.click('.faceBar [data-face="👍"]');
  await b.click('.reactions [data-face="👍"]');await a.locator('.reactions').filter({hasText:'👍 2'}).waitFor();
  console.log('PASS mention reminder, ordered batch forwarding and live reactions');
  await a.click('[data-do=createPoll]');await a.fill('#pollTitle','去哪儿？');await a.fill('#pollOptions','公园\n海边');await ok(a);
  await d.click('[data-do=vote][data-index="2"]');await ok(d);await a.locator('.pollCard').filter({hasText:'1 票'}).waitFor();
  await a.click('[data-do=closePoll]');await ok(a);await b.locator('.pollCard').filter({hasText:'已结束'}).waitFor();
  await a.click('#toolbar [data-do=history]');await a.fill('#historyInput','第二条');
  await a.selectOption('#historyFrom',b.uid);await a.locator('#historyList').filter({hasText:'暂无相关记录'}).waitFor();
  await a.selectOption('#historyFrom',a.uid);await a.fill('#historyDate','2020-01-01');
  await a.locator('#historyList').filter({hasText:'暂无相关记录'}).waitFor();
  await a.fill('#historyDate','');await a.locator('#historyList').filter({hasText:'第二条'}).waitFor();
  if(!live)await a.screenshot({path:'build/social.png'});
  await a.click('[data-do=closeDrawer]');
  await context(a,'editMessage');await a.fill('.messageInput','中文分词和消息检索');await ok(a);
  await b.click('#body [data-do=revisions]');
  assert.match(await b.innerText('#modal'),/第二条/);await close(b);
  await b.fill('#search','检索 中文');
  await b.locator('#list [data-do=jump]').filter({hasText:'中文分词'}).click();
  await context(b,'thread');await b.fill('#discussionText','讨论回复');await ok(b);
  await a.click('#body [data-do=thread]');
  assert.match(await a.innerText('#discussion'),/讨论回复/);await close(a);
  await context(a,'batch');await a.locator('.messageCheck').first().click();
  await a.click('[data-do=mergeSelected]');
  await a.locator('#modal [data-target]').filter({hasText:'文件传输助手'}).click();await ok(a);
  await choose(a,'文件传输助手');await a.click('#body [data-do=bundle]');
  assert.match(await a.innerText('#modal'),/讨论回复/);await close(a);
  await b.fill('#compose','跳到首条未读');await b.click('#send');
  await a.click('#chatFilters [data-do=jumpUnread]');
  await a.locator('#body .message.flash').filter({hasText:'跳到首条未读'}).waitFor();
  await context(a,'remind');await ok(a);
  await a.click('[data-do=schedule]');await a.fill('.messageInput','定时内容');await ok(a);
  await a.click('[data-do=details]');await a.click('#drawer [data-do=tasks]');
  assert.match(await a.innerText('#modal'),/定时内容/);
  for(let n=1;n>=0;n--){
    await a.locator('[data-do=cancelTask]').first().click();
    await a.waitForFunction(n=>db.messageTasks.length===n,n);
  }
  await close(a);
  await a.click('#drawer [data-do=chatGroup]');await a.fill('#groupName','活动');await ok(a);
  await a.click('#chatFilters [data-id=活动]');
  assert.equal(await a.locator('#list [data-do=chat]').count(),1);
  await a.click('#rail [data-do=menu]');await menu(a,'settings');await act(a,'appearance');
  await a.selectOption('#density','compact');await a.selectOption('#wallpaper','dots');await ok(a);
  await a.waitForFunction(()=>document.documentElement.dataset.density==='compact');
  console.log('PASS edits, Chinese multi-term search, thread, merged forwarding, unread jump, tasks, groups and appearance');
  const other=await browser.newPage();
  await post(other,'login',{handle:a.handle,password:a.pw});await other.goto(url);await other.waitForSelector('#app:not([hidden])');
  await a.click('#rail [data-do=menu]');await menu(a,'settings');await act(a,'devices');
  await act(a,'signoutDevice');await ok(a);await other.waitForSelector('#signin');await close(a);
  await a.reload();await a.waitForFunction(id=>p?.tags[id]?.length===2,b.uid);
  await a.waitForFunction(id=>current()?.id===id,chat);
  await a.click('[data-do=details]');
  await a.click('[data-do=manageGroup][data-id=remove]');
  await a.click('[data-do=groupTarget][data-id="'+d.uid+'"]');await ok(a);
  await d.waitForFunction(id=>!chatBy(id),chat);
  await a.click('[data-do=manageGroup][data-id=transfer]');
  await a.click('[data-do=groupTarget][data-id="'+b.uid+'"]');await ok(a);
  await b.waitForFunction(()=>current()?.leader===db.me);
  await a.click('#drawer [data-do=endGroup][data-id=leave]');await ok(a);
  await a.waitForFunction(id=>!chatBy(id),chat);
  await b.waitForFunction(()=>current().members.length===2&&isGroup(current()));
  assert.equal(await b.locator('#toolbar [data-do=payment]').count(),0);
  console.log('PASS group removal, transfer, leave and two-person group identity');
  assert.deepEqual(errors,[]);
  console.log('PASS group vote, history date and sender filters, remote logout and saved tags');
  if(live)for(const p of pages)await post(p,'logout',{});
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
