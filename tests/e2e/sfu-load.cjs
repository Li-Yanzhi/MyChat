'use strict';
const run=require('./sfu.cjs');
const crypto=require('node:crypto');
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');

// Media-plane test, independent of registration limits and account data.
const count=Number(process.env.PEERS||50),publishers=Number(process.env.PUBLISHERS||4),seconds=Number(process.env.SECONDS_LIVE||30);
assert.ok([count,publishers,seconds].every(Number.isInteger)&&publishers>=2&&count>=publishers&&count<=50&&seconds>=5);

run(async({browser,origin,url,issuer,secret})=>{
  const started=Date.now(),pages=[];
  function token(i){
    const encode=data=>Buffer.from(JSON.stringify(data)).toString('base64url');
    const claims={iss:issuer,sub:`peer${i}`,exp:Math.floor(Date.now()/1000)+300,
      video:{room:'mychat-load',roomJoin:true,canPublish:i<publishers,canSubscribe:true}};
    const body=encode({alg:'HS256',typ:'JWT'})+'.'+encode(claims);
    return body+'.'+crypto.createHmac('sha256',secret).update(body).digest('base64url');
  }
  for(let n=0;n<count;n+=5){
    const page=await browser.newPage();
    pages.push(page);
    await page.goto(origin+'/login');
    const batch=Array.from({length:Math.min(count-n,5)},(_,j)=>({i:n+j,jwt:token(n+j)}));
    await page.evaluate(async({url,batch,publishers})=>{
      const {Room,RoomEvent,Track}=await import('/sfu/client.js');
      window.peers=[];
      await Promise.all(batch.map(async({i,jwt})=>{
        const room=new Room({adaptiveStream:true,dynacast:true,publishDefaults:{simulcast:true}});
        window.peers.push(room);
        const target=`peer${(i+1)%publishers}`;
        function subscribe(pub,p){if(p.identity===target)pub.setSubscribed(true)}
        room.on(RoomEvent.TrackPublished,subscribe);
        room.on(RoomEvent.TrackSubscribed,track=>{
          const el=track.attach();el.muted=true;el.width=240;el.height=135;document.body.prepend(el);
        });
        await room.connect(url,jwt,{autoSubscribe:false});
        for(const p of room.remoteParticipants.values())for(const pub of p.trackPublications.values())subscribe(pub,p);
        if(i<publishers){
          const stream=await navigator.mediaDevices.getUserMedia({audio:true,video:{width:640,height:360,frameRate:15}});
          await Promise.all(stream.getTracks().map(track=>room.localParticipant.publishTrack(track,{
            source:track.kind==='video'?Track.Source.Camera:Track.Source.Microphone
          })));
        }
      }));
      window.stats=async()=>Promise.all(window.peers.map(async room=>{
        const result={id:room.localParticipant.identity,connected:room.state==='connected',participants:room.remoteParticipants.size+1,
          audio:0,video:0,frames:0,packets:0,lost:0};
        for(const p of room.remoteParticipants.values())for(const pub of p.trackPublications.values()){
          const stats=await pub.track?.getRTCStatsReport();
          stats?.forEach(item=>{
            if(item.type!=='inbound-rtp'||item.kind!==pub.kind)return;
            result[item.kind]+=item.bytesReceived;
            result.frames+=item.framesDecoded||0;result.lost+=item.packetsLost||0;
            result.packets+=item.packetsReceived||0;
          });
        }
        return result;
      }));
    },{url,batch,publishers});
  }
  await Promise.all(pages.map(p=>p.waitForFunction(async count=>(await window.stats()).every(r=>
    r.connected&&r.participants===count&&r.frames>0&&r.audio>0),count,{timeout:45000})));
  const sample=async()=>(await Promise.all(pages.map(p=>p.evaluate(()=>window.stats())))).flat();
  const baseline=await sample(),ready=Date.now();
  await wait(seconds*1000);
  const end=await sample();
  const deltas=end.map((r,i)=>{
    const d={id:r.id};
    for(const k of ['audio','video','frames','packets','lost'])d[k]=r[k]-baseline[i][k];
    return d;
  });
  const sum=key=>deltas.reduce((s,r)=>s+r[key],0);
  const failed=deltas.filter((d,i)=>!end[i].connected||end[i].participants!==count||d.audio<=0||d.video<=0||d.frames<=0);
  console.log(JSON.stringify({count,publishers,subscriptionsPerPeer:2,readyMs:ready-started,measuredMs:Date.now()-ready,
    audioBytes:sum('audio'),videoBytes:sum('video'),framesDecoded:sum('frames'),packets:sum('packets'),lost:sum('lost'),
    minimumFps:Math.min(...deltas.map(d=>d.frames/seconds)),failed},null,2));
  assert.equal(end.length,count);assert.equal(failed.length,0);
}).catch(err=>{console.error(err);process.exitCode=1});
