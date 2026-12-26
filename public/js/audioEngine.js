// Dual-deck Web Audio API Crossfade & DJ Engine with:
// - Seamless preloading on the inactive deck
// - 4 selectable crossfade curves (equal-power, s-curve, linear, dj-cut)
// - 5 Transition FX (clean, bass-swap, filter-sweep, echo-out, vinyl-brake)
// - Live DJ console (One-Knob Filter, 3-band EQ + Kill, Speed/Pitch, Slowed+Reverb, Bass Boost, Limiter)
// - Hot Cue & Loop (2/4/8s)
// - Lightweight real-time Auto-BPM detector & Stereo VU telemetry
// - Master & independent Headphones Pre-Cue Monitor with setSinkId() output routing

export const TRANSITION_FX_LABELS = {
  'auto-smart': 'Авто-микс',
  clean: 'Чистый',
  'bass-swap': 'Bass Swap',
  'filter-sweep': 'Filter Sweep',
  'echo-out': 'Echo Out',
  'vinyl-brake': 'Vinyl Brake',
};

export function evalCurve(type, direction, t) {
  const x = Math.max(0, Math.min(1, t));
  let gainOut = 1 - x;
  let gainIn = x;

  if (type === 'equal-power') {
    gainOut = Math.cos((x * Math.PI) / 2);
    gainIn = Math.sin((x * Math.PI) / 2);
  } else if (type === 's-curve') {
    const s = x * x * (3 - 2 * x);
    gainOut = 1 - s;
    gainIn = s;
  } else if (type === 'dj-cut') {
    gainOut = Math.pow(1 - x, 2.2);
    gainIn = 1 - Math.pow(1 - x, 2.2);
  } else {
    gainOut = 1 - x;
    gainIn = x;
  }

  return direction === 'out' ? gainOut : gainIn;
}

export function buildCurveArray(type, direction, samples = 128) {
  const arr = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    const t = i / (samples - 1);
    arr[i] = Math.max(0.0001, evalCurve(type, direction, t));
  }
  if (direction === 'out') {
    arr[0] = 1;
    arr[samples - 1] = 0;
  } else {
    arr[0] = 0;
    arr[samples - 1] = 1;
  }
  return arr;
}

function computeNormGain(track, profile, enabled) {
  if (!enabled) return { gain: 1, deltaDb: 0, source: 'off' };
  const hasApiR128 = track?.r128 && typeof track.r128.i === 'number' && Number.isFinite(track.r128.i);
  const hasMeasured = profile && typeof profile.lufs === 'number' && Number.isFinite(profile.lufs);
  if (!hasApiR128 && !hasMeasured) return { gain: 1, deltaDb: 0, source: 'none' };

  const lufs = hasApiR128 ? track.r128.i : profile.lufs;
  // Target punchy banquet/club loudness so quiet older tracks match modern masters
  const targetLufs = -11.0;
  const deltaDb = Math.max(-10, Math.min(11, targetLufs - lufs));
  return {
    gain: Math.pow(10, deltaDb / 20),
    deltaDb: Math.round(deltaDb * 10) / 10,
    source: hasApiR128 ? 'r128' : 'measured',
  };
}

const DANCE_GENRES_RE = /dance|electronic|house|club|techno|disco|pop|hiphop|rnb|edm|trance|eurodance|synthpop/i;

function generateReverbImpulse(ctx, seconds = 2.4, decay = 2.6) {
  const rate = ctx.sampleRate;
  const length = Math.floor(rate * seconds);
  const buffer = ctx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let last = 0;
    for (let i = 0; i < length; i++) {
      const env = Math.pow(1 - i / length, decay);
      const white = Math.random() * 2 - 1;
      last = last * 0.45 + white * 0.55;
      data[i] = last * env * 0.65;
    }
  }
  return buffer;
}

export class DualDeckAudioEngine extends EventTarget {
  constructor(getStreamUrlFn) {
    super();
    this.getStreamUrl = getStreamUrlFn;

    this.ctx = null;
    this.masterSumBus = null;
    this.masterGain = null;
    this.duckGain = null;
    this.talkoverVocalFilter = null;
    this.talkoverGain = null;
    this.talkoverEnabled = false;
    this.rollTimer = null;
    this.rollStartSec = 0;
    this.masterLimiter = null;
    this.analyser = null;
    this.analyserL = null;
    this.analyserR = null;
    this.vuBufL = null;
    this.vuBufR = null;
    this.bpmFreqBuf = null;

    // Master DJ DSP nodes
    this.eqLow = null;
    this.eqMid = null;
    this.eqHigh = null;
    this.bassBoostFilter = null;
    this.djFilter = null;
    this.dryGain = null;
    this.reverbSendGain = null;
    this.convolver = null;
    this.echoDelay = null;
    this.echoLowpass = null;
    this.echoFeedbackGain = null;

    this.volume = 0.8;
    this.masterSinkId = 'default';

    this.settings = {
      nextCrossfadeEnabled: true,
      nextCrossfadeDuration: 2.2,
      autoCrossfadeEnabled: true,
      autoCrossfadeDuration: 4.5,
      curveType: 'equal-power',
      transitionFx: 'clean',
      useApiFade: true,
      normalizeR128: true,
      microFade: true,
    };

    this.djState = {
      filter: 0,
      eq: { low: 0, mid: 0, high: 0 },
      eqKill: { low: false, mid: false, high: false },
      playbackRate: 1.0,
      preservesPitch: true,
      slowedReverb: false,
      savedRateBeforeSlowed: 1.0,
      savedPitchBeforeSlowed: true,
      bassBoost: false,
      limiter: true,
      vocalRemover: 0,
      nightMode: false,
    };

    // Hot Cue & Loop state
    this.cuePointSec = null;
    this.loopSeconds = 0;
    this.loopStartSec = 0;
    this.loopEndSec = 0;
    this.loopTimer = null;

    // Auto-BPM detector state
    this.detectedBpm = null;
    this.bpmTimer = null;
    this.bpmEnergyAvg = 0;
    this.bpmLastPeakAt = 0;
    this.bpmIntervals = [];

    this.decks = {
      A: this._createDeck('A'),
      B: this._createDeck('B'),
    };
    this.activeId = 'A';
    this.isTransitioning = false;
    this.transitionRaf = null;
    this.transitionMeta = null;
    this.transitionEndTimer = null;
    this.echoTailTimer = null;
    this.bassSwapTimer = null;
    this.autoTriggeredForTrackId = null;
    this.transitionSeq = 0;

    this.qualityCache = new Map();
    this.trackCues = new Map(); // trackId -> { inSec, outSec }
    this.trackProfiles = new Map(); // trackId -> { bpm, lufs, danceability, energy }
    this.currentQuality = '';
    this.currentNormDeltaDb = 0;
    this.currentNormSource = 'none';
    this.pitchEaseTimer = null;
  }

  setTrackCuesMap(obj) {
    this.trackCues.clear();
    if (obj && typeof obj === 'object') {
      for (const [id, cue] of Object.entries(obj)) {
        if (!cue) continue;
        if (typeof cue.inSec === 'number' || typeof cue.outSec === 'number') {
          this.trackCues.set(String(id), {
            inSec: typeof cue.inSec === 'number' ? cue.inSec : null,
            outSec: typeof cue.outSec === 'number' ? cue.outSec : null,
          });
        }
        if (
          typeof cue.bpm === 'number' ||
          typeof cue.lufs === 'number' ||
          typeof cue.danceability === 'number'
        ) {
          this.setTrackProfile(String(id), {
            bpm: typeof cue.bpm === 'number' ? cue.bpm : null,
            lufs: typeof cue.lufs === 'number' ? cue.lufs : null,
            danceability: typeof cue.danceability === 'number' ? cue.danceability : null,
          });
        }
      }
    }
  }

  setTrackProfile(trackId, profile) {
    const id = String(trackId || '');
    if (!id || !profile) return;
    const prev = this.trackProfiles.get(id) || {};
    this.trackProfiles.set(id, {
      bpm: typeof profile.bpm === 'number' && Number.isFinite(profile.bpm) ? Math.round(profile.bpm) : (prev.bpm ?? null),
      lufs: typeof profile.lufs === 'number' && Number.isFinite(profile.lufs) ? Math.round(profile.lufs * 10) / 10 : (prev.lufs ?? null),
      danceability:
        typeof profile.danceability === 'number' && Number.isFinite(profile.danceability)
          ? Math.round(profile.danceability * 100) / 100
          : (prev.danceability ?? null),
      energy:
        typeof profile.energy === 'number' && Number.isFinite(profile.energy)
          ? Math.round(profile.energy * 100) / 100
          : (prev.energy ?? null),
    });
    // Live-update loudness normalization if this is the active track and it lacks r128
    if (this.activeDeck.trackId === id && this.activeDeck.normGain && this.ctx && !this.activeDeck.track?.r128) {
      const info = computeNormGain(this.activeDeck.track, this.trackProfiles.get(id), this.settings.normalizeR128);
      this.currentNormDeltaDb = info.deltaDb;
      this.currentNormSource = info.source;
      this.activeDeck.normGain.gain.setTargetAtTime(info.gain, this.ctx.currentTime, 0.14);
      this._emit('normupdate', { trackId: id, deltaDb: info.deltaDb, source: info.source });
    }
  }

  getTrackProfile(trackId) {
    return this.trackProfiles.get(String(trackId || '')) || null;
  }

