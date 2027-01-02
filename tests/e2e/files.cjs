'use strict';
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const {crc32}=require('node:zlib');
const fs=require('node:fs');
const path=require('node:path');

const dir='build/files-test-'+randomUUID(),port='18796',url='http://127.0.0.1:'+port+'/';
const headers={'X-MyChat-Client':'1'},errors=[];
let browser,server;
async function start(admin=''){
  server=spawn(process.env.MYCHAT_TEST_BINARY||'./build/cloud-local',['-data',dir],{
    env:{...process.env,PORT:port,MYCHAT_ADMIN_USER_IDS:admin,MYCHAT_HOST:'',MYCHAT_SNAPSHOT:'',MYCHAT_BIND_ALL:''},
    stdio:['ignore','pipe','inherit']
  });
  await once(server.stdout,'data');
}
async function stop(){
  if(!server)return;
  const closed=once(server,'close');
  server.kill();await closed;server=null;
}
async function api(page,action,data,status=200){
  const request=page.request,endpoint=url+'api/'+action;
  const res=data?await request.post(endpoint,{headers,data}):await request.get(endpoint);
  assert.equal(res.status(),status,action+' '+res.status());
  return status===200?res.json():null;
}
async function account(name){
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1100,height:760}});
  page.setDefaultTimeout(8000);
  page.on('pageerror',err=>errors.push(err.message));
  page.handle='files'+name;
  await api(page,'register',{handle:page.handle,name,password:randomUUID()});
  const state=await api(page,'state');
  page.uid=state.me;page.self=state.chats[0].id;
  return page;
}
async function upload(page,name,value,status=200,extra={}){
  const res=await page.request.post(url+'api/upload',{headers:{...headers,...extra},
    multipart:{file:{name,mimeType:'application/octet-stream',buffer:Buffer.from(value)}}});
  assert.equal(res.status(),status,'upload '+name);
  return res.json();
}

// Minimal uncompressed OOXML packages, without a ZIP dependency.
function office(parts){
  const blocks=[],directory=[];
  let pos=0;
  for(const [key,value] of Object.entries(parts)){
    const name=Buffer.from(key),payload=Buffer.from(value),header=Buffer.alloc(30),central=Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt32LE(crc32(payload),14);
    header.writeUInt32LE(payload.length,18);header.writeUInt32LE(payload.length,22);header.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);header.copy(central,6,4);central.writeUInt32LE(pos,42);
    blocks.push(header,name,payload);directory.push(central,name);pos+=30+name.length+payload.length;
  }
  const end=Buffer.alloc(22),index=Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(directory.length/2,8);end.writeUInt16LE(directory.length/2,10);
  end.writeUInt32LE(index.length,12);end.writeUInt32LE(pos,16);
  return Buffer.concat([...blocks,index,end]);
}

