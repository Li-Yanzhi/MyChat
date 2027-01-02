'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const binary=path.resolve(process.env.MYCHAT_TEST_BIN||path.join('build','cloud-local'+(process.platform==='win32'?'.exe':'')));
const dir=path.resolve('build','moments-ui-'+randomUUID());
const port='18942',url=`http://127.0.0.1:${port}/`;

async function main(){
  fs.mkdirSync(dir,{recursive:true});
  const server=spawn(binary,['-data',dir],{env:{...process.env,PORT:port,MYCHAT_HOST:'',MYCHAT_BIND_ALL:'',MYCHAT_SNAPSHOT:''},stdio:['ignore','pipe','inherit']});
  const closed=once(server,'close'),errors=[];
  let browser;
  async function post(page,action,data){
    const r=await page.request.post(url+'api/'+action,{data,headers:{'X-MyChat-Client':'1'}});
    assert.equal(r.status(),200,action+': '+await r.text());
  }
  async function account(handle,locale,width){
    const page=await browser.newPage({locale,viewport:{width,height:800}});
    page.setDefaultTimeout(12000);
    page.on('pageerror',error=>errors.push(error.message));
    await post(page,'register',{handle,password:randomUUID()});
    page.uid=(await (await page.request.get(url+'api/state')).json()).me;
    return page;
  }
  try{
    await Promise.race([once(server.stdout,'data'),closed.then(()=>{throw new Error('Server failed to start')})]);
    browser=await chromium.launch({executablePath:process.env.BROWSER_BIN});
    const a=await account('author','zh-CN',1100),b=await account('viewer','en-US',390);
    await post(a,'friend',{id:'viewer'});
    await post(b,'answerFriend',{id:a.uid,enabled:true});
    await post(a,'prefs',{tags:{[b.uid]:['同学']}});
    for(const page of [a,b]){
      await page.goto(url);
      await page.click('#rail [data-id=feed]');
    }
    await a.click('[data-do=newPost]');
    await a.fill('#postText','周末 #旅行');
    await a.fill('#postTopics','徒步');
    await a.selectOption('#postVisibility','selected');
    await a.click('[data-do=postTag]');
    assert(await a.isChecked('#postRecipients input'));
    const clip=await a.evaluate(async()=>{
      const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
      const stream=canvas.captureStream(20),recorder=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
      const chunks=[];
      recorder.ondataavailable=ev=>chunks.push(ev.data);
      const done=new Promise(resolve=>recorder.onstop=resolve);
      recorder.start();
      for(let i=0;i<15;i++){
        ctx.fillRect(i*10,i*10,20,20);
        await new Promise(resolve=>setTimeout(resolve,80));
      }
      recorder.stop();await done;stream.getTracks().forEach(t=>t.stop());
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    });
    await a.click('[data-do=postVideo]');
    await a.setInputFiles('#picker',{name:'clip.webm',mimeType:'video/webm',buffer:Buffer.from(clip)});
    await a.waitForSelector('#postFiles video');
    await a.click('#modal [data-do=ok]');
    await b.waitForFunction(()=>document.querySelector('.postVideo')?.videoWidth>0);
    await b.click('[data-do=favoritePost]');
    await b.waitForSelector('[data-do=favoritePost].liked');
    await b.click('[data-do=postView][data-id=favorites]');
    assert.equal(await b.textContent('#heading'),'Saved posts');
    await b.click('[data-do=postTopic][data-id=旅行]');
    assert.equal(await b.textContent('#heading'),'#旅行');
    await b.click('.post .author');
    assert.match(await b.textContent('.momentBio'),/@author/);
    await b.click('[data-do=postView][data-id=album]');
    await b.waitForSelector('.albumEntry video');
    await a.click('[data-do=newPost]');
    await a.fill('#postText','稍后发布');
    await a.selectOption('#postVisibility','private');
    await a.check('#schedulePost');
    const date=new Date(Date.now()+3600000);
    await a.fill('#postDue',new Date(date-date.getTimezoneOffset()*60000).toISOString().slice(0,16));
    await a.click('#modal [data-do=ok]');
    await a.click('[data-do=cancelPost]');
    await a.click('#modal [data-do=ok]');
    await a.getByText('暂无待发布的动态').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS Moments: tagged audience, video playback, saved posts, topics, profile, album, scheduling and cancellation');
  }finally{
    await browser?.close();server.kill();await closed;
    fs.rmSync(dir,{recursive:true,force:true});
  }
}
main().catch(error=>{console.error(error);process.exitCode=1});
