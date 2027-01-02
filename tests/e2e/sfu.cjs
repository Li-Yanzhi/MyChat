'use strict';
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const crypto=require('node:crypto');
const fs=require('node:fs');
const {setTimeout:wait}=require('node:timers/promises');
const {chromium}=require('playwright');

// Only launch isolated, local servers. Never use deployment keys or an existing data directory.
async function run(test){
  const data=`build/sfu-data-${process.pid}`,port=19479;
  const origin=`http://127.0.0.1:${port}`,url=`ws://127.0.0.1:${port+1}`;
  const issuer='localtest',secret=crypto.randomBytes(32).toString('hex');
  const children=[];
  let browser;
  async function start(path,args,env,health){
    const proc=spawn(path,args,{env:{...process.env,...env},stdio:['ignore','ignore','pipe']});
    let error='',failed=false;
    proc.on('error',err=>{failed=true;error=err.message});
    proc.stderr.on('data',chunk=>{
      const log=chunk.toString().replaceAll(secret,'[redacted]').replace(/eyJ[\w.-]+/g,'[redacted]').replace(/ice-pwd:\S+/g,'[redacted]');
      error=(error+log).slice(-1500);
    });
    const exit=new Promise(resolve=>proc.once('close',resolve));
    children.push(async()=>{if(proc.pid&&proc.exitCode===null)proc.kill();await exit});
    for(let i=0;i<100&&proc.exitCode===null&&!failed;i++){
      await wait(100);
      if(await fetch(health,{signal:AbortSignal.timeout(500)}).then(r=>r.ok,()=>false))return;
    }
    throw new Error(`${path} not ready: ${error}`);
  }
  fs.mkdirSync('build',{recursive:true});fs.mkdirSync(data);
  try{
    const config={port:port+1,bind_addresses:['127.0.0.1'],keys:{[issuer]:secret},
      rtc:{node_ip:'127.0.0.1',tcp_port:port+2,udp_port:port+3,use_external_ip:false,
        enable_loopback_candidate:true,ips:{includes:['127.0.0.1/32']},stun_servers:['127.0.0.1:19482']}};
    await start(process.env.LIVEKIT_BIN||'livekit-server',[],{LIVEKIT_CONFIG:JSON.stringify(config)},url.replace('ws:','http:'));
    await start(process.env.MYCHAT_BIN||'server/target/debug/mychat',['-data',data],
      {PORT:String(port),MYCHAT_HOST:'',MYCHAT_BIND_ALL:'0',MYCHAT_LIVEKIT_URL:url,LIVEKIT_API_KEY:issuer,LIVEKIT_API_SECRET:secret},origin+'/healthz');
    browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true,args:[
      '--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--mute-audio',
      '--allow-loopback-in-peer-connection',
      '--disable-background-timer-throttling','--disable-renderer-backgrounding','--autoplay-policy=no-user-gesture-required'
    ]});
    await test({browser,origin,url,issuer,secret});
  }finally{
    await browser?.close();
    for(const close of children.reverse())await close();
    fs.rmSync(data,{recursive:true,force:true});
  }
}

