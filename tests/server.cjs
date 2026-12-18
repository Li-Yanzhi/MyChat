'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const {createHmac,pbkdf2Sync,randomBytes,randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const os=require('node:os');

const binary=path.resolve('build','cloud-local'+(process.platform==='win32'?'.exe':''));
const legacyBinary=process.env.MYCHAT_LEGACY_BIN;
const port=18791,url=`http://127.0.0.1:${port}/`;
const env={...process.env,PORT:String(port),MYCHAT_HOST:'',MYCHAT_DOWNLOADS:'',MYCHAT_SNAPSHOT:''};
const random=()=>randomBytes(24).toString('base64url');
function directory(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mychat-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function maintain(dir,args,success=true,executable=binary){
  const r=spawnSync(executable,[`-data=${dir}`,...args],{env,encoding:'utf8',timeout:30000});
  if(r.error)throw r.error;
  assert.equal(r.status,success===true?0:1,r.stderr);
  if(success instanceof RegExp)assert.match(r.stderr,success);
  return r.stdout;
}
async function serve(dir,run,{snapshot=false,executable=binary,host='',downloads=''}={}){
  const server=spawn(executable,['-data',dir],{
    env:{...env,MYCHAT_HOST:host,MYCHAT_DOWNLOADS:downloads,MYCHAT_SNAPSHOT:snapshot?'1':''},
    stdio:['ignore','pipe','inherit']
  });
  const closed=once(server,'close');
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Startup timed out')),10000);
      server.stdout.on('data',b=>{if(b.includes('MyChat ready')){clearTimeout(timer);resolve()}});
      closed.then(code=>{clearTimeout(timer);reject(new Error('Startup failed: '+code))},reject);
    });
    // The Go executable prints its banner just before binding the listener.
    for(let i=0;;i++){
      const health=await fetch(url+'healthz').catch(error=>{
        if(error.cause?.code!=='ECONNREFUSED'||i>=40)throw error;
      });
      if(health){assert.equal(health.status,200);break}
      await new Promise(resolve=>setTimeout(resolve,25));
    }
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
  return {send,request,state:()=>request('state'),get cookie(){return cookie}};
}

test('desktop updates advertise the release and serve only the approved download names',async t=>{
  const dir=directory(t),downloads=path.join(dir,'downloads');
  fs.mkdirSync(downloads);
  const packages=['MyChat-macOS-arm64.zip','MyChat-Setup-x64.exe'];
  const contents=new Map(packages.flatMap(name=>[[name,randomBytes(1024)],[name+'.sig',randomBytes(384)]]));
  for(const [name,bytes] of contents)fs.writeFileSync(path.join(downloads,name),bytes);
  const unrelated='MyChat-Windows-x64.zip.sig';
  fs.writeFileSync(path.join(downloads,unrelated),randomBytes(384));

  await serve(dir,async()=>{
    const release=await client().request('version');
    assert.deepEqual(release,{server:'1.6.0',macOS:'1.6.0',windows:'1.6.0'});
    assert.deepEqual(await (await fetch(url+'healthz')).json(),{status:'ok',version:release.server});
    assert.match(await (await fetch(url)).text(),/<meta name="mychat-version" content="1\.6\.0">/);
    for(const [name,bytes] of contents){
      const response=await fetch(url+'downloads/'+name);
      assert.equal(response.status,200,name);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes,name);
    }
    assert.equal((await fetch(url+'downloads/'+unrelated)).status,404);
    const missing=packages[0]+'.sig';
    fs.unlinkSync(path.join(downloads,missing));
    assert.equal((await fetch(url+'downloads/'+missing)).status,404);
  },{downloads});
});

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
  },{snapshot:true});
  assert(fs.readdirSync(dest).some(name=>name.startsWith('pre-migration-')));
  assert.match(maintain(dest,['-migrate-check']),/3 messages/);
  fs.truncateSync(path.join(dest,'files',file),1);
  maintain(dest,['-migrate-check'],false);
  fs.renameSync(path.join(dir,'mychat.sqlite'),path.join(dir,'moved.sqlite'));
  maintain(dir,['-migrate-check'],false);
});

test('Go-sized emoji history imports, remains writable and exports in the legacy format',async t=>{
  const dir=directory(t),uid='u_'+random(),chat='c_'+random();
  const password=random(),salt=random(),login={handle:'archive',password};
  const hash=pbkdf2Sync(password,salt,600000,32,'sha256').toString('base64url');
  const data={
    format:1,users:[{id:'owner'},{id:uid,handle:login.handle}],sessions:{},
    cloud:{Logins:{archive:{UID:uid,Salt:salt,Hash:hash}},Contacts:{},Pending:{},Expires:{}},
    chats:[{id:chat,name:'',members:[uid]}],files:{},posts:[]
  };
  const text='\u{1f600}'.repeat(12000);
  data.chats[0].messages=Array.from({length:250},(_,i)=>({id:`archive-${i}`,from:uid,at:i,kind:'text',text}));
  fs.writeFileSync(path.join(dir,'chat.json'),JSON.stringify(data));
  if(legacyBinary)maintain(dir,['-migrate-check'],true,legacyBinary);
  assert.match(maintain(dir,['-migrate-check=true','-cloud=false']),/250 messages/);
  const me=client();
  await serve(dir,async()=>{
    await me.request('login',login);
    assert.equal((await me.state()).chats[0].messages[249].text,text);
    await me.request('send',{chat,text:'after cutover'});
  });
  const dest=path.join(dir,'rollback');
  maintain(dir,[`-export-legacy=${dest}`]);
  if(legacyBinary)assert.match(maintain(dest,['-migrate-check'],true,legacyBinary),/251 messages/);
  await serve(dest,async()=>{
    assert.equal((await me.state()).chats[0].messages.at(-1).text,'after cutover');
  },{executable:legacyBinary??binary});

  const oversized=directory(t);
  const escaped='&'.repeat(16000);
  data.chats[0].messages=Array.from({length:350},(_,i)=>({id:`oversized-${i}`,from:uid,at:i,kind:'text',text:escaped}));
  fs.writeFileSync(path.join(oversized,'chat.json'),JSON.stringify(data));
  maintain(oversized,['-migrate-check'],/云端存储已满/);
});

