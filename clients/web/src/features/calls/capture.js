'use strict';
// Average samples into 16 kHz mono, sending one 32 ms packet at a time.
class VoiceCapture extends AudioWorkletProcessor {
  constructor(){
    super();
    this.phase=this.sum=this.count=this.index=0;
    this.samples=new Int16Array(512);
  }
  process(inputs){
    const input=inputs[0]?.[0];
    if(!input)return true;
    for(const value of input){
      this.sum+=value;
      this.count++;
      this.phase+=16000;
      if(this.phase<sampleRate)continue;
      this.phase-=sampleRate;
      this.samples[this.index++]=Math.round(32767*Math.max(-1,Math.min(1,this.sum/this.count)));
      this.sum=this.count=0;
      if(this.index===this.samples.length){
        this.port.postMessage(this.samples);
        this.index=0;
      }
    }
    return true;
  }
}
registerProcessor('voice-capture',VoiceCapture);