  chooseSmartTransition(fromTrack, toTrack, isAuto = false) {
    const fromP = this.getTrackProfile(fromTrack?.id) || {};
    const toP = this.getTrackProfile(toTrack?.id) || {};
    const fromBpm = fromP.bpm || this.detectedBpm || null;
    const toBpm = toP.bpm || null;

    const fromDance = (fromP.danceability ?? 0) >= 0.48 || DANCE_GENRES_RE.test(fromTrack?.genre || '');
    const toDance = (toP.danceability ?? 0) >= 0.48 || DANCE_GENRES_RE.test(toTrack?.genre || '');

    const fromYear = typeof fromTrack?.year === 'number' ? fromTrack.year : null;
    const toYear = typeof toTrack?.year === 'number' ? toTrack.year : null;
    const eraJump = Boolean(
      (fromYear && toYear && Math.abs(fromYear - toYear) >= 12) ||
      (fromYear && fromYear < 2005 && toYear && toYear >= 2015) ||
      (toYear && toYear < 2005 && fromYear && fromYear >= 2015)
    );

    const bpmDiff =
      fromBpm && toBpm
        ? Math.min(Math.abs(fromBpm - toBpm), Math.abs(fromBpm - toBpm * 2), Math.abs(fromBpm * 2 - toBpm))
        : 999;

    const beatsToSec = (bpm, beats, minS, maxS) => {
      if (!bpm || bpm < 50) return Math.max(minS, Math.min(maxS, isAuto ? 4.2 : 2.6));
      const raw = (60 / bpm) * beats;
      return Math.round(Math.max(minS, Math.min(maxS, raw)) * 10) / 10;
    };

    let fx = 'clean';
    let curveType = 'equal-power';
    let durationSec = isAuto ? 4.2 : 2.4;
    let pitchNudgeRatio = null;
    let reason = 'Чистое радио-сведение';

    if (fromDance && toDance && fromBpm && toBpm && Math.abs(fromBpm - toBpm) <= 10) {
      fx = 'bass-swap';
      curveType = 'equal-power';
      durationSec = beatsToSec(toBpm, isAuto ? 12 : 8, 3.2, 6.2);
      if (Math.abs(fromBpm - toBpm) >= 1 && Math.abs(fromBpm - toBpm) <= 7) {
        pitchNudgeRatio = Math.max(0.94, Math.min(1.06, fromBpm / toBpm));
      }
      reason = 'Дэнс бит-матч';
    } else if (fromBpm && toBpm && fromBpm >= 112 && toBpm <= 96) {
      if (fromDance && (!fromYear || fromYear >= 2008)) {
        fx = 'vinyl-brake';
        curveType = 's-curve';
        durationSec = 2.6;
        reason = 'Сброс темпа (винил)';
      } else {
        fx = 'echo-out';
        curveType = 's-curve';
        durationSec = 3.0;
        reason = 'Плавный сброс темпа';
      }
    } else if (fromBpm && toBpm && fromBpm <= 96 && toBpm >= 112) {
      fx = 'filter-sweep';
      curveType = 'dj-cut';
      durationSec = 2.4;
      reason = 'Разгон на танцпол';
    } else if (fromBpm && toBpm && fromBpm <= 98 && toBpm <= 98) {
      fx = 'filter-sweep';
      curveType = 's-curve';
      durationSec = isAuto ? 5.6 : 3.6;
      reason = 'Медляк → Медляк';
    } else if (eraJump && (!fromBpm || !toBpm || bpmDiff > 8)) {
      fx = fromYear && toYear && fromYear < toYear ? 'echo-out' : 'filter-sweep';
      curveType = 's-curve';
      durationSec = isAuto ? 3.8 : 2.8;
      reason = `Смена эпохи (${fromYear || 'ретро'} → ${toYear || 'хит'})`;
    } else if (fromBpm && toBpm && fromBpm >= 112 && toBpm >= 112 && bpmDiff > 10) {
      fx = 'echo-out';
      curveType = 'dj-cut';
      durationSec = beatsToSec(fromBpm, 6, 2.2, 3.2);
      reason = 'Разный ритм (эхо)';
    } else if (fromDance && toDance) {
      fx = 'bass-swap';
      curveType = 'equal-power';
      durationSec = beatsToSec(toBpm || fromBpm || 120, isAuto ? 8 : 6, 2.8, 4.8);
      reason = 'Танцевальное сведение';
    }

    return { fx, curveType, durationSec, pitchNudgeRatio, fromBpm, toBpm, reason };
  }

  _clearPitchEase() {
    if (this.pitchEaseTimer) {
      clearInterval(this.pitchEaseTimer);
      this.pitchEaseTimer = null;
    }
  }

  setTrackCue(trackId, cue) {
    const id = String(trackId || '');
    if (!id) return;
    if (!cue || (cue.inSec == null && cue.outSec == null)) {
      this.trackCues.delete(id);
    } else {
      this.trackCues.set(id, {
        inSec: typeof cue.inSec === 'number' ? cue.inSec : null,
        outSec: typeof cue.outSec === 'number' ? cue.outSec : null,
      });
    }
  }

  getTrackCue(trackId) {
    return this.trackCues.get(String(trackId || '')) || null;
  }

  _getTrackStartSec(track, duration = 0) {
    if (!track) return 0;
    const custom = this.getTrackCue(track.id);
    if (custom && typeof custom.inSec === 'number' && custom.inSec > 0) {
      if (!duration || custom.inSec < duration - 3) return custom.inSec;
    }
    if (this.settings.useApiFade && track.fade?.inStart > 0 && track.fade.inStart < 15) {
      return track.fade.inStart;
    }
    return 0;
  }

  _createDeck(id) {
    const audio = new Audio();
    audio.crossOrigin = 'anonymous';
    audio.preload = 'auto';
    audio.playsInline = true;

    const deck = {
      id,
      audio,
      source: null,
      bassFilter: null,
      fxFilter: null,
      fadeGain: null,
      normGain: null,
      echoSendGain: null,
      track: null,
      trackId: null,
      ready: false,
      loading: false,
      currentFadeValue: id === 'A' ? 1 : 0,
      status: 'IDLE',
    };

    audio.addEventListener('canplay', () => {
      if (deck.trackId) {
        deck.ready = true;
        deck.loading = false;
        if (deck.status === 'PRELOADING') {
          const preStart = this._getTrackStartSec(deck.track, this._getEffectiveDuration(deck));
          if (preStart > 0 && (deck.audio.currentTime || 0) < 0.5) {
            try {
              deck.audio.currentTime = preStart;
            } catch {
              // Ignore seek before ready
            }
          }
          deck.status = 'READY';
          this._emit('preloadstate', {
            deckId: deck.id,
            trackId: deck.trackId,
            ready: true,
          });
          this._emitDeckState();
        }
      }
    });

    audio.addEventListener('playing', () => {
      if (deck.id === this.activeId && !this.isTransitioning) {
        this._emit('playstate', { playing: true });
      }
    });

    audio.addEventListener('pause', () => {
      if (deck.id === this.activeId && !this.isTransitioning) {
        this._emit('playstate', { playing: false });
      }
    });

    audio.addEventListener('timeupdate', () => {
      if (deck.id !== this.activeId) return;
      const currentTime = audio.currentTime || 0;
      const duration = this._getEffectiveDuration(deck);
      this._emit('timeupdate', {
        currentTime,
        duration,
        trackId: deck.trackId,
        deckId: deck.id,
      });
      this._checkAutoCrossfade(deck, currentTime, duration);
    });

    audio.addEventListener('ended', () => {
      if (deck.id !== this.activeId) return;
      if (this.autoTriggeredForTrackId !== deck.trackId) {
        this._emit('ended', { trackId: deck.trackId });
      }
    });

    audio.addEventListener('error', () => {
      if (deck.id === this.activeId && deck.trackId) {
        this._emit('error', {
          trackId: deck.trackId,
          message: 'Не удалось загрузить аудиопоток трека.',
        });
      } else if (deck.status === 'PRELOADING') {
        deck.ready = false;
        deck.loading = false;
        this._emit('preloadstate', {
          deckId: deck.id,
          trackId: deck.trackId,
          ready: false,
          error: true,
        });
      }
    });

    return deck;
  }

