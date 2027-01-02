'use strict';

// Keys are fresh for every call. The signaling service conveys only public keys.
// The server forwards opaque packets and never decodes or stores media.
const curve={name:'ECDH',namedCurve:'P-256'};
class CallRelay {
  constructor(call){
    this.call=call;
    this.ctx=new AudioContext({latencyHint:'interactive'});
    this.ctx.resume().catch(()=>{});
    this.keys=crypto.subtle.generateKey(curve,false,['deriveKey']);
    this.publicKey=this.keys.then(k=>crypto.subtle.exportKey('jwk',k.publicKey)).catch(()=>null);
    this.tx=this.rx=0;
    this.sendSide=call.outgoing?1:2;
    this.context=new TextEncoder().encode(call.id);
  }

  async open(){
    const peer=await crypto.subtle.importKey('jwk',this.call.peerKey,curve,false,[]);
    this.key=await crypto.subtle.deriveKey({name:'ECDH',public:peer},(await this.keys).privateKey,
      {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
    if(this.closed)return;
    await this.ctx.audioWorklet.addModule('/capture.js');
    if(this.closed)return;
    const url=new URL('/api/relay',location.href);
    url.protocol=location.protocol==='https:'?'wss:':'ws:';
    url.searchParams.set('call',this.call.id);
    const socket=this.socket=new WebSocket(url);
    socket.binaryType='arraybuffer';
    // App Service can deliver socket closure ahead of the matching end
    // event on the long poll. Give that event priority over a network error.
    socket.onclose=()=>{
      if(this.closed)return;
      clearInterval(this.heartbeat);
      this.disconnect=setTimeout(()=>this.fail(),2000);
    };
    socket.onopen=()=>{
      this.last=Date.now();
      this.send(0);
      this.heartbeat=setInterval(()=>{
        if(Date.now()-this.last>12000)return this.fail();
        this.send(0);
      },1000);
    };
    let pending=Promise.resolve();
    socket.onmessage=ev=>{
      pending=pending.then(()=>this.receive(ev.data)).catch(()=>this.fail());
    };
  }

  fail(){
    if(!this.closed)this.call.finish(tr('云端通话连接中断，请检查网络后重试'),'end','network');
  }

  // Packet layout: 12-byte directional IV, authenticated type + payload, GCM tag.
  // Serialize crypto operations so late packets cannot undo a mute or camera stop.
  send(kind,data){
    const ws=this.socket;
    if(this.closed||ws?.readyState!==1||ws.bufferedAmount>(kind===2?32768:98304))return;
    const plain=new Uint8Array(1+(data?.byteLength||0));
    plain[0]=kind;
    if(data)plain.set(new Uint8Array(data),1);
    const iv=new Uint8Array(12);
    iv[0]=this.sendSide;
    new DataView(iv.buffer).setUint32(8,++this.tx);
    this.writes=(this.writes||Promise.resolve()).then(async()=>{
      if(this.closed)return;
      const box=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:this.context},this.key,plain);
      if(this.closed||ws.readyState!==1)return;
      const frame=new Uint8Array(12+box.byteLength);
      frame.set(iv);frame.set(new Uint8Array(box),12);
      ws.send(frame);
    }).catch(()=>this.fail());
  }

  async receive(frame){
    if(this.closed||frame.byteLength<29||frame.byteLength>96*1024)return;
    const iv=new Uint8Array(frame,0,12),seq=new DataView(frame).getUint32(8);
    if(iv[0]!==3-this.sendSide||seq<=this.rx)return;
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:this.context},this.key,new Uint8Array(frame,12));
    if(this.closed)return;
    this.rx=seq;
    this.last=Date.now();
    if(!this.ready){
      this.ready=true;
      this.capture();
      this.send(0);
      this.call.connected();
    }
    const kind=new Uint8Array(plain)[0];
    if(kind===1&&plain.byteLength===1025)this.play(new Int16Array(plain.slice(1)));
    if(kind===2&&this.call.video)this.draw(plain.slice(1));
    if(kind===3&&this.call.video){
      this.cameraOff=true;
      this.call.panel.classList.remove('hasRemote');
    }
  }

  capture(){
    const c=this.call;
    const source=this.source=this.ctx.createMediaStreamSource(new MediaStream([c.audio]));
    const mic=this.mic=new AudioWorkletNode(this.ctx,'voice-capture',{channelCount:1,channelCountMode:'explicit'});
    mic.port.onmessage=e=>{if(c.audio.enabled)this.send(1,e.data.buffer)};
    source.connect(mic);
    mic.connect(this.ctx.destination); // Worklet output is silent.
    c.playback.hidden=this.ctx.state==='running';
    if(!c.video)return;
    this.screen=document.createElement('canvas');
    this.screen.className='remoteFeed';
    c.panel.prepend(this.screen);
    const canvas=document.createElement('canvas');
    this.frames=setInterval(async()=>{
      if(!c.camera.enabled){
        if(!this.cameraPaused||Date.now()-this.cameraPaused>1000){
          this.cameraPaused=Date.now();
          this.send(3);
        }
        return;
      }
      this.cameraPaused=0;
      if(this.encoding||c.local.readyState<2||!c.local.videoWidth||this.socket.bufferedAmount>32768)return;
      this.encoding=true;
      try{
        const ratio=Math.min(1,480/Math.max(c.local.videoWidth,c.local.videoHeight));
        canvas.width=Math.round(c.local.videoWidth*ratio);
        canvas.height=Math.round(c.local.videoHeight*ratio);
        canvas.getContext('2d').drawImage(c.local,0,0,canvas.width,canvas.height);
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.62));
        if(blob&&blob.size<=48000){
          const data=await blob.arrayBuffer();
          if(c.camera.enabled)this.send(2,data);
        }
      }finally{this.encoding=false}
    },100);
  }

  play(samples){
    const ctx=this.ctx;
    if(ctx.state!=='running'){this.call.playback.hidden=false;return}
    const now=ctx.currentTime;
    if(this.next>now+0.28)return;
    if(!this.next||this.next<now)this.next=now+0.08;
    const buffer=ctx.createBuffer(1,samples.length,16000);
    const out=buffer.getChannelData(0);
    for(let i=0;i<samples.length;i++)out[i]=samples[i]/32768;
    const node=ctx.createBufferSource();
    node.buffer=buffer;
    node.connect(ctx.destination);
    node.start(this.next);
    this.next+=buffer.duration;
  }

  async draw(data){
    if(this.drawing)return;
    this.drawing=true;
    this.cameraOff=false;
    try{
      const image=await createImageBitmap(new Blob([data],{type:'image/jpeg'}));
      if(!this.closed&&!this.cameraOff){
        const canvas=this.screen;
        canvas.width=image.width;canvas.height=image.height;
        canvas.getContext('2d').drawImage(image,0,0);
        this.call.panel.classList.add('hasRemote');
      }
      image.close();
    }catch{/* Drop an undecodable frame without interrupting voice. */}
    finally{this.drawing=false}
  }

  close(){
    this.closed=true;
    clearTimeout(this.disconnect);
    clearInterval(this.heartbeat);
    clearInterval(this.frames);
    this.socket?.close();
    this.source?.disconnect();
    this.mic?.disconnect();
    this.mic?.port.close();
    this.ctx.close().catch(()=>{});
  }
}
