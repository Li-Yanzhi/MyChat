'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {strict:assert}=require('node:assert');
const fs=require('node:fs'),crypto=require('node:crypto');
const url='http://127.0.0.1:18767/';
const dir=fs.mkdtempSync('build/desktop-cloud-');
const downloads=require('./downloads.cjs')(dir);
const server=spawn('./build/cloud-local',['-data',dir],{env:{...process.env,PORT:'18767',MYCHAT_DOWNLOADS:downloads},stdio:['ignore','pipe','inherit']});
const errors=[];
let browser;
async function main(){
  await once(server.stdout,'data');
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN});
  for(const platform of ['Mac','Windows','Web']){
    const desktop=platform!=='Web';
    const p=await browser.newPage({locale:'zh-CN',userAgent:'Mozilla/5.0 '+(desktop?'MyChat'+platform+'/1.0.9':'')});
    p.setDefaultTimeout(9000);
    p.on('pageerror',e=>errors.push(e.message));
    let uploads=0;
    p.on('request',r=>{if(r.url().endsWith('/api/upload'))uploads++});
    await p.addInitScript(platform=>{
      const capture=document.createElement('canvas');capture.width=640;capture.height=360;
      const ctx=capture.getContext('2d');ctx.fillStyle='#06bd61';ctx.fillRect(0,0,640,360);
      function deliver(id){
        window.dispatchEvent(new CustomEvent('mychat-capture',{detail:{id,dataURL:capture.toDataURL()}}));
      }
      if(platform==='Mac')window.webkit={messageHandlers:{host:{postMessage:m=>{if(m.action==='capture')deliver(m.id)}}}};
      if(platform==='Windows')(window.chrome||={}).webview={postMessage:m=>deliver(m.slice(8))};
      if(platform==='Web')navigator.mediaDevices.getDisplayMedia=async()=>{
        window.display=capture.captureStream(20);
        setTimeout(()=>ctx.fillRect(20,20,60,60),60);
        return window.display;
      };
    },platform);
    await p.goto(url+(desktop?'':'login')+'#owner=invalid');
    await p.waitForSelector('#signup');
    assert.equal(await p.isVisible('#app'),false);
    assert.equal((await p.request.get(url+'api/state')).status(),401);
    assert.equal((await p.request.post(url+'api/join',{data:{name:'n'}})).status(),403);
    assert.equal(await p.locator('#start a[download]').count(),desktop?0:5);
    if(desktop){
      const button=p.locator('#updatePrompt a');
      await button.waitFor();
      const file=platform==='Mac'?'MyChat-macOS-arm64.dmg':'MyChat-Setup-x64.exe';
      assert.equal(await button.getAttribute('href'),'/downloads/'+file);
      await p.click('.later');
      await p.reload();await p.waitForSelector('#signup');
      await p.waitForFunction(()=>checkedAt>0);
      assert.equal(await p.locator('#updatePrompt').count(),0);
      await p.evaluate(()=>window.dispatchEvent(new CustomEvent('mychat',{detail:'checkUpdates'})));
      await button.waitFor();
      const download=p.waitForEvent('download');
      await button.click();const d=await download;
      assert.deepEqual(fs.readFileSync(await d.path()),fs.readFileSync(downloads+'/'+file));
    }else{
      assert.equal(await p.locator('#updatePrompt').count(),0);
      await p.route('**/api/version',r=>r.fulfill({json:{server:'1.10.0'}}));
      await p.evaluate(()=>checkUpdates());
      await p.locator('#updatePrompt button.primary').waitFor();
      await p.click('.later');
    }
    assert.deepEqual(await p.evaluate(()=>[newerVersion('1.10.0','1.9.8'),newerVersion('1.2.0','1.2.0'),newerVersion('1.2.0','1.10.0')]),[true,false,false]);
    await p.click('#signup');
    await p.fill('#handle','desk'+crypto.randomBytes(5).toString('hex'));
    await p.fill('#password',crypto.randomBytes(16).toString('hex'));
    await p.click('.authSubmit');
    await p.waitForSelector('[data-do=capture]');
    assert.equal(await p.locator('[data-do=invite],[data-do=join],[data-do=demo],[data-do=cloudWindow]').count(),0);
    if(desktop){
      await p.click('[data-do=popChat]');
      assert.match(await p.locator('#toast').innerText(),/升级客户端/);
    }
    for(const send of [false,true]){
      if(send)await p.click('[data-do=capture]');
      else await p.keyboard.press((platform==='Mac'?'Meta':'Control')+'+Alt+j');
      if(!desktop){
        const canvas=p.locator('.cropStage canvas');
        await canvas.waitFor();const b=await canvas.boundingBox();
        await p.mouse.move(b.x+b.width*.1,b.y+b.height*.1);await p.mouse.down();
        await p.mouse.move(b.x+b.width*.6,b.y+b.height*.6,{steps:5});await p.mouse.up();
        await p.click('#modal [data-do=ok]');
        assert(await p.evaluate(()=>window.display.getTracks().every(t=>t.readyState==='ended')));
      }
      await p.waitForFunction(()=>document.querySelector('img.thumb')?.naturalWidth>0);
      assert.equal(await p.locator('img.thumb').evaluate(img=>img.naturalWidth),desktop?640:320);
      assert.equal(uploads,0);
      if(!send)await p.click('#modal [data-do=dismiss]');
      else await p.click('#modal [data-do=ok]');
    }
    await p.waitForFunction(()=>document.querySelector('#body img.picture')?.naturalWidth>0);
    assert.equal(uploads,1);
    await p.click('[data-do=menu]');await p.click('[data-do=settings]');
    assert.equal(await p.locator('#modal [data-do=checkUpdates]').count(),1);
    assert.doesNotMatch(await p.locator('#modal').innerText(),/局域网|本地示例/);
    console.log('PASS',platform,'login gate, version check, screenshot preview, cancel, send and settings');
    if(!desktop){
      await p.keyboard.press('Escape');
      await require('./desktop-windows.cjs')(browser,p,url,errors);
    }
    await p.close();
  }
  for(const platform of ['Mac','Windows']){
    const p=await browser.newPage({locale:'zh-CN',userAgent:'Mozilla/5.0 MyChat'+platform+'/1.7.0'});
    p.setDefaultTimeout(8000);
    p.on('pageerror',e=>errors.push(e.message));
    await p.addInitScript(platform=>{
      window.commands=[];
      if(platform==='Mac')window.webkit={messageHandlers:{host:{postMessage:m=>window.commands.push(m.action+':'+m.version)}}};
      else (window.chrome||={}).webview={postMessage:m=>window.commands.push(m)};
    },platform);
    await p.route('**/api/version',r=>r.fulfill({json:{server:'1.7.0',macOS:'1.8.0',windows:'1.8.0'}}));
    await p.goto(url);
    const report=state=>p.evaluate(state=>window.dispatchEvent(new CustomEvent('mychat-update',{detail:{version:'1.8.0',state}})),state);
    await p.waitForFunction(()=>commands.includes('prepareUpdate:1.8.0'));
    const prompt=p.locator('#updatePrompt');
    assert.equal(await prompt.count(),0);
    await report('failed');
    assert.equal(await prompt.count(),0);
    await p.evaluate(()=>checkUpdates());
    await report('ready');
    assert.equal(await prompt.locator('.primary').innerText(),'重启并更新');
    await prompt.locator('.later').click();
    await p.evaluate(()=>checkUpdates());
    await report('ready');
    assert.equal(await prompt.count(),0);
    await p.evaluate(()=>checkUpdates(true));
    await report('ready');
    await p.evaluate(()=>{conference={}});
    await prompt.locator('.primary').click();
    assert.equal(await p.evaluate(()=>commands.includes('installUpdate:1.8.0')),false);
    await p.evaluate(()=>{conference=null});
    await prompt.locator('.primary').click();
    assert.equal(await p.evaluate(()=>commands.filter(c=>c==='installUpdate:1.8.0').length),1);
    console.log('PASS',platform,'automatic prepare, failure, ready, defer, meeting guard, restart');
    await p.close();
  }
  assert.deepEqual(errors,[]);
}
main().catch(e=>{console.error(e,errors);process.exitCode=1}).finally(async()=>{
  await browser?.close();server.kill();await once(server,'close');fs.rmSync(dir,{recursive:true,force:true});
});
