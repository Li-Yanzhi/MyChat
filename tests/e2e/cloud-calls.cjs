'use strict';
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const crypto=require('node:crypto');
const dgram=require('node:dgram');
const os=require('node:os');
const live=process.env.TEST_URL, port=process.env.TEST_PORT||'18764', url=live||'http://127.0.0.1:'+port+'/';
const handle='rtc'+crypto.randomBytes(6).toString('hex');
const pages=[],errors=[];
let browser,server,tmp,stun;

// Chromium may discard every host candidate on link-local-only machines.
// Answer STUN Binding requests on loopback; RTP still travels directly between peers.
async function localStun(){
  const socket=dgram.createSocket('udp4');
  socket.on('message',(request,peer)=>{
    if(request.length<20||request.readUInt16BE(0)!==1||request.readUInt32BE(4)!==0x2112a442)return;
    const reply=Buffer.alloc(32);
    reply.writeUInt16BE(0x0101,0);
    reply.writeUInt16BE(12,2);
    request.copy(reply,4,4,20);
    reply.writeUInt16BE(0x0020,20); // XOR-MAPPED-ADDRESS
    reply.writeUInt16BE(8,22);
    reply[25]=1;
    reply.writeUInt16BE(peer.port^0x2112,26);
    reply.writeUInt32BE(0x7f000001^0x2112a442,28);
    socket.send(reply,peer.port,peer.address);
  });
  socket.bind(0,'127.0.0.1');
  await once(socket,'listening');
  return socket;
}
async function post(p,action,data){
  const res=await p.request.post(url+'api/'+action,{headers:{'X-MyChat-Client':'1'},data,timeout:60000});
  assert.equal(res.status(),200,action+' '+res.status());
  return res.json();
}
async function page(suffix){
  const p=await browser.newPage({locale:'zh-CN'});
  pages.push(p);
  p.setDefaultTimeout(30000);
  p.on('pageerror',e=>errors.push(e.message));
  p.on('console',m=>{if(m.type()==='error')console.log(suffix,m.text().split('?')[0].slice(0,130))});
  p.on('response',r=>{
    if(r.status()<400)return;
    const path=new URL(r.url()).pathname;
    const type=path==='/api/signal'?r.request().postDataJSON()?.type:'';
    errors.push([suffix,r.status(),path,type]);
    console.log('Unexpected HTTP failure',suffix,r.status(),path,type);
  });
  if(!live)await p.route('**/api/state?*',async route=>{
    const response=await route.fetch();
    const state=await response.json();
    // The server may drop an active socket before the end reaches the peer.
    if(state.signals?.at(-1)?.data?.reason==='hangup')await new Promise(r=>setTimeout(r,400));
    await route.fulfill({response});
  });
  await p.addInitScript(stunPort=>{
    const PC=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends PC{
      constructor(options){
        if(window.noDirect)super({iceServers:[],iceTransportPolicy:'relay'});
        else if(stunPort)super({...options,iceServers:[{urls:`stun:127.0.0.1:${stunPort}`}]});
        else super(options);
      }
    };
    const gum=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.tracks=[];
    navigator.mediaDevices.getUserMedia=async opts=>{
      if(window.deny)throw new DOMException('denied','NotAllowedError');
      const stream=await gum(opts);
      tracks.push(...stream.getTracks());
      return stream;
    };
    const start=AudioBufferSourceNode.prototype.start;
    window.heard=0;
    AudioBufferSourceNode.prototype.start=function(...args){
      if(this.context.state==='running' && this.buffer?.getChannelData(0).some(x=>Math.abs(x)>.001))window.heard++;
      return start.apply(this,args);
    };
  },stun?.address().port);
  await post(p,'register',{handle:handle+suffix,password:crypto.randomBytes(24).toString('hex')});
  return p;
}
const press=(p,action)=>p.click('[data-call='+action+']');
const call=(p,kind)=>p.click('#toolbar [data-do='+kind+'Call]');
async function stopped(){
  for(const p of pages){
    await p.locator('#callPanel').waitFor({state:'detached'});
    assert(await p.evaluate(()=>tracks.every(t=>t.readyState==='ended')));
  }
}
async function exercise(a,b,kind,blocked){
  for(const p of pages)await p.evaluate(x=>{window.noDirect=x;window.heard=0},blocked);
  await call(a,kind);
  await press(b,'answer');
  if(process.env.REPRO){
    await stopped();
    console.log('original build',await Promise.all(pages.map(p=>p.locator('#toast').textContent())));
    return;
  }
  await Promise.all(pages.map(async p=>{
    await p.locator('#callPanel[data-phase=connected]').waitFor();
    if(blocked){
      await p.waitForFunction(video=>{
        if(!activeCall?.relay||window.heard<6)return false;
        const c=document.querySelector('canvas.remoteFeed');
        if(!video)return !c;
        return c?.width>0 && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i)=>i%4!==3&&v>20);
      },kind==='video');
    }else await p.waitForFunction(async()=>[...(await activeCall.pc.getStats()).values()].some(s=>s.type==='inbound-rtp'&&s.packetsReceived>3));
  }));
  console.log('PASS',kind,blocked?'forced relay, non-silent audio and expected video both ways':'direct RTP');
  if(blocked&&kind==='video'){
    await press(a,'camera');
    await b.waitForFunction(()=>!activeCall.panel.classList.contains('hasRemote'));
    await press(a,'camera');
    await b.waitForFunction(()=>activeCall.panel.classList.contains('hasRemote'));
    await press(b,'mic');
    await a.waitForTimeout(1000);
    const before=await a.evaluate(()=>heard);
    await a.waitForTimeout(900);
    assert.equal(await a.evaluate(()=>heard),before);
    await press(b,'mic');
    await a.waitForFunction(n=>heard>n,before);
    console.log('PASS camera and microphone controls');
  }
  await press(b,'end');await stopped();
  assert.match(await a.locator('#toast').textContent(),/^通话已结束/);
}
async function main(){
  if(!live){
    tmp=fs.mkdtempSync('build/call-test-');
    server=spawn('./build/cloud-local',['-cloud','-data',tmp],{env:{...process.env,PORT:port,MYCHAT_DOWNLOADS:'dist'},stdio:['ignore','pipe','inherit']});
    await once(server.stdout,'data');
    if(!Object.values(os.networkInterfaces()).flat().some(a=>a?.family==='IPv4'&&!a.internal&&!a.address.startsWith('169.254.'))){
      stun=await localStun();
    }
  }
  browser=await chromium.launch({executablePath:process.env.BROWSER_BIN,headless:true,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--allow-loopback-in-peer-connection','--mute-audio']});
  const a=await page('a'),b=await page('b');
  await post(a,'friend',{id:handle+'b'});
  const state=await (await b.request.get(url+'api/state')).json();
  await post(b,'answerFriend',{id:state.requests[0].id,enabled:true});
  await Promise.all(pages.map(p=>p.goto(url)));
  await Promise.all(pages.map((p,i)=>p.locator('#list .row').filter({hasText:handle+(i?'a':'b')}).click()));
  await exercise(a,b,'video',true);
  if(process.env.REPRO)return;
  await exercise(b,a,'audio',true);
  await exercise(a,b,'audio',false);
  await call(a,'audio');await b.waitForSelector('[data-call=answer]');await press(a,'end');await stopped();
  assert.equal(await b.locator('#toast').textContent(),'对方已取消');
  await b.evaluate(()=>window.deny=true);
  await call(a,'audio');await press(b,'answer');await stopped();
  assert.match(await a.locator('#toast').textContent(),/麦克风/);
  console.log('PASS explicit cancellation vs permission denial and track cleanup');
  assert.deepEqual(errors,[]);
}
main().catch(async e=>{
  console.error(e,errors);
  for(const p of pages)console.log(await p.evaluate(()=>[document.querySelector('.callStatus')?.textContent,document.querySelector('#toast')?.textContent,window.heard]));
  process.exitCode=1;
}).finally(async()=>{
  if(!live)await Promise.all(pages.map(p=>p.unrouteAll({behavior:'ignoreErrors'})));
  await browser?.close();
  stun?.close();
  if(server){server.kill();await once(server,'close');fs.rmSync(tmp,{recursive:true,force:true})}
});
