// Studio-grade Web Audio API DJ Soundpad for YaCrossfade
// Routes through a dedicated compressor + algorithmic concert hall reverb directly to master output
// (bypasses Talk-Over music ducking). Supports 6 rich banquet/club pads + custom MP3/WAV samples.

export const SOUNDPAD_PADS = [
  { id: 'fanfare', label: 'Фанфары', key: 'F1', icon: '🎺' },
  { id: 'drumroll', label: 'Дробь', key: 'F2', icon: '🥁' },
  { id: 'applause', label: 'Аплод.', key: 'F3', icon: '👏' },
  { id: 'airhorn', label: 'Airhorn', key: 'F4', icon: '📣' },
  { id: 'scratch', label: 'Скретч', key: 'F5', icon: '💿' },
  { id: 'countdown', label: '3-2-1', key: 'F6', icon: '🎉' },
];

export class SoundboardEngine {
  constructor(getContextFn, connectNodeFn) {
    this.getContext = getContextFn;
    this.connectNode = connectNodeFn;
    this.outGain = null;
    this.compressor = null;
    this.reverb = null;
    this.reverbSend = null;
    this.distortionCurve = null;
    this.volume = 0.9;
    this.customBuffers = new Map();
    this.customNames = new Map();
    this.noiseBuffer = null;
    this.applauseBuffer = null;
    this.scratchFwdBuffer = null;
    this.scratchRevBuffer = null;
  }

