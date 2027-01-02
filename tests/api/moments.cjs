'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const binary=path.resolve(process.env.MYCHAT_TEST_BIN||path.join('build','cloud-local'+(process.platform==='win32'?'.exe':'')));
const port='18941',url=`http://127.0.0.1:${port}/api/`;

async function account(handle){
  let cookie='';
  const password=randomUUID();
  async function send(action,data,options={}){
    const form=data instanceof FormData;
    const response=await fetch(url+action,{method:data?'POST':'GET',body:form?data:JSON.stringify(data),
      ...options,headers:{cookie,'X-MyChat-Client':'1',...(!form&&{'Content-Type':'application/json'}),...options.headers}});
    if(response.headers.has('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
    return response;
  }
  async function api(action,data,status=200){
    const response=await send(action,data),out=await response.json();
    assert.equal(response.status,status,`${action}: ${out.error||response.status}`);
    return out;
  }
  async function upload(name,data){
    const form=new FormData();
    form.append('file',new Blob([data]),name);
    return (await api('upload',form)).id;
  }
  await api('register',{handle,password});
  const {me,chats}=await api('state');
  return {api,send,upload,me,password,chat:chats[0].id,posts:async()=> (await api('state')).posts};
}

test('Moments: audience, private saves, attachment grants, scheduled publication and restart',async t=>{
  const dir=path.resolve('build','moments-'+randomUUID());
  fs.mkdirSync(dir,{recursive:true});
  let server,closed;
  async function start(){
    server=spawn(binary,['-data',dir],{env:{...process.env,PORT:port,MYCHAT_HOST:'',MYCHAT_BIND_ALL:'',MYCHAT_ADMIN_USER_IDS:'',MYCHAT_SNAPSHOT:''},stdio:['ignore','pipe','inherit']});
    closed=once(server,'close');
    await Promise.race([once(server.stdout,'data'),closed.then(()=>{throw new Error('Server failed to start')})]);
  }
  async function stop(){server.kill();await closed}
  t.after(async()=>{await stop();fs.rmSync(dir,{recursive:true,force:true})});
  await start();
  const a=await account('writer'),b=await account('viewer'),c=await account('excluded');
  await a.api('post',{text:'legacy request'});
  for(const peer of [b,c]){
    await peer.api('friend',{id:'writer'});
    await a.api('answerFriend',{id:peer.me,enabled:true});
    assert.equal((await peer.posts())[0].text,'legacy request');
  }
  for(const audience of [null,['invalid'],[a.me],[b.me,b.me]])await a.api('post',{text:'oops',audience},400);
  await a.api('post',{text:'invalid',topics:['too long '.repeat(10)]},400);
  await a.api('post',{text:'invalid',due:Date.now()-1000},400);
  const video=await a.upload('clip.mp4','0000ftypisom'),photo=await a.upload('pic.gif','GIF89a');
  await a.api('post',{files:[video,photo]},400);
  const {id}=await a.api('post',{files:[video],audience:[b.me],topics:['summer','summer'],text:'day #夏天'});
  const saved=await b.posts();
  assert.equal(saved[1].video,video);
  assert.deepEqual(saved[1].topics,['summer','夏天']);
  assert.equal(saved[1].audience,undefined);
  assert.equal((await c.posts()).length,1);
  for(const action of ['like','comment','favoritePost','removePost']){
    await c.api(action,{id,enabled:true,text:'no'},403);
  }
  assert.equal((await c.send('file/'+video,undefined,{method:'HEAD'})).status,404);
  assert.equal((await c.send('file/'+video,undefined,{headers:{Range:'bytes=0-2'}})).status,404);
  await c.api('fileBatch',{ids:[video]},404);
  await c.api('file/'+video+'?preview=1',undefined,404);
  assert.equal((await b.send('file/'+video,undefined,{headers:{Range:'bytes=0-2'}})).status,206);
  await b.api('post',{files:[video]},400);
  await b.api('send',{chat:b.chat,file:video},400);
  await b.api('comment',{id,text:'hello'});
  await b.api('like',{id});
  await b.api('favoritePost',{id,enabled:true});
  await b.api('favoritePost',{id,enabled:true});
  const original=(await a.posts())[1];
  assert.equal(original.favorite,false);
  assert.equal(original.favorites,undefined);
  assert.deepEqual(original.likes,[b.me]);
  assert.deepEqual(original.audience,[b.me]);
  await a.api('post',{text:'only me',audience:[]});
  const cancel=await a.api('post',{text:'cancel',due:Date.now()+60000});
  await b.api('cancelPost',cancel,403);
  await a.api('cancelPost',cancel);
  const due=Date.now()+3000;
  const queued=await a.api('post',{files:[photo],due,audience:[b.me]});
  await a.api('fileCleanup',{ids:[photo]},409);
  await b.api('file/'+photo,undefined,404);
  await b.api('like',queued,403);
  assert.equal((await b.api('state')).scheduledPosts.length,0);
  assert.equal((await a.api('state')).scheduledPosts.length,1);
  await a.api('deleteAccount',{actor:a.me,password:a.password});
  await stop();await start();
  await delay(5300);
  assert.equal((await b.posts()).length,2);
  assert.equal((await b.posts())[1].favorite,true);
  await b.api('file/'+photo,undefined,404);
  await a.api('cancelDeletion',{actor:a.me,password:a.password});
  for(let i=0;i<25&&(await b.posts()).length<3;i++)await delay(250);
  const published=await b.posts();
  assert.equal(published.length,3);
  assert.equal(published[2].id,queued.id);
  assert.equal(published[2].at,due);
  assert.equal(published[2].due,undefined);
  assert.equal((await a.api('state')).scheduledPosts.length,0);
  assert.equal((await b.send('file/'+photo)).status,200);
  assert.equal((await c.posts()).length,1);
  await c.api('file/'+photo,undefined,404);
  await a.api('removePost',{id});
  assert(!(await b.posts()).some(t=>t.id===id));
  await b.api('file/'+video,undefined,404);
});