async function main(){
  fs.mkdirSync(dir,{recursive:true});
  process.env.TMPDIR=path.resolve(dir);
  await start();
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});
  const a=await account('alice'),b=await account('bob');
  const quota=quotaBytes=>api(b,'admin/users/access',{id:a.uid,quotaBytes});
  const list=async page=>(await api(page,'files')).files;
  const cleanup=(ids,status)=>api(a,'fileCleanup',{ids},status);
  await stop();await start(b.uid);
  await quota(5);
  const chunk={'X-MyChat-Actor':a.uid,'X-MyChat-Request':randomUUID(),'X-Upload-Total':'6','X-Upload-Offset':'0'};
  await upload(a,'chunk.bin','123',413,chunk);
  const loose=await upload(a,'orphan.txt','12345');
  await upload(a,'overflow.txt','1',413);
  assert.equal((await api(a,'files')).used,5);
  await api(b,'fileCleanup',{ids:[loose.id]},404);
  await cleanup([loose.id]);await quota(0);
  assert(!fs.existsSync(path.join(dir,'files',loose.id)));
  await stop();await start(b.uid);
  assert.deepEqual(await list(a),[]);
  console.log('PASS whole/chunk quotas, ownership and durable cleanup');

  const word=await upload(a,'design.docx',office({'word/document.xml':'<doc><p><t>会议 &lt;img&gt;</t></p></doc>'}));
  const book=await upload(a,'budget.xlsx',office({'xl/sharedStrings.xml':'<sst><si><t>金额</t></si></sst>',
    'xl/worksheets/sheet1.xml':'<sheet><row><c t="s"><v>0</v></c><c><v>125</v></c></row></sheet>'}));
  const slides=await upload(a,'slides.pptx',office({'ppt/slides/slide1.xml':'<p><t>幻灯片正文</t></p>'}));
  const pdf=await upload(a,'report.pdf',await a.pdf());
  const invalid=await upload(a,'invalid.docx',office({'word/document.xml':'<!DOCTYPE doc><doc><t>invalid</t></doc>'}));
  const pdfPath='file/'+pdf.id+'?preview=1';
  const preview=async file=>(await api(a,'file/'+file.id+'?preview=1')).text;
  assert.match(await preview(word),/会议 <img>/);assert.match(await preview(book),/金额\t125/);assert.match(await preview(slides),/幻灯片正文/);
  assert.match((await api(a,'file/'+slides.id+'?preview=1&lang=en')).text,/Slide 1\n幻灯片正文/);
  await api(a,'file/'+invalid.id+'?preview=1',undefined,422);
  assert.equal((await a.request.get(url+'api/'+pdfPath)).headers()['content-type'],'application/pdf');
  await api(b,pdfPath,undefined,404);
  assert.deepEqual(await list(b),[]);
  await api(a,'friend',{id:b.handle});
  const {id:chat}=await api(b,'answerFriend',{id:a.uid,enabled:true});
  const sent=await api(a,'send',{chat:a.self,file:word.id});
  const message=await api(a,'forwardBatch',{chat:a.self,id:chat,merge:true,ids:[sent.id]});
  assert.equal(message.count,1);
  await api(a,'revoke',{chat:a.self,id:sent.id});
  assert.deepEqual((await list(b)).map(f=>f.id),[word.id]);
  await api(b,'file/'+word.id+'?preview=1');
  await api(b,'fileBatch',{ids:[word.id,pdf.id]},404);
  await cleanup([pdf.id,word.id],409);
  assert((await list(a)).find(f=>f.id===pdf.id).removable);
  const image=await upload(a,'pic.png',await a.screenshot());
  await api(a,'meme',{file:image.id,actor:a.uid,enabled:true});
  await cleanup([image.id],409);
  await api(a,'meme',{file:image.id,actor:a.uid,enabled:false});
  await api(a,'profile',{name:'alice',avatar:image.id});await cleanup([image.id],409);
  await api(a,'profile',{name:'alice',avatar:'a1'});
  await api(a,'post',{files:[image.id]});await cleanup([image.id],409);
  const video=await upload(a,'clip.mp4',Buffer.from('0000ftypisom'));
  // 100 ms of mono, 8-bit PCM silence at 8 kHz.
  const audio=await upload(a,'voice.wav',Buffer.concat([
    Buffer.from('524946464403000057415645666d74201000000001000100401f0000401f0000010008006461746120030000','hex'),
    Buffer.alloc(800,128)
  ]));
  console.log('PASS local previews, bundled access, mixed batches and reference protection');

  a.on('request',request=>{if(/^https?:/.test(request.url())&&!request.url().startsWith(url))errors.push(request.url())});
  a.on('console',msg=>{if(/Content Security Policy/i.test(msg.text()))errors.push(msg.text())});
  await a.goto(url);
  const click=action=>a.click(`#modal [data-do="${action}"]`);
  const row=file=>a.locator('#fileRows .fileRow').filter({hasText:file.name});
  const downloadGate=Promise.withResolvers();
  await a.route(url+'api/file/'+audio.id,async route=>{
    await downloadGate.promise;
    await route.continue();
  },{times:1});
  const player=a.locator('#body audio'),speed=a.locator('#body [data-do=voiceSpeed]');
  try{
    await api(a,'send',{chat,file:audio.id});
    await speed.click();
    assert.equal(await player.evaluate(el=>el.playbackRate),1.25);
  }finally{downloadGate.resolve()}
  await a.waitForFunction(()=>document.querySelector('#body audio')?.readyState>=HTMLMediaElement.HAVE_METADATA);
  assert.equal(await player.evaluate(el=>el.playbackRate),1.25);
  assert.equal(await speed.textContent(),'1.25×');
  await speed.click();
  assert.equal(await player.evaluate(el=>el.playbackRate),1.5);
  await a.click('#toolbar [data-do=history]');
  await a.selectOption('#historyExtension','.wav');
  assert.equal(await a.locator('#historyList [data-do=jump]').count(),1);
  await a.click('#drawer [data-do=closeDrawer]');
  await a.click('#rail [data-do=fileCenter]');
  for(const [kind,file] of [['image',image],['video',video],['voice',audio]]){
    await a.click(`[data-do=fileKind][data-id=${kind}]`);
    await row(file).waitFor();
    assert.equal(await row(word).count(),0);
  }
  await a.click('[data-do=fileKind][data-id=file]');
  assert.equal(await row(image).count(),0);
  await row(word).locator('.fileMain').click();
  await a.waitForSelector('#previewContent pre');
  assert.match(await a.textContent('#previewContent'),/会议 <img>/);
  assert.equal(await a.locator('#previewContent img').count(),0);
  await click('backToFiles');
  const frame=a.waitForResponse(r=>r.url()===url+'api/'+pdfPath);
  await row(pdf).locator('.fileMain').click();assert.equal((await frame).status(),200);
  await click('backToFiles');
  for(const file of [book,slides])await row(file).locator('input').check();
  const download=a.waitForEvent('download');await click('fileBatch');
  const zip=fs.readFileSync(await (await download).path());
  assert(zip.includes('budget.xlsx')&&zip.includes('slides.pptx')&&!zip.includes('design.docx'));
  await a.locator('#filePanel').filter({hasText:'已交给浏览器保存'}).waitFor();
  await a.click('[data-do=fileTab][data-id=files]');
  await row(book).locator('[data-do=starFile]').click();
  await row(book).locator('.marked').click();
  await a.fill('#starFolder','财务');await a.fill('#starTags','本月，审批，本月');await click('ok');
  await cleanup([book.id],409);
  await a.reload();await a.click('[data-do=view][data-id=favorites]');
  await a.click('[data-do=category][data-id="收藏夹 · 财务"]');
  assert.match(await a.innerText('.starItem'),/budget.xlsx/);
  await a.click('[data-do=category][data-id="#审批"]');
  assert.equal(await a.innerText('.starLabels'),'财务 · #本月 · #审批');
  await a.click('#rail [data-do=fileCenter]');await a.click('[data-do=fileTab][data-id=space]');
  await row(invalid).locator('input').check();await click('fileCleanup');await click('ok');
  await a.waitForSelector('.storageInfo');assert.equal(await row(invalid).count(),0);
  await a.setViewportSize({width:390,height:730});
  await a.click('[data-do=fileTab][data-id=files]');
  const pick=a.waitForEvent('filechooser');await click('privateUpload');
  await (await pick).setFiles({name:'personal.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(1048577)});
  await a.locator('#filePanel .fileRow').filter({hasText:'已上传'}).waitFor();
  assert((await list(a)).some(f=>f.name==='personal.bin'&&f.size===1048577&&f.removable));
  assert(!(await list(b)).some(f=>f.name==='personal.bin'));
  await a.evaluate(()=>enqueue(current().id,{text:''},new File(['queued'],'queued.txt')));
  await a.locator('#filePanel .fileRow').filter({hasText:'queued.txt'}).filter({hasText:'已发送'}).waitFor();
  assert((await list(b)).some(f=>f.name==='queued.txt'&&!f.mine));
  assert.deepEqual(errors,[]);
  console.log('PASS file categories, private preview, ZIP, transfer history, favorite filters and cleanup UI');
}
main().catch(error=>{console.error(error,errors);process.exitCode=1}).finally(async()=>{
  await browser?.close();await stop();fs.rmSync(dir,{recursive:true,force:true});
});
