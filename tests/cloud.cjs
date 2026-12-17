const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {strict:assert}=require('node:assert');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const testURL=process.env.TEST_URL;
const port='18761';
const url=testURL||'http://127.0.0.1:'+port+'/';
const login='test'+crypto.randomBytes(6).toString('hex');
const password=crypto.randomBytes(24).toString('hex');
const errors=[];
let server,browser,tmp,downloads='dist';
async function page(width=1150){
 const p=await browser.newPage({viewport:{width,height:806}});
 p.setDefaultTimeout(testURL?60000:12000);
 if(testURL){
   p.on('response',r=>{const u=new URL(r.url());if(u.pathname.startsWith('/api/')&&!u.searchParams.has('since'))console.log(r.status(),u.pathname,Date.now())});
   p.on('requestfailed',r=>console.log('network',new URL(r.url()).pathname,r.failure()?.errorText));
 }p.on('pageerror',err=>errors.push(err.message));
 await p.goto(url,{timeout:75000});await p.waitForSelector('#signin');
 await p.evaluate(async()=>{
   const coast=new Image();coast.src='/art/coast.svg';
   await Promise.all([...document.images,coast].map(i=>i.decode()));
 });await p.waitForLoadState('networkidle');
 return p
}
async function enter(p,username,register=true){
 if(register)await p.click('#signup');
 await p.fill('#handle',username);
 if(register)await p.fill('#displayName',username.slice(-2)+' 测试');
 await p.fill('#password',password);
 await p.click('.authSubmit');
 try{await p.waitForSelector('#app:not([hidden]) #list .row')}catch(err){console.error(await p.locator('body').innerText());throw err}
}
async function main(){
 if(!testURL){
   tmp=fs.mkdtempSync('build/cloud-test-');
   downloads=require('./downloads.cjs')(tmp);
   server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:downloads},stdio:['ignore','pipe','inherit']});
   await once(server.stdout,'data')
 }
 browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});
 const a=await page();await a.screenshot({path:'build/cloud.png'});
 const mobile=await page(390);await mobile.click('#signup');await mobile.screenshot({path:'build/cloud-mobile.png'});
 const links=await a.locator('a[download]').evaluateAll(xs=>xs.map(x=>x.href));
 assert.equal(links.length,5);
 for(const link of (process.env.SKIP_FILES?[]:links)){
   const res=await a.request.get(link,{timeout:60000});assert.equal(res.status(),200);
   const data=await res.body();const file=link.split('/').pop();
   assert.equal(crypto.createHash('sha256').update(data).digest('hex'),crypto.createHash('sha256').update(fs.readFileSync(downloads+'/'+file)).digest('hex'),file);
 }
 console.log(process.env.SKIP_FILES?'PASS landing page':'PASS download checksums and landing page');
 if(process.env.NO_REGISTER)return;
 await enter(a,login+'a');
 const b=await page();await enter(b,login+'b');
 assert.equal(await b.locator('#list .row').count(),1);
 await a.click('[data-do=add]');await a.click('[data-do=addFriend]');await a.fill('#friendID',login+'b');await a.click('#modal [data-do=ok]');
 await b.click('[data-do=accept]');
 await a.locator('#list .row').filter({hasText:'b 测试'}).click();
 await b.locator('#heading').filter({hasText:'a 测试'}).waitFor();
 await a.fill('#compose','云端收发验证');await a.click('#send');
 await b.locator('#body .bubble').filter({hasText:'云端收发验证'}).waitFor();
 await b.click('[data-do=menu]');await b.click('[data-do=logout]');await b.click('#modal [data-do=ok]');
 await b.waitForSelector('#signin');await enter(b,login+'b',false);
 await b.locator('#list .row').filter({hasText:'a 测试'}).click();
 await b.locator('#body .bubble').filter({hasText:'云端收发验证'}).waitFor();
 assert.deepEqual(errors,[]);console.log('PASS register, friend request, messaging, logout, login and history');
}
main().catch(e=>{console.error(e,errors);process.exitCode=1}).finally(async()=>{
 await browser?.close();
 if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
})
