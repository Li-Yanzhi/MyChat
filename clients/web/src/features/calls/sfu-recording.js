'use strict';

// Only the host calls this after the server authorizes the current roster.
function recordMeeting(context,tracks,allowed,finish){
  const canvas=document.createElement('canvas'),paint=canvas.getContext('2d');
  canvas.width=1280;canvas.height=720;
  const mix=context.createMediaStreamDestination(),sources=new Map(),chunks=[];
  const stream=canvas.captureStream(12);
  stream.addTrack(mix.stream.getAudioTracks()[0]);
  let recorder,timer,bytes=0;
  function cleanup(){
    clearInterval(timer);
    stream.getTracks().forEach(track=>track.stop());
    for(const source of sources.values())source.disconnect();
    context.close().catch(()=>{});
  }
  function frame(){
    if(!allowed())return finish();
    const audio=new Set(),videos=[];
    for(const [track,{element,name}] of tracks){
      if(track.isMuted)continue;
      if(track.kind==='audio')audio.add(track.mediaStreamTrack);
      else if(element.readyState>=2)videos.push({element,name});
    }
    for(const [track,node] of sources){
      if(!audio.has(track)){node.disconnect();sources.delete(track)}
    }
    for(const track of audio){
      if(sources.has(track)||track.readyState!=='live')continue;
      const node=context.createMediaStreamSource(new MediaStream([track]));
      node.connect(mix);sources.set(track,node);
    }
    paint.fillStyle='#15242d';paint.fillRect(0,0,1280,720);
    paint.font='18px sans-serif';paint.fillStyle='#fff';
    if(!videos.length)paint.fillText('MyChat · '+new Date().toLocaleTimeString(),30,40);
    const cols=Math.ceil(Math.sqrt(videos.length))||1,w=1280/cols,h=720/(Math.ceil(videos.length/cols)||1);
    videos.forEach(({element,name},i)=>{
      const x=i%cols*w,y=Math.floor(i/cols)*h;
      const scale=Math.min(w/element.videoWidth,h/element.videoHeight);
      const width=element.videoWidth*scale,height=element.videoHeight*scale;
      paint.drawImage(element,x+(w-width)/2,y+(h-height)/2,width,height);
      paint.fillStyle='#0009';paint.fillRect(x,y+h-28,w,28);
      paint.fillStyle='#fff';paint.fillText(name,x+5,y+h-8,w-10);
    });
  }
  try{
    recorder=new MediaRecorder(stream,{videoBitsPerSecond:1800000});
    recorder.ondataavailable=({data})=>{
      if(data.size){chunks.push(data);bytes+=data.size}
      if(bytes>=512*1024*1024&&recorder.state!=='inactive')finish();
    };
    recorder.onerror=()=>finish();
    recorder.onstop=()=>{
      if(!chunks.length)return;
      const type=recorder.mimeType,ext=type.includes('mp4')?'mp4':'webm';
      downloadURL(URL.createObjectURL(new Blob(chunks,{type})),`MyChat-${Date.now()}.${ext}`,true);
    };
    frame();recorder.start(1000);
    timer=setInterval(()=>{try{frame()}catch{finish()}},84);
  }catch(err){cleanup();throw err}
  return ()=>{
    if(recorder.state!=='inactive')recorder.stop();
    cleanup();
  };
}