  _getEffectiveDuration(deck) {
    const d = deck.audio.duration;
    if (Number.isFinite(d) && d > 0) return d;
    if (deck.track?.durationMs) return deck.track.durationMs / 1000;
    return 0;
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  get activeDeck() {
    return this.decks[this.activeId];
  }

  get inactiveDeck() {
    return this.decks[this.activeId === 'A' ? 'B' : 'A'];
  }

  get currentTrack() {
    return this.activeDeck.track;
  }

  get isPlaying() {
    return Boolean(
      this.activeDeck.audio && !this.activeDeck.audio.paused && !this.activeDeck.audio.ended
    );
  }

  get currentTime() {
    return this.activeDeck.audio.currentTime || 0;
  }

  get duration() {
    return this._getEffectiveDuration(this.activeDeck);
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();

      this.masterSumBus = this.ctx.createGain();
      this.masterSumBus.gain.value = 1;

      // Echo Out return bus
      this.echoDelay = this.ctx.createDelay(1.5);
      this.echoDelay.delayTime.value = 0.375;
      this.echoLowpass = this.ctx.createBiquadFilter();
      this.echoLowpass.type = 'lowpass';
      this.echoLowpass.frequency.value = 2800;
      this.echoFeedbackGain = this.ctx.createGain();
      this.echoFeedbackGain.gain.value = 0;

      this.echoDelay.connect(this.echoLowpass);
      this.echoLowpass.connect(this.echoFeedbackGain);
      this.echoFeedbackGain.connect(this.echoDelay);
      this.echoDelay.connect(this.masterSumBus);

      // Master 3-band EQ
      this.eqLow = this.ctx.createBiquadFilter();
      this.eqLow.type = 'lowshelf';
      this.eqLow.frequency.value = 120;
      this.eqLow.gain.value = 0;

      this.eqMid = this.ctx.createBiquadFilter();
      this.eqMid.type = 'peaking';
      this.eqMid.frequency.value = 1000;
      this.eqMid.Q.value = 1.0;
      this.eqMid.gain.value = 0;

      this.eqHigh = this.ctx.createBiquadFilter();
      this.eqHigh.type = 'highshelf';
      this.eqHigh.frequency.value = 4500;
      this.eqHigh.gain.value = 0;

      // Bass Boost
      this.bassBoostFilter = this.ctx.createBiquadFilter();
      this.bassBoostFilter.type = 'lowshelf';
      this.bassBoostFilter.frequency.value = 85;
      this.bassBoostFilter.gain.value = 0;

      // One-Knob DJ Filter
      this.djFilter = this.ctx.createBiquadFilter();
      this.djFilter.type = 'allpass';
      this.djFilter.frequency.value = 1000;
      this.djFilter.Q.value = 1.8;

      // Dry / Reverb parallel bus (for Slowed + Reverb)
      this.dryGain = this.ctx.createGain();
      this.dryGain.gain.value = 1.0;
      this.reverbSendGain = this.ctx.createGain();
      this.reverbSendGain.gain.value = 0.0;
      this.convolver = this.ctx.createConvolver();
      this.convolver.buffer = generateReverbImpulse(this.ctx, 2.4, 2.6);

      // Limiter / Compressor
      this.masterLimiter = this.ctx.createDynamicsCompressor();
      this.masterLimiter.threshold.value = -2;
      this.masterLimiter.knee.value = 6;
      this.masterLimiter.ratio.value = 12;
      this.masterLimiter.attack.value = 0.005;
      this.masterLimiter.release.value = 0.14;

      // Ducking + Talk-Over (mic vocal pocket) + Master Volume
      this.talkoverVocalFilter = this.ctx.createBiquadFilter();
      this.talkoverVocalFilter.type = 'peaking';
      this.talkoverVocalFilter.frequency.value = 1800;
      this.talkoverVocalFilter.Q.value = 1.1;
      this.talkoverVocalFilter.gain.value = 0;

      this.talkoverGain = this.ctx.createGain();
      this.talkoverGain.gain.value = 1.0;

      this.duckGain = this.ctx.createGain();
      this.duckGain.gain.value = 1.0;
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;

      // Analyzers (FFT + Stereo VU)
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.8;
      this.bpmFreqBuf = new Uint8Array(this.analyser.frequencyBinCount);

      const splitter = this.ctx.createChannelSplitter(2);
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.analyserL.fftSize = 256;
      this.analyserR.fftSize = 256;
      this.vuBufL = new Uint8Array(this.analyserL.fftSize);
      this.vuBufR = new Uint8Array(this.analyserR.fftSize);

      // Multi-band Real-Time Vocal Remover (Mid-Side center-cancel, preserves <190 Hz bass & >6.5 kHz air)
      this.vocalSumOut = this.ctx.createGain();
      this.vocalDryGain = this.ctx.createGain();
      this.vocalDryGain.gain.value = 1.0;
      this.vocalWetGain = this.ctx.createGain();
      this.vocalWetGain.gain.value = 0.0;

      const vocalLowKeep = this.ctx.createBiquadFilter();
      vocalLowKeep.type = 'lowpass';
      vocalLowKeep.frequency.value = 190;
      vocalLowKeep.Q.value = 0.7;

      const vocalHighKeep = this.ctx.createBiquadFilter();
      vocalHighKeep.type = 'highpass';
      vocalHighKeep.frequency.value = 6500;
      vocalHighKeep.Q.value = 0.7;

      const vocalMidHp = this.ctx.createBiquadFilter();
      vocalMidHp.type = 'highpass';
      vocalMidHp.frequency.value = 190;
      vocalMidHp.Q.value = 0.7;

      const vocalMidLp = this.ctx.createBiquadFilter();
      vocalMidLp.type = 'lowpass';
      vocalMidLp.frequency.value = 6500;
      vocalMidLp.Q.value = 0.7;

      const vSplit = this.ctx.createChannelSplitter(2);
      const midLPos = this.ctx.createGain();
      midLPos.gain.value = 1.0;
      const midRInv = this.ctx.createGain();
      midRInv.gain.value = -1.0;
      const midSideSum = this.ctx.createGain();
      const midOutL = this.ctx.createGain();
      midOutL.gain.value = 0.85;
      const midOutR = this.ctx.createGain();
      midOutR.gain.value = -0.85;
      const vMerge = this.ctx.createChannelMerger(2);

      this.masterSumBus.connect(this.vocalDryGain);
      this.vocalDryGain.connect(this.vocalSumOut);

      this.masterSumBus.connect(vocalLowKeep);
      vocalLowKeep.connect(this.vocalWetGain);
      this.masterSumBus.connect(vocalHighKeep);
      vocalHighKeep.connect(this.vocalWetGain);

      this.masterSumBus.connect(vocalMidHp);
      vocalMidHp.connect(vocalMidLp);
      vocalMidLp.connect(vSplit);
      vSplit.connect(midLPos, 0);
      vSplit.connect(midRInv, 1);
      midLPos.connect(midSideSum);
      midRInv.connect(midSideSum);
      midSideSum.connect(midOutL);
      midSideSum.connect(midOutR);
      midOutL.connect(vMerge, 0, 0);
      midOutR.connect(vMerge, 0, 1);
      vMerge.connect(this.vocalWetGain);
      this.vocalWetGain.connect(this.vocalSumOut);

      // Night Mode (gentle sub-bass HPF + soft ceiling)
      this.nightHpf = this.ctx.createBiquadFilter();
      this.nightHpf.type = 'allpass';
      this.nightHpf.frequency.value = 78;
      this.nightHpf.Q.value = 0.7;

      this.nightGain = this.ctx.createGain();
      this.nightGain.gain.value = 1.0;

      // Connect master chain
      this.vocalSumOut.connect(this.eqLow);
      this.eqLow.connect(this.eqMid);
      this.eqMid.connect(this.eqHigh);
      this.eqHigh.connect(this.bassBoostFilter);
      this.bassBoostFilter.connect(this.djFilter);

      this.djFilter.connect(this.nightHpf);
      this.nightHpf.connect(this.dryGain);
      this.dryGain.connect(this.masterLimiter);

      this.nightHpf.connect(this.reverbSendGain);
      this.reverbSendGain.connect(this.convolver);
      this.convolver.connect(this.masterLimiter);

      this.masterLimiter.connect(this.nightGain);
      this.nightGain.connect(this.talkoverVocalFilter);
      this.talkoverVocalFilter.connect(this.talkoverGain);
      this.talkoverGain.connect(this.duckGain);
      this.duckGain.connect(this.masterGain);
      this.masterGain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      this.masterGain.connect(splitter);
      splitter.connect(this.analyserL, 0);
      splitter.connect(this.analyserR, 1);

      // Connect Deck A & B chains
      for (const id of ['A', 'B']) {
        const d = this.decks[id];
        d.source = this.ctx.createMediaElementSource(d.audio);
        d.bassFilter = this.ctx.createBiquadFilter();
        d.bassFilter.type = 'lowshelf';
        d.bassFilter.frequency.value = 160;
        d.bassFilter.gain.value = 0;

        d.fxFilter = this.ctx.createBiquadFilter();
        d.fxFilter.type = 'allpass';
        d.fxFilter.frequency.value = 1000;
        d.fxFilter.Q.value = 1.6;

        d.fadeGain = this.ctx.createGain();
        d.fadeGain.gain.value = id === this.activeId ? 1 : 0;

        d.normGain = this.ctx.createGain();
        d.normGain.gain.value = 1;

        d.echoSendGain = this.ctx.createGain();
        d.echoSendGain.gain.value = 0;

        d.source.connect(d.bassFilter);
        d.bassFilter.connect(d.fxFilter);
        d.fxFilter.connect(d.fadeGain);
        d.fadeGain.connect(d.normGain);
        d.normGain.connect(this.masterSumBus);
        d.normGain.connect(d.echoSendGain);
        d.echoSendGain.connect(this.echoDelay);
      }

      this._applyAllDjParams();
      if (this.masterSinkId && this.masterSinkId !== 'default') {
        this.setMasterSinkId(this.masterSinkId).then((res) => {
          if (!res.ok) this.masterSinkId = 'default';
        }).catch(() => {
          this.masterSinkId = 'default';
        });
      }

      this._startBpmDetector();
      this._emit('contextready', { analyser: this.analyser });
    }

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  async resumeContext() {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') {
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((resolve) => setTimeout(resolve, 600)),
        ]);
      } catch {
        // Ignore
      }
    }
    return ctx;
  }

  _safeSetGain(gainParam, value, atTime = null) {
    if (!gainParam || !this.ctx) return;
    const t = atTime !== null ? atTime : this.ctx.currentTime;
    try {
      if (typeof gainParam.cancelAndHoldAtTime === 'function') {
        gainParam.cancelAndHoldAtTime(t);
      }
      gainParam.cancelScheduledValues(t);
      gainParam.setValueAtTime(value, t);
    } catch {
      try {
        gainParam.cancelScheduledValues(0);
      } catch {
        // Ignore
      }
      gainParam.value = value;
    }
  }

  async setMasterSinkId(sinkId) {
    this.masterSinkId = sinkId || 'default';
    if (!this.ctx) return { ok: true, pending: true };
    if (typeof this.ctx.setSinkId !== 'function') {
      return { ok: false, error: 'Ваш браузер не поддерживает AudioContext.setSinkId' };
    }
    try {
      await this.ctx.setSinkId(this.masterSinkId === 'default' ? '' : this.masterSinkId);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || 'Не удалось переключить основной выход' };
    }
  }

  setDuck(ducked) {
    if (!this.duckGain || !this.ctx) return;
    const target = ducked ? 0.35 : 1.0;
    this.duckGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.08);
  }

  connectExternalNode(node) {
    this.ensureContext();
    if (node && this.masterGain) {
      node.connect(this.masterGain);
    }
  }

  setTalkover(enabled) {
    this.talkoverEnabled = Boolean(enabled);
    if (!this.talkoverGain || !this.talkoverVocalFilter || !this.ctx) return this.talkoverEnabled;
    const now = this.ctx.currentTime;
    if (this.talkoverEnabled) {
      this.talkoverGain.gain.cancelScheduledValues(now);
      this.talkoverGain.gain.setTargetAtTime(0.26, now, 0.12);
      this.talkoverVocalFilter.gain.cancelScheduledValues(now);
      this.talkoverVocalFilter.gain.setTargetAtTime(-7.0, now, 0.12);
    } else {
      this.talkoverGain.gain.cancelScheduledValues(now);
      this.talkoverGain.gain.setTargetAtTime(1.0, now, 0.18);
      this.talkoverVocalFilter.gain.cancelScheduledValues(now);
      this.talkoverVocalFilter.gain.setTargetAtTime(0, now, 0.18);
    }
    this._emit('talkoverstate', { enabled: this.talkoverEnabled });
    return this.talkoverEnabled;
  }

  startBeatRoll(subdivision = 0.25) {
    if (this.rollTimer || !this.isPlaying) return;
    const bpm = this.detectedBpm || 120;
    const slice = Math.max(0.09, Math.min(0.42, (60 / bpm) * subdivision));
    this.rollStartSec = Math.max(0, this.activeDeck.audio.currentTime || 0);
    this.rollTimer = setInterval(() => {
      if (!this.isPlaying) {
        this.stopBeatRoll();
        return;
      }
      const cur = this.activeDeck.audio.currentTime || 0;
      if (cur - this.rollStartSec >= slice) {
        try {
          this.activeDeck.audio.currentTime = this.rollStartSec;
        } catch {
          // Ignore seek failure
        }
      }
    }, 22);
    this._emit('rollstate', { active: true });
  }

  stopBeatRoll() {
    if (this.rollTimer) {
      clearInterval(this.rollTimer);
      this.rollTimer = null;
      this._emit('rollstate', { active: false });
    }
  }

  _applyAllDjParams() {
    if (!this.ctx) return;
    this.setDjFilter(this.djState.filter);
    for (const band of ['low', 'mid', 'high']) {
      this._applyEqBand(band);
    }
    this.setBassBoost(this.djState.bassBoost);
    this.setLimiter(this.djState.limiter);
    this.setVocalRemover(this.djState.vocalRemover);
    this.setNightMode(this.djState.nightMode);
    this.setPlaybackRate(this.djState.playbackRate, this.djState.preservesPitch);
    if (this.djState.slowedReverb) {
      this.reverbSendGain.gain.value = 0.42;
      this.dryGain.gain.value = 0.85;
    }
  }

  setDjFilter(val) {
    const v = Math.max(-1, Math.min(1, Number(val) || 0));
    this.djState.filter = v;
    if (!this.djFilter || !this.ctx) return;
    const now = this.ctx.currentTime;
    if (Math.abs(v) < 0.03) {
      this.djFilter.type = 'allpass';
    } else if (v < 0) {
      this.djFilter.type = 'lowpass';
      this.djFilter.Q.setTargetAtTime(1.8, now, 0.02);
      const t = 1 - Math.abs(v);
      const freq = 160 * Math.pow(18000 / 160, t);
      this.djFilter.frequency.setTargetAtTime(freq, now, 0.03);
    } else {
      this.djFilter.type = 'highpass';
      this.djFilter.Q.setTargetAtTime(1.8, now, 0.02);
      const freq = 30 * Math.pow(5500 / 30, v);
      this.djFilter.frequency.setTargetAtTime(freq, now, 0.03);
    }
  }

  _applyEqBand(band) {
    const node = band === 'low' ? this.eqLow : band === 'mid' ? this.eqMid : this.eqHigh;
    if (!node || !this.ctx) return;
    const db = this.djState.eqKill[band] ? -36 : this.djState.eq[band];
    node.gain.setTargetAtTime(db, this.ctx.currentTime, 0.025);
  }

  setEqBand(band, db) {
    if (!['low', 'mid', 'high'].includes(band)) return;
    this.djState.eq[band] = Math.max(-18, Math.min(12, Number(db) || 0));
    this._applyEqBand(band);
  }

  toggleEqKill(band) {
    if (!['low', 'mid', 'high'].includes(band)) return false;
    this.djState.eqKill[band] = !this.djState.eqKill[band];
    this._applyEqBand(band);
    return this.djState.eqKill[band];
  }

  resetEq() {
    this.djState.eq = { low: 0, mid: 0, high: 0 };
    this.djState.eqKill = { low: false, mid: false, high: false };
    this.djState.filter = 0;
    this.setDjFilter(0);
    for (const band of ['low', 'mid', 'high']) this._applyEqBand(band);
  }

  setPlaybackRate(rate, preservesPitch = undefined) {
    const r = Math.max(0.75, Math.min(1.25, Number(rate) || 1));
    this.djState.playbackRate = r;
    if (typeof preservesPitch === 'boolean') {
      this.djState.preservesPitch = preservesPitch;
    }
    for (const id of ['A', 'B']) {
      const d = this.decks[id];
      if (this.isTransitioning && this.transitionMeta?.fx === 'vinyl-brake' && id === this.transitionMeta?.fromDeck) {
        continue;
      }
      d.audio.preservesPitch = this.djState.preservesPitch;
      d.audio.playbackRate = r;
    }
  }

  setSlowedReverb(enabled) {
    const on = Boolean(enabled);
    if (on === this.djState.slowedReverb) return this.djState;
    this.djState.slowedReverb = on;
    if (on) {
      this.djState.savedRateBeforeSlowed = this.djState.playbackRate;
      this.djState.savedPitchBeforeSlowed = this.djState.preservesPitch;
      this.setPlaybackRate(0.84, false);
      if (this.reverbSendGain && this.dryGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.reverbSendGain.gain.setTargetAtTime(0.44, now, 0.12);
        this.dryGain.gain.setTargetAtTime(0.84, now, 0.12);
      }
    } else {
      this.setPlaybackRate(
        this.djState.savedRateBeforeSlowed || 1.0,
        this.djState.savedPitchBeforeSlowed ?? true
      );
      if (this.reverbSendGain && this.dryGain && this.ctx) {
        const now = this.ctx.currentTime;
        this.reverbSendGain.gain.setTargetAtTime(0.0, now, 0.12);
        this.dryGain.gain.setTargetAtTime(1.0, now, 0.12);
      }
    }
    return { ...this.djState };
  }

  setBassBoost(enabled) {
    this.djState.bassBoost = Boolean(enabled);
    if (!this.bassBoostFilter || !this.ctx) return;
    this.bassBoostFilter.gain.setTargetAtTime(
      this.djState.bassBoost ? 6.5 : 0,
      this.ctx.currentTime,
      0.06
    );
  }

  setLimiter(enabled) {
    this.djState.limiter = Boolean(enabled);
    if (!this.masterLimiter || !this.ctx) return;
    if (this.djState.nightMode) return;
    const now = this.ctx.currentTime;
    if (this.djState.limiter) {
      this.masterLimiter.threshold.setTargetAtTime(-2, now, 0.04);
      this.masterLimiter.ratio.setTargetAtTime(12, now, 0.04);
    } else {
      this.masterLimiter.threshold.setTargetAtTime(0, now, 0.04);
      this.masterLimiter.ratio.setTargetAtTime(1, now, 0.04);
    }
  }

  setVocalRemover(amount) {
    const v = Math.max(0, Math.min(1, Number(amount) || 0));
    this.djState.vocalRemover = v;
    if (!this.vocalDryGain || !this.vocalWetGain || !this.ctx) return v;
    const now = this.ctx.currentTime;
    this.vocalDryGain.gain.setTargetAtTime(1 - v, now, 0.04);
    this.vocalWetGain.gain.setTargetAtTime(v > 0.01 ? v * 1.15 : 0, now, 0.04);
    return v;
  }

  setNightMode(enabled) {
    this.djState.nightMode = Boolean(enabled);
    if (!this.nightHpf || !this.nightGain || !this.masterLimiter || !this.ctx) {
      return this.djState.nightMode;
    }
    const now = this.ctx.currentTime;
    if (this.djState.nightMode) {
      this.nightHpf.type = 'highpass';
      this.nightHpf.frequency.setTargetAtTime(78, now, 0.05);
      this.nightGain.gain.setTargetAtTime(0.74, now, 0.08);
      this.masterLimiter.threshold.setTargetAtTime(-10, now, 0.05);
      this.masterLimiter.ratio.setTargetAtTime(16, now, 0.05);
    } else {
      this.nightHpf.type = 'allpass';
      this.nightGain.gain.setTargetAtTime(1.0, now, 0.08);
      this.setLimiter(this.djState.limiter);
    }
    return this.djState.nightMode;
  }

  async swapActiveTrackUrl(newUrl, qualityLabel = '') {
    const d = this.activeDeck;
    if (!d?.track || !newUrl) return false;
    const savedTime = d.audio.currentTime || 0;
    const wasPlaying = !d.audio.paused;
    const ctx = this.ensureContext();
    await this.resumeContext();
    const now = ctx.currentTime;

    if (this.isTransitioning) {
      this._cancelTransition(true);
    }

    const startGain = Math.max(0.0001, d.fadeGain.gain.value || 1);
    this._safeSetGain(d.fadeGain.gain, startGain, now);
    d.fadeGain.gain.linearRampToValueAtTime(0.0001, now + 0.09);

    await new Promise((r) => setTimeout(r, 95));
    d.ready = false;
    d.loading = true;
    d.audio.src = newUrl;
    d.audio.load();
    await this._waitForDeckReady(d, 5000);
    try {
      d.audio.currentTime = savedTime;
    } catch {
      // Ignore seek failure
    }
    const rNow = ctx.currentTime;
    this._safeSetGain(d.fadeGain.gain, 0.0001, rNow);
    d.fadeGain.gain.linearRampToValueAtTime(1, rNow + 0.14);
    if (wasPlaying) {
      await d.audio.play().catch(() => {});
      this._emit('playstate', { playing: true });
    }
    if (qualityLabel) {
      this.currentQuality = qualityLabel;
      this._emit('qualityupdate', { trackId: d.trackId, quality: qualityLabel });
    }
    return true;
  }

  fadeOutAndPause(durationSec = 1.2) {
    const d = this.activeDeck;
    if (!d?.track) return;
    if (this.isTransitioning) {
      this._cancelTransition(true);
    }
    if (d.audio.paused) return;
    const ctx = this.ensureContext();
    const now = ctx.currentTime;
    const dur = Math.max(0.2, Math.min(4, Number(durationSec) || 1.2));
    const startVal = Math.max(0.0001, d.fadeGain.gain.value || 1);
    this._safeSetGain(d.fadeGain.gain, startVal, now);
    d.fadeGain.gain.linearRampToValueAtTime(0.0001, now + dur);
    const deckRef = d;
    setTimeout(() => {
      if (this.activeDeck === deckRef && !deckRef.audio.paused) {
        deckRef.audio.pause();
        this._emit('playstate', { playing: false });
        this._emitDeckState();
      }
    }, Math.round(dur * 1000) + 40);
  }

  triggerHotCue() {
    const d = this.activeDeck;
    if (!d.track) return this.cuePointSec;
    if (this.cuePointSec === null) {
      this.cuePointSec = Math.max(0, d.audio.currentTime || 0);
    } else {
      this.seek(this.cuePointSec);
    }
    this._emit('cuestate', { cuePointSec: this.cuePointSec, duration: this._getEffectiveDuration(d) });
    return this.cuePointSec;
  }

  clearHotCue() {
    this.cuePointSec = null;
    this._emit('cuestate', { cuePointSec: null, duration: this._getEffectiveDuration(this.activeDeck) });
  }

  setLoopSeconds(sec) {
    const s = [0, 2, 4, 8].includes(Number(sec)) ? Number(sec) : 0;
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopSeconds = s;
    if (s > 0 && this.activeDeck.track) {
      const start = Math.max(0, this.activeDeck.audio.currentTime || 0);
      this.loopStartSec = start;
      this.loopEndSec = start + s;
      this.loopTimer = setInterval(() => {
        if (!this.isPlaying || this.loopSeconds <= 0) return;
        const cur = this.activeDeck.audio.currentTime || 0;
        if (cur >= this.loopEndSec) {
          try {
            this.activeDeck.audio.currentTime = this.loopStartSec;
          } catch {
            // Ignore seek failure
          }
        }
      }, 40);
    }
    this._emit('loopstate', { loopSeconds: this.loopSeconds, start: this.loopStartSec, end: this.loopEndSec });
    return this.loopSeconds;
  }

  getStereoLevels() {
    if (!this.analyserL || !this.analyserR || !this.isPlaying) {
      return { left: 0, right: 0 };
    }
    this.analyserL.getByteTimeDomainData(this.vuBufL);
    this.analyserR.getByteTimeDomainData(this.vuBufR);
    let sumL = 0;
    let sumR = 0;
    for (let i = 0; i < this.vuBufL.length; i++) {
      const vl = (this.vuBufL[i] - 128) / 128;
      const vr = (this.vuBufR[i] - 128) / 128;
      sumL += vl * vl;
      sumR += vr * vr;
    }
    const rmsL = Math.min(1, Math.sqrt(sumL / this.vuBufL.length) * 2.1);
    const rmsR = Math.min(1, Math.sqrt(sumR / this.vuBufR.length) * 2.1);
    return { left: rmsL, right: rmsR };
  }

  _resetBpm() {
    this.detectedBpm = null;
    this.bpmEnergyAvg = 0;
    this.bpmLastPeakAt = 0;
    this.bpmIntervals = [];
    this._emit('bpmupdate', { bpm: null });
  }

  _startBpmDetector() {
    if (this.bpmTimer) return;
    this.bpmTimer = setInterval(() => {
      if (!this.analyser || !this.isPlaying || this.isTransitioning) return;
      this.analyser.getByteFrequencyData(this.bpmFreqBuf);
      let bassSum = 0;
      for (let i = 1; i <= 8; i++) bassSum += this.bpmFreqBuf[i];
      const energy = bassSum / 8;

      if (this.bpmEnergyAvg === 0) {
        this.bpmEnergyAvg = energy;
        return;
      }
      this.bpmEnergyAvg = this.bpmEnergyAvg * 0.93 + energy * 0.07;

      const now = performance.now();
      if (energy > 80 && energy > this.bpmEnergyAvg * 1.36 && now - this.bpmLastPeakAt > 260) {
        if (this.bpmLastPeakAt > 0) {
          const dt = (now - this.bpmLastPeakAt) / 1000;
          if (dt > 0.28 && dt < 1.8) {
            let bpm = 60 / dt;
            while (bpm < 72) bpm *= 2;
            while (bpm > 168) bpm /= 2;
            this.bpmIntervals.push(bpm);
            if (this.bpmIntervals.length > 14) this.bpmIntervals.shift();
            if (this.bpmIntervals.length >= 4) {
              const sorted = [...this.bpmIntervals].sort((a, b) => a - b);
              const median = Math.round(sorted[Math.floor(sorted.length / 2)]);
              if (this.detectedBpm !== median) {
                this.detectedBpm = median;
                this._emit('bpmupdate', { bpm: median });
              }
            }
          }
        }
        this.bpmLastPeakAt = now;
      }
    }, 35);
  }

  updateSettings(partial) {
    this.settings = { ...this.settings, ...partial };
    if ('normalizeR128' in partial && this.activeDeck.normGain && this.ctx) {
      const info = computeNormGain(
        this.activeDeck.track,
        this.getTrackProfile(this.activeDeck.trackId),
        this.settings.normalizeR128
      );
      this.currentNormDeltaDb = info.deltaDb;
      this.currentNormSource = info.source;
      this.activeDeck.normGain.gain.setTargetAtTime(info.gain, this.ctx.currentTime, 0.08);
      this._emit('normupdate', {
        trackId: this.activeDeck.trackId,
        deltaDb: info.deltaDb,
        source: info.source,
      });
    }
  }

  setVolume(val) {
    this.volume = Math.max(0, Math.min(1, Number(val)));
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.02);
    }
  }

  _resolveUrl(track) {
    if (track.audioUrl) return track.audioUrl;
    return this.getStreamUrl(track);
  }

  async _fetchQualityLabel(track, url) {
    if (track.isDemo) return track.qualityLabel || 'DEMO WAV';
    if (track.isLocal) return track.qualityLabel || 'LOCAL';
    if (this.qualityCache.has(track.id)) return this.qualityCache.get(track.id);
    try {
      const res = await fetch(url, { method: 'HEAD' });
      const label = res.headers.get('X-Audio-Quality');
      if (label) {
        this.qualityCache.set(track.id, label);
        return label;
      }
    } catch {
      // Ignore header probe failure
    }
    return '';
  }

  clearQualityCache() {
    this.qualityCache.clear();
  }

  preloadNext(track) {
    if (!track) {
      const d = this.inactiveDeck;
      if (!this.isTransitioning) {
        d.audio.pause();
        d.audio.removeAttribute('src');
        d.audio.load();
        d.track = null;
        d.trackId = null;
        d.ready = false;
        d.loading = false;
        d.status = 'IDLE';
        this._emitDeckState();
      }
      return;
    }

    if (this.isTransitioning) return;

    const d = this.inactiveDeck;
    const url = this._resolveUrl(track);
    if (d.trackId === track.id && d.audio.getAttribute('src') === url) {
      return;
    }

    d.audio.pause();
    d.track = track;
    d.trackId = track.id;
    d.ready = false;
    d.loading = true;
    d.status = 'PRELOADING';
    d.audio.src = url;
    d.audio.preload = 'auto';
    d.audio.load();

    this._emit('preloadstate', {
      deckId: d.id,
      trackId: track.id,
      ready: false,
    });
    this._emitDeckState();

    if (!track.isDemo && !track.isLocal) {
      this._fetchQualityLabel(track, url).then((label) => {
        if (label && d.trackId === track.id) {
          d.qualityLabel = label;
          this._emitDeckState();
        }
      });
    } else {
      d.qualityLabel = track.qualityLabel || (track.isLocal ? 'LOCAL' : 'DEMO WAV');
    }
  }

  _checkAutoCrossfade(deck, currentTime, duration) {
    if (!this.settings.autoCrossfadeEnabled) return;
    if (this.loopSeconds > 0) return;
    if (this.isTransitioning) return;
    if (!duration || duration < 6) return;
    if (this.autoTriggeredForTrackId === deck.trackId) return;

    const fadeDur = Math.min(this.settings.autoCrossfadeDuration, duration * 0.4);
    let triggerAt = duration - fadeDur;
    const customCue = this.getTrackCue(deck.trackId);
    let usingCustomOut = false;

    if (
      customCue &&
      typeof customCue.outSec === 'number' &&
      customCue.outSec > (customCue.inSec || 0) + 3 &&
      customCue.outSec < duration - 0.3
    ) {
      triggerAt = customCue.outSec;
      usingCustomOut = true;
    } else if (this.settings.useApiFade && deck.track?.fade?.outStart > 0) {
      const apiOut = deck.track.fade.outStart;
      if (apiOut > duration * 0.5 && apiOut < duration - 0.5) {
        triggerAt = Math.min(triggerAt, apiOut);
      }
    }

    if (currentTime >= triggerAt && currentTime < duration) {
      this.autoTriggeredForTrackId = deck.trackId;
      const customDur = usingCustomOut
        ? this.settings.autoCrossfadeDuration
        : Math.max(0.8, Math.min(12, duration - currentTime));
      this._emit('autotriggernext', {
        trackId: deck.trackId,
        suggestedDuration: usingCustomOut || !this.settings.useApiFade ? this.settings.autoCrossfadeDuration : customDur,
      });
    }
  }

  async _waitForDeckReady(deck, timeoutMs = 4500) {
    if (deck.ready || deck.audio.readyState >= 3) {
      deck.ready = true;
      return true;
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        deck.audio.removeEventListener('canplay', onReady);
        deck.audio.removeEventListener('error', onErr);
        clearTimeout(timer);
        resolve(ok);
      };
      const onReady = () => finish(true);
      const onErr = () => finish(false);
      const timer = setTimeout(() => finish(deck.audio.readyState >= 2), timeoutMs);
      deck.audio.addEventListener('canplay', onReady, { once: true });
      deck.audio.addEventListener('error', onErr, { once: true });
    });
  }

  _resetDeckFx(deck) {
    const now = this.ctx ? this.ctx.currentTime : 0;
    if (deck.bassFilter && this.ctx) {
      deck.bassFilter.gain.cancelScheduledValues(now);
      deck.bassFilter.gain.setValueAtTime(0, now);
    }
    if (deck.fxFilter && this.ctx) {
      deck.fxFilter.type = 'allpass';
      deck.fxFilter.frequency.cancelScheduledValues(now);
      deck.fxFilter.frequency.setValueAtTime(1000, now);
    }
    if (deck.echoSendGain && this.ctx) {
      deck.echoSendGain.gain.cancelScheduledValues(now);
      deck.echoSendGain.gain.setValueAtTime(0, now);
    }
    deck.audio.preservesPitch = this.djState.preservesPitch;
    deck.audio.playbackRate = this.djState.playbackRate;
  }

  _cancelTransition(hard = false) {
    if (this.transitionRaf) {
      cancelAnimationFrame(this.transitionRaf);
      this.transitionRaf = null;
    }
    if (this.transitionEndTimer) {
      clearTimeout(this.transitionEndTimer);
      this.transitionEndTimer = null;
    }
    if (this.bassSwapTimer) {
      clearTimeout(this.bassSwapTimer);
      this.bassSwapTimer = null;
    }
    if (this.echoTailTimer) {
      clearTimeout(this.echoTailTimer);
      this.echoTailTimer = null;
    }
    if (this.isTransitioning && this.transitionMeta) {
      const ctx = this.ctx;
      const prevOut = this.decks[this.transitionMeta.fromDeck];
      const prevIn = this.decks[this.transitionMeta.toDeck];
      if (ctx) {
        const now = ctx.currentTime;
        const holdVal = Math.max(0.0001, prevOut.fadeGain.gain.value);
        this._safeSetGain(prevOut.fadeGain.gain, holdVal, now);
        try {
          prevOut.fadeGain.gain.linearRampToValueAtTime(0, now + 0.08);
        } catch {
          this._safeSetGain(prevOut.fadeGain.gain, 0, now);
        }
        if (this.echoFeedbackGain) {
          this.echoFeedbackGain.gain.setTargetAtTime(0, now, 0.1);
        }
        setTimeout(() => {
          if (this.activeId !== prevOut.id) {
            prevOut.audio.pause();
            prevOut.currentFadeValue = 0;
            prevOut.status = 'IDLE';
            this._resetDeckFx(prevOut);
          }
        }, 100);

        this._resetDeckFx(prevIn);
        if (hard) {
          this._safeSetGain(prevIn.fadeGain.gain, Math.max(0.0001, prevIn.fadeGain.gain.value), now);
        }
      } else {
        prevOut.audio.pause();
      }
      this.activeId = prevIn.id;
      this.isTransitioning = false;
      this.transitionMeta = null;
      this._emit('crossfadeprogress', { active: false, progress: 1, outGain: 0, inGain: 1 });
    }
  }

  async playTrack(track, options = {}) {
    if (!track) return;
    const seq = ++this.transitionSeq;
    const ctx = this.ensureContext();
    await this.resumeContext();
    const now = ctx.currentTime;

    this._clearPitchEase();
    this.clearHotCue();
    this.setLoopSeconds(0);
    this._resetBpm();

    const wantCrossfade =
      options.crossfade !== undefined
        ? options.crossfade
        : options.isAuto
          ? this.settings.autoCrossfadeEnabled
          : this.settings.nextCrossfadeEnabled;

    const requestedFx = options.transitionFx || this.settings.transitionFx || 'clean';
    let fx = requestedFx;

    let durationSec = Math.max(
      0,
      Math.min(
        12,
        options.durationSec !== undefined
          ? options.durationSec
          : options.isAuto
            ? this.settings.autoCrossfadeDuration
            : this.settings.nextCrossfadeDuration
      )
    );

    const currentlyActive = this.isPlaying || this.isTransitioning;
    const doCrossfade = currentlyActive && wantCrossfade && durationSec >= 0.08;

    if (this.isTransitioning) {
      this._cancelTransition(true);
    }

    if (!doCrossfade) {
      const target = this.activeDeck;
      const other = this.inactiveDeck;

      other.audio.pause();
      this._resetDeckFx(other);
      this._safeSetGain(other.fadeGain.gain, 0, now);
      other.currentFadeValue = 0;
      other.status = other.trackId ? (other.ready ? 'READY' : 'PRELOADING') : 'IDLE';

      const url = this._resolveUrl(track);
      const isSame = target.trackId === track.id && target.audio.getAttribute('src') === url;
      if (!isSame) {
        target.track = track;
        target.trackId = track.id;
        target.ready = false;
        target.loading = true;
        target.audio.src = url;
        target.audio.load();
      }
      target.audio.muted = false;
      target.audio.volume = 1;

      this._resetDeckFx(target);
      const normInfo = computeNormGain(
        track,
        this.getTrackProfile(track.id),
        this.settings.normalizeR128
      );
      this.currentNormDeltaDb = normInfo.deltaDb;
      this.currentNormSource = normInfo.source;
      this._safeSetGain(target.normGain.gain, normInfo.gain, now);

      this.autoTriggeredForTrackId = null;

      const directStartSec = this._getTrackStartSec(track, this._getEffectiveDuration(target));
      if (directStartSec > 0) {
        await this._waitForDeckReady(target, 4500);
        if (seq !== this.transitionSeq) return;
        try {
          target.audio.currentTime = directStartSec;
        } catch {
          // Ignore
        }
      }

      const fadeNow = ctx.currentTime;
      if (this.masterGain && this.volume > 0) {
        this.masterGain.gain.setTargetAtTime(this.volume, fadeNow, 0.02);
      }
      if (this.settings.microFade) {
        this._safeSetGain(target.fadeGain.gain, 0.0001, fadeNow);
        target.fadeGain.gain.linearRampToValueAtTime(1, fadeNow + 0.14);
      } else {
        this._safeSetGain(target.fadeGain.gain, 1, fadeNow);
      }
      target.currentFadeValue = 1;
      target.status = 'LIVE';

      this._updateTrackQuality(track, url);
      this._emit('trackchange', {
        track,
        deckId: target.id,
        quality: this.currentQuality,
        normDeltaDb: this.currentNormDeltaDb,
        normSource: this.currentNormSource,
      });
      this._emitDeckState();

      try {
        await this.resumeContext();
        await target.audio.play();
        if (seq !== this.transitionSeq) return;
        if (ctx.state === 'suspended') {
          this._emit('contextblocked', { trackId: track.id });
        }
        this._emit('playstate', { playing: true });
      } catch (err) {
        if (
          err?.name === 'NotSupportedError' &&
          !track.isDemo &&
          !track.isLocal &&
          typeof url === 'string' &&
          !url.includes('mp4=0')
        ) {
          const fallbackUrl = `${url}${url.includes('?') ? '&' : '?'}mp4=0`;
          try {
            target.audio.src = fallbackUrl;
            target.audio.load();
            await target.audio.play();
            if (seq !== this.transitionSeq) return;
            this._updateTrackQuality(track, fallbackUrl);
            this._emit('playstate', { playing: true });
            return;
          } catch {
            // Fall through to error emit
          }
        }
        this._emit('error', { trackId: track.id, message: 'Браузер заблокировал воспроизведение или поток недоступен.' });
      }
      return;
    }

    // --- DUAL-DECK CROSSFADE + TRANSITION FX ---
    const outgoing = this.activeDeck;
    const incoming = this.inactiveDeck;
    const url = this._resolveUrl(track);

    if (incoming.trackId !== track.id || incoming.audio.getAttribute('src') !== url) {
      incoming.audio.pause();
      incoming.track = track;
      incoming.trackId = track.id;
      incoming.ready = false;
      incoming.loading = true;
      incoming.status = 'PRELOADING';
      incoming.audio.src = url;
      incoming.audio.load();
      this._emitDeckState();
    }

    const ok = await this._waitForDeckReady(incoming, 4500);
    if (seq !== this.transitionSeq) return;
    if (!ok) {
      this._emit('error', { trackId: track.id, message: 'Трек не успел загрузиться для плавного перехода.' });
      return;
    }

    try {
      const inStartSec = this._getTrackStartSec(track, this._getEffectiveDuration(incoming));
      incoming.audio.currentTime = inStartSec;
    } catch {
      // Ignore
    }

    this._resetDeckFx(incoming);
    this._resetDeckFx(outgoing);
    incoming.audio.muted = false;
    incoming.audio.volume = 1;

    await this.resumeContext();
    const startTime = ctx.currentTime + 0.02;
    const normInfoIn = computeNormGain(
      track,
      this.getTrackProfile(track.id),
      this.settings.normalizeR128
    );
    this.currentNormDeltaDb = normInfoIn.deltaDb;
    this.currentNormSource = normInfoIn.source;
    this._safeSetGain(incoming.normGain.gain, normInfoIn.gain, startTime);

    let curveType = this.settings.curveType;
    let smartDecision = null;
    if (requestedFx === 'auto-smart') {
      smartDecision = this.chooseSmartTransition(outgoing.track, track, Boolean(options.isAuto));
      fx = smartDecision.fx;
      curveType = smartDecision.curveType;
      durationSec = smartDecision.durationSec;
      this._emit('smartdecision', {
        ...smartDecision,
        fromTitle: outgoing.track?.title || '',
        toTitle: track.title || '',
      });
      if (smartDecision.pitchNudgeRatio) {
        incoming.audio.preservesPitch = true;
        incoming.audio.playbackRate = this.djState.playbackRate * smartDecision.pitchNudgeRatio;
      }
    }

    const outCurve = buildCurveArray(curveType, 'out', 128);
    const inCurve = buildCurveArray(curveType, 'in', 128);
    const startOutVal = Math.max(0.0001, outgoing.fadeGain.gain.value);
    for (let i = 0; i < outCurve.length; i++) outCurve[i] *= startOutVal;

    const outDryDur = fx === 'echo-out' ? Math.max(0.45, durationSec * 0.55) : durationSec;
    this._safeSetGain(outgoing.fadeGain.gain, startOutVal, ctx.currentTime);
    try {
      outgoing.fadeGain.gain.setValueCurveAtTime(outCurve, startTime, outDryDur);
    } catch {
      outgoing.fadeGain.gain.linearRampToValueAtTime(0.0001, startTime + outDryDur);
    }

    this._safeSetGain(incoming.fadeGain.gain, 0.0001, ctx.currentTime);
    try {
      incoming.fadeGain.gain.setValueCurveAtTime(inCurve, startTime, durationSec);
    } catch {
      incoming.fadeGain.gain.linearRampToValueAtTime(1, startTime + durationSec);
    }

    const brakeDur = Math.min(1.4, Math.max(0.4, durationSec));
    const startRate = this.djState.playbackRate;

    if (fx === 'bass-swap') {
      incoming.bassFilter.gain.setValueAtTime(-28, startTime);
      outgoing.bassFilter.gain.setValueAtTime(0, startTime);
      const swapAt = startTime + durationSec * 0.5;
      outgoing.bassFilter.gain.setValueAtTime(0, swapAt);
      outgoing.bassFilter.gain.linearRampToValueAtTime(-28, swapAt + 0.25);
      incoming.bassFilter.gain.setValueAtTime(-28, swapAt);
      incoming.bassFilter.gain.linearRampToValueAtTime(0, swapAt + 0.25);
    } else if (fx === 'filter-sweep') {
      outgoing.fxFilter.type = 'lowpass';
      outgoing.fxFilter.Q.setValueAtTime(2.2, startTime);
      outgoing.fxFilter.frequency.setValueAtTime(18000, startTime);
      outgoing.fxFilter.frequency.exponentialRampToValueAtTime(260, startTime + durationSec);

      incoming.fxFilter.type = 'highpass';
      incoming.fxFilter.Q.setValueAtTime(1.6, startTime);
      incoming.fxFilter.frequency.setValueAtTime(2200, startTime);
      incoming.fxFilter.frequency.exponentialRampToValueAtTime(22, startTime + Math.max(0.3, durationSec * 0.75));
    } else if (fx === 'echo-out') {
      const bpm = this.detectedBpm || 120;
      const delayTime = Math.min(0.55, Math.max(0.18, (60 / bpm) * 0.75));
      this.echoDelay.delayTime.setTargetAtTime(delayTime, startTime, 0.02);
      this.echoFeedbackGain.gain.cancelScheduledValues(startTime);
      this.echoFeedbackGain.gain.setValueAtTime(0.56, startTime);

      outgoing.echoSendGain.gain.cancelScheduledValues(startTime);
      outgoing.echoSendGain.gain.setValueAtTime(0.01, startTime);
      outgoing.echoSendGain.gain.linearRampToValueAtTime(0.75, startTime + Math.min(0.25, outDryDur * 0.5));
      outgoing.echoSendGain.gain.linearRampToValueAtTime(0.0, startTime + outDryDur + 0.15);

      if (this.echoTailTimer) clearTimeout(this.echoTailTimer);
      this.echoTailTimer = setTimeout(() => {
        if (this.echoFeedbackGain && this.ctx) {
          this.echoFeedbackGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.35);
        }
      }, (durationSec + 2.0) * 1000);
    } else if (fx === 'vinyl-brake') {
      outgoing.audio.preservesPitch = false;
    }

    this.autoTriggeredForTrackId = null;
    this.isTransitioning = true;
    outgoing.status = 'FADING_OUT';
    incoming.status = 'FADING_IN';

    this.transitionMeta = {
      fromDeck: outgoing.id,
      toDeck: incoming.id,
      curveType,
      fx,
      durationSec,
      startedAtPerf: performance.now(),
    };

    try {
      await incoming.audio.play();
    } catch {
      this._cancelTransition(false);
      this._emit('error', { trackId: track.id, message: 'Не удалось запустить следующий трек.' });
      return;
    }

    this.activeId = incoming.id;
    this._updateTrackQuality(track, url);
    this._emit('trackchange', {
      track,
      deckId: incoming.id,
      quality: this.currentQuality,
      crossfade: true,
      durationSec,
      fx,
      smart: smartDecision,
      normDeltaDb: this.currentNormDeltaDb,
      normSource: this.currentNormSource,
    });
    this._emit('playstate', { playing: true });

    const tick = () => {
      if (!this.isTransitioning || !this.transitionMeta) return;
      const elapsedSec = (performance.now() - this.transitionMeta.startedAtPerf) / 1000;
      const progress = Math.max(0, Math.min(1, elapsedSec / durationSec));
      const outGain = evalCurve(curveType, 'out', progress) * startOutVal;
      const inGain = evalCurve(curveType, 'in', progress);

      if (fx === 'vinyl-brake') {
        const bp = Math.max(0, Math.min(1, elapsedSec / brakeDur));
        const rate = Math.max(0.12, startRate * (1 - Math.pow(bp, 1.8) * 0.88));
        outgoing.audio.playbackRate = rate;
      }

      outgoing.currentFadeValue = outGain;
      incoming.currentFadeValue = inGain;

      this._emit('crossfadeprogress', {
        active: true,
        progress,
        outGain,
        inGain,
        fromDeck: outgoing.id,
        toDeck: incoming.id,
        durationSec,
        curveType,
        fx,
      });
      this._emitDeckState();

      if (progress < 1) {
        this.transitionRaf = requestAnimationFrame(tick);
      }
    };
    this.transitionRaf = requestAnimationFrame(tick);

    this.transitionEndTimer = setTimeout(() => {
      if (!this.isTransitioning || seq !== this.transitionSeq) return;
      outgoing.audio.pause();
      outgoing.audio.currentTime = 0;
      this._safeSetGain(outgoing.fadeGain.gain, 0, ctx.currentTime);
      outgoing.currentFadeValue = 0;
      outgoing.status = 'IDLE';
      outgoing.track = null;
      outgoing.trackId = null;
      outgoing.ready = false;
      this._resetDeckFx(outgoing);

      this._safeSetGain(incoming.fadeGain.gain, 1, ctx.currentTime);
      incoming.currentFadeValue = 1;
      incoming.status = 'LIVE';
      const hadNudge = Boolean(smartDecision?.pitchNudgeRatio);
      this._resetDeckFx(incoming);
      if (hadNudge) {
        // Smoothly ease pitch-nudged incoming deck back to normal tempo over 3.5s
        const targetRate = this.djState.playbackRate;
        const startNudgeRate = targetRate * smartDecision.pitchNudgeRatio;
        incoming.audio.preservesPitch = true;
        incoming.audio.playbackRate = startNudgeRate;
        let step = 0;
        const steps = 35;
        this._clearPitchEase();
        this.pitchEaseTimer = setInterval(() => {
          step++;
          const frac = Math.min(1, step / steps);
          incoming.audio.playbackRate = startNudgeRate + (targetRate - startNudgeRate) * frac;
          if (frac >= 1 || this.activeId !== incoming.id) {
            this._clearPitchEase();
            incoming.audio.preservesPitch = this.djState.preservesPitch;
            incoming.audio.playbackRate = this.djState.playbackRate;
          }
        }, 100);
      }

      this.isTransitioning = false;
      this.transitionMeta = null;
      this.transitionRaf = null;
      this.transitionEndTimer = null;

      this._emit('crossfadeprogress', {
        active: false,
        progress: 1,
        outGain: 0,
        inGain: 1,
        fromDeck: outgoing.id,
        toDeck: incoming.id,
        durationSec,
        curveType,
        fx,
      });
      this._emitDeckState();
      this._emit('transitioncomplete', { activeDeckId: incoming.id });
    }, durationSec * 1000 + 80);
  }

  _updateTrackQuality(track, url) {
    if (track.isDemo || track.isLocal) {
      this.currentQuality = track.qualityLabel || (track.isLocal ? 'LOCAL' : 'DEMO WAV');
      return;
    }
    this.currentQuality = this.qualityCache.get(track.id) || '';
    this._fetchQualityLabel(track, url).then((label) => {
      if (label && this.activeDeck.trackId === track.id) {
        this.currentQuality = label;
        this._emit('qualityupdate', { trackId: track.id, quality: label });
      }
    });
  }

  togglePlayPause() {
    if (!this.activeDeck.track) return;
    const ctx = this.ensureContext();
    const now = ctx.currentTime;
    const d = this.activeDeck;

    if (d.audio.paused) {
      d.audio.muted = false;
      d.audio.volume = 1;
      if (this.masterGain && this.volume > 0) {
        this.masterGain.gain.setTargetAtTime(this.volume, now, 0.02);
      }
      if (this.settings.microFade) {
        this._safeSetGain(d.fadeGain.gain, 0.0001, now);
        d.fadeGain.gain.linearRampToValueAtTime(1, now + 0.14);
      } else {
        this._safeSetGain(d.fadeGain.gain, 1, now);
      }
      this.resumeContext().then(() => {
        d.audio.play().catch(() => {});
      });
      d.currentFadeValue = 1;
      this._emit('playstate', { playing: true });
    } else {
      if (this.isTransitioning) {
        this._cancelTransition(true);
      }
      if (this.settings.microFade) {
        d.fadeGain.gain.cancelScheduledValues(now);
        d.fadeGain.gain.setValueAtTime(d.fadeGain.gain.value, now);
        d.fadeGain.gain.linearRampToValueAtTime(0.0001, now + 0.12);
        setTimeout(() => {
          d.audio.pause();
          this._emit('playstate', { playing: false });
        }, 125);
      } else {
        d.audio.pause();
        this._emit('playstate', { playing: false });
      }
    }
    this._emitDeckState();
  }

  seek(seconds) {
    const d = this.activeDeck;
    if (!d.track) return;
    const dur = this._getEffectiveDuration(d);
    const target = Math.max(0, Math.min(dur || seconds, seconds));
    try {
      d.audio.currentTime = target;
      if (dur - target > this.settings.autoCrossfadeDuration + 1) {
        this.autoTriggeredForTrackId = null;
      }
      this._emit('timeupdate', {
        currentTime: target,
        duration: dur,
        trackId: d.trackId,
        deckId: d.id,
      });
    } catch {
      // Ignore
    }
  }

  getDeckSnapshots() {
    return {
      activeId: this.activeId,
      isTransitioning: this.isTransitioning,
      bpm: this.detectedBpm,
      A: {
        id: 'A',
        trackTitle: this.decks.A.track?.title || 'Свободна',
        artistName: this.decks.A.track?.artists?.map((a) => a.name).join(', ') || '',
        status: this.decks.A.status,
        gain: this.decks.A.currentFadeValue,
        ready: this.decks.A.ready,
      },
      B: {
        id: 'B',
        trackTitle: this.decks.B.track?.title || 'Свободна',
        artistName: this.decks.B.track?.artists?.map((a) => a.name).join(', ') || '',
        status: this.decks.B.status,
        gain: this.decks.B.currentFadeValue,
        ready: this.decks.B.ready,
      },
    };
  }

  _emitDeckState() {
    this._emit('deckstate', this.getDeckSnapshots());
  }
}

