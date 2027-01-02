'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync}=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');

const port='18943',origin=`http://127.0.0.1:${port}`;
const dir=mkdtempSync(join('build','account-security-'));
const server=spawn(process.env.MYCHAT_TEST_BINARY||join('build','cloud-local'),['-data',dir],{
  env:{...process.env,PORT:port,MYCHAT_HOST:'',MYCHAT_SMTP_HOST:'',MYCHAT_ADMIN_USER_IDS:'',MYCHAT_SNAPSHOT:''},
  stdio:['ignore','pipe','inherit']
});
const closed=once(server,'close');
async function request(page,action,data,status=200){
  const response=await page.request.post(`${origin}/api/${action}`,{data,headers:{'X-MyChat-Client':'1'}});
  assert.equal(response.status(),status,action);
  return response.json();
}

async function run(){
  await Promise.race([once(server.stdout,'data'),closed.then(()=>{throw Error('Server failed to start')})]);
  const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_BIN});
  try{
    const context=await browser.newContext({locale:'en-US'});
    const page=await context.newPage(),other=await browser.newPage({userAgent:'Firefox/130'});
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    const login={handle:'securitytest',password:randomUUID()};
    await request(page,'register',login);
    await page.goto(origin);
    await page.waitForSelector('#app:not([hidden])');
    await page.evaluate(()=>actionMap.privacyCenter());
    await page.click('[data-do=accountSecurity]');
    await page.getByText('Email is not configured on this server.').waitFor();
    await request(page,'requestEmailReset',{handle:login.handle,email:'test@example.com'},503);
    await request(page,'autoLock',{seconds:60},400);
    await request(other,'login',login);
    await page.click('#modal [data-do=dismiss]');
    await page.click('#loginAlert');
    await page.getByText('Firefox · Sign in').waitFor();
    const state=await (await page.request.get(origin+'/api/state')).json();
    assert(state.loginAlert&&!JSON.stringify(state).includes('127.0.0.0/24'));
    const ok=()=>page.click('#modal [data-do=ok]');
    await ok();
    await page.waitForSelector('#loginAlert',{state:'hidden'});
    await page.evaluate(()=>window.openAccountSecurity());
    await page.click('#modal [data-do=changePassword]');
    await page.fill('#confirmPass',login.password);
    const password=randomUUID();
    await page.fill('#newPassword',password);
    await ok();
    await page.click('#modal [data-do=autoLock]');
    await request(other,'accountSecurity',{},401);
    await page.selectOption('#lockSeconds','60');
    await page.fill('#confirmPass',password);
    await ok();
    await page.waitForFunction(()=>db.lockSeconds===60);
    await page.click('#modal [data-do=dismiss]');
    await page.waitForSelector('#signin',{timeout:80000});
    await request(page,'activity',{},401);
    await request(page,'login',{handle:login.handle,password});
    await page.goto(origin);
    await page.waitForSelector('#app:not([hidden])');
    await request(page,'deleteAccount',{actor:state.me,password});
    const pending=await context.newPage();
    await pending.goto(origin+'/#chat='+state.chats[0].id);
    await pending.waitForSelector('#cancelPassword');
    await request(page,'activity',{},403);
    assert.deepEqual(errors,[]);
    console.log('PASS email disabled, sign-in alert, session revocation, idle lock, sign-in and deletion grace period');
  }finally{await browser.close()}
}
run().catch(error=>{console.error(error);process.exitCode=1}).finally(async()=>{
  server.kill();await closed;rmSync(dir,{recursive:true,force:true});
});
