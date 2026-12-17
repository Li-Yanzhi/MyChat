'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const live=process.env.TEST_URL,port='18771',url=live||'http://127.0.0.1:'+port+'/';
const prefix='pts'+crypto.randomBytes(6).toString('hex');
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
  await post(p,'register',{name,handle:p.handle,password:crypto.randomBytes(24).toString('hex')});
  p.uid=(await (await p.request.get(url+'api/state')).json()).me;
  return p;
}
const act=(p,id)=>p.click('#modal [data-do='+id+']');
const close=p=>act(p,'dismiss');
const ok=p=>act(p,'ok');
const choose=(p,name)=>p.locator('#list .row').filter({hasText:name}).first().click();
const waitBalance=(p,n)=>p.waitForFunction(v=>db?.wallet?.balance===v,n);
const card=(p,k)=>p.locator('.pointCard.pt-'+k).last();
async function send(p,k,amount,note,count=0){
  const gift=['red','lucky'].includes(k);
  if(gift)await p.click('#toolbar [data-do=redPacket]');
  else{
    await p.click('#toolbar [data-do=payment]');
    await p.click('#pop [data-do='+(k==='transfer'?k:'requestPoints')+']');
  }
  if(k==='lucky')await p.click('[value=lucky]');
  if(count)await p.fill('#pointCount',String(count));
  await p.fill('#pointAmount',String(amount));
  await p.fill('#pointNote',note);
  await ok(p);
  await p.waitForSelector('.pointConfirmDialog');
  await ok(p);
  await p.locator('#shade').waitFor({state:'hidden'});
  await card(p,k).waitFor();
}
async function snap(p,name){
  if(!live)await p.screenshot({path:'build/points-'+name+'.png'});
}
async function main(){
  if(!live){
    tmp=fs.mkdtempSync('build/points-test-');
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true});
  const a=await account('a','小满',1120),b=await account('b','小南',390),c=await account('c','小北',950);
  for(const p of [b,c]){
    await post(a,'friend',{id:p.handle});
    await post(p,'answerFriend',{id:a.uid,enabled:true});
  }
  await post(a,'chat',{members:[b.uid,c.uid],name:'周末小队'});
  await Promise.all(pages.map(p=>p.goto(url)));
  await choose(a,'小南');await choose(b,'小满');
  await send(a,'transfer',88,'上次的咖啡');
  await card(b,'transfer').click();
  await ok(b);
  await waitBalance(a,912);await waitBalance(b,1088);
  await b.locator('#modal .pointReceipt').filter({hasText:'已领取'}).waitFor();
  await close(b);
  console.log('PASS transfer and confirmation');
  await send(a,'request',32,'午餐');
  await card(b,'request').click();
  assert.equal(await b.evaluate(()=>db.wallet.balance),1088);
  await ok(b);
  await waitBalance(a,944);await waitBalance(b,1056);
  await b.locator('#modal .pointReceipt').filter({hasText:'已支付'}).waitFor();
  await close(b);
  console.log('PASS request, no debit before explicit payment');
  await send(a,'red',66,'好事连连');
  await card(b,'red').click();
  await b.waitForSelector('.openGift');
  await snap(b,'gift');
  await b.click('.openGift');
  await waitBalance(b,1122);await waitBalance(a,878);
  await b.locator('#modal .pointReceipt').filter({hasText:'已领取'}).waitFor();
  await close(b);await snap(a,'conversation');
  await a.click('#rail [data-do=wallet]');
  await a.waitForSelector('#pointBalance');
  await snap(a,'wallet');
  assert.equal(await a.locator('#pointBalance').textContent(),'878');
  await close(a);
  console.log('PASS direct red packet, wallet and ledger');
  await b.click('#back');
  await Promise.all(pages.map(p=>choose(p,'周末小队')));
  await send(a,'red',5,'人人有份',2);
  for(const p of [b,c]){
    await card(p,'red').click();await p.click('.openGift');
    await p.locator('#modal .pointReceipt').filter({hasText:'已领取'}).waitFor();
    await close(p);
  }
  await waitBalance(a,868);await waitBalance(b,1127);await waitBalance(c,1005);
  await send(a,'lucky',89,'周末快乐！',2);
  await Promise.all([b,c].map(async p=>{
    await card(p,'lucky').click();await p.click('.openGift');
    await p.locator('#modal .pointReceipt').filter({hasText:'已领取'}).waitFor();
  }));
  await waitBalance(a,779);
  await card(a,'lucky').click();
  await a.waitForSelector('#modal .ledgerRow');
  await a.locator('#modal').filter({hasText:'手气最佳'}).waitFor();
  await snap(a,'lucky');
  const balances=await Promise.all(pages.map(p=>p.evaluate(()=>db.wallet.balance)));
  assert.equal(balances.reduce((x,y)=>x+y),3000);
  await a.reload();await waitBalance(a,779);
  assert.deepEqual(errors,[]);
  console.log('PASS group equal and random split, simultaneous claims, totals and reload');
  if(live)for(const p of pages)await post(p,'logout',{});
}
main().catch(async err=>{
  console.error(err,errors);process.exitCode=1;
  for(const p of pages)console.error(await p.evaluate(()=>[document.querySelector('#heading')?.innerText,document.querySelector('#modal')?.innerText?.slice(0,150),document.querySelector('#toast')?.textContent]).catch(()=>null));
}).finally(async()=>{
  await browser?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