export class HeadphoneCueMonitor extends EventTarget {
  constructor(getStreamUrlFn) {
    super();
    this.getStreamUrl = getStreamUrlFn;
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.audio.preload = 'auto';
    this.audio.volume = 0.85;
    this.track = null;
    this.sinkId = 'default';

    this.audio.addEventListener('playing', () => this._emitUpdate());
    this.audio.addEventListener('pause', () => this._emitUpdate());
    this.audio.addEventListener('timeupdate', () => this._emitUpdate());
    this.audio.addEventListener('ended', () => this._emitUpdate());
    this.audio.addEventListener('error', () => {
      this.dispatchEvent(
        new CustomEvent('cueerror', {
          detail: { message: 'Не удалось загрузить трек для наушников' },
        })
      );
      this._emitUpdate();
    });
  }

  get isPlaying() {
    return Boolean(!this.audio.paused && !this.audio.ended && this.track);
  }

  get currentTime() {
    return this.audio.currentTime || 0;
  }

  get duration() {
    const d = this.audio.duration;
    if (Number.isFinite(d) && d > 0) return d;
    if (this.track?.durationMs) return this.track.durationMs / 1000;
    return 0;
  }

  async setSinkId(sinkId) {
    this.sinkId = sinkId || 'default';
    if (typeof this.audio.setSinkId !== 'function') {
      return { ok: false, error: 'Ваш браузер не поддерживает выбор выхода (setSinkId)' };
    }
    try {
      await this.audio.setSinkId(this.sinkId === 'default' ? '' : this.sinkId);
      this._emitUpdate();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e?.message || 'Не удалось переключить выход наушников' };
    }
  }

  setVolume(val) {
    this.audio.volume = Math.max(0, Math.min(1, Number(val)));
  }

  async playTrack(track) {
    if (!track) return;
    const url = track.audioUrl ? track.audioUrl : this.getStreamUrl(track);
    if (this.track?.id !== track.id || this.audio.getAttribute('src') !== url) {
      this.track = track;
      this.audio.src = url;
      this.audio.load();
    }
    if (this.sinkId && this.sinkId !== 'default' && typeof this.audio.setSinkId === 'function') {
      try {
        await this.audio.setSinkId(this.sinkId);
      } catch {
        // Continue on default if device disappeared
      }
    }
    try {
      await this.audio.play();
    } catch {
      this.dispatchEvent(
        new CustomEvent('cueerror', {
          detail: { message: 'Не удалось запустить предпрослушку в наушниках' },
        })
      );
    }
    this._emitUpdate();
  }

  togglePlayPause() {
    if (!this.track) return;
    if (this.audio.paused) {
      this.audio.play().catch(() => {});
    } else {
      this.audio.pause();
    }
    this._emitUpdate();
  }

  seek(sec) {
    if (!this.track) return;
    const dur = this.duration;
    try {
      this.audio.currentTime = Math.max(0, Math.min(dur || sec, sec));
      this._emitUpdate();
    } catch {
      // Ignore
    }
  }

  stop() {
    this.audio.pause();
    this.audio.currentTime = 0;
    this.audio.removeAttribute('src');
    this.audio.load();
    this.track = null;
    this._emitUpdate();
  }

  _emitUpdate() {
    this.dispatchEvent(
      new CustomEvent('cueupdate', {
        detail: {
          track: this.track,
          playing: this.isPlaying,
          currentTime: this.currentTime,
          duration: this.duration,
          sinkId: this.sinkId,
        },
      })
    );
  }
}

