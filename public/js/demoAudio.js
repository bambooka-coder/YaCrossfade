// Generates 5 pleasant musical stereo WAV demo tracks so crossfade and
// spectrum visualizer can be tested immediately without a Yandex account.

function makeCoverSvg(c1, c2, accent, glyph) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">
      <defs>
        <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="${c1}"/>
          <stop offset="100%" stop-color="${c2}"/>
        </linearGradient>
        <radialGradient id="r" cx="65%" cy="30%" r="60%">
          <stop offset="0%" stop-color="${accent}" stop-opacity="0.75"/>
          <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="400" height="400" fill="url(#g)"/>
      <rect width="400" height="400" fill="url(#r)"/>
      <circle cx="200" cy="200" r="118" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="2"/>
      <circle cx="200" cy="200" r="78" fill="rgba(0,0,0,0.25)" stroke="${accent}" stroke-width="3"/>
      <text x="200" y="218" text-anchor="middle" font-family="system-ui, sans-serif" font-size="60" font-weight="700" fill="white" opacity="0.92">${glyph}</text>
    </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function encodeWavStereo(left, right, sampleRate) {
  const length = left.length;
  const buffer = new ArrayBuffer(44 + length * 4);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + length * 4, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // Stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, length * 4, true);

  let offset = 44;
  for (let i = 0; i < length; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
    view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
    offset += 4;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function midiToHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function synthesizeDemoTrack(spec) {
  const sampleRate = 22050;
  const durationSec = spec.durationSec;
  const numSamples = Math.floor(sampleRate * durationSec);
  const left = new Float32Array(numSamples);
  const right = new Float32Array(numSamples);

  const beatSec = 60 / spec.bpm;
  const barSec = beatSec * 4;
  const chords = spec.chords;

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const barIdx = Math.floor(t / barSec) % chords.length;
    const chord = chords[barIdx];
    const barPos = (t % barSec) / barSec;
    const beatPos = (t % beatSec) / beatSec;
    const stepIdx = Math.floor(t / (beatSec / 2)) % 8;
    const stepPos = (t % (beatSec / 2)) / (beatSec / 2);

    // Subtle track fade-in & outro fade-out structure
    const introEnv = Math.min(1, t / spec.fadeInEnd);
    const outroEnv = t > spec.fadeOutStart
      ? Math.max(0.08, 1 - (t - spec.fadeOutStart) / (durationSec - spec.fadeOutStart))
      : 1;
    const env = introEnv * outroEnv;

    // Warm lush pad chord (slight stereo detune)
    let padL = 0;
    let padR = 0;
    for (let c = 0; c < chord.length; c++) {
      const f = midiToHz(chord[c]);
      const lfo = 1 + 0.002 * Math.sin(2 * Math.PI * (0.4 + c * 0.15) * t);
      const sL = Math.sin(2 * Math.PI * f * lfo * t) + 0.35 * Math.sin(2 * Math.PI * f * 2 * t);
      const sR = Math.sin(2 * Math.PI * f / lfo * t + 0.6) + 0.35 * Math.sin(2 * Math.PI * f * 2 * t + 0.4);
      const pan = (c / (chord.length - 1)) * 0.6 + 0.2;
      padL += sL * (1 - pan);
      padR += sR * pan;
    }
    padL *= 0.11;
    padR *= 0.11;

    // Punchy synth bass following root
    const bassFreq = midiToHz(chord[0] - 12);
    const bassEnv = Math.exp(-beatPos * (spec.bassDecay || 4.2));
    const bass =
      (Math.sin(2 * Math.PI * bassFreq * t) +
        0.4 * Math.tanh(2 * Math.sin(2 * Math.PI * bassFreq * t))) *
      bassEnv *
      0.22;

    // Shimmering arpeggio
    const arpNote = chord[stepIdx % chord.length] + (stepIdx >= 4 ? 12 : 0) + (spec.arpShift || 0);
    const arpFreq = midiToHz(arpNote);
    const arpEnv = Math.exp(-stepPos * 6.5) * (0.5 + 0.5 * Math.sin(barPos * Math.PI));
    const arpSig =
      (Math.sin(2 * Math.PI * arpFreq * t) + 0.25 * Math.sin(2 * Math.PI * arpFreq * 3 * t)) *
      arpEnv *
      spec.arpGain;
    const arpPan = 0.5 + 0.42 * Math.sin(stepIdx * 1.1);

    // Kick drum
    const kickEnv = Math.exp(-beatPos * 11);
    const kickFreq = 48 + 115 * Math.exp(-beatPos * 28);
    const kick = Math.sin(2 * Math.PI * kickFreq * (beatPos * beatSec)) * kickEnv * spec.kickGain;

    // Soft hi-hat noise
    const hatPhase = (t % (beatSec / 2)) / (beatSec / 2);
    const isOffbeat = Math.floor(t / (beatSec / 2)) % 2 === 1;
    const pseudoRand = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
    const noise = (pseudoRand - Math.floor(pseudoRand)) * 2 - 1;
    const hat = noise * Math.exp(-hatPhase * 28) * (isOffbeat ? spec.hatGain : spec.hatGain * 0.35);

    const mixL = (padL + bass + arpSig * (1 - arpPan) + kick + hat * 0.85) * env * spec.master;
    const mixR = (padR + bass + arpSig * arpPan + kick + hat * 1.1) * env * spec.master;

    left[i] = Math.tanh(mixL);
    right[i] = Math.tanh(mixR);
  }

  return URL.createObjectURL(encodeWavStereo(left, right, sampleRate));
}

const DEMO_SPECS = [
  {
    id: 'demo-1',
    title: 'Ночной Неон',
    version: 'Demo Mix',
    artist: 'Sintez Lab',
    album: 'Crossfade Sessions',
    bpm: 118,
    durationSec: 28,
    fadeInEnd: 1.8,
    fadeOutStart: 22.5,
    chords: [
      [57, 60, 64, 67], // Am7
      [53, 57, 60, 64], // Fmaj7
      [55, 59, 62, 65], // G7
      [52, 55, 59, 62], // Em7
    ],
    arpGain: 0.14,
    kickGain: 0.32,
    hatGain: 0.08,
    master: 0.85,
    r128: { i: -12.4, tp: -0.8 },
    cover: makeCoverSvg('#1e1b4b', '#4c1d95', '#ffcc00', '01'),
  },
  {
    id: 'demo-2',
    title: 'Северное Сияние',
    version: 'Ambient Cut',
    artist: 'Полярный Вектор',
    album: 'Crossfade Sessions',
    bpm: 102,
    durationSec: 28,
    fadeInEnd: 2.2,
    fadeOutStart: 22.0,
    chords: [
      [50, 53, 57, 60], // Dm7
      [48, 52, 55, 59], // Cmaj7
      [46, 50, 53, 57], // Bbmaj7
      [45, 48, 52, 55], // Am7
    ],
    arpGain: 0.12,
    arpShift: 12,
    kickGain: 0.24,
    hatGain: 0.06,
    master: 0.82,
    r128: { i: -15.6, tp: -1.2 },
    cover: makeCoverSvg('#042f2e', '#0f766e', '#2de2e6', '02'),
  },
  {
    id: 'demo-3',
    title: 'Импульс Города',
    version: 'Club Edit',
    artist: 'Маяк 24',
    album: 'Crossfade Sessions',
    bpm: 126,
    durationSec: 26,
    fadeInEnd: 1.0,
    fadeOutStart: 20.5,
    chords: [
      [52, 55, 59, 62], // Em7
      [48, 52, 55, 59], // Cmaj7
      [50, 54, 57, 62], // D
      [47, 50, 54, 57], // Bm7
    ],
    arpGain: 0.17,
    bassDecay: 5.5,
    kickGain: 0.38,
    hatGain: 0.1,
    master: 0.88,
    r128: { i: -10.8, tp: -0.3 },
    cover: makeCoverSvg('#431407', '#9a3412', '#ff6b4a', '03'),
  },
  {
    id: 'demo-4',
    title: 'Тёплый Горизонт',
    version: 'Sunset Take',
    artist: 'Night & Wave',
    album: 'Crossfade Sessions',
    bpm: 96,
    durationSec: 30,
    fadeInEnd: 2.5,
    fadeOutStart: 23.5,
    chords: [
      [55, 59, 62, 66], // Gmaj7
      [52, 55, 59, 62], // Em7
      [48, 52, 55, 59], // Cmaj7
      [50, 54, 57, 60], // D7
    ],
    arpGain: 0.11,
    kickGain: 0.2,
    hatGain: 0.05,
    master: 0.8,
    r128: { i: -16.2, tp: -1.4 },
    cover: makeCoverSvg('#3b0764', '#86198f', '#f472b6', '04'),
  },
  {
    id: 'demo-5',
    title: 'Электрический Дождь',
    version: 'Studio Demo',
    artist: 'Хронограф',
    album: 'Crossfade Sessions',
    bpm: 122,
    durationSec: 27,
    fadeInEnd: 1.5,
    fadeOutStart: 21.5,
    chords: [
      [53, 56, 60, 63], // Fm7
      [51, 55, 58, 62], // Ebmaj7
      [49, 53, 56, 60], // Dbmaj7
      [48, 51, 55, 58], // Cm7
    ],
    arpGain: 0.16,
    kickGain: 0.34,
    hatGain: 0.09,
    master: 0.86,
    r128: { i: -11.5, tp: -0.6 },
    cover: makeCoverSvg('#0f172a', '#1d4ed8', '#ffcc00', '05'),
  },
];

let cachedDemoTracks = null;

export function getDemoTracks() {
  if (cachedDemoTracks) return cachedDemoTracks;
  cachedDemoTracks = DEMO_SPECS.map((spec) => ({
    id: spec.id,
    albumId: 'demo-album',
    title: spec.title,
    version: spec.version,
    artists: [{ id: 'demo-artist', name: spec.artist }],
    albumTitle: spec.album,
    coverUri: spec.cover,
    durationMs: spec.durationSec * 1000,
    available: true,
    isDemo: true,
    audioUrl: synthesizeDemoTrack(spec),
    qualityLabel: 'DEMO WAV',
    fade: {
      inStart: 0.4,
      inStop: spec.fadeInEnd,
      outStart: spec.fadeOutStart,
      outStop: spec.durationSec,
    },
    r128: spec.r128,
    liked: spec.id === 'demo-1' || spec.id === 'demo-3',
  }));
  return cachedDemoTracks;
}
