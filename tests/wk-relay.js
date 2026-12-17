// Loaded only by the isolated Mac smoke test via callAsyncJavaScript.
// Exercise WebKit worklets, key exchange and JPEG rendering without hardware.
const Original=window.WebSocket, sockets=[], peers=[];
window.WebSocket=class {
  constructor(){
    sockets.push(this);
    this.bufferedAmount=0;
    if(sockets.length===2)setTimeout(()=>{
      for(const ws of sockets){ws.readyState=1;ws.onopen()}
    },0);
  }
  send(data){sockets.find(ws=>ws!==this).onmessage({data:data.buffer})}
  close(){this.readyState=3}
};
try{
  for(const outgoing of [true,false]){
    const local=document.createElement('canvas');
    local.width=local.videoWidth=240;
    local.height=local.videoHeight=120;
    local.readyState=3;
    local.getContext('2d').fillStyle='#07c160';
    local.getContext('2d').fillRect(0,0,240,120);
    const call={id:'smoke',outgoing,local,camera:{enabled:true},video:true,panel:document.createElement('div'),
      playback:{},connected(){},finish(message){this.error=message}};
    const peer=new CallRelay(call);
    peers.push(peer);
    const osc=peer.ctx.createOscillator(),out=peer.ctx.createMediaStreamDestination();
    osc.connect(out);
    osc.start();
    call.audio=out.stream.getAudioTracks()[0];
    peer.play=samples=>{if(samples.some(n=>Math.abs(n)>50))peer.heard=true};
  }
  for(const peer of peers)peer.call.peerKey=await peers.find(p=>p!==peer).publicKey;
  await Promise.all(peers.map(p=>p.open()));
  const limit=Date.now()+7000;
  while(Date.now()<limit){
    if(peers.every(p=>p.heard&&p.screen?.width===240&&p.screen.getContext('2d').getImageData(20,20,1,1).data[1]>140))return 'PASS native WebKit encrypted synthetic voice and video loopback';
    await new Promise(r=>setTimeout(r,100));
  }
  return 'FAIL '+peers.map(p=>[p.ctx.state,p.ready,p.heard,p.screen?.width,p.call.error].join('/')).join(' ');
}finally{
  window.WebSocket=Original;
  for(const peer of peers){peer.call.audio?.stop();peer.close()}
}