// --- Auto Music-Start Analyzer (skips silence & spoken/dialogue intros) ---
export async function analyzeTrackMusicStart(audioUrl, audioCtx) {
  const res = await fetch(audioUrl);
  if (!res.ok) {
    throw new Error(`Не удалось загрузить аудио для анализа (${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();
  const decoded = await audioCtx.decodeAudioData(arrayBuf);
  const sampleRate = decoded.sampleRate;
  const totalSamples = decoded.length;
  const duration = totalSamples / sampleRate;
  if (duration < 6) return 0;

  const ch0 = decoded.getChannelData(0);
  const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;

  const winSec = 0.25;
  const winLen = Math.floor(sampleRate * winSec);
  const numWins = Math.floor(totalSamples / winLen);
  const rmsArr = new Float32Array(numWins);
  const bassArr = new Float32Array(numWins);

  // Fast 1-pole low-pass filter (~180 Hz) to isolate bass/kick vs speech intro
  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * 180);
  const alpha = dt / (rc + dt);
  let lp = 0;

  for (let w = 0; w < numWins; w++) {
    const start = w * winLen;
    let sumSq = 0;
    let bassSq = 0;
    for (let i = 0; i < winLen; i++) {
      const s = ch1 ? (ch0[start + i] + ch1[start + i]) * 0.5 : ch0[start + i];
      lp += alpha * (s - lp);
      sumSq += s * s;
      bassSq += lp * lp;
    }
    rmsArr[w] = Math.sqrt(sumSq / winLen);
    bassArr[w] = Math.sqrt(bassSq / winLen);
  }

  // Reference loudness/bass = 75th percentile of middle section (25%..75%)
  const midStart = Math.floor(numWins * 0.25);
  const midEnd = Math.max(midStart + 1, Math.floor(numWins * 0.75));
  const midRms = Array.from(rmsArr.subarray(midStart, midEnd)).sort((a, b) => a - b);
  const midBass = Array.from(bassArr.subarray(midStart, midEnd)).sort((a, b) => a - b);
  const refRms = midRms[Math.floor(midRms.length * 0.75)] || 0.1;
  const refBass = midBass[Math.floor(midBass.length * 0.75)] || 0;

  const hasStrongBass = refBass >= 0.015;
  const scanLimit = Math.min(numWins - 4, Math.floor(Math.min(65, duration * 0.45) / winSec));
  const neededRun = 4; // 1.0s sustained music

  for (let w = 0; w <= scanLimit; w++) {
    let ok = true;
    for (let k = 0; k < neededRun; k++) {
      const r = rmsArr[w + k];
      const b = bassArr[w + k];
      if (r < refRms * 0.38) {
        ok = false;
        break;
      }
      if (hasStrongBass && b < refBass * 0.32) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const rawSec = w * winSec;
      const startSec = Math.max(0, rawSec - 0.25);
      return startSec < 1.5 ? 0 : Math.round(startSec * 10) / 10;
    }
  }
  return 0;
}

// --- Offline Audio Profile Analyzer (BPM, LUFS loudness, Danceability, Energy) ---
export async function analyzeTrackProfile(audioUrl, audioCtx) {
  const res = await fetch(audioUrl);
  if (!res.ok) {
    throw new Error(`Не удалось загрузить аудио для профиля (${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();
  const decoded = await audioCtx.decodeAudioData(arrayBuf);
  const sampleRate = decoded.sampleRate;
  const totalSamples = decoded.length;
  const duration = totalSamples / sampleRate;
  if (duration < 8) return { bpm: null, lufs: -14, danceability: 0.4, energy: 0.5 };

  const ch0 = decoded.getChannelData(0);
  const ch1 = decoded.numberOfChannels > 1 ? decoded.getChannelData(1) : null;

  // Analyze up to 45s from the body of the track for accurate BPM & loudness
  const startSec = duration > 55 ? duration * 0.25 : 0;
  const lenSec = Math.min(45, duration - startSec);
  const startSample = Math.floor(startSec * sampleRate);
  const endSample = Math.min(totalSamples, startSample + Math.floor(lenSec * sampleRate));

  // 1. Gated loudness (LUFS approximation over 400ms blocks)
  const blockLen = Math.floor(sampleRate * 0.4);
  let rmsSumSq = 0;
  let rmsCount = 0;
  for (let s = startSample; s + blockLen <= endSample; s += blockLen) {
    let bSq = 0;
    for (let i = 0; i < blockLen; i++) {
      const v = ch1 ? (ch0[s + i] + ch1[s + i]) * 0.5 : ch0[s + i];
      bSq += v * v;
    }
    const bRms = Math.sqrt(bSq / blockLen);
    if (bRms > 0.00316) { // ignore blocks quieter than ~-50 dB
      rmsSumSq += bRms * bRms;
      rmsCount++;
    }
  }
  const avgRms = rmsCount > 0 ? Math.sqrt(rmsSumSq / rmsCount) : 0.08;
  const lufs = Math.max(-35, Math.min(-2, 20 * Math.log10(Math.max(1e-5, avgRms)) - 0.691));

  // 2. Frame energy + bass onset flux for BPM & danceability autocorrelation
  const hop = 1024;
  const frameRate = sampleRate / hop;
  const nFrames = Math.floor((endSample - startSample) / hop);
  const fullE = new Float32Array(nFrames);
  const bassE = new Float32Array(nFrames);

  const dt = 1 / sampleRate;
  const rc = 1 / (2 * Math.PI * 180);
  const alpha = dt / (rc + dt);
  let lp = 0;
  let totalFull = 0;
  let totalBass = 0;

  for (let f = 0; f < nFrames; f++) {
    const base = startSample + f * hop;
    let fSq = 0;
    let bSq = 0;
    for (let i = 0; i < hop; i++) {
      const v = ch1 ? (ch0[base + i] + ch1[base + i]) * 0.5 : ch0[base + i];
      lp += alpha * (v - lp);
      fSq += v * v;
      bSq += lp * lp;
    }
    fullE[f] = Math.sqrt(fSq / hop);
    bassE[f] = Math.sqrt(bSq / hop);
    totalFull += fullE[f];
    totalBass += bassE[f];
  }

  const flux = new Float32Array(nFrames);
  for (let f = 1; f < nFrames; f++) {
    const df = Math.max(0, fullE[f] - fullE[f - 1]);
    const db = Math.max(0, bassE[f] - bassE[f - 1]);
    flux[f] = db * 0.72 + df * 0.28;
  }

  const minLag = Math.max(4, Math.floor((frameRate * 60) / 172));
  const maxLag = Math.min(nFrames - 10, Math.ceil((frameRate * 60) / 68));
  let bestLag = minLag;
  let bestScore = 0;
  let rawBestCorr = 0;
  let corrSum = 0;
  let corrCount = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    const lim = nFrames - lag;
    for (let i = 0; i < lim; i++) sum += flux[i] * flux[i + lag];
    const corr = sum / Math.max(1, lim);
    corrSum += corr;
    corrCount++;

    const candBpm = (frameRate * 60) / lag;
    // Gentle Gaussian preference around 118 BPM prevents half/double-time errors
    const pref = 0.78 + 0.22 * Math.exp(-Math.pow((candBpm - 118) / 42, 2));
    const score = corr * pref;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
      rawBestCorr = corr;
    }
  }

  const meanCorr = corrCount > 0 ? corrSum / corrCount : 1e-6;
  const bpm = bestScore > 0 ? Math.round((frameRate * 60) / bestLag) : null;
  const beatClarity = Math.min(1, Math.max(0, (rawBestCorr / Math.max(1e-6, meanCorr) - 1.1) / 3.2));
  const bassRatio = Math.min(1, Math.max(0, totalBass / Math.max(1e-6, totalFull) / 0.65));
  const danceability = Math.max(0, Math.min(1, beatClarity * 0.65 + bassRatio * 0.35));
  const energy = Math.max(0, Math.min(1, (avgRms / 0.28) * 0.75 + beatClarity * 0.25));

  return {
    bpm,
    lufs: Math.round(lufs * 10) / 10,
    danceability: Math.round(danceability * 100) / 100,
    energy: Math.round(energy * 100) / 100,
  };
}
