'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,spawnSync}=require('node:child_process');
const {once}=require('node:events');
const {createHmac,pbkdf2Sync,randomBytes,randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const http=require('node:http');
const net=require('node:net');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');

const binary=path.resolve('build','cloud-local'+(process.platform==='win32'?'.exe':''));
const legacyBinary=process.env.MYCHAT_LEGACY_BIN;
const port=18791,url=`http://127.0.0.1:${port}/`;
const env={...process.env,PORT:String(port),MYCHAT_HOST:'',MYCHAT_DOWNLOADS:'',MYCHAT_SNAPSHOT:'',MYCHAT_BIND_ALL:'',
  MYCHAT_ADMIN_USER_IDS:''};
const random=()=>randomBytes(24).toString('base64url');
function directory(t,base=os.tmpdir()){
  const dir=fs.mkdtempSync(path.join(base,'mychat-test-'));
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
async function serve(dir,run,{snapshot=false,executable=binary,host='',downloads='',bindAll='',adminIds=''}={}){
  const temp=snapshot?fs.mkdtempSync(path.join(os.tmpdir(),'mychat-test-snapshot-')):null;
  const server=spawn(executable,['-data',dir],{
    env:{...env,MYCHAT_HOST:host,MYCHAT_DOWNLOADS:downloads,MYCHAT_SNAPSHOT:snapshot?'1':'',MYCHAT_BIND_ALL:bindAll,
      MYCHAT_ADMIN_USER_IDS:adminIds,...(temp?{TMP:temp,TEMP:temp,TMPDIR:temp}:{})},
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
    if(temp)fs.rmSync(temp,{recursive:true,force:true});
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

test('container network access requires an explicit bind opt-in',async t=>{
  const interfaces=Object.values(os.networkInterfaces()).flat().filter(a=>a?.family==='IPv4'&&!a.internal);
  const iface=interfaces.find(a=>!a.address.startsWith('169.254.'))??interfaces[0];
  if(!iface)return t.skip('No non-loopback IPv4 interface');
  const linkLocal=iface.address.startsWith('169.254.');
  // Link-local traffic can be intercepted even for this machine's own IP.
  // A wildcard listener must reserve that address; a loopback listener must not.
  async function bindInterface(){
    const probe=net.createServer(socket=>socket.destroy());
    try{
      probe.listen(port,iface.address);
      await once(probe,'listening');
    }finally{
      if(probe.listening)await new Promise(resolve=>probe.close(resolve));
    }
  }
  const health=()=>fetch(`http://${iface.address}:${port}/healthz`,{signal:AbortSignal.timeout(3000)});
  const dir=directory(t),host='chat.example.test';
  await serve(dir,async()=>{
    if(linkLocal)return bindInterface();
    await assert.rejects(health(),error=>error.cause?.code==='ECONNREFUSED');
  },{host});
  await serve(dir,async()=>{
    if(linkLocal)return assert.rejects(bindInterface(),{code:'EADDRINUSE'});
    const response=await health();
    assert.equal(response.status,200);
    assert.equal((await response.json()).status,'ok');
  },{host,bindAll:'1'});
});

test('invalid bind configuration fails startup with a clear error',t=>{
  const result=spawnSync(binary,['-data',directory(t)],{
    env:{...env,MYCHAT_BIND_ALL:'true'},encoding:'utf8',timeout:5000
  });
  if(result.error)throw result.error;
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/MYCHAT_BIND_ALL/);
});

test('admin allowlist, private metrics and reversible account controls',async t=>{
  const dir=directory(t),admin=client(),user=client(),device=client(),guest=client();
  const operator={handle:'operator',password:random()},member={handle:'member',password:random()};
  let adminId,userId;
  await serve(dir,async()=>{
    await guest.request('admin/status',undefined,404);
    assert.equal((await fetch(url+'admin/')).status,404);
    await admin.request('register',operator);
    await user.request('register',member);
    await device.request('login',member);
    const adminState=await admin.state(),userState=await user.state();
    adminId=adminState.me;
    userId=userState.me;
    const chat=userState.chats.find(item=>item.members.length===1).id;
    const content='attachment fixture';
    const upload=new FormData();
    upload.append('file',new Blob([content],{type:'text/plain'}),'private-fixture.txt');
    const attached=await user.request('upload',upload);
    await user.request('send',{chat,text:'private fixture text'});
    await user.request('send',{chat,kind:'file',file:attached.id});
    await user.request('send',{chat,kind:'file',file:attached.id});
  });
  const invalid=spawnSync(binary,['-data',dir],{
    env:{...env,MYCHAT_ADMIN_USER_IDS:operator.handle},encoding:'utf8',timeout:5000
  });
  if(invalid.error)throw invalid.error;
  assert.equal(invalid.status,1,invalid.stderr);
  assert.match(invalid.stderr,/MYCHAT_ADMIN_USER_IDS/);

  await serve(dir,async()=>{
    const manage=(id,action,status=200)=>admin.request('admin/users/action',{id,action},status);
    await guest.request('admin/status',undefined,401);
    assert.equal((await fetch(url+'admin/')).status,401);
    for(const endpoint of ['status','users'])await user.request(`admin/${endpoint}`,undefined,403);
    await user.request('admin/users/action',{id:adminId,action:'disable'},403);
    assert.equal((await fetch(url+'admin/admin.js',{headers:{cookie:user.cookie}})).status,403);
    const page=await fetch(url+'admin/',{headers:{cookie:admin.cookie}});
    assert.equal(page.status,200);
    assert.equal(page.headers.get('cache-control'),'no-store');
    assert.match(await page.text(),/\/admin\/admin\.js/);
    const status=await admin.request('admin/status');
    assert.equal(status.status,'ok');
    assert.ok(status.runtime.uptimeSeconds>0);
    assert.ok(status.runtime.cpuPercent>=0&&status.runtime.cpuPercent<=100);
    assert.ok(status.runtime.workingSetBytes>0&&status.runtime.diskTotalBytes>0);
    assert.ok(status.traffic.completedRequests>0&&status.traffic.averageRequestMs>=0);
    assert.equal(status.application.accounts,2);
    assert.equal(status.application.messages,3);
    assert.equal(status.application.messagesWithAttachments,2);
    assert.deepEqual(status.application.messagesByType,{text:1,file:2});
    assert.equal(status.application.attachments,1);
    assert.equal(status.application.attachmentBytes,18);
    assert.deepEqual(status.application.attachmentsByType,{file:{count:1,bytes:18}});
    assert.doesNotMatch(JSON.stringify(status),/private.fixture/);
    const before=(await admin.request('admin/users')).find(item=>item.id===userId);
    assert.deepEqual(before,{id:userId,handle:'member',name:'member',blocked:false,administrator:false,online:false,activeSessions:2});
    await manage(adminId,'disable',403);
    await manage('missing','disable',404);
    await manage(userId,'delete',400);
    assert.equal((await manage(userId,'signout')).activeSessions,0);
    await user.request('state',undefined,401);
    await device.request('state',undefined,401);
    await user.request('login',member);
    const disabled=await manage(userId,'disable');
    assert.equal(disabled.blocked,true);
    assert.equal(disabled.activeSessions,0);
    await user.request('state',undefined,401);
    await user.request('login',member,401);
  },{adminIds:adminId});

  await serve(dir,async()=>{
    const current=(await admin.request('admin/users')).find(item=>item.id===userId);
    assert.equal(current.blocked,true);
    await user.request('login',member,401);
    const enabled=await admin.request('admin/users/action',{id:userId,action:'enable'});
    assert.equal(enabled.blocked,false);
    await user.request('state',undefined,401);
    await user.request('login',member);
    assert.equal((await user.state()).me,userId);
  },{adminIds:adminId});
});

test('admin reports stopped database writes until the snapshot server is restarted',async t=>{
  const dir=directory(t),admin=client();
  let adminId,chat;
  await serve(dir,async()=>{
    await admin.request('register',{handle:'snapshot_admin',password:random()});
    const state=await admin.state();
    adminId=state.me;
    chat=state.chats.find(item=>item.members.length===1).id;
  });
  const mirror=path.join(dir,'mychat.sqlite'),backup=path.join(dir,'stored.sqlite');
  await serve(dir,async()=>{
    assert.equal((await admin.request('admin/status')).status,'ok');
    fs.renameSync(mirror,backup);
    fs.mkdirSync(mirror);
    try{
      await admin.request('send',{chat,text:'snapshot cannot replace a directory'},500);
    }finally{
      fs.rmdirSync(mirror);
      fs.renameSync(backup,mirror);
    }
    await admin.request('send',{chat,text:'restoring the destination does not reopen SQLite'},500);
    assert.equal((await admin.state()).me,adminId);
    assert.equal((await admin.request('admin/status')).status,'storage-write-stopped');
  },{snapshot:true,adminIds:adminId});
  await serve(dir,async()=>{
    assert.equal((await admin.request('admin/status')).status,'ok');
    await admin.request('send',{chat,text:'restart has reopened SQLite'});
  },{snapshot:true,adminIds:adminId});
});

test('admin disk capacity follows a data-directory link across filesystems',async t=>{
  const local=directory(t),other=process.platform==='win32'?path.resolve('build'):'/dev/shm';
  if(!fs.existsSync(other))return t.skip('No second test filesystem');
  const volumeBytes=dir=>{
    const {bsize,blocks}=fs.statfsSync(dir);
    return bsize*blocks;
  };
  if(volumeBytes(local)===volumeBytes(other))return t.skip('Test filesystems have the same capacity');

  const target=directory(t,other);
  const link=path.join(local,'linked');
  fs.symlinkSync(target,link,process.platform==='win32'?'junction':'dir');
  const dir=path.join(link,'instance'),admin=client();
  let adminId;
  await serve(dir,async()=>{
    await admin.request('register',{handle:'volume_admin',password:random()});
    adminId=(await admin.state()).me;
  });
  await serve(dir,async()=>{
    const {runtime}=await admin.request('admin/status');
    assert.equal(runtime.diskTotalBytes,volumeBytes(path.join(target,'instance')));
    assert.ok(runtime.diskAvailableBytes>=0&&runtime.diskAvailableBytes<=runtime.diskTotalBytes);
  },{adminIds:adminId});
});

test('push notices ignore admin tabs and open or focus a chat tab',async t=>{
  await serve(directory(t),async()=>{
    const handler=new Map(),events=[];
    let tabs=[{url:url+'admin/',focused:true,focus:()=>events.push('focused admin')}];
    const response=await fetch(url+'notify-worker.js');
    assert.equal(response.status,200);
    vm.runInNewContext(await response.text(),{URL,self:{
      location:{href:url+'notify-worker.js?lang=en'},
      addEventListener:(name,fn)=>handler.set(name,fn),
      clients:{matchAll:async()=>tabs,openWindow:value=>events.push(`opened ${value}`)},
      registration:{showNotification:(_,options)=>events.push(options.body)}
    }});
    const dispatch=async name=>{
      let done;
      handler.get(name)({waitUntil:value=>{done=value},notification:{close(){}}});
      await done;
    };
    await dispatch('push');
    await dispatch('notificationclick');
    assert.deepEqual(events,['You have a new message. Open MyChat to read it.','opened /']);
    tabs.push({url:url+'index.html?from=push',focused:true,focus:()=>events.push('focused chat')});
    await dispatch('push');
    await dispatch('notificationclick');
    assert.deepEqual(events,['You have a new message. Open MyChat to read it.','opened /','focused chat']);
  });
});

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
    assert.deepEqual(release,{server:'1.7.0',macOS:'1.7.0',windows:'1.7.0'});
    assert.deepEqual(await (await fetch(url+'healthz')).json(),{status:'ok',version:release.server});
    assert.match(await (await fetch(url)).text(),/<meta name="mychat-version" content="1\.7\.0">/);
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
    assert.equal(partial.headers.get('content-security-policy'),"default-src 'none'; sandbox");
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

test('existing SQLite sessions and messages survive a server upgrade and rollback',{skip:!legacyBinary},async t=>{
  const dir=directory(t),me=client(),login={handle:'roundtrip',password:random()};
  let chat;
  await serve(dir,async()=>{
    await me.request('register',login);
    chat=(await me.state()).chats.find(c=>c.members.length===1).id;
    await me.request('send',{chat,text:'before'});
  },{executable:legacyBinary});
  await serve(dir,async()=>{
    assert.equal((await me.state()).chats.find(c=>c.id===chat).messages.at(-1).text,'before');
    await me.request('send',{chat,text:'after'});
  });
  await serve(dir,async()=>{
    assert.deepEqual((await me.state()).chats.find(c=>c.id===chat).messages.slice(-2).map(m=>m.text),['before','after']);
    await me.request('send',{chat,text:'rollback'});
  },{executable:legacyBinary});
  await serve(dir,async()=>{
    assert.equal((await me.state()).chats.find(c=>c.id===chat).messages.at(-1).text,'rollback');
  });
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

test('edits preserve send deduplication, merged forwards snapshot content, tasks are private and durable',async t=>{
  const dir=directory(t),a=client(),b=client();
  let chat,id,task,actor;
  await serve(dir,async()=>{
    await a.request('register',{handle:'editora',password:random()});
    await b.request('register',{handle:'editorb',password:random()});
    const state=await a.state();
    actor=state.me;
    await a.request('friend',{id:'editorb'});
    ({id:chat}=await b.request('answerFriend',{id:actor,enabled:true}));
    const original={actor,chat,id:randomUUID(),text:'old'};
    ({id}=await a.request('send',original));
    await b.request('editMessage',{chat,id,text:'forbidden'},403);
    await a.request('editMessage',{chat,id,text:'new'});
    await a.request('editMessage',{chat,id,text:'stale'},409);
    assert.equal((await a.request('send',original)).id,id);
    const forwarded=await a.request('forwardBatch',{chat,id:state.chats[0].id,ids:[id],merge:true});
    assert.equal(forwarded.count,1);
    const due=Date.now()+3600000;
    ({id:task}=await a.request('remind',{chat,id,due}));
    await b.request('cancelTask',{id:task},404);
    await a.request('schedule',{chat,text:'past',due:1},400);
    const cancelled=await a.request('schedule',{chat,text:'cancelled',due});
    await a.request('cancelTask',cancelled);
    await a.request('schedule',{chat,text:'later',due:Date.now()+1000});
    assert.deepEqual((await b.state()).messageTasks,[]);
  });
  await serve(dir,async()=>{
    let state;
    for(let i=0;i<35;i++){
      state=await a.state();
      if(state.messageTasks.length===1)break;
      await new Promise(r=>setTimeout(r,200));
    }
    assert.deepEqual(state.messageTasks.map(t=>t.id),[task]);
    const sent=state.chats.find(c=>c.id===chat).messages;
    assert.deepEqual(sent.map(m=>m.text),['new','later']);
    assert.equal(sent[0].revisions[0].text,'old');
    const bundle=state.chats.find(c=>c.id!==chat).messages[0].bundle;
    assert.equal(bundle[0].text,'new');assert.equal(bundle[0].revisions,undefined);
    await a.request('revoke',{chat,id});
    assert.equal((await b.state()).chats.find(c=>c.id===chat).messages[0].revisions,undefined);
  });
});

test('multiple quotes validate every reference, including on outbox retries',async t=>{
  await serve(directory(t),async()=>{
    const a=client(),b=client();
    await a.request('register',{handle:'quotesa',password:random()});
    await b.request('register',{handle:'quotesb',password:random()});
    const {me:actor,chats}=await a.state();
    await a.request('friend',{id:'quotesb'});
    const {id:chat}=await b.request('answerFriend',{id:actor,enabled:true});
    const {id:other}=await a.request('send',{chat:chats[0].id,text:'private'});
    const {id:reply}=await a.request('send',{chat,text:'first'});
    const {id:next}=await b.request('send',{chat,text:'second'});
    const data={actor,id:randomUUID(),chat,reply,alsoReply:[next],text:'both'};
    for(const alsoReply of [[other],[reply],[null],Array(30).fill(next)])
      await a.request('send',{...data,alsoReply},400);
    const sent=await a.request('send',data);
    await a.request('send',{...data,alsoReply:[]},400);
    await b.request('revoke',{chat,id:next});
    assert.deepEqual(await a.request('send',data),sent);
    await a.request('send',{...data,id:randomUUID()},400);
    const messages=(await b.state()).chats.find(c=>c.id===chat).messages;
    assert.equal(messages.length,3);
    assert.deepEqual(messages.at(-1).alsoReply,[next]);
  });
});

test('disappearing messages wait for original readers, respect privacy and expire across restarts',async t=>{
  const dir=directory(t),a=client(),b=client(),c=client(),d=client();
  let group,deadline;
  await serve(dir,async()=>{
    await a.request('register',{handle:'author',password:random()});
    const actor=(await a.state()).me,peers=[];
    for(const [peer,handle] of [[b,'reader'],[c,'second'],[d,'later']]){
      await peer.request('register',{handle,password:random()});
      const uid=(await peer.state()).me;
      peers.push(uid);
      if(peer===b){
        await b.request('privacy',{actor:uid,presence:'hidden',strangers:'deny'});
        await a.request('friend',{id:handle},400);
        await b.request('privacy',{actor:uid,presence:'hidden',strangers:'silent'});
      }
      await a.request('friend',{id:handle,text:'hello'});
      if(peer===b)assert.equal((await b.state()).requests[0].verification,'');
      await peer.request('answerFriend',{id:actor,enabled:true});
    }
    assert.equal((await a.state()).users.find(u=>u.id===peers[0]).online,false);
    group=(await a.request('chat',{members:peers.slice(0,2),name:'private'})).id;
    const payload={actor,id:randomUUID(),chat:group,text:'burn',burnAfterRead:10};
    await a.request('send',{...payload,destroyAfter:10},400);
    const {id}=await a.request('send',payload);
    await a.request('send',{...payload,burnAfterRead:20},400);
    await a.request('forwardBatch',{chat:group,id:group,ids:[id]},400);
    await a.request('edit',{chat:group,add:[peers[2]]});
    const read=async peer=>(await peer.state()).chats.find(c=>c.id===group).messages[0];
    assert.equal((await read(d)).text,'');
    const ack=async(peer,actor)=>peer.request('ack',{actor,acks:[{chat:group,read:1,delivered:1}]});
    await b.request('readPrivacy',{enabled:true});
    await ack(b,peers[0]);
    assert.equal((await read(a)).expiresAt,undefined);
    const before=Date.now();
    await ack(c,peers[1]);
    deadline=(await read(a)).expiresAt;
    assert.ok(deadline>=before+10000&&deadline<=Date.now()+10000);
    await a.request('send',{chat:group,text:'timer',destroyAfter:10});
    const {messages}= (await a.state()).chats.find(c=>c.id===group);
    assert.equal(messages[1].expiresAt-messages[1].at,10000);
    deadline=Math.max(deadline,messages[1].expiresAt);
  });
  await serve(dir,async()=>{
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now()+50)));
    const {messages}=(await b.state()).chats.find(c=>c.id===group);
    assert.equal(messages.length,2);
    assert.ok(messages.every(m=>m.revoked&&m.expired&&!m.text));
  });
});

test('personal export is scoped; deletion can be cancelled, then purges data after seven days',async t=>{
  const dir=directory(t),a=client(),b=client(),other=client();
  const account={handle:'departing',password:random()};
  let actor,chat,file;
  await serve(dir,async()=>{
    await a.request('register',account);
    actor=(await a.state()).me;
    await other.request('login',account);
    await b.request('register',{handle:'remaining',password:random()});
    await a.request('friend',{id:'remaining'});
    chat=(await b.request('answerFriend',{id:actor,enabled:true})).id;
    await a.request('send',{chat,text:'owned'});
    await b.request('send',{chat,text:'peer'});
    await b.request('send',{chat,text:'awaiting deleted reader',burnAfterRead:60});
    await a.request('send',{chat,text:'ephemeral',burnAfterRead:60});
    const upload=new FormData();
    upload.append('file',new Blob(['sample'],{type:'text/plain'}),'delete.txt');
    file=(await a.request('upload',upload)).id;
    await a.request('send',{chat,file,kind:'file'});
    await a.request('post',{text:'removed post'});
    await a.request('prefs',{draft:{[chat]:'draft'}});
    const auth={actor,password:account.password};
    await a.request('exportData',{actor,password:random()},400);
    const data=await a.request('exportData',auth);
    assert.deepEqual(data.chats.find(c=>c.id===chat).messages.map(m=>m.text),['owned','']);
    assert.equal(JSON.parse(data.preferencesJson).draft[chat],'draft');
    assert.equal(data.files[0].id,file);
    assert.ok(!JSON.stringify(data).includes(account.password));
    const time=Date.now(),grace=7*86400000;
    const result=await a.request('deleteAccount',auth);
    assert.ok(result.deleteAfter>=time+grace&&result.deleteAfter<=Date.now()+grace);
    assert.deepEqual(await a.state(),result);
    await other.request('state',undefined,401);
    await a.request('send',{chat,text:'blocked'},403);
    await a.request('cancelDeletion',{password:random()},400);
    await a.request('cancelDeletion',auth);
    assert.equal((await a.state()).me,actor);
    await a.request('deleteAccount',auth);
  });
  const db=new DatabaseSync(path.join(dir,'mychat.sqlite'));
  try{
    const doc=JSON.parse(Buffer.from(db.prepare('SELECT document FROM app_state').get().document));
    doc.deleteAfter[actor]=Date.now()-1;
    db.prepare('UPDATE app_state SET document=?').run(Buffer.from(JSON.stringify(doc)));
  }finally{db.close()}
  await serve(dir,async()=>{
    await a.request('login',account,401);
    const state=await b.state();
    assert.equal(state.posts.length,0);
    const messages=state.chats.find(c=>c.id===chat).messages;
    assert.equal(messages[1].text,'peer');
    assert.ok(messages[2].expired&&!messages[2].text);
    assert.ok(messages.filter(m=>m.from===actor).every(m=>m.expired&&!m.text&&!m.file));
    await b.request('send',{chat,text:'no longer deliverable'},400);
    assert.ok(!fs.existsSync(path.join(dir,'files',file)));
    assert.ok(!fs.existsSync(path.join(dir,`prefs-${actor}.json`)));
  });
});

test('automatic expiry respects author, preserves sequence and sends a tombstone in deltas',async t=>{
  await serve(directory(t),async()=>{
    const a=client();
    await a.request('register',{handle:'expireme',password:random()});
    const chat=(await a.state()).chats[0].id;
    await a.request('retention',{chat,seconds:-1},400);
    await a.request('retention',{chat,seconds:10});
    const {id}=await a.request('send',{chat,text:'temporary'});
    await a.request('editMessage',{chat,id,text:'changed'});
    await a.request('retention',{chat,seconds:0});
    await a.request('send',{chat,text:'permanent'});
    const {version,epoch,chats}=await a.state();
    assert.equal(chats[0].messages[0].expiresAt-chats[0].messages[0].at,10000);
    let delta;
    for(let i=0;i<36;i++){
      await new Promise(r=>setTimeout(r,500));
      delta=await a.request(`state?since=${version-1}&epoch=${epoch}`);
      if(delta.chats[0].messages.some(m=>m.expired))break;
    }
    assert.equal(delta.chats[0].deltaCount,2);
    const removed=delta.chats[0].messages.find(m=>m.id===id);
    assert.ok(removed?.revoked&&removed.expired);
    assert.equal(removed.text,'');assert.equal(removed.revisions,undefined);
    assert.equal((await a.state()).chats[0].messages[1].text,'permanent');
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
