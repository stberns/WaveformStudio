let model;

// Calibrated for a conversational narration pace.
const narratorSpeed = {
  bf_emma: .84,
  bf_isabella: .88,
  bm_daniel: .96,
  bm_lewis: .94,
  bm_george: 1.09,
};

const titleExpansions = {Dr:'Doctor', Mr:'Mister', Mrs:'Missus', Ms:'Ms', Prof:'Professor', Rev:'Reverend'};
const censoredWords = /(?<![\p{L}\p{N}])(?:fucks?|fucked|fucking|fuckers?|motherfuck(?:er|ers|ing)?|shits?|shitty|bullshit|bitch(?:es|ing)?|asshole(?:s)?|arsehole(?:s)?|cunts?|twats?|bollocks|piss(?:ed|ing|es)?|damn(?:ed|it)?|arse|shat|wank(?:er|ers|ing)?|dick(?:head(?:s)?|s)?|pricks?|bastards?|sluts?|whores?|nigg(?:er|ers|a|as)|fagg?ots?|trann(?:y|ies)|retard(?:s|ed)?|paki(?:s)?|chinks?|spics?|kikes?)(?![\p{L}\p{N}])/iu;

function prepareSpeechText(text) {
  return text.replace(/\b(Dr|Mr|Mrs|Ms|Prof|Rev)\.(?=\s+\p{Lu})/gu,(_,title)=>titleExpansions[title]);
}

function protectSpeechPeaks(samples) {
  let peak=0;
  for (const sample of samples) peak=Math.max(peak,Math.abs(sample));
  if (peak<=.9) return;
  const gain=.9/peak;
  for (let i=0;i<samples.length;i++) samples[i]*=gain;
}

function narrationPhrases(text, radio) {
  const segmenter = new Intl.Segmenter('en-GB', {granularity:'sentence'});
  const phrases = [];
  for (const paragraph of text.trim().split(/\n\s*\n/)) {
    const sentences = [...segmenter.segment(paragraph.replace(/\s+/g,' ').trim())];
    for (const {segment} of sentences) {
      let rest = segment.trim();
      while (rest.length > 240) {
        const window = rest.slice(0,240);
        const clause = Math.max(...[...window.matchAll(/[,;:—](?=\s)/g)].map(match=>match.index+1),0);
        const cut = clause >= 80 ? clause : window.lastIndexOf(' ') > 0 ? window.lastIndexOf(' ') : 240;
        phrases.push({text:rest.slice(0,cut).trim(), pause:clause===cut ? .145 : .075});
        rest = rest.slice(cut).trim();
      }
      if (rest) phrases.push({text:rest, pause:/[?!]["”')\]]*$/.test(rest) ? .31 : .24});
    }
    if (sentences.length && phrases.length) phrases.at(-1).pause = .43;
  }
  if (radio) {
    for (const phrase of phrases) phrase.pause *= .72;
  }
  return phrases;
}

function trimPhrase(audio, sampleRate) {
  const padding = Math.round(sampleRate*.025);
  let first = audio.findIndex(sample=>Math.abs(sample)>.0025);
  if (first<0) return audio;
  let last = audio.length-1;
  while (last>first && Math.abs(audio[last])<=.0025) last--;
  const trimmed = audio.slice(Math.max(0,first-padding),Math.min(audio.length,last+padding+1));
  const fade = Math.min(Math.round(sampleRate*.005),Math.floor(trimmed.length/2));
  for (let i=0;i<fade;i++) {
    trimmed[i] *= i/fade;
    trimmed[trimmed.length-1-i] *= i/fade;
  }
  return trimmed;
}

function removeTakesTail(audio, rate) {
  const frameSize = Math.round(rate*.01);
  const start = Math.max(0,audio.length-Math.round(rate*1.2));
  const frames = [];
  for (let end=audio.length;end-frameSize>=start;end-=frameSize) {
    let energy=0, difference=0;
    for (let i=end-frameSize;i<end;i++) {
      energy += audio[i]*audio[i];
      if (i>0) difference += (audio[i]-audio[i-1])**2;
    }
    frames.unshift({end,rms:Math.sqrt(energy/frameSize),noise:difference/Math.max(energy,1e-9)});
  }
  const last = frames.findLastIndex(frame=>frame.rms>.009);
  for(let i=last-1;i>=Math.max(2,last-24);i--) {
    const noisy = frame=>frame.rms>.009 && frame.noise>.75;
    if (!frames.slice(i-2,i+1).every(noisy)) continue;
    const tail=frames.slice(i+1,last+1);
    const voiced=tail.filter(frame=>frame.rms>.018 && frame.noise<.25);
    if (voiced.length>=3 && tail.filter(noisy).length<3) {
      return audio.subarray(0,Math.min(audio.length,frames[i].end+frameSize));
    }
  }
  return audio;
}

function finishRadioVoice(samples, sampleRate) {
  const lowCut = 1 - Math.exp(-2*Math.PI*75/sampleRate);
  const presenceCut = 1 - Math.exp(-2*Math.PI*2600/sampleRate);
  const attack = 1 - Math.exp(-1/(sampleRate*.004));
  const release = 1 - Math.exp(-1/(sampleRate*.075));
  const threshold = .23;
  let low=0, mid=0, envelope=0, peak=0;
  for (let i=0; i<samples.length; i++) {
    low += lowCut*(samples[i]-low);
    const clean = samples[i]-low;
    mid += presenceCut*(clean-mid);
    const bright = clean+.14*(clean-mid);
    const level = Math.abs(bright);
    envelope += (level>envelope ? attack : release)*(level-envelope);
    const compression = envelope>threshold ? Math.sqrt(threshold/envelope) : 1;
    samples[i] = bright*compression;
    peak = Math.max(peak,Math.abs(samples[i]));
  }
  if (peak>0) {
    const gain = Math.min(1.8,.84/peak);
    for (let i=0; i<samples.length; i++) samples[i] *= gain;
  }
}

self.onmessage = async ({data: {text, voice}}) => {
  if (censoredWords.test(text.normalize('NFKC'))) {
    self.postMessage({blocked:true});
    return;
  }
  try {
    if (!model) {
      self.postMessage({status:'Downloading the voice model…'});
      const {KokoroTTS} = await import('https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js');
      model = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
        dtype:'q8', device:'wasm'
      });
    }
    self.postMessage({status:'Generating narration…'});
    const speed = narratorSpeed[voice];
    const radio = voice === 'bm_george';
    const phrases = narrationPhrases(prepareSpeechText(text),radio);
    const chunks = [];
    let length = 0;
    let sampleRate;
    for (const [i, phrase] of phrases.entries()) {
      const {audio, sampling_rate} = await model.generate(phrase.text, {voice, speed});
      sampleRate = sampling_rate;
      const femaleTakesQuestion = (voice==='bf_emma' || voice==='bf_isabella') && /\btakes\?["”')\]]*$/i.test(phrase.text);
      const clean = femaleTakesQuestion ? removeTakesTail(audio,sampleRate) : audio;
      const samples = trimPhrase(clean,sampleRate);
      const gap = i < phrases.length-1 ? Math.round(phrase.pause*sampleRate) : 0;
      chunks.push({samples, offset:length});
      length += samples.length + gap;
    }
    if (!length) throw Error('No speech generated');
    const samples = new Float32Array(length);
    for (const chunk of chunks) samples.set(chunk.samples,chunk.offset);
    if (radio) finishRadioVoice(samples,sampleRate);
    protectSpeechPeaks(samples);
    self.postMessage({samples,sampleRate},[samples.buffer]);
  } catch (error) {
    self.postMessage({error:error.message});
  }
};
