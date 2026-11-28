importScripts('lame.min.js');
// Overlap matching waveform segments to shorten speech at its original sample rate.
function quickenSpeech(source, rate, pace) {
  const length=Math.max(1,Math.round(source.length/pace));
  const result=new Float32Array(length);
  const frame=Math.min(Math.round(rate*.04),Math.floor(length/2));
  if (frame<4) return source.slice(0,length);
  const hop=Math.floor(frame/2);
  const search=Math.round(rate*.012);
  const lastOutput=length-frame;
  const lastInput=source.length-frame;
  result.set(source.subarray(0,frame));
  let previous=0;
  while(previous<lastOutput) {
    const output=Math.min(previous+hop,lastOutput);
    const overlap=frame-(output-previous);
    const expected=Math.round(output*lastInput/lastOutput);
    let best=expected;
    if (output<lastOutput) {
      let bestScore=-Infinity;
      for(let candidate=Math.max(0,expected-search);candidate<=Math.min(lastInput,expected+search);candidate+=3) {
        let dot=0, existing=0, next=0;
        for(let j=0;j<overlap;j+=3) {
          const a=result[output+j],b=source[candidate+j];
          dot+=a*b;existing+=a*a;next+=b*b;
        }
        const score=dot/Math.sqrt(existing*next+1e-12)-.025*Math.abs(candidate-expected)/search;
        if(score>bestScore) {bestScore=score;best=candidate;}
      }
    }
    for(let j=0;j<overlap;j++) {
      const fade=j/overlap;
      result[output+j]=result[output+j]*(1-fade)+source[best+j]*fade;
    }
    result.set(source.subarray(best+overlap,best+frame),output+overlap);
    previous=output;
  }
  return result;
}
onmessage = ({data: {channels, rate, bitrate, pace = 1}}) => {
  try {
    if (pace>1 && channels.length===1) channels=[quickenSpeech(channels[0],rate,pace)];
    const encoder = new lamejs.Mp3Encoder(channels.length, rate, bitrate);
    const parts = [];
    for (let offset = 0; offset < channels[0].length; offset += 1152) {
      const samples = channels.map(channel => Int16Array.from(channel.subarray(offset, offset + 1152),
        n => Math.round(Math.max(-1, Math.min(1, n)) * (n < 0 ? 32768 : 32767))));
      const frame = encoder.encodeBuffer(...samples);
      if (frame.length) parts.push(frame);
    }
    parts.push(encoder.flush());
    postMessage({ blob: new Blob(parts, { type: 'audio/mpeg' }) });
  } catch (error) { postMessage({ error: error.message }); }
};