async function meeting({browser,origin}){
  const errors=[],pages=[];
  async function account(name,locale){
    const page=await browser.newPage({locale,permissions:['clipboard-read','clipboard-write']});
    pages.push(page);
    page.setDefaultTimeout(16000);
    page.on('pageerror',err=>errors.push(err.message));
    page.on('console',msg=>{
      if(process.env.SFU_DEBUG&&['warning','error'].includes(msg.type()))console.error(msg.text().replace(/eyJ[\w.-]+/g,'[redacted]').slice(0,300));
      if(msg.type()==='error'&&msg.text().includes('Content Security Policy'))errors.push(msg.text().slice(0,200));
    });
    const res=await page.request.post(origin+'/api/register',{headers:{'X-MyChat-Client':'1'},
      data:{name,handle:'meet'+name,password:crypto.randomBytes(20).toString('hex')}});
    assert.equal(res.status(),200);
    return page;
  }
  const ready=page=>page.waitForSelector('#sfuMic:enabled');
  const join=async(page,link)=>{
    await page.goto(link);
    await page.click('#modal [data-do=ok]');
    await ready(page);
  };
  try{
    const a=await account('alice','en-US'),b=await account('bob','zh-CN'),c=await account('carol','en-US');
    await a.goto(origin);await a.click('.plus');await a.click('[data-do=sfu]');
    await a.click('#sfuCreate');await ready(a);
    await a.click('#sfuInvite');
    const link=await a.evaluate(()=>navigator.clipboard.readText());
    assert.match(link,/\/login#meeting=[\w-]{32}$/);
    await join(b,link);
    await b.click('#sfuHand');
    await a.waitForFunction(()=>document.querySelector('#sfuPeople').innerText.includes('✋'));
    await a.click('#sfuMic');await a.click('#sfuCam');
    await b.waitForFunction(()=>document.querySelector('#sfuVideo video')?.videoWidth>0&&document.querySelector('#sfu audio')?.readyState>=2);
    if(process.env.SFU_EFFECTS==='1'){
      await a.selectOption('#sfuEffect','blur');
      await a.waitForSelector('#sfuCam:enabled');
      await a.waitForSelector('#sfuVideo video');
      const chooser=a.waitForEvent('filechooser');
      await a.selectOption('#sfuEffect','image');
      await (await chooser).setFiles({name:'background.png',mimeType:'image/png',buffer:await a.screenshot()});
      await a.waitForSelector('#sfuCam:enabled');
      await a.waitForSelector('#sfuVideo video');
      await b.waitForFunction(()=>new Promise(resolve=>document.querySelector('#sfuVideo video').requestVideoFrameCallback(()=>resolve(true))));
    }
    await b.fill('#sfuText','实时字幕');await b.click('#sfuPost');
    await a.check('#sfuCaptions input');await a.check('#sfuShare');
    await a.check('#sfuRecord');
    assert.equal(await a.isDisabled('#sfuStart'),true);
    assert.equal(await a.isDisabled('#sfuMinutes'),true);
    await b.check('#sfuShare');await a.waitForSelector('#sfuMinutes:enabled');
    await a.click('#sfuMinutes');await a.waitForSelector('#aiTask');
    assert.equal(await a.inputValue('#aiTask'),'minutes');
    await b.uncheck('#sfuShare');await a.waitForSelector('#sfuMinutes:disabled');
    await a.waitForSelector('#aiTask',{state:'detached'});
    await b.check('#sfuRecord');await a.click('#sfuStart');
    await b.waitForFunction(()=>document.querySelector('#sfuStatus').innerText.includes('录制'));
    const download=a.waitForEvent('download');
    await wait(1500);await join(c,link);
    assert.ok(fs.statSync(await (await download).path()).size>1000);
    assert.equal(await a.isChecked('#sfuRecord'),false);
    assert.equal(await a.locator('#sfuCaptions input').count(),0);
    await a.click('#sfuLock');
    await a.locator('#sfuPeople>div').filter({hasText:'carol'}).locator('button').click();
    await c.waitForSelector('#sfu',{state:'detached'});
    await a.click('#sfuLeave');
    await b.waitForSelector('#sfu',{state:'detached'});
    assert.deepEqual(errors,[]);
    console.log('PASS LiveKit 3 accounts, invitation, WebRTC audio/video, hand, caption, consent, recording download on roster change, removal and end');
  }catch(err){
    for(const page of pages)console.error(await page.evaluate(()=>['#toast','#sfuCount','#sfuStatus','#sfuVotes','#sfuPeople'].map(q=>document.querySelector(q)?.textContent)).catch(()=>null));
    console.error(errors);throw err;
  }
}
module.exports=run;
if(require.main===module)run(meeting).catch(err=>{console.error(err);process.exitCode=1});
