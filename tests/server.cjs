'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const {createHmac,pbkdf2Sync,randomBytes,randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');

const binary=path.resolve('build','cloud-local'+(process.platform==='win32'?'.exe':''));
const port=18791,url=`http://127.0.0.1:${port}/`;
const env={...process.env,PORT:String(port),MYCHAT_HOST:'',MYCHAT_DOWNLOADS:'',MYCHAT_SNAPSHOT:''};
const random=()=>randomBytes(24).toString('base64url');
function directory(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mychat-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function maintain(dir,args,success=true){
  const r=spawnSync(binary,['-data',dir,...args],{env,encoding:'utf8',timeout:10000});
  if(r.error)throw r.error;
  assert.equal(r.status,success?0:1,r.stderr);
  return r.stdout;
}
async function serve(dir,run,snapshot=false){
  const server=spawn(binary,['-data',dir],{env:{...env,MYCHAT_SNAPSHOT:snapshot?'1':''},stdio:['ignore','pipe','inherit']});
  const closed=once(server,'close');
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Startup timed out')),10000);
      server.stdout.on('data',b=>{if(b.includes('MyChat ready')){clearTimeout(timer);resolve()}});
      closed.then(code=>{clearTimeout(timer);reject(new Error('Startup failed: '+code))},reject);
    });
    assert.equal((await fetch(url+'healthz')).status,200);
    await run();
  }finally{
    server.kill();
    await closed;
  }
}
function client(){
  let cookie='';
  const send=(action,body,headers={})=>fetch(url+'api/'+action,{
    headers:{cookie,'X-MyChat-Client':'1',...(body instanceof FormData?{}:{'Content-Type':'application/json'}),...headers},
    method:body===undefined?'GET':'POST',body:body instanceof FormData?body:JSON.stringify(body)
  });
  async function request(action,body,status=200,headers={}){
    const response=await send(action,body,headers);
    const data=await response.json();
    assert.equal(response.status,status,action+': '+(data.error||response.status));
    if(response.headers.has('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
    return data;
  }
  return {send,request,state:()=>request('state')};
}

test('legacy JSON, SQLite restart, delta sync, private attachments and verified snapshot export',async t=>{
  const dir=directory(t),file='f_'+random(),chat='c_'+random(),uid='u_'+random();
  const password=random(),salt=random(),login={handle:'legacy',password};
  const hash=pbkdf2Sync(password,salt,600000,32,'sha256').toString('base64url');
  const source=JSON.stringify({
    format:1,users:[{id:'owner'},{id:uid,handle:'legacy',name:'测试',avatar:'a2'}],sessions:{},
    cloud:{Logins:{legacy:{UID:uid,Salt:salt,Hash:hash}},Contacts:{},Pending:{},Expires:{}},
    chats:[{id:chat,name:'',members:[uid],messages:[{id:'old',from:uid,file,kind:'file',text:'旧消息',at:10}]}],
    files:{[file]:{owner:uid,id:file,kind:'file',name:'demo.txt',mime:'application/octet-stream',size:5}},posts:null
  });
  fs.mkdirSync(path.join(dir,'files'));
  fs.writeFileSync(path.join(dir,'files',file),'hello');
  fs.writeFileSync(path.join(dir,'chat.json'),source);
  assert.match(maintain(dir,['-migrate-check']),/1 chats, 1 messages, 1 attachments/);
  const me=client(),other=client();
  await serve(dir,async()=>{
    maintain(dir,['-migrate-check'],false);
    await me.request('login',login);
    const before=await me.state();
    assert.equal(before.me,uid);
    assert.equal(before.chats[0].messages[0].text,'旧消息');
    const partial=await me.send('file/'+file,undefined,{Range:'bytes=1-3'});
    assert.equal(partial.status,206);
    assert.equal(await partial.text(),'ell');
    await other.request('register',{handle:'other',password:random()});
    await other.request('file/'+file,undefined,404);
    await other.request('chat',{members:[uid]},403);
    const input={actor:uid,id:randomUUID(),chat,text:'追加消息'};
    const sent=await me.request('send',input);
    assert.deepEqual(await me.request('send',input),sent);
    await me.request('send',{...input,text:'冲突'},400);
    const delta=await me.request(`state?since=${before.version}&epoch=${before.epoch}`);
    assert.equal(delta.chats[0].deltaCount,2);
    assert.deepEqual(delta.chats[0].messages.map(m=>m.id),[sent.id]);
    const headers={'X-MyChat-Actor':uid,'X-MyChat-Prefs':before.prefsTag};
    await me.request('prefs',{theme:'dark'},200,headers);
    await me.request('prefs',{theme:'light'},409,headers);
  });
  const db=new DatabaseSync(path.join(dir,'mychat.sqlite'));
  try{
    const doc=JSON.parse(Buffer.from(db.prepare('SELECT document FROM app_state').get().document));
    assert.equal(doc.cloud.Logins.legacy.UID,uid);
    assert.deepEqual(doc.files,{});
    assert.equal(doc.chats[0].messages,null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n,2);
  }finally{db.close()}
  await serve(dir,async()=>{
    const state=await me.state();
    assert.equal(state.prefs.theme,'dark');
    assert.equal(state.chats[0].messages.length,2);
  });
  assert.equal(fs.readFileSync(path.join(dir,'chat.json'),'utf8'),source);
  const dest=path.join(dir,'export');
  maintain(dir,['-export-legacy',dest]);
  maintain(dir,['-export-legacy',dest],false);
  await serve(dest,async()=>{
    assert.equal((await me.state()).prefs.theme,'dark');
    await me.request('send',{chat,text:'快照'});
  },true);
  assert(fs.readdirSync(dest).some(name=>name.startsWith('pre-migration-')));
  assert.match(maintain(dest,['-migrate-check']),/3 messages/);
  fs.truncateSync(path.join(dest,'files',file),1);
  maintain(dest,['-migrate-check'],false);
  fs.renameSync(path.join(dir,'mychat.sqlite'),path.join(dir,'moved.sqlite'));
  maintain(dir,['-migrate-check'],false);
});

test('account protection, single-use recovery, session invalidation and push settings',async t=>{
  const dir=directory(t);
  await serve(dir,async()=>{
    const me=client(),second=client(),login={handle:'factor',password:random()};
    await me.request('register',login);
    const {me:actor}=await me.state();
    const auth={actor,password:login.password};
    const {secret}=await me.request('securitySetup',auth);
    const bits=Array.from(secret,c=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5,'0')).join('');
    const key=Buffer.from(bits.match(/.{8}/g).map(b=>parseInt(b,2)));
    const counter=Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const mac=createHmac('sha1',key).update(counter).digest();
    const code=String((mac.readUInt32BE(mac[19]&15)&0x7fffffff)%1000000).padStart(6,'0');
    const {codes}=await me.request('setOTP',{...auth,code});
    assert.equal(codes.length,6);
    await second.request('login',{...login,code},401);
    await second.request('login',{...login,code:codes[0]});
    await second.request('login',{...login,code:codes[0]},401);
    const push=await me.request('pushConfig',{});
    assert(push.public&&!push.enabled);
    await me.request('subscribe',{subscription:{endpoint:'https://example.invalid/'}},400);
    const state=await me.state();
    const poll=me.request(`state?since=${state.version}&epoch=${state.epoch}`,undefined,401);
    await second.request('reset',{handle:login.handle,password:random(),recovery:codes[1]});
    await poll;
    await me.request('state',undefined,401);
    await second.request('login',login,401);
  });
});

test('atomic point spending, rollback on SQLite write failure and retry',async t=>{
  const dir=directory(t);
  await serve(dir,async()=>{
    const a=client(),b=client();
    await a.request('register',{handle:'alice',password:random()});
    await b.request('register',{handle:'bob',password:random()});
    const {me:actor}=await a.state();
    await a.request('friend',{id:'bob'});
    const {id:chat}=await b.request('answerFriend',{id:actor,enabled:true});
    const order={actor,chat,id:randomUUID(),amount:700,count:1,kind:'transfer'};
    const db=new DatabaseSync(path.join(dir,'mychat.sqlite'));
    try{
      db.exec("CREATE TRIGGER fail BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT,'test'); END");
      await a.request('points',order,500);
      assert.equal((await a.state()).wallet.balance,1000);
      db.exec('DROP TRIGGER fail');
    }finally{db.close()}
    const responses=await Promise.all([a.send('points',order),a.send('points',{...order,id:randomUUID()})]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,400]);
    const {id}=await responses.find(r=>r.ok).json();
    const claim={chat,id,actor:(await b.state()).me,kind:'collect'};
    await b.request('settle',claim);
    await b.request('settle',claim);
    assert.equal((await a.state()).wallet.balance,300);
    assert.equal((await b.state()).wallet.balance,1700);
  });
});
