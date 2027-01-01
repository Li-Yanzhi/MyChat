'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');

const binary=path.resolve(process.env.MYCHAT_ADMIN_TEST_BIN||`build/cloud-local${process.platform==='win32'?'.exe':''}`);
const port=18797,base=`http://127.0.0.1:${port}`;

async function serve(dir,adminId,run){
  const server=spawn(binary,['-data',dir],{stdio:['ignore','pipe','inherit'],env:{...process.env,PORT:String(port),
    MYCHAT_ADMIN_USER_IDS:adminId,MYCHAT_HOST:'',MYCHAT_SNAPSHOT:'',MYCHAT_BIND_ALL:'',MYCHAT_DOWNLOADS:''}});
  const closed=once(server,'close');
  try{
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Server startup timed out')),10000);
      server.stdout.on('data',data=>{if(data.includes('MyChat ready')){clearTimeout(timer);resolve()}});
      closed.then(([code])=>{clearTimeout(timer);reject(new Error('Server exited: '+code))},reject);
    });
    await run();
  }finally{
    server.kill();
    await closed;
  }
}

function client(handle){
  const credentials={handle,password:randomUUID()};
  let cookie='';
  async function request(route,body,status=200){
    const form=body instanceof FormData;
    const response=await fetch(`${base}/api/${route}`,{method:body===undefined?'GET':'POST',
      headers:{cookie,'X-MyChat-Client':'1',...(form?{}:{'Content-Type':'application/json'})},
      body:form?body:JSON.stringify(body)});
    const data=await response.json();
    assert.equal(response.status,status,`${route}: ${data.error||response.status}`);
    if(response.headers.has('set-cookie'))cookie=response.headers.get('set-cookie').split(';')[0];
    return data;
  }
  return {request,credentials,register:async()=>{
    await request('register',credentials);
    return (await request('state')).me;
  }};
}

test('administration: persisted policies, limited invitations, delegated access, audit and monitoring',async t=>{
  const dir=fs.mkdtempSync(path.resolve('build','admin17-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=client('root17'),monitor=client('observer17'),moderator=client('moderator17'),member=client('member17');
  const guest=client('guest17'),admin=(path,body,status)=>root.request('admin/'+path,body,status);
  let rootId,observerId,moderatorId,memberId,code,firstSample;
  await serve(dir,'',async()=>{
    rootId=await root.register();
    observerId=await monitor.register();
    moderatorId=await moderator.register();
    memberId=await member.register();
    await guest.request('admin/settings',undefined,404);
  });
  await serve(dir,rootId,async()=>{
    await t.test('authorization follows roles and protects privileged accounts',async()=>{
      await guest.request('admin/settings',undefined,401);
      await member.request('admin/history',undefined,403);
      await admin('users/access',{id:memberId,role:'admin'},400);
      await admin('users/access',{id:rootId,role:'user'},403);
      await admin('users/access',{id:observerId,role:'monitor'});
      await admin('users/access',{id:moderatorId,role:'moderator'});
      assert.equal((await monitor.request('admin/status')).role,'monitor');
      await monitor.request('admin/users',undefined,403);
      await monitor.request('admin/users/action',{id:memberId,action:'disable'},403);
      await moderator.request('admin/users/action',{id:observerId,action:'disable'},403);
      await moderator.request('admin/users/access',{id:memberId,role:'monitor'},403);
      await moderator.request('admin/users/action',{id:memberId,action:'signout'});
      await member.request('state',undefined,401);
      await member.request('login',member.credentials);
      await moderator.request('admin/settings',{maintenance:true},403);
      await moderator.request('admin/audit',undefined,403);
    });
    await t.test('effective quota counts committed files and an explicit zero overrides the default',async()=>{
      function upload(){
        const form=new FormData();
        form.append('file',new Blob(['hello']),'test.txt');
        return form;
      }
      assert.equal((await admin('settings')).defaultQuotaBytes,50*1024*1024);
      await admin('settings',{defaultQuotaBytes:5});
      await member.request('upload',upload());
      await member.request('upload',upload(),413);
      const access=(await admin('access')).find(item=>item.id===memberId);
      assert.deepEqual(access,{id:memberId,role:'user',quotaBytes:5,usedBytes:5,inheritQuota:true});
      await admin('users/access',{id:memberId,quotaBytes:-1},400);
      await admin('users/access',{id:memberId,quotaBytes:0});
      await member.request('upload',upload());
      await admin('users/access',{id:memberId,inheritQuota:true});
      await member.request('upload',upload(),413);
    });
    await t.test('only creation returns the code, and closed registration wins over invitations',async()=>{
      await admin('settings',{registrationEnabled:false,inviteRequired:true});
      await admin('invitations',{uses:0,hours:6},400);
      const issued=await admin('invitations',{uses:1,hours:24});
      await guest.request('register',{...guest.credentials,inviteCode:issued.code},403);
      await admin('settings',{registrationEnabled:true});
      await guest.request('register',guest.credentials,403);
      await admin('invitations/revoke',{id:issued.id});
      await guest.request('register',{...guest.credentials,inviteCode:issued.code},403);
      code=(await admin('invitations',{uses:1,hours:1})).code;
      const [invite]=await admin('invitations');
      assert.ok(!invite.code&&!invite.hash);
      await guest.request('register',{...member.credentials,inviteCode:code},409);
      assert.equal((await admin('invitations'))[0].remaining,1);
    });
    await t.test('maintenance blocks non-administrators, not operators or public notices',async()=>{
      await admin('settings',{diskFreeAlertPercent:101},400);
      await admin('settings',{announcement:'<notice>维护公告',maintenance:true,diskFreeAlertPercent:100});
      const status=await admin('status');
      assert.equal(status.status,'maintenance');
      assert.ok(status.alerts.some(alert=>alert.includes('数据卷')));
      firstSample=(await admin('history'))[0];
      assert.ok(firstSample.workingSetBytes>0);
      await root.request('state');
      await member.request('state',undefined,503);
      await member.request('send',{chat:'bad',text:'message'},503);
      await member.request('login',member.credentials,503);
      await guest.request('register',{...guest.credentials,inviteCode:code},503);
      assert.deepEqual(await guest.request('site'),{registrationEnabled:true,inviteRequired:true,
        announcement:'<notice>维护公告',maintenance:true});
    });
  });
  await serve(dir,'',async()=>{
    await admin('status',undefined,404);
    await root.request('state',undefined,503);
    assert.equal((await guest.request('site')).maintenance,true);
  });
  await serve(dir,rootId,async()=>{
    await member.request('state',undefined,503);
    await root.request('login',root.credentials);
    await admin('settings',{maintenance:false,announcement:''});
    assert.equal((await member.request('state')).me,memberId);
    assert.equal((await admin('access')).find(item=>item.id===memberId).usedBytes,10);
    assert.equal((await monitor.request('admin/history'))[0].sampledAt,firstSample.sampledAt);
    await admin('users/access',{id:observerId,role:'user'});
    await monitor.request('admin/status',undefined,403);
    await guest.request('register',{...guest.credentials,inviteCode:code});
    await guest.request('register',{...guest.credentials,handle:'reuse17',inviteCode:code},403);
    const audit=await admin('audit');
    assert.ok(audit.some(item=>item.actor===moderatorId&&item.action==='signout'&&item.target===memberId));
    assert.equal(audit.filter(item=>item.action==='redeem').length,1);
    assert.ok(!JSON.stringify(audit).includes(code));
    assert.ok(!JSON.stringify(audit).includes('维护公告'));
    assert.equal((await guest.request('site')).announcement,'');
  });
});
