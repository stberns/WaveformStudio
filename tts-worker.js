let model;

// Calibrated for a conversational narration pace.
const narratorSpeed = {
  bf_emma: .84,
  bf_isabella: .88,
  bm_daniel: .96,
  bm_lewis: .94,
  bm_george: 1.09,
};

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
    const phrases = narrationPhrases(text,radio);
    const chunks = [];
    let length = 0;
    let sampleRate;
    for (const [i, phrase] of phrases.entries()) {
      const {audio, sampling_rate} = await model.generate(phrase.text, {voice, speed});
      sampleRate = sampling_rate;
      const samples = trimPhrase(audio,sampleRate);
      const gap = i < phrases.length-1 ? Math.round(phrase.pause*sampleRate) : 0;
      chunks.push({samples, offset:length});
      length += samples.length + gap;
    }
    if (!length) throw Error('No speech generated');
    const samples = new Float32Array(length);
    for (const chunk of chunks) samples.set(chunk.samples,chunk.offset);
    if (radio) finishRadioVoice(samples,sampleRate);
    self.postMessage({samples,sampleRate},[samples.buffer]);
  } catch (error) {
    self.postMessage({error:error.message});
  }
};