test('legacy preferences keep their JSON depth across maintenance and state sync',async t=>{
  const dir=directory(t),me=client();
  const nested=depth=>'{"nested":'+'['.repeat(depth-1)+'42'+']'.repeat(depth-1)+'}';
  let actor;
  await serve(dir,async()=>{
    await me.request('register',{handle:'prefdepth',password:random()});
    actor=(await me.state()).me;
    await me.request('prefs',JSON.parse(nested(1200)));
  });
  const prefs=path.join(dir,`prefs-${actor}.json`);
  fs.writeFileSync(prefs,nested(10000));
  maintain(dir,['-migrate-check']);
  await serve(dir,async()=>{
    let value=(await me.state()).prefs.nested;
    for(let i=1;i<10000;i++){assert.equal(value.length,1);value=value[0]}
    assert.equal(value,42);
  });
  fs.writeFileSync(prefs,nested(10001));
  maintain(dir,['-migrate-check'],/读取个人设置失败: prefs-/);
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

test('public host and origin checks preserve secure cookies',async t=>{
  const host='chat.example.test';
  function withOrigin(origin,body){
    const headers={Host:host,Origin:origin};
    if(body)Object.assign(headers,{'X-MyChat-Client':'1','Content-Type':'application/json'});
    return new Promise((resolve,reject)=>{
      const req=http.request(url+(body?'api/register':''),{headers,method:body?'POST':'GET'},res=>{
        res.resume();
        resolve(res);
      });
      req.on('error',reject);
      req.end(body&&JSON.stringify(body));
    });
  }
  await serve(directory(t),async()=>{
    assert.equal((await fetch(url)).status,403);
    assert.equal((await withOrigin('https://wrong.example')).statusCode,403);
    const origin='https://'+host;
    assert.equal((await withOrigin(origin)).statusCode,200);
    const registered=await withOrigin(origin,{handle:'publichost',password:random()});
    assert.equal(registered.statusCode,200);
    assert.match(registered.headers['strict-transport-security'],/max-age=31536000/);
    const [cookie]=registered.headers['set-cookie'];
    assert.match(cookie,/^__Host-mychat=/);
    assert.match(cookie,/;\s*secure\b/i);
    assert.match(cookie,/;\s*httponly\b/i);
    assert.match(cookie,/;\s*samesite=strict\b/i);
  },{host});
});

test('relay requires the accepted devices and the exact origin',async t=>{
  await serve(directory(t),async()=>{
    const a=client(),b=client(),other=client(),guest=client();
    const login={handle:'relaybob',password:random()};
    await a.request('register',{handle:'relayalice',password:random()});
    await b.request('register',login);
    await guest.request('register',{handle:'relayguest',password:random()});
    await other.request('login',login);
    const {me:alice}=await a.request('state?callable=1');
    const {me:bob}=await b.request('state?callable=1');
    await b.request('friend',{id:'relayalice'});
    await a.request('answerFriend',{id:bob,enabled:true});
    const devices=(await b.request('devices',{})).items;
    assert.equal(devices.length,2);
    const otherDevice=devices.find(d=>!d.current);
    await guest.request('signoutDevice',{id:otherDevice.id},400);

    const call='reviewcall';
    await a.request('signal',{to:bob,call,type:'invite'});
    await b.request('signal',{to:alice,call,type:'accept'});
    await other.request('signal',{to:alice,call,type:'relay'},400);
    await a.request('signal',{to:bob,call,type:'relay'});
    const origin=new URL(url).origin;
    const endpoint=`ws://127.0.0.1:${port}/api/relay?call=${call}`;
    const sockets=[];
    function connect(who,from){
      const headers={Cookie:who.cookie};
      if(from)headers.Origin=from;
      const socket=new WebSocket(endpoint,{headers});
      socket.binaryType='arraybuffer';
      sockets.push(socket);
      return socket;
    }
    const event=async(socket,type)=>(await once(socket,type,{signal:AbortSignal.timeout(5000)}))[0];
    const opened=socket=>Promise.race([event(socket,'open').then(()=>true),event(socket,'error').then(()=>false)]);
    try{
      for(const [who,from] of [[a,undefined],[a,'https://wrong.example'],[guest,origin],[other,origin]])
        assert.equal(await opened(connect(who,from)),false);
      const left=connect(a,origin),right=connect(b,origin);
      assert.deepEqual(await Promise.all([opened(left),opened(right)]),[true,true]);
      assert.equal(await opened(connect(a,origin)),false);
      const packet=randomBytes(123),message=event(right,'message');
      left.send(packet);
      assert.deepEqual(Buffer.from((await message).data),packet);
      const closed=event(right,'close');
      await a.request('signal',{to:bob,call,type:'end'});
      await closed;
    }finally{
      for(const socket of sockets)socket.close();
    }
    await b.request('signoutDevice',{id:otherDevice.id});
    await other.request('state',undefined,401);
  });
});