  _makeDistortionCurve(amount = 45) {
    const n = 4096;
    const curve = new Float32Array(n);
    const k = amount;
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
    }
    return curve;
  }

  _buildHallImpulse(ctx, seconds = 1.85, decay = 2.6) {
    const rate = ctx.sampleRate;
    const len = Math.floor(rate * seconds);
    const impulse = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = impulse.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const env = Math.pow(1 - t, decay) * (i < rate * 0.012 ? i / (rate * 0.012) : 1);
        const white = Math.random() * 2 - 1;
        // Subtle high-frequency damping simulating natural concert hall air absorption
        lp = lp * 0.58 + white * 0.42;
        d[i] = (white * 0.35 + lp * 0.65) * env;
      }
      // Distinct early reflections for stereo width
      const erTimes = ch === 0 ? [0.011, 0.019, 0.031, 0.047] : [0.014, 0.023, 0.037, 0.053];
      for (let j = 0; j < erTimes.length; j++) {
        const idx = Math.floor(erTimes[j] * rate);
        if (idx < len) d[idx] += (0.55 - j * 0.1) * (j % 2 === 0 ? 1 : -1);
      }
    }
    return impulse;
  }

  _buildNoiseBuffer(ctx, seconds = 3.2) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    return buf;
  }

  _buildApplauseBuffer(ctx) {
    // Pre-rendered 3.6s crowd applause with ~260 realistic multi-transient hand claps
    const rate = ctx.sampleRate;
    const duration = 3.6;
    const len = Math.floor(rate * duration);
    const buf = ctx.createBuffer(2, len, rate);
    const L = buf.getChannelData(0);
    const R = buf.getChannelData(1);

    const clapCount = 260;
    for (let c = 0; c < clapCount; c++) {
      // Natural swell-in, rich body, tapering individual trailing claps
      const u = Math.random();
      const startSec = u < 0.15
        ? Math.pow(Math.random(), 0.7) * 0.55
        : u < 0.85
          ? 0.28 + Math.random() * 2.15
          : 2.1 + Math.pow(Math.random(), 1.5) * 1.25;
      const startIdx = Math.floor(startSec * rate);
      const pan = Math.random() * 2 - 1; // -1 left .. +1 right
      const gainL = Math.cos((pan + 1) * Math.PI * 0.25);
      const gainR = Math.sin((pan + 1) * Math.PI * 0.25);
      const envMacro =
        startSec < 0.35
          ? 0.25 + 0.75 * (startSec / 0.35)
          : startSec > 2.2
            ? Math.max(0.05, 1 - (startSec - 2.2) / 1.35)
            : 0.85 + Math.random() * 0.25;

      // One-pole + biquad-like resonant palm coloration
      const palmFreq = 950 + Math.random() * 1600;
      const w0 = (2 * Math.PI * palmFreq) / rate;
      const r = 0.78 + Math.random() * 0.12;
      const a1 = -2 * r * Math.cos(w0);
      const a2 = r * r;

      // Each human clap consists of 3 rapid micro-bursts ~7-11ms apart
      const bursts = 2 + (Math.random() > 0.35 ? 1 : 0);
      for (let b = 0; b < bursts; b++) {
        const bOffset = startIdx + Math.floor((b * (0.0065 + Math.random() * 0.005)) * rate);
        const bLen = Math.floor((0.018 + Math.random() * 0.022) * rate);
        const amp = (0.075 + Math.random() * 0.065) * envMacro * (b === bursts - 1 ? 1.0 : 0.65);
        let y1 = 0;
        let y2 = 0;
        for (let i = 0; i < bLen; i++) {
          const idx = bOffset + i;
          if (idx >= len) break;
          const localEnv = Math.exp(-i / (rate * (0.005 + Math.random() * 0.001)));
          const x = (Math.random() * 2 - 1) * localEnv;
          const y = x - a1 * y1 - a2 * y2;
          y2 = y1;
          y1 = y;
          const sample = Math.max(-1, Math.min(1, y * 0.24)) * amp;
          L[idx] += sample * gainL;
          R[idx] += sample * gainR;
        }
      }
    }

    // Soft-limit to prevent clipping while keeping lively dynamics
    for (let i = 0; i < len; i++) {
      L[i] = Math.tanh(L[i] * 1.15) * 0.92;
      R[i] = Math.tanh(R[i] * 1.15) * 0.92;
    }
    return buf;
  }

  _buildScratchBuffers(ctx) {
    // Vocal-formant ("Ahh / Fresh") harmonic waveform + subtle vinyl crackle
    const rate = ctx.sampleRate;
    const duration = 0.45;
    const len = Math.floor(rate * duration);
    const fwd = ctx.createBuffer(1, len, rate);
    const rev = ctx.createBuffer(1, len, rate);
    const fData = fwd.getChannelData(0);
    const rData = rev.getChannelData(0);

    const formants = [
      { f: 730, bw: 90, g: 1.0 },
      { f: 1090, bw: 110, g: 0.72 },
      { f: 2440, bw: 160, g: 0.36 },
    ];
    const baseF = 165;

    for (let i = 0; i < len; i++) {
      const t = i / rate;
      const env =
        t < 0.015 ? t / 0.015 : Math.exp(-(t - 0.015) * 4.2);
      // Glottal-like sawtooth excitation summed through vocal vowel formants
      let sig = 0;
      for (const fm of formants) {
        const harm = Math.round(fm.f / baseF) * baseF;
        sig += Math.sin(2 * Math.PI * harm * t) * fm.g * 0.45;
        sig += Math.sin(2 * Math.PI * (harm + baseF) * t) * fm.g * 0.25;
      }
      // Add punchy consonant edge at the start + vinyl texture
      const grit = (Math.random() * 2 - 1) * (t < 0.03 ? 0.38 : 0.045);
      const crackle = Math.random() > 0.996 ? (Math.random() * 2 - 1) * 0.22 : 0;
      const s = Math.tanh((sig * 0.9 + grit) * env + crackle) * 0.85;
      fData[i] = s;
      rData[len - 1 - i] = s;
    }
    return { fwd, rev };
  }

  _ensureBus() {
    const ctx = this.getContext();
    if (!this.outGain) {
      this.compressor = ctx.createDynamicsCompressor();
      this.compressor.threshold.value = -12;
      this.compressor.knee.value = 14;
      this.compressor.ratio.value = 4;
      this.compressor.attack.value = 0.004;
      this.compressor.release.value = 0.16;

      this.outGain = ctx.createGain();
      this.outGain.gain.value = this.volume;

      this.reverb = ctx.createConvolver();
      this.reverb.buffer = this._buildHallImpulse(ctx, 1.85, 2.6);
      this.reverbSend = ctx.createGain();
      this.reverbSend.gain.value = 0.85;

      this.reverbSend.connect(this.reverb);
      this.reverb.connect(this.outGain);
      this.outGain.connect(this.compressor);
      this.connectNode(this.compressor);

      this.distortionCurve = this._makeDistortionCurve(42);
    }
    if (!this.noiseBuffer) this.noiseBuffer = this._buildNoiseBuffer(ctx, 3.2);
    if (!this.applauseBuffer) this.applauseBuffer = this._buildApplauseBuffer(ctx);
    if (!this.scratchFwdBuffer) {
      const { fwd, rev } = this._buildScratchBuffers(ctx);
      this.scratchFwdBuffer = fwd;
      this.scratchRevBuffer = rev;
    }
    return ctx;
  }

  _routeWithReverb(ctx, node, wetAmount = 0.3) {
    node.connect(this.outGain);
    if (wetAmount > 0 && this.reverbSend) {
      const wet = ctx.createGain();
      wet.gain.value = wetAmount;
      node.connect(wet);
      wet.connect(this.reverbSend);
    }
  }

  setVolume(val) {
    this.volume = Math.max(0, Math.min(1.5, Number(val) || 0.9));
    if (this.outGain) {
      this.outGain.gain.value = this.volume;
    }
  }

  async loadCustomSample(padId, file) {
    const ctx = this._ensureBus();
    const buf = await file.arrayBuffer();
    const decoded = await ctx.decodeAudioData(buf);
    this.customBuffers.set(padId, decoded);
    this.customNames.set(padId, file.name);
    return file.name;
  }

  hasCustom(padId) {
    return this.customBuffers.has(padId);
  }

  clearCustom(padId) {
    this.customBuffers.delete(padId);
    this.customNames.delete(padId);
  }

  trigger(padId) {
    const ctx = this._ensureBus();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    const now = ctx.currentTime;

    if (this.customBuffers.has(padId)) {
      const src = ctx.createBufferSource();
      src.buffer = this.customBuffers.get(padId);
      src.connect(this.outGain);
      src.start(now);
      return;
    }

    if (padId === 'fanfare') this._playFanfare(ctx, now);
    else if (padId === 'drumroll') this._playDrumroll(ctx, now);
    else if (padId === 'applause') this._playApplause(ctx, now);
    else if (padId === 'airhorn') this._playAirhorn(ctx, now);
    else if (padId === 'scratch') this._playScratch(ctx, now);
    else if (padId === 'countdown') this._playCountdown(ctx, now);
  }

  _playFanfare(ctx, now) {
    // 4-voice heroic brass fanfare: G4 -> C5 -> E5 -> G5 with lower harmony, formants, vibrato & hall reverb
    const hits = [
      { t: 0.0, d: 0.16, notes: [196.0, 293.66, 392.0], vib: false },
      { t: 0.18, d: 0.16, notes: [261.63, 392.0, 523.25], vib: false },
      { t: 0.36, d: 0.19, notes: [329.63, 493.88, 659.25], vib: false },
      { t: 0.57, d: 1.55, notes: [261.63, 392.0, 523.25, 783.99], vib: true },
    ];

    for (const h of hits) {
      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, now + h.t);
      bus.gain.linearRampToValueAtTime(h.vib ? 0.34 : 0.28, now + h.t + 0.028);
      bus.gain.exponentialRampToValueAtTime(h.vib ? 0.22 : 0.001, now + h.t + h.d * 0.72);
      bus.gain.exponentialRampToValueAtTime(0.0001, now + h.t + h.d);

      // Dual brass formant peaking EQ for authentic horn bell bite
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 1.6;
      lp.frequency.setValueAtTime(680, now + h.t);
      lp.frequency.exponentialRampToValueAtTime(4600, now + h.t + 0.075);
      lp.frequency.exponentialRampToValueAtTime(1650, now + h.t + h.d);

      const f1 = ctx.createBiquadFilter();
      f1.type = 'peaking';
      f1.frequency.value = 650;
      f1.Q.value = 2.0;
      f1.gain.value = 4.5;

      const f2 = ctx.createBiquadFilter();
      f2.type = 'peaking';
      f2.frequency.value = 1650;
      f2.Q.value = 2.2;
      f2.gain.value = 3.8;

      lp.connect(f1);
      f1.connect(f2);
      f2.connect(bus);
      this._routeWithReverb(ctx, bus, h.vib ? 0.42 : 0.3);

      // Subtle vibrato LFO on the held triumphant final chord
      let lfo = null;
      let lfoGain = null;
      if (h.vib) {
        lfo = ctx.createOscillator();
        lfo.frequency.value = 5.4;
        lfoGain = ctx.createGain();
        lfoGain.gain.setValueAtTime(0, now + h.t);
        lfoGain.gain.linearRampToValueAtTime(2.6, now + h.t + 0.45);
        lfo.connect(lfoGain);
        lfo.start(now + h.t + 0.15);
        lfo.stop(now + h.t + h.d + 0.05);
      }

      h.notes.forEach((freq, idx) => {
        const panVal = h.notes.length > 1 ? ((idx / (h.notes.length - 1)) * 2 - 1) * 0.55 : 0;
        const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
        if (panner) {
          panner.pan.value = panVal;
          panner.connect(lp);
        }
        const dest = panner || lp;

        // Layer detuned sawtooth + warm triangle core per voice
        const detunes = [-7, 6];
        for (const dt of detunes) {
          const osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(freq * 0.985, now + h.t);
          osc.frequency.exponentialRampToValueAtTime(freq, now + h.t + 0.032);
          osc.detune.value = dt;
          if (lfoGain) lfoGain.connect(osc.frequency);
          const vg = ctx.createGain();
          vg.gain.value = 0.28 / h.notes.length;
          osc.connect(vg);
          vg.connect(dest);
          osc.start(now + h.t);
          osc.stop(now + h.t + h.d + 0.04);
        }

        const core = ctx.createOscillator();
        core.type = 'triangle';
        core.frequency.setValueAtTime(freq, now + h.t);
        const cg = ctx.createGain();
        cg.gain.value = 0.22 / h.notes.length;
        core.connect(cg);
        cg.connect(dest);
        core.start(now + h.t);
        core.stop(now + h.t + h.d + 0.04);
      });
    }
  }

  _playDrumroll(ctx, now) {
    // Realistic snare roll (body pitch-drop + snare wires + L/R stick pan) into kick + metallic crash
    let t = 0;
    let step = 0.092;
    let stick = 0;
    while (t < 1.62) {
      const progress = t / 1.62;
      const vol = (0.09 + Math.pow(progress, 1.35) * 0.34) * (stick % 2 === 0 ? 1.0 : 0.88);
      const panner = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
      if (panner) {
        panner.pan.value = stick % 2 === 0 ? -0.22 : 0.22;
        this._routeWithReverb(ctx, panner, 0.24);
      }
      const dest = panner || this.outGain;

      // Drum body tone
      const body = ctx.createOscillator();
      body.type = 'triangle';
      body.frequency.setValueAtTime(235 + progress * 15, now + t);
      body.frequency.exponentialRampToValueAtTime(155, now + t + 0.045);
      const bg = ctx.createGain();
      bg.gain.setValueAtTime(vol * 0.65, now + t);
      bg.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.052);
      body.connect(bg);
      bg.connect(dest);
      body.start(now + t);
      body.stop(now + t + 0.06);

      // Snare wires
      const wire = ctx.createBufferSource();
      wire.buffer = this.noiseBuffer;
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 1250;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 3200 + progress * 600;
      bp.Q.value = 1.1;
      const wg = ctx.createGain();
      wg.gain.setValueAtTime(vol * 0.9, now + t);
      wg.gain.exponentialRampToValueAtTime(0.0001, now + t + 0.068);
      wire.connect(hp);
      hp.connect(bp);
      bp.connect(wg);
      wg.connect(dest);
      wire.start(now + t, Math.random() * 1.4, 0.075);

      t += step;
      step = Math.max(0.036, step * 0.945);
      stick++;
    }

    const hitAt = now + 1.66;
    // Punchy finale kick
    const kick = ctx.createOscillator();
    kick.type = 'sine';
    kick.frequency.setValueAtTime(125, hitAt);
    kick.frequency.exponentialRampToValueAtTime(42, hitAt + 0.14);
    const kg = ctx.createGain();
    kg.gain.setValueAtTime(0.65, hitAt);
    kg.gain.exponentialRampToValueAtTime(0.0001, hitAt + 0.42);
    kick.connect(kg);
    kg.connect(this.outGain);
    kick.start(hitAt);
    kick.stop(hitAt + 0.45);

    // 6-partial inharmonic metallic cymbal crash + bright noise shimmer
    const crashBus = ctx.createGain();
    crashBus.gain.setValueAtTime(0.001, hitAt);
    crashBus.gain.linearRampToValueAtTime(0.46, hitAt + 0.008);
    crashBus.gain.exponentialRampToValueAtTime(0.0001, hitAt + 2.2);

    const crashHp = ctx.createBiquadFilter();
    crashHp.type = 'highpass';
    crashHp.frequency.value = 4200;
    crashHp.connect(crashBus);
    this._routeWithReverb(ctx, crashBus, 0.45);

    const partials = [310, 446, 561, 795, 1085, 1490];
    for (const f of partials) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = f;
      const pg = ctx.createGain();
      pg.gain.value = 0.06;
      osc.connect(pg);
      pg.connect(crashHp);
      osc.start(hitAt);
      osc.stop(hitAt + 2.25);
    }

    const shimmer = ctx.createBufferSource();
    shimmer.buffer = this.noiseBuffer;
    const sg = ctx.createGain();
    sg.gain.value = 0.65;
    shimmer.connect(sg);
    sg.connect(crashHp);
    shimmer.start(hitAt, 0, 2.25);
  }

  _playApplause(ctx, now) {
    const src = ctx.createBufferSource();
    src.buffer = this.applauseBuffer;
    src.playbackRate.value = 0.97 + Math.random() * 0.06;

    const eq = ctx.createBiquadFilter();
    eq.type = 'peaking';
    eq.frequency.value = 2200;
    eq.Q.value = 1.0;
    eq.gain.value = 3.0;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.88, now);
    gain.gain.setValueAtTime(0.88, now + 2.8);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.6);

    src.connect(eq);
    eq.connect(gain);
    this._routeWithReverb(ctx, gain, 0.32);
    src.start(now);
  }

  _playAirhorn(ctx, now) {
    // Classic Jamaican/club triple-blast airhorn with saturation, formants & slapback delay
    const freqs = [208, 415, 429, 456, 482];
    const blasts = [
      { t: 0.0, d: 0.16 },
      { t: 0.21, d: 0.16 },
      { t: 0.42, d: 0.78 },
    ];

    const delay = ctx.createDelay(0.5);
    delay.delayTime.value = 0.115;
    const fb = ctx.createGain();
    fb.gain.value = 0.26;
    const dWet = ctx.createGain();
    dWet.gain.value = 0.32;
    delay.connect(fb);
    fb.connect(delay);
    delay.connect(dWet);
    this._routeWithReverb(ctx, dWet, 0.3);

    for (const b of blasts) {
      const shaper = ctx.createWaveShaper();
      shaper.curve = this.distortionCurve;
      shaper.oversample = '2x';

      const f1 = ctx.createBiquadFilter();
      f1.type = 'peaking';
      f1.frequency.value = 1250;
      f1.Q.value = 2.0;
      f1.gain.value = 6;

      const f2 = ctx.createBiquadFilter();
      f2.type = 'bandpass';
      f2.frequency.value = 2150;
      f2.Q.value = 0.85;

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now + b.t);
      g.gain.linearRampToValueAtTime(0.42, now + b.t + 0.012);
      g.gain.setValueAtTime(0.36, now + b.t + Math.max(0.02, b.d - 0.09));
      g.gain.exponentialRampToValueAtTime(0.0001, now + b.t + b.d);

      shaper.connect(f1);
      f1.connect(f2);
      f2.connect(g);
      this._routeWithReverb(ctx, g, 0.35);
      g.connect(delay);

      for (const f of freqs) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f * 0.94, now + b.t);
        osc.frequency.exponentialRampToValueAtTime(f * 1.01, now + b.t + 0.025);
        osc.frequency.setValueAtTime(f, now + b.t + 0.05);
        osc.frequency.exponentialRampToValueAtTime(f * 0.96, now + b.t + b.d);
        const og = ctx.createGain();
        og.gain.value = 0.24;
        osc.connect(og);
        og.connect(shaper);
        osc.start(now + b.t);
        osc.stop(now + b.t + b.d + 0.02);
      }
    }
  }

  _playScratch(ctx, now) {
    // 4-stroke chirp DJ scratch using pre-rendered vocal-formant forward/reverse buffers
    const strokes = [
      { t: 0.0, dur: 0.14, buf: this.scratchFwdBuffer, r0: 0.6, r1: 2.5, g: 0.85, f0: 900, f1: 3100 },
      { t: 0.135, dur: 0.13, buf: this.scratchRevBuffer, r0: 2.3, r1: 0.52, g: 0.78, f0: 2800, f1: 800 },
      { t: 0.28, dur: 0.095, buf: this.scratchFwdBuffer, r0: 1.05, r1: 2.85, g: 0.92, f0: 1200, f1: 3400 },
      { t: 0.38, dur: 0.22, buf: this.scratchRevBuffer, r0: 2.1, r1: 0.38, g: 0.88, f0: 2400, f1: 680 },
    ];

    for (const s of strokes) {
      const src = ctx.createBufferSource();
      src.buffer = s.buf;
      src.playbackRate.setValueAtTime(s.r0, now + s.t);
      src.playbackRate.exponentialRampToValueAtTime(s.r1, now + s.t + s.dur);

      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 1.6;
      bp.frequency.setValueAtTime(s.f0, now + s.t);
      bp.frequency.exponentialRampToValueAtTime(s.f1, now + s.t + s.dur);

      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now + s.t);
      g.gain.linearRampToValueAtTime(s.g, now + s.t + 0.012);
      g.gain.setValueAtTime(s.g * 0.9, now + s.t + Math.max(0.015, s.dur - 0.025));
      g.gain.exponentialRampToValueAtTime(0.0001, now + s.t + s.dur);

      src.connect(bp);
      bp.connect(g);
      this._routeWithReverb(ctx, g, 0.14);
      src.start(now + s.t, 0, Math.min(s.dur + 0.04, s.buf.duration));
    }
  }

  _playCountdown(ctx, now) {
    // Synchronized Russian voice (graceful fallback if unavailable) + synth stabs + riser + 808 drop & chime
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        const speak = (text, delayMs, rate = 1.15, pitch = 1.0) => {
          setTimeout(() => {
            try {
              const u = new SpeechSynthesisUtterance(text);
              u.lang = 'ru-RU';
              u.rate = rate;
              u.pitch = pitch;
              u.volume = Math.min(1, this.volume);
              const ruVoice = window.speechSynthesis
                .getVoices()
                .find((v) => v.lang && v.lang.toLowerCase().startsWith('ru'));
              if (ruVoice) u.voice = ruVoice;
              window.speechSynthesis.speak(u);
            } catch {
              // Ignore speech error
            }
          }, delayMs);
        };
        speak('Три!', 0, 1.15, 0.95);
        speak('Два!', 750, 1.18, 1.02);
        speak('Один!', 1500, 1.2, 1.12);
        speak('Поехали!', 2250, 1.1, 1.18);
      }
    } catch {
      // Fallback to pure synth countdown
    }

    // Punchy club synth chord stabs on 3, 2, 1
    const stabs = [
      { t: 0.0, notes: [261.63, 392.0, 523.25] },
      { t: 0.75, notes: [293.66, 440.0, 587.33] },
      { t: 1.5, notes: [329.63, 493.88, 659.25] },
    ];
    for (const st of stabs) {
      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, now + st.t);
      bus.gain.linearRampToValueAtTime(0.28, now + st.t + 0.015);
      bus.gain.exponentialRampToValueAtTime(0.0001, now + st.t + 0.42);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(3400, now + st.t);
      lp.frequency.exponentialRampToValueAtTime(480, now + st.t + 0.4);
      lp.connect(bus);
      this._routeWithReverb(ctx, bus, 0.35);

      for (const f of st.notes) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = f;
        osc.connect(lp);
        osc.start(now + st.t);
        osc.stop(now + st.t + 0.45);
      }
    }

    // Escalating white-noise riser sweeping into the drop
    const riser = ctx.createBufferSource();
    riser.buffer = this.noiseBuffer;
    const rFilter = ctx.createBiquadFilter();
    rFilter.type = 'bandpass';
    rFilter.Q.value = 1.8;
    rFilter.frequency.setValueAtTime(350, now);
    rFilter.frequency.exponentialRampToValueAtTime(6500, now + 2.22);
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0.02, now);
    rg.gain.exponentialRampToValueAtTime(0.32, now + 2.22);
    rg.gain.exponentialRampToValueAtTime(0.0001, now + 2.3);
    riser.connect(rFilter);
    rFilter.connect(rg);
    this._routeWithReverb(ctx, rg, 0.25);
    riser.start(now, 0, 2.35);

    // Massive 808 sub-bass drop + celebratory sparkle chord at 2.25s
    const dropAt = now + 2.25;
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(155, dropAt);
    sub.frequency.exponentialRampToValueAtTime(32, dropAt + 1.05);
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0.001, dropAt);
    sg.gain.linearRampToValueAtTime(0.75, dropAt + 0.02);
    sg.gain.exponentialRampToValueAtTime(0.0001, dropAt + 1.15);
    sub.connect(sg);
    sg.connect(this.outGain);
    sub.start(dropAt);
    sub.stop(dropAt + 1.2);

    // Sparkling chime burst
    const chimes = [523.25, 659.25, 783.99, 1046.5, 1318.5];
    chimes.forEach((f, idx) => {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0.0001, dropAt + idx * 0.03);
      cg.gain.linearRampToValueAtTime(0.18, dropAt + idx * 0.03 + 0.01);
      cg.gain.exponentialRampToValueAtTime(0.0001, dropAt + idx * 0.03 + 1.3);
      osc.connect(cg);
      this._routeWithReverb(ctx, cg, 0.55);
      osc.start(dropAt + idx * 0.03);
      osc.stop(dropAt + idx * 0.03 + 1.35);
    });
  }
}
